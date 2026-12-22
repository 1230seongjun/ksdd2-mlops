"""[LLM 도우미] 질문 → 볼 곳 (패널 키 · 선택 상태 · 근거 주제). LLM 을 부르기 전에 규칙으로 정한다 (빠르고 늘 같은 결과).

- 패널 키는 docs/monitoring-panel-contract.md 의 목록과 같다. 화면에 그 키가 등록되지 않았으면 화면은 아무것도 띄우지 않는다.
- 주제(topics)는 routes/llm.py 가 모을 근거다. 질문과 관계있는 것만 모아 LLM 입력을 줄인다. 맞는 규칙이 없으면 지금처럼 전부.
- 작업자는 생산라인 주제만 (파이프라인 · 장애 · 서버 자원은 관리자만, routes/llm.py 와 같은 기준).
- 표준 라이브러리만 쓴다 (serving/tests 에서 바로 시험).
"""
import logging
import re
from functools import lru_cache

log = logging.getLogger("llm.focus")

PODS = r"파드|pod|재시작|crash"
# (패널 키, 근거 주제, 질문 키워드). 위에서부터 맞는 것을 모두 고른다
RULES = (
    ("quality-trend", "lines", r"불량"),
    ("review-queue", "lines", r"판정|재검토|미분류|검토\s*대기"),
    ("pipeline", "risk", r"큐|queue|대기열|처리\s*대기|지연|느려|느림|처리량|병목|적체"),
    ("node-resources", "resources", r"메모리|cpu|노드|node|자원|리소스|worker|워커|gpu"),
    ("storage", "resources", r"저장|디스크|disk|용량|스토리지|pvc?\b|볼륨"),
    ("pods", "resources", PODS),
    ("incidents", "risk", r"장애|고장|복구|incident"),
)
# 화면 버튼(주제 질문)이 볼 곳
TOPIC_PANELS = {"risk": ("pipeline", "incidents"), "lines": ("line-status",), "resources": ("node-resources", "storage")}
ALL_TOPICS = ("risk", "lines", "resources")

LINE = re.compile(r"(?:line|라인)\s*-?\s*0*(\d{1,3})(?!\d)|(?<!\d)0*(\d{1,3})\s*(?:번|호)\s*라인|\bl-0*(\d{1,3})\b")


def line_of(q: str) -> str | None:
    """'line-01' · '라인 1' · '1번 라인' · 'L-1' → 'line-1' (DB 의 라인 코드 형식)."""
    m = LINE.search(q.lower())
    if not m:
        return None
    return f"line-{int(next(g for g in m.groups() if g))}"


# ---------------------------------------------------------------- 질문 속 대상 찾기 (노드 · 워크로드 · 파드 · PVC)
# 이름 규칙을 코드에 두지 않는다. 쿠버네티스에서 읽은 실제 이름과 사람이 적은 별칭(annotation)으로만 찾는다.

TARGET_PANELS = {"node": "node-resources", "workload": "pods", "pod": "pods", "pvc": "storage"}
GENERIC_WORDS = {"line", "node", "pod", "worker"}   # 현장에서 다른 뜻으로 쓰는 말. 같은 이름의 워크로드는 '파드'를 함께 물을 때만 고른다


def _pattern(word: str) -> re.Pattern:
    """이름 하나가 통째로 나올 때만 맞는다: 'llm' 은 'llm-api' 에 맞지 않고, 'llm이' 처럼 조사가 붙은 것은 맞는다."""
    body = r"\s*".join(map(re.escape, word.lower().split()))
    return re.compile(rf"(?<![a-z0-9가-힣])(?<![a-z0-9][-.]){body}(?![a-z0-9]|[-.][a-z0-9])")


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
    for name, aliases in workloads:
        for word in (name, *aliases):
            add("workload", word, name)
    for name in pvcs:
        add("pvc", name, name)
    for (kind, word), names in words.items():
        if len(names) > 1:
            log.warning("같은 이름 · 별칭이 여러 대상에 있어 고르지 않음: %s '%s' → %s", kind, word, ", ".join(sorted(names)))
    return tuple((_pattern(word), kind, name) for (kind, word), names in words.items() for name in sorted(names))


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
    for kind in TARGET_PANELS:
        names = {name for _, k, name in hits if k == kind}
        if len(names) == 1:
            found[kind] = names.pop()
            matched += [q[slice(*span)] for span, k, _ in hits if k == kind][:1]
    if "pod" in found and "workload" not in found:   # 파드가 속한 워크로드 (역할 설명을 찾는 데 쓴다)
        app = by_name[found["pod"]].get("app")
        if any(w["name"] == app for w in workloads):
            found["workload"] = app
    return found, matched


def focus(question: str, *, admin: bool, topic: str | None = None, inventory: dict | None = None) -> dict:
    """{"panels": [{"key", "selection"}], "topics": [...], "line": 코드 | None, "matched": [질문에서 맞은 말], "targets": {종류: 이름}}
    inventory: monitoring.inventory() 결과 (관리자 질문만). 실제 이름과 맞춰 대상을 고른다."""
    if topic:   # 화면 버튼: 주제가 이미 정해졌다
        return {"panels": [{"key": k, "selection": {}} for k in TOPIC_PANELS[topic]], "topics": [topic], "line": None, "matched": [], "targets": {}}
    q = question.lower()
    line = line_of(q)
    panels, topics, matched = [], [], []
    if line:
        panels.append({"key": "line-status", "selection": {"line": line}})
        topics.append("lines")
    for key, subject, pattern in RULES:
        m = re.search(pattern, q)
        if not m or (subject != "lines" and not admin):
            continue
        selection = {"line": line} if line and subject == "lines" else {}
        panels.append({"key": key, "selection": selection})
        matched.append(m.group(0))
        if subject not in topics:
            topics.append(subject)
    targets, words = targets_of(question, inventory) if admin and inventory else ({}, [])
    for kind, name in targets.items():
        key = TARGET_PANELS[kind]
        panel = next((p for p in panels if p["key"] == key), None)
        if panel is None:   # 키워드 없이 이름만 물어도 그 대상이 있는 패널을 고른다
            panels.append(panel := {"key": key, "selection": {}})
        panel["selection"][kind] = name
        if "resources" not in topics:
            topics.append("resources")
    matched += [w for w in words if w not in matched]
    if not topics:
        topics = list(ALL_TOPICS) if admin else ["lines"]
    return {"panels": panels, "topics": topics, "line": line, "matched": matched, "targets": targets}
