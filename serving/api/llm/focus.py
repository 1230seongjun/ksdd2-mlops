"""[LLM 도우미] 질문 → 근거 주제와 대상. LLM 을 부르기 전에 규칙으로 정한다 (빠르고 늘 같은 결과).

- 자리 이름(anchors)은 분석 LLM 탭의 그림(llm-visual.js)이 data-anchor 로 단 이름과 같다 (docs/monitoring-panel-contract.md).
- 주제(topics)는 routes/llm.py 가 모을 근거다. 질문과 관계있는 것만 모아 LLM 입력을 줄인다. 맞는 규칙이 없으면 지금처럼 전부.
- 작업자는 생산라인 주제만 (파이프라인 · 장애 · 서버 자원 · 재학습은 관리자만, routes/llm.py 와 같은 기준).
- 표준 라이브러리만 쓴다 (serving/tests 에서 바로 시험).
"""
import logging
import re
import time
from datetime import datetime, timedelta, timezone
from functools import lru_cache

log = logging.getLogger("llm.focus")

PODS = r"파드|pod|재시작|crash"
TRIAL = r"카나리|운영\s*반영|반영\s*(?:해|할|하)|모델\s*배포|시험\s*서버|새\s*모델|되돌리"   # 새 모델 비교 창을 여는 질문
# (근거 주제, 질문 키워드). 맞는 것을 모두 고른다
RULES = (
    ("lines", r"불량"),
    ("lines", r"판정|재검토|미분류|검토\s*대기"),
    ("risk", r"큐|queue|대기열|처리\s*대기|지연|느려|느림|처리량|병목|적체"),
    ("resources", r"메모리|cpu|노드|node|자원|리소스|worker|워커|gpu|서버"),
    ("resources", r"저장|디스크|disk|용량|스토리지|pvc?\b|볼륨"),
    ("resources", PODS),
    ("risk", r"장애|고장|복구|incident"),
    ("training", TRIAL),
    ("training", r"재학습|학습|후보"),
    ("lines", r"(?:정상|양품|검사|생산)\s*(?:제품|품)?\s*(?:개수|갯수|건수|수량|량|몇)"),
    # '파이프라인' · '온라인' · 'pipeline' 은 생산라인이 아니다. 'line 파드' 는 워크로드 이름
    ("lines", r"(?<![온프])라인|(?<![a-z])line(?![a-z]|\s*(?:파드|pod|서버))|생산|공정|검사\s*흐름"),
)
ALL_TOPICS = ("risk", "lines", "resources")

# '라인 5개' 처럼 세는 말이 붙은 숫자는 라인 번호가 아니다
LINE = re.compile(r"(?:line|라인)\s*-?\s*0*(\d{1,3})(?!\d|\s*(?:개|건|대|분|시간|%))|(?<!\d)0*(\d{1,3})\s*(?:번|호)?\s*라인|(?<![a-z0-9-])l-?0*(\d{1,3})(?![a-z0-9])")


def lines_of(q: str) -> list[str]:
    """질문에 나온 라인 코드 (나온 순서, 중복 없이)."""
    return list(dict.fromkeys(f"line-{int(next(g for g in m.groups() if g))}" for m in LINE.finditer(q.lower())))


def line_of(q: str) -> str | None:
    """'line-01' · '라인 1' · '1번 라인' · '1라인' · 'L1' → 'line-1' (DB 의 라인 코드 형식).
    서로 다른 라인을 둘 이상 물으면 None: 하나로 좁히지 않고 전체 라인을 근거로 쓴다."""
    codes = lines_of(q)
    return codes[0] if len(codes) == 1 else None


# ---------------------------------------------------------------- 질문 속 대상 찾기 (노드 · 워크로드 · 파드 · PVC)
# 이름 규칙을 코드에 두지 않는다. 쿠버네티스에서 읽은 실제 이름과 사람이 적은 별칭(annotation)으로만 찾는다.

TARGET_KINDS = ("node", "workload", "pod", "pvc")
GENERIC_WORDS = {"line", "node", "pod", "worker"}   # 현장에서 다른 뜻으로 쓰는 말. 같은 이름의 워크로드는 '파드'를 함께 물을 때만 고른다


def _pattern(word: str) -> re.Pattern:
    """이름 하나가 통째로 나올 때만 맞는다: 'llm' 은 'llm-api' 에 맞지 않고, 'llm이' 처럼 조사가 붙은 것은 맞는다."""
    body = r"\s*".join(map(re.escape, word.lower().split()))
    return re.compile(rf"(?<![a-z0-9가-힣])(?<![a-z0-9][-.]){body}(?![a-z0-9]|[-.][a-z0-9])")


# 번호로 부르는 노드: '워커 1번' · '1번 워커' · 'worker 1'. 역할과 번호는 실제 노드 이름의 끝(…-worker-01)에서 읽는다
NUMBERED = re.compile(r"(?:^|-)([a-z]+)-?0*(\d+)$")
SPOKEN = {"worker": "워커", "control": "컨트롤", "master": "마스터", "node": "노드"}


def _numbered(role: str, number: str) -> re.Pattern:
    """'워커 3개' 처럼 세는 말이 붙은 숫자는 번호가 아니다."""
    words = "|".join(re.escape(w) for w in (role, SPOKEN.get(role)) if w)
    return re.compile(rf"(?<![a-z0-9가-힣])(?<![a-z0-9][-.])(?:{words})\s*(?:노드\s*)?-?\s*0*{number}(?!\d|\s*(?:개|대|건|분|시간|%)|[-.]?[a-z0-9])(?:\s*(?:번|호))?"
                      rf"|(?<![\d.-])0*{number}\s*(?:번|호)\s*(?:{words})(?![a-z0-9])")


@lru_cache(maxsize=4)
def _table(nodes: tuple, workloads: tuple, pvcs: tuple) -> tuple:
    """비교표 ((정규식, 종류, 실제 이름), ...). 인자(이름 목록)가 같으면 만들어 둔 표를 쓰고, 목록이 바뀔 때만 다시 만든다."""
    words: dict[tuple[str, str], set[str]] = {}
    add = lambda kind, word, name: words.setdefault((kind, word.lower()), set()).add(name)   # noqa: E731
    bases = {name: name.split(".")[0] for name in nodes}   # 도메인을 뗀 이름
    heads = {base.split("-")[0] for base in bases.values()}
    for name, base in bases.items():
        add("node", name, name)
        add("node", base, name)
        short = base.split("-", 1)[-1]
        if len(bases) > 1 and len(heads) == 1 and "-" in short:   # 모든 노드가 같은 머리말로 시작하면 뗀 이름도 받는다
            add("node", short, name)
    numbered: dict[tuple[str, str], set[str]] = {}
    for name, base in bases.items():
        if m := NUMBERED.search(base.lower()):
            for role in {m[1], "node"}:
                numbered.setdefault((role, m[2]), set()).add(name)
    for name, aliases in workloads:
        for word in (name, *aliases):
            add("workload", word, name)
    for name in pvcs:
        add("pvc", name, name)
    for (kind, word), names in words.items():
        if len(names) > 1:
            log.warning("같은 이름 · 별칭이 여러 대상에 있어 고르지 않음: %s '%s' → %s", kind, word, ", ".join(sorted(names)))
    # '노드 1번' 이 여럿이면(worker-01 · gpu-01) 대수가 가장 많은 종류로 본다. 그것도 여럿이면 targets_of 가 고르지 않는다
    size = lambda name: sum(NUMBERED.sub(r"\1", b.lower()) == NUMBERED.sub(r"\1", bases[name].lower()) for b in bases.values())   # noqa: E731
    for (role, _), names in numbered.items():
        if role == "node" and len(names) > 1:
            most = max(map(size, names))
            names.intersection_update({n for n in names if size(n) == most})
    return (*((_pattern(word), kind, name) for (kind, word), names in words.items() for name in sorted(names)),
            *((_numbered(*key), "node", name) for key, names in numbered.items() for name in sorted(names)))


def targets_of(question: str, inventory: dict) -> tuple[dict[str, str], list[str]]:
    """질문이 가리키는 대상 ({종류: 실제 이름}, [질문에서 맞은 말]).
    겹치면 가장 긴 말을 고르고, 같은 종류가 둘 이상 남으면 고르지 않는다 (엉뚱한 대상을 짚기보다 안 짚는다)."""
    q = LINE.sub(lambda m: " " * len(m.group(0)), question.lower())   # 'line 1' 은 생산라인이지 워크로드 line 이 아니다
    pods = inventory.get("pods") or []
    workloads = inventory.get("workloads") or []
    table = _table(tuple(sorted(n["name"] for n in inventory.get("nodes") or [])),
                   tuple(sorted((w["name"], tuple(w.get("aliases") or ())) for w in workloads)),
                   tuple(sorted(p["name"] for p in inventory.get("pvcs") or [])))
    hits = [(m.span(), kind, name) for pattern, kind, name in table for m in pattern.finditer(q)]
    if not re.search(PODS, q):
        hits = [h for h in hits if h[1] != "workload" or q[slice(*h[0])] not in GENERIC_WORDS]
    # 파드 이름은 자주 바뀌므로 표에 넣지 않고, 질문에 붙여 넣은 이름이 목록에 있는지만 본다
    by_name = {p["name"]: p for p in pods}
    hits += [(m.span(), "pod", m.group(0)) for m in re.finditer(r"[a-z0-9]+(?:[-.][a-z0-9]+)+", q) if m.group(0) in by_name]
    inside = lambda a, b: b[0] <= a[0] and a[1] <= b[1] and a != b   # noqa: E731
    hits = [h for h in hits if not any(inside(h[0], other[0]) for other in hits)]

    found, matched = {}, []
    for kind in TARGET_KINDS:
        names = {name for _, k, name in hits if k == kind}
        if len(names) == 1:
            found[kind] = names.pop()
            matched += [q[slice(*span)] for span, k, _ in hits if k == kind][:1]
    if "pod" in found and "workload" not in found:   # 파드가 속한 워크로드 (역할 설명을 찾는 데 쓴다)
        app = by_name[found["pod"]].get("app")
        if any(w["name"] == app for w in workloads):
            found["workload"] = app
    return found, matched


HEALTH_LABEL = {"running": "정상 실행 중", "pending": "시작 대기", "failed": "실패", "crashloop": "반복 재시작 · 시작 실패",
                "not_ready": "준비 안 됨", "succeeded": "작업 완료"}
USAGE_WARN = 0.8   # routes/llm.py USAGE_LIMIT 과 같은 기준


def _usage_text(usages: list[dict]) -> str | None:
    if not usages:
        return None
    return f"CPU {sum(u['cpu_cores'] for u in usages):.2f}코어 · 메모리 {sum(u['memory_bytes'] for u in usages) / 2**30:.1f}GiB"


def _room_text(usages: list[dict], limits: dict | None) -> str | None:
    """파드 제한(limits)까지 남은 양. LLM 이 직접 빼고 나누면 틀리기 쉬워 여기서 계산한다. 제한이 없으면 None."""
    cpu, memory = ((limits or {}).get(k) or 0 for k in ("cpu", "memory"))
    if not usages or not cpu or not memory:
        return None
    cpu, memory = cpu * len(usages), memory * len(usages)
    used_cpu, used_memory = sum(u["cpu_cores"] for u in usages), sum(u["memory_bytes"] for u in usages)
    return (f"CPU {max(0, cpu - used_cpu):.2f}코어 남음 (제한 {cpu:g}코어의 {used_cpu / cpu * 100:.0f}% 사용) · "
            f"메모리 {max(0, memory - used_memory) / 2**30:.1f}GiB 남음 (제한 {memory / 2**30:.1f}GiB의 {used_memory / memory * 100:.0f}% 사용)")


def _belongs(pod: dict, workload: str) -> bool:
    """파드의 주인이 그 워크로드인지. Deployment 의 파드는 ReplicaSet('이름-해시')이 주인이다."""
    owner = pod.get("owner") or {}
    name = owner.get("name") or ""
    return (name.rsplit("-", 1)[0] if owner.get("kind") == "ReplicaSet" else name) == workload


def _last_exits(pods: list[dict]) -> list[str]:
    """다시 시작한 컨테이너가 직전에 끝난 이유 (OOMKilled · Error 등)."""
    return [f"{p['name']} 직전 종료 이유: {c['last_terminated_reason']} (재시작 {c['restarts']}회)"
            for p in pods for c in p.get("containers") or [] if c.get("last_terminated_reason") and c["restarts"]][:3]


def target_facts(targets: dict[str, str], inventory: dict, usage: dict) -> tuple[list[tuple], list[str]]:
    """질문이 가리킨 대상의 지금 상태 ([(이름, 값 | None, 수준)], [참고]). 값이 None 이면 수집 불가."""
    facts, notes = [], []
    pick = lambda key, name: next((x for x in inventory.get(key) or [] if x["name"] == name), None)   # noqa: E731
    node_usage, pod_usage = usage.get("nodes") or {}, usage.get("pods") or {}
    pods_known = "pods" not in (inventory.get("errors") or {})

    if node := pick("nodes", targets.get("node")):
        name, used = node["name"].split(".")[0], node_usage.get(node["name"]) or {}
        state = node_state(node)
        facts.append((f"{name} 상태", " · ".join([state, *node["pressure"]]), "bad" if not node["ready"] else "warn" if node["pressure"] else "ok"))
        for label, use_key, total_key, unit, size in (("CPU", "cpu_cores", "allocatable_cpu_cores", "코어", 1),
                                                      ("메모리", "memory_bytes", "allocatable_memory_bytes", "GiB", 2**30)):
            ratio = used[use_key] / node[total_key] if use_key in used and node.get(total_key) else None
            facts.append((f"{name} {label}", None if ratio is None else f"{ratio * 100:.0f}% 사용 · {max(0, node[total_key] - used[use_key]) / size:.1f}{unit} 남음", "warn" if ratio is not None and ratio >= USAGE_WARN else "ok"))
        if node.get("unschedulable"):
            notes.append(f"{name}: 새 파드 배치가 막혀 있음")

    if pod := pick("pods", targets.get("pod")):
        health = pod["health"]
        facts.append((f"{pod['name']} 상태", HEALTH_LABEL.get(health, health) + (f" ({pod['reason']})" if pod.get("reason") else ""),
                      "ok" if health in ("running", "succeeded") else "bad" if health in ("crashloop", "failed") else "warn"))
        facts.append((f"{pod['name']} 재시작", f"누적 {pod['restarts']}회", "ok"))
        notes += _last_exits([pod])
        if health == "running":
            facts.append((f"{pod['name']} 사용량", _usage_text([pod_usage[pod["name"]]] if pod["name"] in pod_usage else []), "ok"))
    elif workload := pick("workloads", targets.get("workload")):
        name, ready, desired = workload["name"], workload["ready"], workload["desired"]
        facts.append((f"{name} 파드", f"{ready} / {desired} 준비됨" if desired else "0개로 설정됨 (꺼 둠)",
                      "ok" if ready >= desired else "warn" if ready else "bad"))
        if desired:
            # 끝난 파드(노드 재시작 뒤 남은 기록 등)는 지금 상태가 아니므로 뺀다
            pods = [p for p in inventory.get("pods") or [] if _belongs(p, name) and p["health"] not in ("succeeded", "failed")]
            facts.append((f"{name} 재시작", f"누적 {sum(p['restarts'] for p in pods)}회" if pods_known else None, "ok"))
            usages = [pod_usage[p["name"]] for p in pods if p["name"] in pod_usage]
            facts.append((f"{name} 사용량", _usage_text(usages), "ok"))
            if room := _room_text(usages, workload.get("limits")):
                facts.append((f"{name} 여유", room, "ok"))
            notes += [f"{p['name']}: {HEALTH_LABEL.get(p['health'], p['health'])}" + (f" ({p['reason']})" if p.get("reason") else "")
                      for p in pods if p["health"] != "running"][:3]
            notes += _last_exits(pods)
            if nodes := sorted({p["node"].split(".")[0] for p in pods if p.get("node")}):
                notes.append(f"{name} 실행 노드: {', '.join(nodes)}")

    if pvc := pick("pvcs", targets.get("pvc")):
        bound = pvc["phase"] == "Bound"
        facts.append((f"{pvc['name']} 볼륨", f"{'연결됨' if bound else pvc['phase']} · 크기 {pvc['capacity'] or pvc['requested']}", "ok" if bound else "warn"))
    return facts, notes


def node_rows(inventory: dict, usage: dict, only: str | None = None) -> list[dict]:
    """노드의 켜짐 여부 + CPU · 메모리. 값을 못 읽은 노드도 빼지 않는다 (꺼진 노드가 사라지지 않게). 문제 있는 노드가 먼저."""
    rows, used = [], usage.get("nodes") or {}
    for n in inventory.get("nodes") or []:
        if only and n["name"] != only:
            continue
        ratio = lambda key, total: used[n["name"]][key] / n[total] * 100 if key in used.get(n["name"], {}) and n.get(total) else None   # noqa: B023, E731
        row = {"name": n["name"].split(".")[0], "state": "up", "note": "켜짐", "cpu": ratio("cpu_cores", "allocatable_cpu_cores"), "memory": ratio("memory_bytes", "allocatable_memory_bytes")}
        if not n["ready"]:
            pods = sorted({p.get("app") or p["name"] for p in inventory.get("pods") or [] if p.get("node") == n["name"] and p["health"] != "succeeded"})
            since = f" · {_minutes(n['ready_since'])}분째" if n.get("ready_since") else ""
            row |= {"state": "down", "note": node_state(n) + since, "cpu": None, "memory": None, "pods": f"이 노드의 파드: {', '.join(pods)}" if pods else "이 노드에 있던 파드 없음"}
        elif n.get("unschedulable"):
            row |= {"state": "hold", "note": "켜짐 · 배치 막힘"}
        rows.append(row)
    return sorted(rows, key=lambda r: (("down", "hold", "up").index(r["state"]), r["name"]))


def node_state(node: dict) -> str:
    """kubelet 소식이 끊기면 Unknown. 전원이 꺼진 것인지 네트워크가 끊긴 것인지는 알 수 없다."""
    return "켜짐" if node["ready"] else "준비 안 됨" if node.get("ready_status") == "False" else "연결 끊김"


def _minutes(iso: str) -> int:
    return max(0, round((time.time() - datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()) / 60))


# ---------------------------------------------------------------- 원인 단서 (k8s 이벤트 · 에러 로그)
CAUSE = re.compile(r"왜|이유|원인|때문|에러|오류|로그|error|log|문제")
LOG_MINUTES, LOG_LINES, EVENT_LINES, CLUE_LENGTH = 15, 5, 3, 120
EVENT_SECONDS = 3600
STAMP = re.compile(r"^\W*\d{4}[-/]\d\d[-/]\d\d[ T]\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?\W*")
# 로그에만 섞여 나올 수 있는 개인정보 · 인증값 (주소 · password= 형태는 부르는 쪽의 hide 가 가린다)
LOG_HIDDEN = re.compile(r"[\w.+-]+@[\w-]+\.[\w.]+|(?:bearer|basic)\s+\S+|[\"'](?:password|passwd|token|secret|authorization|cookie)[\"']\s*:\s*[\"'][^\"']*[\"']"
                        r"|[A-Za-z0-9_\-+/=]{32,}", re.IGNORECASE)


def wants_cause(question: str) -> bool:
    return CAUSE.search(question.lower()) is not None


def _about(kind: str, name: str, targets: dict[str, str]) -> bool:
    """이벤트의 대상이 질문의 대상인지. 이미 지워진 파드도 이름 꼴(이름-해시-해시 · 이름-번호)로 알아본다."""
    if kind == "Node":
        return name == targets.get("node")
    if kind == "PersistentVolumeClaim":
        return name == targets.get("pvc")
    if kind == "Pod" and "pod" in targets:
        return name == targets["pod"]
    if not (workload := targets.get("workload")):
        return False
    rest = name[len(workload):] if name.startswith(workload) else None
    if kind == "Pod":
        return rest is not None and re.fullmatch(r"-[a-z0-9]{6,10}-[a-z0-9]{5}|-\d+", rest) is not None
    if kind == "ReplicaSet":
        return rest is not None and re.fullmatch(r"-[a-z0-9]{6,10}", rest) is not None
    return name == workload


def _clue(text: str, hide) -> str:
    return " ".join(LOG_HIDDEN.sub("[가림]", hide(STAMP.sub("", text))).split())[:CLUE_LENGTH]


def event_clues(targets: dict[str, str], inventory: dict, hide, now: float | None = None) -> list[str]:
    """대상에 최근 1시간 안에 생긴 k8s 경고 이벤트 (최근 것부터)."""
    now, out = now or time.time(), []
    for e in inventory.get("events") or []:
        kind, _, name = (e.get("object") or "").partition("/")
        if e.get("type") != "Warning" or not e.get("last_seen") or not _about(kind, name, targets):
            continue
        age = now - datetime.fromisoformat(e["last_seen"].replace("Z", "+00:00")).timestamp()
        if age <= EVENT_SECONDS:
            out.append(f"이벤트 {max(0, age) / 60:.0f}분 전 {e.get('reason')} ×{e.get('count') or 1}: {_clue(e.get('message') or '', hide)}")
    return out[:EVENT_LINES]


def log_clues(result: dict, hide) -> list[str]:
    """log_query.query() 결과 → 에러 로그 줄. 숫자만 다른 같은 줄은 하나로 합친다. 못 읽은 것과 없는 것을 구분한다."""
    if result.get("status") != "ok":
        return ["에러 로그: 조회 불가 (있는지 없는지 확인할 수 없음)"]
    groups: dict[str, list] = {}
    for entry in result["entries"]:
        text = _clue(entry["line"], hide)
        groups.setdefault(re.sub(r"\d+", "#", text), [text, 0])[1] += 1
    return [f"에러 로그 ×{n}: {text}" for text, n in list(groups.values())[:LOG_LINES]] or [f"에러 로그: 최근 {LOG_MINUTES}분 동안 없음"]


# ---------------------------------------------------------------- 화면 위 자리 (근거 번호를 띄울 data-anchor 이름)
def target_anchors(label: str, targets: dict[str, str], inventory: dict) -> list[str]:
    """대상 근거(target_facts)의 이름 → 자리 후보. 화면은 앞에서부터 실제로 있는 것 하나를 쓴다."""
    if label.endswith(" 볼륨"):
        return [f"pvc.{targets['pvc']}", "area.store"]
    if "node" in targets and label.startswith(f"{targets['node'].split('.')[0]} "):
        return [f"node.{targets['node']}", "area.node"]
    if "pod" in targets:
        return [f"instance.{targets['pod']}", "area.node"]
    if "workload" not in targets:
        return ["area.node"]
    pods = [p["name"] for p in inventory.get("pods") or [] if _belongs(p, targets.get("workload", "")) and p["health"] not in ("succeeded", "failed")]
    return [*(f"instance.{name}" for name in pods), "area.node"]


# ---------------------------------------------------------------- 재학습 · 모델 배포 (DB 기록만. MLflow 는 이 파드에서 읽을 수 없다)
KST = timezone(timedelta(hours=9))
RUN_LABEL = {"queued": "대기 중", "running": "진행 중", "succeeded": "완료", "failed": "실패", "skipped": "건너뜀"}
STEP_LABEL = {"pending": "대기", "waiting": "기다리는 중", "running": "진행 중", "succeeded": "완료", "failed": "실패", "skipped": "건너뜀"}
RUN_KIND = {"daily": "일별", "weekly": "주별"}
ADDED = re.compile(r"작업자 확정 (\d+)장")


def _run_name(run: dict) -> str:
    """재학습 탭과 같은 이름 (retrain_schedule.run_label): 사람이 버튼으로 시작한 학습은 '직접 실행 (일별)'."""
    kind = RUN_KIND[run["kind"]]
    return f"직접 실행 ({kind})" if run.get("trigger") == "manual" else kind


def _when(value: datetime | None) -> str:
    return f"{value.astimezone(KST):%m/%d %H:%M}" if value else "시각 없음"


def _pair(detector, classifier) -> str:
    return " · ".join(f"{name} v{v}" for name, v in (("이상 탐지", detector), ("결함 분류", classifier)) if v) or "없음"


def next_schedule(schedules: list[dict], now: datetime) -> tuple[datetime, str] | None:
    """켜진 일정 중 가장 가까운 다음 실행 (retrain_schedule.next_due 와 같은 규칙, 서울 시각)."""
    found, today = [], now.astimezone(KST)
    for s in schedules:
        if not s["enabled"]:
            continue
        due = datetime.combine(today.date(), s["run_time"], KST)
        if s["kind"] == "weekly":
            due += timedelta(days=(s["weekday"] - today.weekday()) % 7)
        if due <= today:
            due += timedelta(days=1 if s["kind"] == "daily" else 7)
        found.append((due, RUN_KIND[s["kind"]]))
    return min(found) if found else None


GATE = re.compile(r"(이상 탐지|결함 분류): (?:v(\d+) 후보 등록|(기준 미달))")   # 등록 단계 글 (retrain_schedule 이 모델마다 하나씩 적는다)


def _gate(run: dict) -> list[tuple[str, int | None]]:
    """품질 검사 결과를 모델마다 따로: [(이름, 후보 버전 또는 None=기준 미달)]. 하나만 떨어졌는데 전체가 떨어진 것처럼 말하지 않게 한다."""
    detail = next((s.get("detail") for s in run["steps"] if s["key"] == "register"), None)
    return [(name, int(version) if version else None) for name, version, _ in GATE.findall(str(detail or ""))]


def _gate_text(gate: list[tuple[str, int | None]]) -> str:
    passed = {version is not None for _, version in gate}
    if len(passed) < 2:
        return "" if not gate else "통과" if True in passed else "기준 미달"
    return " · ".join(f"{name} {'기준 미달' if version is None else '통과'}" for name, version in gate)


def _after_gate(run: dict, rollouts: list[dict], read, check) -> tuple[str, str, list[str]]:
    """새 후보가 그 뒤 어떻게 됐는지 (단계 상태, 짧은 글, 막힌 이유). read · check = retrain_canary.read_holdout · check_holdout."""
    made = {("detector" if name == "이상 탐지" else "classifier"): version for name, version in _gate(run) if version is not None}
    if not made:
        return "wait", "후보 없음" if _gate(run) else "사람이 결정", []
    last = rollouts[0] if rollouts else None
    if last and any(last[f"{key}_{'from' if last['status'] == 'rolled_back' else 'to'}"] == version for key, version in made.items()):
        return {"canary": ("now", "시험 중"), "promoted": ("done", "반영함"), "aborted": ("wait", "반영 안 함"), "rolled_back": ("wait", "되돌림")}[last["status"]] + ([],)
    reasons = []
    for key, job, name in (("detector", "anomaly", "이상 탐지"), ("classifier", "classifier", "결함 분류")):
        holdout = read(key, ((run.get("jobs") or {}).get(job) or {}).get("metrics") or {}) if key in made else None
        reasons += [f"{name} v{made[key]}: {r}" for r in check(name, key, holdout)] if holdout else []
    return ("hit", "검증에서 막힘", reasons) if reasons else ("wait", "사람이 결정", [])


NO_TRIAL = "지금 시험 중인 모델이 없어 운영 반영을 판단할 비교 결과가 없다."
BLOCKED = "시험 중인 모델은 없다. 새 후보가 학습에 쓰지 않은 사진 비교에서 운영 모델보다 나빠 시험 시작이 막혔다."


def _holdout_rows(result: dict) -> list[tuple]:
    """검증셋(라벨이 있고 학습에 쓰지 않은 사진) 비교: [(이름, 새 모델 장 수, 운영 모델 장 수, 전체, 뜻)]"""
    holdout, rows = result.get("holdout") or {}, []
    for key, field, label, total, hint in (
            ("detector", "missed", "검증셋에서 놓친 불량", "defect", "운영 모델보다 많으면 통과하지 못함"),
            ("detector", "false_alarms", "검증셋에서 불량으로 잘못 본 정상", "normal", "적을수록 좋음"),
            ("classifier", "wrong_type", "검증셋에서 유형을 틀린 불량", "defect", "적을수록 좋음")):
        if found := holdout.get(key):
            rows.append((label, found["canary"][field], found["stable"][field], f"{'불량' if total == 'defect' else '정상'} {found[total]}장 중", hint))
    return rows


def training_facts(runs: list[dict], rollouts: list[dict], live: tuple[dict, list[str]] | None, schedules: list[dict],
                   now: datetime, read=lambda *_: None, check=lambda *_: []) -> tuple[list[tuple], list[str], str]:
    """재학습 · 모델 배포의 지금 상태 ([(이름, 값, 수준, 자리 후보, 뜻)], [참고], 제목).
    live: 시험(카나리) 중일 때 (비교 결과, 아직 기준에 못 미친 이유), retrain_canary.compare 결과 그대로."""
    facts, notes, blocked, title = [], [], [], "재학습 기록 없음"
    add = lambda label, value, level="ok", anchors=(), hint="": facts.append((label, value, level, list(anchors), hint))   # noqa: E731

    run = next((r for r in runs if r["status"] in ("queued", "running")), None) or (runs[0] if runs else None)
    if run:
        steps = {s["key"]: s for s in run["steps"]}
        name, state = f"{_run_name(run)} 학습", RUN_LABEL[run["status"]]
        title = f"{name} {state}"
        busy = run["status"] in ("queued", "running")
        add("진행 중인 학습" if busy else "마지막 학습", f"{name} {state} · {_when(run['started_at'] if busy else run['finished_at'] or run['created_at'])}",
            "warn" if run["status"] == "failed" else "ok", ["train.last"], "주별은 새 후보를 만들고, 일별은 기록만 남김")
        step = lambda key: STEP_LABEL.get((steps.get(key) or {}).get("status"), "대기")   # noqa: E731
        bad = lambda *ks: "warn" if any((steps.get(k) or {}).get("status") == "failed" for k in ks) else "ok"   # noqa: E731
        added = _added(run)
        add("학습 데이터", f"작업자 확정 {added}장 추가" if added else step("data"), bad("data"), ["train.data"], "작업자가 판정한 이미지를 더해 학습")
        parts = [("이상 탐지", "anomaly"), *([("결함 분류", "classifier")] if run["kind"] == "weekly" else [])]
        add("모델 학습", " · ".join(f"{label} {step(key)}" for label, key in parts), bad(*(k for _, k in parts)), ["train.train"], "GPU 학습 서버에서 실행")
        if run["kind"] == "weekly":
            gate = _gate(run)
            add("품질 검사", _gate_text(gate) or step("register"), "warn" if any(v is None for _, v in gate) else "ok", ["train.quality"], "모델마다 운영 모델과 점수를 비교")
            add("새 후보", " · ".join(f"{name} v{v}" for name, v in gate if v is not None) or ("없음" if gate else "아직 없음"), "ok", ["train.cand"], "등록만 됨. 운영 반영은 사람이 결정")
            *_, blocked = _after_gate(run, rollouts, read, check)
            if blocked:
                add("새 후보 검증 비교", "운영 모델보다 나빠서 시험이 막힘", "warn", ["train.deploy"], "학습에 쓰지 않은 사진으로 비교")
                notes += blocked
            if any(v is None for _, v in gate):
                notes.append(f"품질 검사 결과: {str((steps.get('register') or {}).get('detail'))[:300]}")
        else:
            notes.append("일별 학습은 새 후보를 만들지 않는다.")
        if run.get("message"):
            notes.append(f"학습 메시지: {run['message'][:160]}")
    else:
        add("마지막 학습", "기록 없음", "ok", ["train.last"])
    upcoming = next_schedule(schedules, now)
    add("다음 자동 학습", f"{_when(upcoming[0])} ({upcoming[1]})" if upcoming else "꺼짐", "ok", ["train.runs"], "재학습 탭의 자동 학습 일정")

    last = rollouts[0] if rollouts else None
    if last is None:
        add("모델 배포", "기록 없음", "ok", ["deploy.trial"])
        notes.append(BLOCKED if blocked else NO_TRIAL)
        return facts, notes, title
    new = "from" if last["status"] in ("canary", "aborted") else "to"
    add("운영 모델", _pair(last[f"detector_{new}"], last[f"classifier_{new}"]), "ok", ["deploy.trial"], "마지막 배포 기록 기준")
    if last["status"] != "canary":
        label = {"promoted": "운영에 반영함", "aborted": "반영하지 않음", "rolled_back": "이전 모델로 되돌림"}[last["status"]]
        add("마지막 모델 배포", f"{label} · {_when(last['finished_at'] or last['started_at'])}", "ok", ["deploy.trial"])
        if last.get("reason"):
            notes.append(f"배포 사유: {last['reason'][:160]}")
        notes.append(BLOCKED if blocked else NO_TRIAL)
        return facts, notes, title

    waiting = (last.get("result") or {}).get("verdict") == "passed"
    forced = bool((last.get("result") or {}).get("forced"))   # 검증셋에서 막혔는데 관리자가 강제로 시작한 시험
    left = (last["decide_at"] - now).total_seconds() / 60 if last.get("decide_at") else 0
    title = "새 모델 운영 반영 대기" if waiting else "새 모델 시험 중"
    add("시험 중인 모델", _pair(last["detector_to"], last["classifier_to"]), "ok", ["deploy.trial"], "시험 서버 1대만 이 모델로 검사")
    add("시험 비교", ("강제 시험 끝 (검증 기준 미달)" if forced else "기준 통과") + ". 사람이 운영 반영을 결정할 차례" if waiting else f"판단까지 약 {max(0, left):.0f}분", "warn" if forced else "ok",
        ["train.deploy"] if waiting else ["deploy.trial"], "기준을 통과해도 자동으로 바뀌지 않음")
    if live:
        result, reasons = live
        rules, model = result["rules"], (result.get("models") or {}).get(result["compared_by"]) or {}
        test, stable = model.get("canary") or {}, model.get("stable") or {}
        need, short = rules["min_samples"], min(test.get("samples") or 0, stable.get("samples") or 0) < rules["min_samples"]
        add("시험 서버 검사 수", f"{test.get('samples') or 0}건 (운영 서버 {stable.get('samples') or 0}건)", "warn" if short else "ok", ["deploy.trial"], f"판단하려면 각각 최소 {need}건")
        for label, new_count, old_count, total, hint in _holdout_rows(result):
            add(label, f"새 모델 {new_count}장 · 운영 모델 {old_count}장 ({total})", "ok", ["deploy.trial"], hint)
        if test.get("defect_rate") is not None and stable.get("defect_rate") is not None:
            change = test["defect_rate"] - stable["defect_rate"]
            add("불량 판정 비율 차이", f"{change * 100:+.1f}%p (시험 {test['defect_rate'] * 100:.1f}% · 운영 {stable['defect_rate'] * 100:.1f}%)", "ok",
                ["deploy.trial"], "라인 검사에는 정답이 없어 참고만 하고 판단에 쓰지 않음")
        if forced:
            notes.append("검증셋에서 운영 모델보다 나빴던 후보를 관리자가 강제로 시험한 것이다. 기준을 통과한 모델이 아니다.")
        if not waiting:
            notes += [f"아직 기준에 못 미친 점: {r}" for r in reasons[:3]] or ([] if forced else ["지금까지는 모든 비교 기준 안에 있다."])
    notes.append("운영 반영은 사람이 재학습 탭의 모델 배포 화면에서 결정한다. 대신 결정하지 않는다.")
    return facts, notes, title


STEP_STATE = {"succeeded": "done", "failed": "hit", "running": "now"}
LEVEL_OF_RUN = {"succeeded": "ok", "failed": "warn"}


def _added(run: dict) -> int:
    """학습에 더한 작업자 확정 이미지 수."""
    detail = next((s.get("detail") for s in run["steps"] if s["key"] == "data"), None)
    return sum(int(n) for line in (detail.get("anomaly") or [] if isinstance(detail, dict) else []) for n in ADDED.findall(line))


def _run_at(run: dict) -> datetime | None:
    return run["started_at"] if run["status"] in ("queued", "running") else run["finished_at"] or run["created_at"]


def training_map(runs: list[dict], schedules: list[dict], now: datetime, rollouts: list[dict] = (), read=lambda *_: None, check=lambda *_: []) -> dict:
    """한 장 그림의 재학습 칸: 마지막(진행 중이면 그) 학습의 단계 + 일별 · 주별 · 직접 실행의 마지막 상태. runs 는 최근 것부터."""
    run = next((r for r in runs if r["status"] in ("queued", "running")), None) or (runs[0] if runs else None)
    kinds = [("일별", lambda r: r["trigger"] != "manual" and r["kind"] == "daily"), ("주별", lambda r: r["trigger"] != "manual" and r["kind"] == "weekly"), ("직접 실행", lambda r: r["trigger"] == "manual")]
    rows = []
    for name, match in kinds:
        last = next((r for r in runs if match(r)), None)
        rows.append({"name": name, "level": LEVEL_OF_RUN.get(last["status"], "none") if last else "none",
                     "last": f"{_when(_run_at(last))} {RUN_LABEL[last['status']]}" if last else "기록 없음"})
    upcoming = next_schedule(schedules, now)
    out = {"title": "재학습 기록 없음", "when": "", "level": "none", "steps": [], "runs": rows,
           "next": f"{_when(upcoming[0])} ({upcoming[1]})" if upcoming else "꺼짐"}
    if not run:
        return out
    steps = {s["key"]: s for s in run["steps"]}
    status = lambda key: (steps.get(key) or {}).get("status")   # noqa: E731
    weekly = run["kind"] == "weekly"
    parts = [status(k) for k in ("anomaly", *(("classifier",) if weekly else ()))]
    train = next((s for s in ("failed", "running") if s in parts), "succeeded" if all(p == "succeeded" for p in parts) else None)
    added = _added(run)
    out["steps"] = [("train.data", "데이터", STEP_STATE.get(status("data"), "wait"), f"{added}장 추가" if added else ""),
                    ("train.train", "학습", STEP_STATE.get(train, "wait"), "")]
    if weekly:
        gate = _gate(run)
        made, missed = [g for g in gate if g[1] is not None], any(v is None for _, v in gate)
        short = lambda text: text.replace("이상 탐지", "탐지").replace("결함 분류", "분류").replace("기준 미달", "미달") if made and missed else text   # noqa: E731
        out["steps"] += [("train.quality", "품질 검사", "hit" if missed else "done" if made else STEP_STATE.get(status("register"), "wait"), short(_gate_text(gate))),
                         ("train.cand", "새 후보", "done" if made else "wait", " · ".join(short(f"{name} v{v}") if missed else f"v{v}" for name, v in made)),
                         ("train.deploy", "운영 반영", *_after_gate(run, rollouts, read, check)[:2])]
    out["steps"] = [dict(zip(("anchor", "label", "state", "note"), s)) for s in out["steps"]]
    return out | {"title": f"{_run_name(run)} 학습 {RUN_LABEL[run['status']]}", "when": _when(_run_at(run)), "level": LEVEL_OF_RUN.get(run["status"], "ok")}


def trial_visual(rollouts: list[dict], live: tuple[dict, list[str]] | None, now: datetime) -> dict | None:
    """새 모델 시험의 비교 값 (자세한 설명 창 · 그림의 시험 칸). 시험 중이 아니면 None."""
    last = rollouts[0] if rollouts else None
    if not last or last["status"] != "canary" or not live:
        return None
    result = live[0]
    model = (result.get("models") or {}).get(result["compared_by"]) or {}
    test, stable, need = model.get("canary") or {}, model.get("stable") or {}, result["rules"]["min_samples"]
    samples = min(test.get("samples") or 0, stable.get("samples") or 0)
    waiting = (last.get("result") or {}).get("verdict") == "passed"
    rows = [{"label": label.removeprefix("검증셋에서 "), "test": new, "stable": old, "unit": "장"} for label, new, old, _, _ in _holdout_rows(result)]
    rows += [{"label": label, "test": test[key] * scale, "stable": stable[key] * scale, "unit": unit}
            for label, key, scale, unit in (("불량 판정 비율", "defect_rate", 100, "%"),)
            if test.get(key) is not None and stable.get(key) is not None]
    left = (last["decide_at"] - now).total_seconds() / 60 if last.get("decide_at") else 0
    return {"kind": "trial", "forced": bool((last.get("result") or {}).get("forced")), "state": "passed" if waiting else "short" if samples < need else "running",
            "samples": samples, "need": need, "left": round(max(0, left)), "rows": rows}


def estimate_tokens(text: str) -> int:
    """LLM 입력 길이를 넉넉하게 어림한다 (한글 · 숫자 1, 나머지 0.5). 정확한 값은 LLM 서버만 안다."""
    return int(sum(1 if "가" <= ch <= "힣" or ch.isdigit() else 0.5 for ch in text)) + 1


# '어디?' · '왜?' · '그럼 몇 개야?' 처럼 그것만으로는 무엇을 묻는지 알 수 없는 짧은 질문
FOLLOW_UP = re.compile(r"(?:그럼|그러면|그래서|근데|그게|그거|그건|이게|이거|이건)?\s*(?:어디|언제|왜|뭐|뭔|무엇|누구|어느|어떤|어떻게|얼마|몇|자세히|이유|원인|더(?=\s|$|\?))")
OWN_SUBJECT = re.compile(r"문제|에러|오류|장애|고장|이상")   # '뭐가 문제야?' 는 그 자체로 온전한 질문이다


def follows(question: str, found: dict) -> bool:
    """직전 질문에 이어 묻는 말인지. 대상 · 라인 · 키워드가 하나라도 있으면 새 질문으로 본다."""
    q = question.strip().lower()
    return (len(q) <= 15 and not (found["matched"] or found["targets"] or found["lines"])
            and FOLLOW_UP.match(q) is not None and not OWN_SUBJECT.search(q))


METRIC_ONLY = re.compile(r"메모리|cpu|저장|디스크|용량")


def view_of(question: str, found: dict) -> dict | None:
    """질문에 맞는 창 (분석 LLM 탭, 관리자). node 는 그림의 노드 파드창, 나머지는 '자세한 설명' 창이다. 맞는 창이 없으면 None."""
    q, topics, targets = question.lower(), found["topics"], found["targets"]
    if found["trial"]:
        return {"kind": "deploy"}
    if "node" in targets and not {"workload", "pod", "pvc"} & set(targets):
        return {"kind": "node", "node": targets["node"]} if re.search(PODS, q) or not METRIC_ONLY.search(q) else None
    if targets or not found["matched"]:
        return None
    if topics == ["resources"]:
        if re.search(r"저장|스토리지|디스크|disk|pvc?(?![a-z])|볼륨", q):
            return {"kind": "pvcs"}
        return {"kind": "pods"} if re.search(PODS, q) else None
    return None   # 라인 · 재학습은 그림에 값이 모두 있어 창 없이 말풍선으로 짚는다


def pod_facts(nodes: list[dict], name: str) -> list[tuple]:
    """한 노드의 파드마다 한 줄 [(이름, 값, 수준, 자리)]. nodes = diagnose.map_nodes()"""
    node = next((n for n in nodes if n["name"] == name), None)
    level = {"ok": "ok", "bad": "bad"}
    return [(p["app"], " · ".join([p["note"], f"재시작 {p['restarts']}회", *(f"{k} {v}" for k, v in (("CPU", p["cpu_text"]), ("메모리", p["memory_text"])) if v)]),
             level.get(p["state"], "warn"), [f"instance.{p['name']}", f"node.{name}"]) for p in (node or {}).get("pods", [])]


def pod_notes(nodes: list[dict]) -> list[str]:
    """노드마다 한 줄: 파드 수와 이름. 문제 있는 파드는 서버 자원 근거의 '문제 파드' 가 따로 말한다."""
    out = []
    for n in nodes:
        apps = [p["app"] for p in n["pods"]]
        names = ", ".join(f"{a} {apps.count(a)}개" if apps.count(a) > 1 else a for a in dict.fromkeys(apps))
        bad = sum(p["state"] == "bad" for p in n["pods"])
        out.append(f"{n['name'].split('.')[0]}: 파드 {len(apps)}개{f' (문제 {bad}개)' if bad else ''} {names}".strip() if n["pods_known"] else f"{n['name'].split('.')[0]}: 파드 목록을 읽지 못함")
    return out


def pvc_facts(pvcs: list[dict], limit: int) -> tuple[list[tuple], list[str]]:
    """저장소마다 한 줄 ([(이름, 값, 수준, 자리)], [참고]). pvcs = diagnose.map_pvcs(), limit = 확인 기준(%)"""
    facts, silent = [], []
    for v in sorted(pvcs, key=lambda v: -(v["ratio"] or 0)):
        anchors = [f"pvc.{v['name']}", "area.store"]
        if not v["bound"]:
            facts.append((f"{v['label']} 저장소", f"연결 안 됨 ({v['phase']})", "bad", anchors))
        elif v["ratio"] is None:
            silent.append(v["label"])
        else:
            facts.append((f"{v['label']} 저장소", f"{v['ratio']}% 사용 ({v['used']})" + (f" · {v['what']}" if v["what"] else ""), "bad" if v["ratio"] >= 90 else "warn" if v["ratio"] >= limit else "ok", anchors))
    return facts, [f"사용량을 알려 주지 않는 저장소 {len(silent)}개 (연결은 정상): {', '.join(silent)}"] if silent else []


def deploy_view(runs: list[dict], rollouts: list[dict], read, check) -> dict:
    """새 모델 배포 창 (시험 중이 아닐 때). read · check = retrain_canary.read_holdout · check_holdout. 학습할 때 남긴 점수만 쓴다."""
    last = rollouts[0] if rollouts else None
    now = {k: last[f"{k}_{'from' if last['status'] in ('canary', 'aborted') else 'to'}"] if last else None for k in ("detector", "classifier")}
    # jobs 에는 모델별 기록 말고 batch_id(글자)도 들어 있다
    run = next((r for r in runs if r["kind"] == "weekly" and any((r.get("jobs") or {}).get(job, {}).get("registration_status") == "registered" for job in ("anomaly", "classifier"))), None)
    models, rows, worse = [], [], False
    for key, job, name in (("detector", "anomaly", "이상 탐지"), ("classifier", "classifier", "결함 분류")):
        info = ((run or {}).get("jobs") or {}).get(job) or {}
        new = int(info["registered_model_version"]) if info.get("registration_status") == "registered" and info.get("registered_model_version") else None
        if new is not None and now[key] is not None and new <= now[key]:
            new = None   # 이미 운영에 반영했거나 그보다 오래된 후보
        holdout = read(key, info.get("metrics") or {}) if new is not None else None
        current = now[key] if now[key] is not None else (holdout or {}).get("champion_version")   # 배포 기록이 없으면 비교했던 운영 모델
        models.append({"name": name, "now": f"v{current}" if current is not None else "배포 기록 없음", "next": f"v{new}" if new is not None else "없음"})
        for label, test, stable, _, _ in _holdout_rows({"holdout": {key: holdout}}) if holdout else []:
            rows.append({"label": label.removeprefix("검증셋에서 "), "stable": f"{stable}장", "test": f"{test}장", "ok": test <= stable or not check(name, key, _only(holdout, label))})
        worse = worse or bool(holdout and check(name, key, holdout))
    fresh = any(m["next"] != "없음" for m in models)
    done = {"promoted": "운영에 반영함", "aborted": "반영하지 않음", "rolled_back": "이전 모델로 되돌림"}.get(last["status"]) if last else None
    title = "새 후보가 운영 모델보다 나쁨" if worse else "새 후보 있음 · 시험 중 아님" if fresh else "새 후보 없음"
    return {"kind": "deploy", "tone": "warn" if worse else "none", "title": title, "sub": " · ".join(filter(None, [done and f"마지막 배포: {done} {_when(last['finished_at'] or last['started_at'])}", "운영 반영은 사람이 결정"])),
            "models": models, "rows": rows}


def _only(holdout: dict, label: str) -> dict:
    """한 항목만 남긴 비교 값: 이상 탐지의 두 항목(놓친 불량 · 잘못 본 정상)을 따로 판단하기 위해 나머지는 운영 값과 같게 둔다."""
    other = "false_alarms" if "놓친" in label else "missed" if "정상" in label else None
    return holdout | {"canary": holdout["canary"] | {other: holdout["stable"][other]}} if other else holdout


def focus(question: str, *, admin: bool, topic: str | None = None, inventory: dict | None = None) -> dict:
    """{"topics": [...], "line": 코드 | None, "lines": [질문 속 라인], "matched": [질문에서 맞은 말], "targets": {종류: 이름}, "trial": 새 모델 반영을 물었는지}
    inventory: k8s_inventory.collect_inventory() 결과 (관리자 질문만). 실제 이름과 맞춰 대상을 고른다."""
    if topic:   # 화면 버튼: 주제가 이미 정해졌다
        return {"topics": [topic], "line": None, "lines": [], "matched": [], "targets": {}, "trial": False}
    q = question.lower()
    line, lines = line_of(q), lines_of(q)
    targets, words = targets_of(question, inventory) if admin and inventory else ({}, [])
    for word in words:   # '모델 서버' 의 '서버' 처럼 이름에 든 말은 키워드로 다시 세지 않는다
        q = q.replace(word, " ")
    topics, matched = ["lines"] if line else [], []
    for subject, pattern in RULES:
        m = re.search(pattern, q)
        if not m or (subject != "lines" and not admin):
            continue
        matched.append(m.group(0))
        if subject not in topics:
            topics.append(subject)
    if targets and "resources" not in topics:   # 키워드 없이 이름만 물어도 그 대상의 상태를 모은다
        topics.append("resources")
    matched += [w for w in words if w not in matched]
    if not topics:
        topics = list(ALL_TOPICS) if admin else ["lines"]
    return {"topics": topics, "line": line, "lines": lines, "matched": matched, "targets": targets, "trial": admin and re.search(TRIAL, q) is not None}
