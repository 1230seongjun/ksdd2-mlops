"""TX27 Incident Manager: 경보 · K8s 이벤트 · 저장 공간을 장애 기록 하나로 묶고, 발생 · 탐지 · 해결 시각과 근거를 남긴다.

출처 (모두 기존 수집을 재사용, 새 수집기 없음)
- Prometheus 발생 중 경보 + 파이프라인 단계 판정: observability.overview() (5초 캐시)
- K8s Node 상태 · Warning 이벤트: 모니터링 API 의 인벤토리 캐시 (10초)
- 저장 공간: k8s_inventory.filesystems()
- 변화(대상 up/down · Pod 교체): resilience.tracker
중복 제거: fingerprint 하나에 열린 장애는 하나 (DB 부분 유일 인덱스). 파이프라인 단계에 걸리는 경보는 단계 단위로 묶는다
(Consumer 중단 시 ScrapeTargetDown · ConsumerAbsent 가 함께 떠도 장애 1건). 해결 후 REOPEN_SECONDS 안에 다시 뜨면 다시 연다.
출처를 읽지 못한 동안에는 그 출처의 장애를 해결로 바꾸지 않는다 (모르는 것을 정상으로 두지 않음).
facts = 관측 사실, suspected = 규칙 기반 추정 원인(라벨 '추정'), unverified = 확인하지 못한 것.
LLM 분석(TX28) · 정책 복구는 팀원 연동 예정이다: 장애 id · status · stage · facts 구조를 그대로 입력으로 쓴다 (화면의 복구 흐름은 데모).
"""
import json
import logging
import os
import threading
import time
from datetime import datetime, timezone

import db
import k8s_inventory
import observability
import resilience

log = logging.getLogger("incidents")
SYNC_SECONDS = int(os.getenv("INCIDENT_SYNC_SECONDS", "10"))   # 0 = 백그라운드 동기화 끔 (조회할 때만 동기화)
REOPEN_SECONDS = 600
EVENT_WINDOW_SECONDS = 600
EVENT_CLEAR_SECONDS = 30   # 경고 뒤 이만큼 지났고 대상이 지금 정상이면 해결로 본다
STORAGE_LIMIT = float(os.getenv("ALERT_STORAGE_LIMIT", "0.9"))
LOCK_KEY = 27027   # 여러 API Pod 가 동시에 동기화하지 않게 (pg advisory lock)
CRITICAL_REASONS = {"NodeNotReady", "OOMKilling", "Evicted", "FailedScheduling", "FailedMount", "FailedAttachVolume"}
STAGE_LABEL = {s["id"]: s["label"] for s in observability.PIPELINE_STAGES}
STATUS_LABEL = {"failed": "장애", "delayed": "지연", "unavailable": "미수집", "disconnected": "미연결", "normal": "정상"}
SUSPECT = {   # 경보 → 흔한 원인 (규칙 기반 추정. 사실 확인은 facts · 로그로)
    "ConsumerAbsent": "Consumer 프로세스가 모두 멈춤",
    "ModelServerAbsent": "모델 서버 파드가 모두 멈춤",
    "PublisherAbsent": "Publisher 프로세스가 모두 멈춤",
    "ApiAbsent": "API 파드가 모두 멈췄거나 수집 경로 문제",
    "RabbitMQQuorumAtRisk": "RabbitMQ 파드 중지 또는 노드 문제",
    "ConsumerWaitingModel": "모델 서버 응답 지연 또는 중단",
    "OutboxBacklog": "Publisher 중단 또는 RabbitMQ 연결 문제",
    "QueueBacklog": "Consumer 처리량 부족 또는 Consumer 중단",
    "PredictErrorRateHigh": "모델 로딩 실패 또는 추론 오류",
    "PipelineFailureRateHigh": "입력 이미지 문제 또는 모델 오류",
    "PipelineWaitTooLong": "처리 단계 중 하나가 멈춤 (병목 단계 확인 필요)",
    "PipelineSnapshotDown": "Publisher 의 DB 연결 문제",
    "DBReplicaMissing": "DB 복제 파드 중지 또는 노드 문제",
    "DBInstanceDown": "DB 파드 중지 또는 재시작 중",
    "PodCrashLooping": "프로세스가 시작 직후 종료됨 (설정 · 메모리 부족 · 의존 서비스)",
    "HPAMaxedOut": "처리량이 최대 파드 수로도 부족함",
    "AlertmanagerDisconnected": "Alertmanager 중지 또는 네트워크 정책 문제",
    "ScrapeTargetDown": "프로세스 중지 · 재시작 중이거나 수집 경로(네트워크) 문제",
}
_state = {"last_sync": 0.0, "last_error": None, "thread": None}
_sync_lock = threading.Lock()


def _short(value) -> str:
    """Prometheus 값 문자열(1.8793897999999998e+00)을 읽을 수 있는 자릿수로. 숫자가 아니면 그대로."""
    try:
        return f"{float(value):.4g}"
    except (TypeError, ValueError):
        return str(value)


def _ts(value):
    if not value:
        return None
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(value, timezone.utc)
    return datetime.fromisoformat(str(value).replace("Z", "+00:00"))


def _merge(found, cand):
    """같은 fingerprint 후보를 하나로 (경보 여러 개 → 장애 1건)."""
    cur = found.get(cand["fingerprint"])
    if cur is None:
        found[cand["fingerprint"]] = cand
        return
    cur["rules"] = sorted(set(cur["rules"]) | set(cand["rules"]))
    if cand["severity"] == "critical":
        cur["severity"] = "critical"
    cur["started_at"] = min(x for x in (cur["started_at"], cand["started_at"]) if x)
    for key in ("facts", "suspected"):
        cur[key] += [x for x in cand[key] if x not in cur[key]]


# ---------------------------------------------------------------- 후보 만들기 (순수 함수: fixture 로 검증)
def candidates(overview, inventory, filesystems, now=None):
    """지금 상태에서 열려 있어야 할 장애 후보와, 이번에 읽은 출처 목록. 출처를 못 읽으면 sources 에서 빠진다."""
    now = now or time.time()
    found, sources = {}, set()
    prom = (overview or {}).get("prometheus") or {}
    k8s_ok = (inventory or {}).get("status") == "ok"
    unverified = [] if k8s_ok else [f"K8s 이벤트 · Pod 교체 · 노드 상태 ({(inventory or {}).get('reason') or 'K8s API 미연결'})"]
    if prom.get("source", {}).get("status") == "ok" and prom.get("alerts") is not None:
        sources.add("prometheus")
        stages = {s["id"]: s for s in (overview.get("pipeline") or {}).get("stages") or []}
        suspect_stage = next((s["id"] for s in stages.values() if s.get("suspect")), None)
        for a in prom["alerts"]:
            if a["state"] != "firing":
                continue
            stage = observability.stage_of_alert(a)
            labels = a.get("labels") or {}
            fact = f"경보 {a['name']}: {a.get('summary') or ''}" + (f" (값 {_short(a['value'])})" if a.get("value") not in (None, "") else "")
            suspected = [f"{SUSPECT[a['name']]} (추정)"] if a["name"] in SUSPECT else []
            if stage:
                st = stages.get(stage, {})
                facts = [fact] + [f"{STAGE_LABEL[stage]} 단계 {STATUS_LABEL.get(st.get('status'), st.get('status'))}: {r}" for r in st.get("reasons", [])]
                if suspect_stage == stage:
                    suspected.append(f"흐름상 첫 장애 단계 → 병목 의심 {STAGE_LABEL[stage]} (추정)")
                elif suspect_stage and st.get("impacted"):
                    suspected.append(f"앞 단계 {STAGE_LABEL[suspect_stage]} 문제의 영향일 수 있음 (추정)")
                cand = {"fingerprint": f"stage:{stage}", "title": f"{STAGE_LABEL[stage]} 단계 이상", "stage": stage,
                        "target": {"tab": "monitor", "view": "pipeline", "type": "stage", "id": stage},
                        "impact": {"stages": [s for s, x in stages.items() if x.get("impacted")] if suspect_stage == stage else []}}
            else:
                who = labels.get("pod") or labels.get("hpa") or labels.get("node") or labels.get("job") or labels.get("instance") or "전체"
                facts = [fact]
                cand = {"fingerprint": f"alert:{a['name']}:{who}", "title": f"{a['name']} ({who})", "stage": None,
                        "target": {"tab": "monitor", "view": "infra", "type": "storage"} if "disk" in a["name"].lower()
                        else {"tab": "monitor", "view": "logs", "type": "topology"}, "impact": {}}
            _merge(found, {**cand, "source": "prometheus", "rules": [a["name"]],
                           "severity": "critical" if a.get("severity") == "critical" else "warning",
                           "started_at": _ts(a.get("active_at")) or _ts(now), "facts": facts, "suspected": suspected,
                           "unverified": list(unverified)})
    if k8s_ok:
        sources.add("kubernetes")
        pods = {p["name"]: p for p in inventory.get("pods") or []}
        for n in inventory.get("nodes") or []:
            if not n["ready"]:
                _merge(found, {"fingerprint": f"k8s:Node/{n['name']}", "source": "kubernetes", "rules": ["NodeNotReady"], "severity": "critical",
                               "title": f"Node {n['name']} NotReady", "stage": None, "target": {"tab": "monitor", "view": "infra", "type": "node", "id": n["name"]},
                               "impact": {"pods": sorted(p for p, x in pods.items() if x.get("node") == n["name"])},
                               "started_at": _ts(now), "facts": [f"Node {n['name']} Ready=False"], "suspected": [], "unverified": []})
        errors = inventory.get("errors") or {}
        down = {n["name"] for n in inventory.get("nodes") or [] if not n["ready"]}
        short = {r["name"] for r in inventory.get("replicasets") or [] if r["ready"] < r["desired"]}
        for e in inventory.get("events") or []:
            seen = _ts(e.get("last_seen"))
            if e.get("type") != "Warning" or not seen or now - seen.timestamp() > EVENT_WINDOW_SECONDS:
                continue
            kind, _, name = e["object"].partition("/")
            pod = pods.get(name) if kind == "Pod" else None
            healthy = {"Pod": not {"pods", "nodes"} & set(errors) and (not pod or pod["phase"] == "Succeeded" or (pod["all_ready"] and pod["node"] not in down)),
                       "ReplicaSet": "replicasets" not in errors and name not in short,
                       "HorizontalPodAutoscaler": True}.get(kind, False)   # HPA 는 실패하는 동안 경고가 15초마다 다시 온다
            if healthy and now - seen.timestamp() > EVENT_CLEAR_SECONDS:
                continue
            stage = resilience.STAGE_OF_APP.get((pod or {}).get("app"))
            target = ({"tab": "monitor", "view": "infra", "type": "pod", "id": name} if kind == "Pod"
                      else {"tab": "monitor", "view": "infra", "type": "node", "id": name} if kind == "Node"
                      else {"tab": "monitor", "view": "infra", "type": "topology", "id": name})
            _merge(found, {"fingerprint": f"k8s:{e['object']}", "source": "kubernetes", "rules": [e["reason"]],
                           "severity": "critical" if e["reason"] in CRITICAL_REASONS else "warning",
                           "title": f"{e['object']} {e['reason']}", "stage": stage, "target": target,
                           "impact": {"stages": [stage] if stage else [], "node": (pod or {}).get("node")},
                           "started_at": seen, "facts": [f"K8s 이벤트 {e['reason']} ×{e.get('count', 1)}: {e.get('message')}"],
                           "suspected": [], "unverified": []})
    if filesystems is not None:
        sources.add("storage")
        for fs in filesystems:
            if fs.get("used_ratio") is not None and fs["used_ratio"] >= STORAGE_LIMIT:
                _merge(found, {"fingerprint": f"storage:{fs['mounts'][0]}", "source": "storage", "rules": ["StorageUsageHigh"],
                               "severity": "critical" if fs["used_ratio"] >= 0.95 else "warning", "title": f"저장 공간 {', '.join(fs['mounts'])}",
                               "stage": None, "target": {"tab": "monitor", "view": "infra", "type": "storage"}, "impact": {"mounts": fs["mounts"]},
                               "started_at": _ts(now), "facts": [f"사용률 {fs['used_ratio'] * 100:.1f}% (기준 {STORAGE_LIMIT * 100:.0f}%)"],
                               "suspected": ["검사 이미지 · 학습 산출물 누적 (추정)"], "unverified": []})
    return list(found.values()), sources


# ---------------------------------------------------------------- DB 반영
COLUMNS = "id, fingerprint, source, rules, severity, status, title, target, stage, impact, started_at, detected_at, " \
          "acknowledged_at, acknowledged_by, resolved_at, last_seen_at, occurrences, facts, suspected, unverified"


def _event(cur, incident_id, kind, detail=None, actor=None, at=None):
    cur.execute("INSERT INTO incident_events (incident_id, kind, actor, detail, at) VALUES (%s, %s, %s, %s, COALESCE(%s, now()))",
                (incident_id, kind, actor, json.dumps(detail or {}, ensure_ascii=False, default=str), at))


def _related_change(row, ch):
    return (row["stage"] and ch.get("stage") == row["stage"]) or (row["target"] or {}).get("id") == ch.get("object")


def _attach(cur, row, ch):
    """추적기 변화(대상 up/down · Pod 교체)를 실제 발생 시각으로 타임라인에 남긴다."""
    _event(cur, row["id"], "change", {k: ch.get(k) for k in ("kind", "object", "from", "to")}, at=_ts(ch["at"]))


def apply(conn, cands, sources, changes=(), since=0.0):
    """changes = 추적기의 최근 변화(1시간). 새 장애에는 발생 2분 전부터, 열린 장애에는 지난 동기화(since) 이후 것만 붙인다."""
    """후보를 DB 에 반영: 새로 열기 · 반복 · 승격 · 재개 · 해결. 반환: 바뀐 건수."""
    from psycopg.rows import dict_row
    counts = {"opened": 0, "reopened": 0, "repeated": 0, "escalated": 0, "resolved": 0}
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT pg_try_advisory_xact_lock(%s) AS ok", (LOCK_KEY,))
        if not cur.fetchone()["ok"]:
            return None   # 다른 API Pod 가 동기화 중
        live = {c["fingerprint"] for c in cands}
        for c in cands:
            j = lambda k: json.dumps(c[k], ensure_ascii=False, default=str)
            cur.execute(f"SELECT {COLUMNS} FROM incidents WHERE fingerprint = %s AND status <> 'resolved' FOR UPDATE", (c["fingerprint"],))
            row = cur.fetchone()
            if row is None:
                cur.execute(f"SELECT id, resolved_at FROM incidents WHERE fingerprint = %s AND status = 'resolved' "
                            f"AND resolved_at > now() - make_interval(secs => %s) ORDER BY resolved_at DESC LIMIT 1 FOR UPDATE",
                            (c["fingerprint"], REOPEN_SECONDS))
                again = cur.fetchone()
                if again:   # 깜빡임: 해결 직후 다시 발생 → 새 장애가 아니라 같은 장애를 다시 연다
                    cur.execute("UPDATE incidents SET status = 'open', resolved_at = NULL, last_seen_at = now(), occurrences = occurrences + 1, "
                                "rules = (SELECT array_agg(DISTINCT r) FROM unnest(rules || %s::text[]) r), facts = %s, suspected = %s, unverified = %s "
                                "WHERE id = %s", (c["rules"], j("facts"), j("suspected"), j("unverified"), again["id"]))
                    _event(cur, again["id"], "reopened", {"rules": c["rules"], "facts": c["facts"]})
                    row = {"id": again["id"], "stage": c["stage"], "target": c["target"]}
                    for ch in changes:   # 해결된 뒤 다시 뜨기까지의 변화 (예: 대상 down)
                        if ch["at"] > again["resolved_at"].timestamp() and _related_change(row, ch):
                            _attach(cur, row, ch)
                    counts["reopened"] += 1
                    continue
                cur.execute("INSERT INTO incidents (fingerprint, source, rules, severity, title, target, stage, impact, started_at, "
                            "facts, suspected, unverified) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id",
                            (c["fingerprint"], c["source"], c["rules"], c["severity"], c["title"], j("target"), c["stage"], j("impact"),
                             c["started_at"], j("facts"), j("suspected"), j("unverified")))
                new_id = cur.fetchone()["id"]
                _event(cur, new_id, "opened", {"rules": c["rules"], "severity": c["severity"], "facts": c["facts"]})
                row = {"id": new_id, "stage": c["stage"], "target": c["target"]}
                for ch in changes:
                    if ch["at"] >= c["started_at"].timestamp() - 120 and _related_change(row, ch):
                        _attach(cur, row, ch)
                counts["opened"] += 1
                continue
            new_rules = sorted(set(c["rules"]) - set(row["rules"]))
            escalate = c["severity"] == "critical" and row["severity"] != "critical"
            cur.execute("UPDATE incidents SET last_seen_at = now(), rules = %s, severity = %s, occurrences = occurrences + %s, "
                        "facts = %s, suspected = %s, unverified = %s, impact = %s, started_at = LEAST(started_at, %s) WHERE id = %s",
                        (sorted(set(row["rules"]) | set(c["rules"])), "critical" if escalate else row["severity"], 1 if new_rules else 0,
                         j("facts"), j("suspected"), j("unverified"), j("impact"), c["started_at"], row["id"]))
            if new_rules:
                _event(cur, row["id"], "repeated", {"rules": new_rules})
                counts["repeated"] += 1
            if escalate:
                _event(cur, row["id"], "escalated", {"severity": "critical"})
                counts["escalated"] += 1
        cur.execute(f"SELECT id, fingerprint, source, stage, target, facts FROM incidents WHERE status <> 'resolved'")
        for row in cur.fetchall():
            if row["source"] in sources and row["fingerprint"] not in live:
                cur.execute("UPDATE incidents SET status = 'resolved', resolved_at = now() WHERE id = %s", (row["id"],))
                _event(cur, row["id"], "resolved", {"reason": "조건 해소 (발생 중 경보 · 이벤트 없음)"})
                counts["resolved"] += 1
            for ch in changes:   # 지난 동기화 이후의 변화 중 이 장애와 같은 단계 · 대상인 것
                if ch["at"] > since and _related_change(row, ch):
                    _attach(cur, row, ch)
    return counts


def sync(inventory_fn):
    """한 번 동기화. inventory_fn = 모니터링 API 의 캐시된 인벤토리 (K8s 중복 조회 방지)."""
    with _sync_lock:
        since = _state["last_sync"] or time.time()
        overview = observability.overview()   # 새로 수집되면 OBSERVERS 로 추적기에 들어감
        inventory = inventory_fn()
        try:
            filesystems = k8s_inventory.filesystems()
        except Exception:
            filesystems = None
        cands, sources = candidates(overview, inventory, filesystems)
        with db.connect_db() as conn:
            counts = apply(conn, cands, sources, resilience.tracker.since(3600), since)
        _state.update(last_sync=time.time(), last_error=None)
        return {"candidates": len(cands), "sources": sorted(sources), "changes": counts}


def maybe_sync(inventory_fn):
    """백그라운드 동기화가 꺼졌거나 늦으면 조회 시 한 번 (최대 SYNC_SECONDS 또는 30초에 한 번)."""
    if time.time() - _state["last_sync"] >= (SYNC_SECONDS or 30):
        try:
            sync(inventory_fn)
        except Exception as exc:
            _state["last_error"] = type(exc).__name__
            log.warning("incident 동기화 실패: %s", type(exc).__name__)


def start_background(inventory_fn):
    if SYNC_SECONDS <= 0 or _state["thread"]:
        return

    def loop():
        failing = False
        while True:
            try:
                sync(inventory_fn)
                failing = False
            except Exception as exc:   # 마이그레이션 전(테이블 없음) · DB 중단: 한 번만 경고하고 계속 시도
                _state["last_error"] = type(exc).__name__
                if not failing:
                    log.warning("incident 동기화 실패 (계속 재시도): %s", type(exc).__name__)
                failing = True
            time.sleep(SYNC_SECONDS)

    _state["thread"] = threading.Thread(target=loop, name="incident-sync", daemon=True)
    _state["thread"].start()


# ---------------------------------------------------------------- 조회
def _rows(cur):
    rows = [{k: (v.isoformat() if isinstance(v, datetime) else v) for k, v in r.items()} for r in cur.fetchall()]
    for r in rows:
        if "stage" in r:
            r["stage_label"] = STAGE_LABEL.get(r["stage"])
    return rows


def list_incidents(status=None, limit=50):
    """시스템 장애만. 업무 경보(source = business)는 알림 관리 화면이 따로 읽는다 (alerts.py)."""
    from psycopg.rows import dict_row
    where = {"open": "status <> 'resolved'", "resolved": "status = 'resolved'"}.get(status, "true")
    with db.connect_db() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(f"SELECT {COLUMNS} FROM incidents WHERE source <> 'business' AND {where} ORDER BY (status = 'resolved'), detected_at DESC LIMIT %s", (limit,))
        return _rows(cur)


def get_incident(incident_id):
    from psycopg.rows import dict_row
    with db.connect_db() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(f"SELECT {COLUMNS} FROM incidents WHERE id = %s", (incident_id,))
        rows = _rows(cur)
        if not rows:
            return None
        cur.execute("SELECT at, kind, actor, detail FROM incident_events WHERE incident_id = %s ORDER BY at, id", (incident_id,))
        return {**rows[0], "events": _rows(cur)}


def acknowledge(incident_id, user_id):
    with db.connect_db() as conn, conn.cursor() as cur:
        cur.execute("UPDATE incidents SET status = 'acknowledged', acknowledged_at = now(), acknowledged_by = %s "
                    "WHERE id = %s AND status = 'open' RETURNING id", (user_id, incident_id))
        if cur.fetchone() is None:
            return False
        _event(cur, incident_id, "acknowledged", actor=user_id)
        return True


def related(incident, log_query):
    """상세의 관련 지표 · 로그: 발생 2분 전 ~ 해결 1분 뒤(최대 60분). 단계 장애면 그 단계 로그 서비스, Pod 면 이름으로 찾는다."""
    started = _ts(incident["started_at"]).timestamp()
    ended = _ts(incident["resolved_at"]).timestamp() if incident["resolved_at"] else time.time()
    start, end = started - 120, min(ended + 60, time.time())
    minutes = max(1, min(60, int((end - start) // 60) + 1))
    spec = observability.STAGE_BY_ID.get(incident["stage"])
    logs = {"status": "unavailable", "reason": "관련 로그 서비스 없음"}
    for service in (spec["logs"] if spec else [None]):
        text = None if spec else (incident["target"] or {}).get("id")
        if not spec and not text:
            break
        try:
            got = log_query.query(service, None, text, minutes, 60, end)
        except ValueError:
            continue
        if got.get("status") != "ok":
            logs = got
            break
        if service is None or service in got["services"]:
            logs = {**got, "service": service, "window": {"start": start, "end": end}}
            break
    return {"impact": resilience.impact(started, _ts(incident["resolved_at"]).timestamp() if incident["resolved_at"] else None),
            "stage_metrics": next((s["metrics"] for s in (observability.overview().get("pipeline") or {}).get("stages") or []
                                   if s["id"] == incident["stage"]), None),
            "logs": logs}

