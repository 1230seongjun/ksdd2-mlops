"""TX29 정책 기반 장애 복구: 장애 유형별 Runbook 을 관리자 승인으로 실행하고 결과를 장애 타임라인에 남긴다.

원칙
- 실행 가능한 조치는 ACTIONS 뿐이다. 임의 명령 · Shell · Node 재부팅 · DB/PVC 삭제는 없다.
  앱 자체 복구 함수(job_queue)를 재사용하고, K8s 는 허용 목록 Deployment 의 rollout restart(템플릿 annotation 갱신)만 한다.
  Pod 교체 · 재스케줄은 K8s 자가 복구(ReplicaSet)에 맡긴다.
- 실행 전 사전 조건(장애 상태 · 환경 · 대상 · 권한 · 조치별 조건 · 중복)을 모두 통과해야 실행된다.
- 중복 실행 방지: Runbook 별 쿨다운(전체 장애 공통) + 장애당 최대 횟수 + 장애별 advisory lock.
- 이력은 incident_events(kind='recovery', 027)에 phase started → finished → verified 로 남긴다 (새 테이블 없음).
- 복구 확인: 실행 VERIFY_AFTER 초 뒤 장애 동기화(incidents.sync)가 대기열 · 최장 대기 · 단계 상태를 실행 전과 비교한다.
- LLM(TX28)은 추천만 한다: plan/execute 의 recommended_by 로 근거를 남기고, 실행은 항상 이 경로와 관리자 승인을 거친다.
"""
import json
import time
import urllib.request
from datetime import datetime, timezone

import db
import job_queue
import observability

COOLDOWN_SECONDS = 300
MAX_ATTEMPTS = 3
VERIFY_AFTER = 120
LOCK_KEY = 27029
K8S_RESTARTABLE = ("inspection-consumer", "inspection-publisher", "model-server")   # API 자신 · DB · 브로커는 제외

RUNBOOKS = {
    "recover-expired": {
        "title": "임대 만료 작업 재예약",
        "when": {"stages": ["consumer", "model", "result"], "rules": ["PipelineWaitTooLong", "ConsumerWaitingModel"]},
        "action": "recover_expired", "env": "any",
        "steps": ["처리 중 멈춘 작업(RUNNING · 임대 시간 지남)을 다시 예약한다 (최대 100건, 시도 횟수 유지)",
                  "Consumer 가 살아 있어야 처리된다: 파이프라인의 Consumer 단계가 정상인지 먼저 본다"],
    },
    "requeue-lost": {
        "title": "큐에서 사라진 작업 재발행",
        "when": {"stages": ["queue", "publisher", "outbox"], "rules": ["PipelineWaitTooLong", "QueueBacklog"]},
        "action": "requeue_lost", "env": "any",
        "steps": ["큐가 비었는데 1분 넘게 QUEUED 인 작업을 Outbox 로 되돌려 Publisher 가 다시 보내게 한다",
                  "RabbitMQ 재시작으로 메시지를 잃은 경우에 쓴다 (DB 가 원본)"],
    },
    "restart-consumer": {
        "title": "Consumer 재시작 (rollout restart)",
        "when": {"stages": ["consumer"], "rules": ["ConsumerAbsent", "ConsumerWaitingModel"]},
        "action": "rollout_restart", "target": "inspection-consumer", "env": "kubernetes",
        "steps": ["Deployment 템플릿 annotation 을 바꿔 Pod 를 순차 교체한다 (maxUnavailable 설정을 따른다)",
                  "처리 중이던 작업은 임대 만료 후 재예약된다"],
    },
    "restart-publisher": {
        "title": "Publisher 재시작 (rollout restart)",
        "when": {"stages": ["publisher", "outbox"], "rules": ["OutboxBacklog", "PipelineSnapshotDown"]},
        "action": "rollout_restart", "target": "inspection-publisher", "env": "kubernetes",
        "steps": ["Publisher 는 복제본 1개 · Recreate 라 재시작 동안 발행이 멈춘다 (Outbox 에 남아 유실 없음)"],
    },
    "restart-model-server": {
        "title": "모델 서버 재시작 (rollout restart)",
        "when": {"stages": ["model"], "rules": ["PredictErrorRateHigh", "ConsumerWaitingModel"]},
        "action": "rollout_restart", "target": "model-server", "env": "kubernetes",
        "steps": ["모델 로딩 실패 · 응답 없음일 때. 운영 모델(@champion)을 다시 불러온다"],
    },
    "node-not-ready": {
        "title": "Node 장애 대응 (안내)",
        "when": {"sources": ["kubernetes"], "fingerprint": "k8s:Node/"},
        "action": None, "env": "kubernetes",
        "steps": ["자동 조치 없음: Node 재부팅 · drain 은 운영자가 직접 판단한다",
                  "kubectl get node · describe node 로 조건(Ready · Pressure) 확인",
                  "Pod 는 tolerationSeconds(기본 300초) 뒤 다른 노드로 재스케줄된다 (K8s 자가 복구)",
                  "단일 복제본(Publisher · RabbitMQ · MLflow)은 그동안 중단: 인프라 > 가용성의 SPOF 표 참고"],
    },
    "storage-full": {
        "title": "저장 공간 부족 대응 (안내)",
        "when": {"sources": ["storage"]},
        "action": None, "env": "any",
        "steps": ["자동 삭제 없음 (데이터 · PVC 삭제 금지)",
                  "인프라 > 저장 공간에서 마운트별 사용률 확인, Retention CronJob 실행 여부 확인",
                  "PVC 확장 또는 보존 기간 조정은 담당자 승인 후 진행"],
    },
}


def _now():
    return datetime.now(timezone.utc)


def candidates(incident):
    """장애 단계 · 규칙 · 출처로 해당 Runbook 을 고른다 (규칙 기반)."""
    out = []
    for rid, rb in RUNBOOKS.items():
        w = rb["when"]
        hit = (incident.get("stage") in w.get("stages", ()) or set(incident.get("rules") or ()) & set(w.get("rules", ()))
               or incident.get("source") in w.get("sources", ()))
        if hit and incident["fingerprint"].startswith(w.get("fingerprint", "")):
            out.append(rid)
    return out


def snapshot():
    """복구 전후 비교 값: 파이프라인 KPI + DB 작업 상태 (읽기만)."""
    ov = observability.overview()
    pipe = ov.get("pipeline") or {}
    k = pipe.get("kpis") or {}
    stages = {s["id"]: s["status"] for s in pipe.get("stages") or []}
    jobs = None
    try:
        with db.connect_db() as conn:
            jobs = dict(conn.execute(
                "SELECT status, count(*) FROM inspection_jobs WHERE status NOT IN ('COMPLETED', 'FAILED') GROUP BY status").fetchall())
            jobs["running_expired"] = conn.execute(
                "SELECT count(*) FROM inspection_jobs WHERE status = 'RUNNING' AND lease_until <= now()").fetchone()[0]
            jobs["queued_stuck"] = conn.execute(
                "SELECT count(*) FROM inspection_jobs WHERE status = 'QUEUED' AND updated_at < now() - %s::interval",
                (job_queue.LOST_AFTER,)).fetchone()[0]
    except Exception as exc:
        jobs = {"error": type(exc).__name__}
    return {"at": _now().isoformat(), "environment": ov.get("environment"), "stages": stages, "jobs": jobs,
            **{key: k.get(key) for key in ("queue_ready", "queue_unacked", "oldest_wait_seconds", "throughput_per_min", "failure_rate")}}


def _history(cur, incident_id, runbook):
    cur.execute("SELECT count(*) FROM incident_events WHERE incident_id = %s AND kind = 'recovery' AND detail->>'phase' = 'started'",
                (incident_id,))
    attempts = cur.fetchone()[0]
    cur.execute("SELECT max(at) FROM incident_events WHERE kind = 'recovery' AND detail->>'phase' = 'started' AND detail->>'runbook' = %s",
                (runbook,))
    last = cur.fetchone()[0]
    return attempts, last


def precheck(incident, runbook_id, snap=None):
    """실행 가능 여부. 모든 항목 ok 여야 execute 가 실행한다. 반환: (checks, snap)"""
    rb = RUNBOOKS.get(runbook_id)
    checks = []

    def add(name, ok, detail):
        checks.append({"name": name, "ok": bool(ok), "detail": detail})

    if rb is None:
        add("Runbook", False, "알 수 없는 Runbook")
        return checks, snap
    add("장애 상태", incident["status"] != "resolved", f"현재 {incident['status']}")
    add("장애 유형 일치", runbook_id in candidates(incident), "단계 · 경보 · 출처 기준 해당 여부")
    add("자동 조치", rb["action"] is not None, "안내 전용 Runbook (실행 없음)" if rb["action"] is None else rb["action"])
    k8s = observability._k8s_context()
    if rb["env"] == "kubernetes":
        add("실행 환경", k8s is not None, "K8s API 연결 (in-cluster ServiceAccount)" if k8s else "K8s 미연결 (DEV Podman): 실행 불가")
    if rb.get("target"):
        add("대상 허용 목록", rb["target"] in K8S_RESTARTABLE, f"{rb['target']} (허용: {', '.join(K8S_RESTARTABLE)})")
        if k8s:
            add("대상 namespace", True, f"{k8s['namespace']} (API Pod 와 같은 namespace 만)")
    snap = snap or snapshot()
    jobs = snap.get("jobs") or {}
    if rb["action"] == "recover_expired":
        add("사전 조건", (jobs.get("running_expired") or 0) > 0, f"임대 만료 RUNNING {jobs.get('running_expired', '확인 불가')}건")
        add("Consumer 동작", snap["stages"].get("consumer") == "normal", f"Consumer 단계 {snap['stages'].get('consumer', '미수집')}")
    if rb["action"] == "requeue_lost":
        add("사전 조건", (jobs.get("queued_stuck") or 0) > 0, f"1분 넘게 QUEUED {jobs.get('queued_stuck', '확인 불가')}건")
        add("큐 비어 있음", snap.get("queue_ready") == 0, f"RabbitMQ ready {snap.get('queue_ready', '수집 불가')} (0 이어야 유실로 판단)")
    try:
        with db.connect_db() as conn, conn.cursor() as cur:
            attempts, last = _history(cur, incident["id"], runbook_id)
    except Exception as exc:
        add("실행 이력 확인", False, type(exc).__name__)
        return checks, snap
    add("장애당 실행 횟수", attempts < MAX_ATTEMPTS, f"{attempts}/{MAX_ATTEMPTS}회")
    wait = COOLDOWN_SECONDS - ((_now() - last).total_seconds() if last else COOLDOWN_SECONDS)
    add("중복 실행 방지", wait <= 0, "쿨다운 없음" if wait <= 0 else f"같은 Runbook 최근 실행, {int(wait)}초 뒤 가능")
    return checks, snap


def plan(incident):
    """상세 화면용: 해당 Runbook 과 사전 조건 결과. 스냅샷은 한 번만 만든다."""
    ids = candidates(incident)
    if not ids:
        return {"runbooks": [], "note": "이 장애 유형에 정의된 Runbook 없음 (수동 진단)"}
    snap = snapshot()
    out = []
    for rid in ids:
        checks, _ = precheck(incident, rid, snap)
        rb = RUNBOOKS[rid]
        out.append({"id": rid, "title": rb["title"], "steps": rb["steps"], "action": rb["action"], "env": rb["env"],
                    "target": rb.get("target"), "checks": checks, "ready": all(c["ok"] for c in checks)})
    return {"runbooks": out, "snapshot": snap, "cooldown_seconds": COOLDOWN_SECONDS, "max_attempts": MAX_ATTEMPTS}


def _rollout_restart(name):
    k8s = observability._k8s_context()
    body = json.dumps({"spec": {"template": {"metadata": {"annotations": {
        "kubectl.kubernetes.io/restartedAt": _now().isoformat(), "zerodefect/restarted-by": "tx29-runbook"}}}}}).encode()
    req = urllib.request.Request(f"{k8s['base']}/apis/apps/v1/namespaces/{k8s['namespace']}/deployments/{name}", data=body, method="PATCH",
                                 headers={**k8s["headers"], "Content-Type": "application/strategic-merge-patch+json"})
    with urllib.request.urlopen(req, timeout=5, context=k8s["ssl"]) as resp:
        return {"status": resp.status, "deployment": name}


def _run(rb):
    if rb["action"] == "recover_expired":
        return {"rescheduled": job_queue.recover_expired(db)}
    if rb["action"] == "requeue_lost":
        return {"requeued": job_queue.requeue_lost(db)}
    if rb["action"] == "rollout_restart":
        return _rollout_restart(rb["target"])
    raise ValueError("실행할 조치가 없는 Runbook")


def execute(incident, runbook_id, user_id, recommended_by="rule"):
    """관리자 승인 실행. 반환: {"ok": bool, "checks": [...], ...}. 사전 조건 실패면 아무것도 바꾸지 않는다."""
    import incidents   # 순환 import 방지 (incidents → recovery)
    checks, before = precheck(incident, runbook_id)
    if not all(c["ok"] for c in checks):
        return {"ok": False, "checks": checks}
    rb = RUNBOOKS[runbook_id]
    with db.connect_db() as conn, conn.cursor() as cur:   # 같은 장애에 동시에 두 번 누르면 하나만 통과
        cur.execute("SELECT pg_try_advisory_xact_lock(%s, %s)", (LOCK_KEY, incident["id"]))
        if not cur.fetchone()[0]:
            return {"ok": False, "checks": checks + [{"name": "동시 실행", "ok": False, "detail": "같은 장애의 복구가 진행 중"}]}
        # 쿨다운은 장애 간에도 공유하므로 Runbook 단위로 직렬화한다.
        cur.execute("SELECT pg_try_advisory_xact_lock(%s, hashtext(%s))", (LOCK_KEY, runbook_id))
        if not cur.fetchone()[0]:
            return {"ok": False, "checks": checks + [{"name": "동시 실행", "ok": False, "detail": "같은 Runbook 실행 중"}]}
        cur.execute("SELECT status FROM incidents WHERE id = %s FOR UPDATE", (incident["id"],))
        current = cur.fetchone()
        if not current or current[0] == "resolved":
            return {"ok": False, "checks": checks + [{"name": "장애 상태", "ok": False, "detail": "장애가 해결되었거나 없음"}]}
        attempts, last = _history(cur, incident["id"], runbook_id)
        if attempts >= MAX_ATTEMPTS or (last and (_now() - last).total_seconds() < COOLDOWN_SECONDS):
            return {"ok": False, "checks": checks + [{"name": "중복 실행 방지", "ok": False, "detail": "방금 다른 요청이 실행함"}]}
        incidents._event(cur, incident["id"], "recovery", {"phase": "started", "runbook": runbook_id, "action": rb["action"],
                                                           "target": rb.get("target"), "recommended_by": recommended_by,
                                                           "attempt": attempts + 1, "before": before}, actor=user_id)
    started = time.monotonic()
    try:
        result, ok = _run(rb), True
    except Exception as exc:
        result, ok = {"error": type(exc).__name__, "reason": observability._http_reason(exc)}, False
    detail = {"phase": "finished", "runbook": runbook_id, "ok": ok, "result": result,
              "seconds": round(time.monotonic() - started, 2), "after": snapshot()}
    with db.connect_db() as conn, conn.cursor() as cur:
        incidents._event(cur, incident["id"], "recovery", detail, actor=user_id)
    return {"ok": ok, "checks": checks, "result": result, "before": before, "after": detail["after"]}


def _recovered(before, now):
    """대기열 · 최장 대기 · 단계 상태가 실행 전보다 나빠지지 않고 정상 범위인지."""
    reasons = []
    for key, limit in (("queue_ready", 100), ("oldest_wait_seconds", 60)):
        b, n = before.get(key), now.get(key)
        if n is None:
            reasons.append(f"{key} 수집 불가")
        elif n > limit or (b is not None and n > b and n > 0):
            reasons.append(f"{key} {b} → {n}")
    if not now.get("stages"):
        reasons.append("단계 상태 수집 불가")
    if now.get("jobs") is None or "error" in now["jobs"]:
        reasons.append("작업 상태 수집 불가")
    bad = [sid for sid, st in (now.get("stages") or {}).items() if st != "normal"]
    if bad:
        reasons.append("이상 단계: " + ", ".join(bad))
    if (now.get("throughput_per_min") or 0) <= 0 and ((now.get("jobs") or {}).get("PENDING") or 0) + ((now.get("jobs") or {}).get("QUEUED") or 0) > 0:
        reasons.append("대기 작업이 있는데 처리량 0")
    return not reasons, reasons


def verify_pending(conn):
    """incidents.sync 에서 호출: 끝난 지 VERIFY_AFTER 초 지난 실행 중 확인 기록이 없는 것을 판정해 남긴다."""
    import incidents
    from psycopg.rows import dict_row
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "SELECT f.incident_id, f.detail->>'runbook' AS runbook, s.detail->'before' AS before, f.at FROM incident_events f "
            "JOIN LATERAL (SELECT detail FROM incident_events s WHERE s.incident_id = f.incident_id AND s.kind = 'recovery' "
            "  AND s.detail->>'phase' = 'started' AND s.detail->>'runbook' = f.detail->>'runbook' AND s.at <= f.at "
            "  ORDER BY s.at DESC LIMIT 1) s ON true "
            "WHERE f.kind = 'recovery' AND f.detail->>'phase' = 'finished' AND (f.detail->>'ok')::boolean "
            "AND f.at < now() - make_interval(secs => %s) AND f.at > now() - interval '1 day' "
            "AND NOT EXISTS (SELECT 1 FROM incident_events v WHERE v.incident_id = f.incident_id AND v.kind = 'recovery' "
            "  AND v.detail->>'phase' = 'verified' AND v.at > f.at AND v.detail->>'runbook' = f.detail->>'runbook')",
            (VERIFY_AFTER,))
        pending = cur.fetchall()
        if not pending:
            return 0
        now = snapshot()
        for p in pending:
            ok, reasons = _recovered(p["before"] or {}, now)
            incidents._event(cur, p["incident_id"], "recovery", {"phase": "verified", "runbook": p["runbook"], "recovered": ok,
                                                                 "reasons": reasons, "now": now})
        return len(pending)
