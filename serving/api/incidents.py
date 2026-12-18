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
TX29 정책 복구(recovery.py)는 같은 타임라인에 kind='recovery' 로, TX31 DMAIC 개선 기록은 kind='note' 로 남는다 (027).
TX31 운영 품질(quality)은 이 테이블 + 기존 Prometheus 지표로만 계산한다 (새 수집기 · 테이블 없음). LLM 분석(TX28)은 다른 담당.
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
SYNC_SECONDS = int(os.getenv("INCIDENT_SYNC_SECONDS", "30"))   # 0 = 백그라운드 동기화 끔 (조회할 때만 동기화)
REOPEN_SECONDS = 600
EVENT_WINDOW_SECONDS = 600
STORAGE_LIMIT = float(os.getenv("ALERT_STORAGE_LIMIT", "0.9"))
LOCK_KEY = 27027   # 여러 API Pod 가 동시에 동기화하지 않게 (pg advisory lock)
CRITICAL_REASONS = {"NodeNotReady", "OOMKilling", "Evicted", "FailedScheduling", "FailedMount", "FailedAttachVolume"}
STAGE_LABEL = {s["id"]: s["label"] for s in observability.PIPELINE_STAGES}
STATUS_LABEL = {"failed": "장애", "delayed": "지연", "unavailable": "미수집", "disconnected": "미연결", "normal": "정상"}
SUSPECT = {   # 경보 → 흔한 원인 (규칙 기반 추정. 사실 확인은 facts · 로그로)
    "ConsumerAbsent": "Consumer 프로세스가 모두 멈춤",
    "ConsumerWaitingModel": "모델 서버 응답 지연 또는 중단",
    "OutboxBacklog": "Publisher 중단 또는 RabbitMQ 연결 문제",
    "QueueBacklog": "Consumer 처리량 부족 또는 Consumer 중단",
    "PredictErrorRateHigh": "모델 로딩 실패 또는 추론 오류",
    "PipelineFailureRateHigh": "입력 이미지 문제 또는 모델 오류",
    "PipelineWaitTooLong": "처리 단계 중 하나가 멈춤 (병목 단계 확인 필요)",
    "PipelineSnapshotDown": "Publisher 의 DB 연결 문제",
    "ScrapeTargetDown": "프로세스 중지 · 재시작 중이거나 수집 경로(네트워크) 문제",
}
_state = {"last_sync": 0.0, "last_error": None, "thread": None}
_sync_lock = threading.Lock()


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
            fact = f"경보 {a['name']}: {a.get('summary') or ''}" + (f" (값 {a['value']})" if a.get("value") not in (None, "") else "")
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
                who = labels.get("job") or labels.get("instance") or "전체"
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
        for e in inventory.get("events") or []:
            seen = _ts(e.get("last_seen"))
            if e.get("type") != "Warning" or not seen or now - seen.timestamp() > EVENT_WINDOW_SECONDS:
                continue
            kind, _, name = e["object"].partition("/")
            pod = pods.get(name) if kind == "Pod" else None
            stage = resilience.STAGE_OF_APP.get((pod or {}).get("app"))
            target = ({"tab": "monitor", "view": "infra", "type": "pod", "id": name} if kind == "Pod"
                      else {"tab": "monitor", "view": "infra", "type": "node", "id": name} if kind == "Node"
                      else {"tab": "monitor", "view": "topology", "type": "topology", "id": name})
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
        try:   # TX29: 실행 뒤 VERIFY_AFTER 초 지난 복구의 회복 여부 판정 (027 미적용 · 실패해도 동기화는 계속)
            import recovery
            with db.connect_db() as conn:
                counts["recovery_verified"] = recovery.verify_pending(conn)
        except Exception as exc:
            log.warning("복구 확인 실패: %s", type(exc).__name__)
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
    from psycopg.rows import dict_row
    where = {"open": "status <> 'resolved'", "resolved": "status = 'resolved'"}.get(status, "true")
    with db.connect_db() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(f"SELECT {COLUMNS} FROM incidents WHERE {where} ORDER BY (status = 'resolved'), detected_at DESC LIMIT %s", (limit,))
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


DMAIC = ("define", "measure", "analyze", "improve", "control")


def add_note(incident_id, user_id, sections):
    """TX31 DMAIC 개선 기록 (정의 · 측정 · 분석 · 개선 ·관리). 타임라인 kind='note'. 반환: 기록 여부."""
    with db.connect_db() as conn, conn.cursor() as cur:
        cur.execute("SELECT 1 FROM incidents WHERE id = %s", (incident_id,))
        if cur.fetchone() is None:
            return False
        _event(cur, incident_id, "note", {"dmaic": {k: sections.get(k, "") for k in DMAIC}}, actor=user_id)
        return True


# ---------------------------------------------------------------- TX31 운영 품질 (SLI · SLO · Error Budget · RTO/RPO)
# 목표값(SLO)은 운영 목표다. 실측은 아래 계산값뿐이며 계산할 수 없으면 None(미측정)으로 둔다.
SLO = {
    "availability": float(os.getenv("SLO_AVAILABILITY", "0.995")),       # API 수집 대상 up 비율
    "success_rate": float(os.getenv("SLO_SUCCESS_RATE", "0.99")),        # Consumer 메시지 처리 성공 비율
    "e2e_p95_seconds": float(os.getenv("SLO_E2E_P95_SECONDS", "60")),    # 접수 → 결과 저장
    "mttd_seconds": float(os.getenv("SLO_MTTD_SECONDS", "180")),         # 발생 → 탐지
    "rto_seconds": float(os.getenv("SLO_RTO_SECONDS", "900")),           # 발생 → 해결 (최대)
    "rpo_seconds": float(os.getenv("SLO_RPO_SECONDS", "300")),           # DB 기준 데이터 손실 허용 (백업 · 복제)
}
API_JOB = os.getenv("SLI_API_JOB", "defectcatch-api")
SCRAPE_SECONDS = 15


def _stats(values):
    values = [v for v in values if v is not None]
    return {"count": len(values), "avg": round(sum(values) / len(values), 1) if values else None, "max": round(max(values), 1) if values else None}


def quality(days=7):
    from psycopg.rows import dict_row
    w = f"{int(days)}d"
    q = lambda promql: observability._safe(observability._scalar, promql)
    window_s = days * 86400
    covered = q(f'max(count_over_time(up{{job="{API_JOB}"}}[{w}]))')
    covered_s = covered * SCRAPE_SECONDS if covered is not None else None
    availability = q(f'avg(avg_over_time(up{{job="{API_JOB}"}}[{w}]))')
    done = q(f'sum(increase(zerodefect_consumer_messages_total{{result="completed"}}[{w}]))')
    bad = q(f'sum(increase(zerodefect_consumer_messages_total{{result=~"failed|error|lease_lost"}}[{w}]))')
    total = (done or 0) + (bad or 0) if done is not None or bad is not None else None
    success = (done or 0) / total if total else None
    e2e = q(f'quantile_over_time(0.95, max(zerodefect_pipeline_e2e_seconds{{quantile="0.95"}})[{w}:5m])')
    with db.connect_db() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT id, title, severity, status, stage, extract(epoch FROM detected_at - started_at) AS ttd, "
                    "extract(epoch FROM resolved_at - started_at) AS ttr FROM incidents "
                    "WHERE detected_at > now() - make_interval(days => %s) ORDER BY detected_at DESC", (int(days),))
        rows = cur.fetchall()
        cur.execute("SELECT e.incident_id, i.title, e.at, e.detail->'dmaic' AS dmaic FROM incident_events e JOIN incidents i ON i.id = e.incident_id "
                    "WHERE e.kind = 'note' AND e.at > now() - make_interval(days => %s) ORDER BY e.at DESC LIMIT 20", (int(days),))
        notes = _rows(cur)
        cur.execute("SELECT detail->>'phase' AS phase, detail->>'ok' AS ok, detail->>'recovered' AS recovered, count(*) AS n "
                    "FROM incident_events WHERE kind = 'recovery' AND at > now() - make_interval(days => %s) GROUP BY 1, 2, 3", (int(days),))
        runs = cur.fetchall()
    ttd = _stats([float(r["ttd"]) for r in rows])
    ttr = _stats([float(r["ttr"]) for r in rows if r["ttr"] is not None])

    def sli(key, value, good, budget=None):
        met = None if value is None else (value >= SLO[key] if good == "high" else value <= SLO[key])
        return {"target": SLO[key], "actual": value, "met": met, **({"error_budget": budget} if budget else {})}

    avail_budget = None
    if availability is not None and covered_s:
        allowed = (1 - SLO["availability"]) * covered_s
        used = (1 - availability) * covered_s
        avail_budget = {"allowed_seconds": round(allowed), "used_seconds": round(used),
                        "remaining_ratio": round(1 - used / allowed, 3) if allowed else None}
    success_budget = None
    if total:
        allowed = (1 - SLO["success_rate"]) * total
        success_budget = {"allowed_failures": round(allowed, 1), "failures": round(bad or 0),
                          "remaining_ratio": round(1 - (bad or 0) / allowed, 3) if allowed else None}
    return {
        "window_days": days, "prometheus_coverage_ratio": round(covered_s / window_s, 3) if covered_s else None,
        "sli": {
            "availability": sli("availability", availability, "high", avail_budget),
            "success_rate": sli("success_rate", success, "high", success_budget),
            "e2e_p95_seconds": sli("e2e_p95_seconds", e2e, "low"),
            "mttd_seconds": sli("mttd_seconds", ttd["avg"], "low"),
            "rto_seconds": sli("rto_seconds", ttr["max"], "low"),
            "rpo_seconds": {"target": SLO["rpo_seconds"], "actual": None, "met": None,
                            "note": "미측정: DB 백업 · 복원(PITR) 시험 기록 없음. 접수 작업은 DB 가 원본이라 브로커 유실은 RPO 에 포함하지 않음"},
        },
        "definitions": {
            "availability": f"up{{job=\"{API_JOB}\"}} 평균 (수집된 구간 기준)",
            "success_rate": "Consumer 처리 성공 / (성공 + 실패 + 오류 + 임대 상실). 재시도도 실패로 세는 보수적 값",
            "e2e_p95_seconds": "5분 창 E2E p95 의 기간 내 95 백분위",
            "mttd_seconds": "장애 기록의 발생 → 탐지 평균",
            "rto_seconds": "해결된 장애의 발생 → 해결 최대 (실측 RTO)",
        },
        "incidents": {"total": len(rows), "open": sum(r["status"] != "resolved" for r in rows),
                      "critical": sum(r["severity"] == "critical" for r in rows), "detect": ttd, "recover": ttr},
        "recovery_runs": [{k: r[k] for k in ("phase", "ok", "recovered", "n")} for r in runs],
        "dmaic": notes,
    }
