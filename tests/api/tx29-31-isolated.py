#!/usr/bin/env python3
"""TX29 · TX31 · 최종 스키마 검증 (격리 DB 전용, DEV DB 를 건드리지 않는다).

schema.sql 로 만든 빈 DB 에 기존 API 모듈(db · line_access · incidents)과 recovery 를 실제로 실행한다.
Prometheus 는 없는 환경이라 observability.overview 만 fixture 로 바꾼다 (표시: [fixture]).
실행: 격리 postgres 와 같은 네트워크의 앱 이미지 컨테이너에서
  podman run --rm --network container:<격리DB> -e INFERENCE_DB_HOST=127.0.0.1 ... -v serving/api:/src -v tests:/tests \
    -e PYTHONPATH=/src -w /src <app 이미지> python /tests/api/tx29-31-isolated.py
"""
import json
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "serving/api"))
import uuid
from datetime import datetime, timedelta, timezone

import db
import incidents
import job_queue
import line_access
import observability
import recovery
import resilience

results = []


def check(name, ok, detail=""):
    results.append({"name": name, "status": "PASS" if ok else "FAIL", "detail": str(detail)[:300]})
    print(("PASS " if ok else "FAIL ") + name + (f"  ({detail})" if not ok else ""))


# TX30: 관측과 설정을 구분하는 최소 fixture 검증 (클러스터 실측 아님).
for members, tolerates in ((1, 0), (3, 1)):
    rows = resilience.quorum_analysis({"nodes": [{"roles": ["control-plane"]} for _ in range(members)]})
    check(f"[TX30 fixture] control plane {members}: majority / tolerance", rows[0]["quorum"] == members // 2 + 1 and rows[0]["tolerates"] == tolerates)
check("[TX30 fixture] unavailable storage stays unknown", resilience.quorum_analysis({})[-1]["level"] == "unknown")

now = datetime.now(timezone.utc)
with db.connect_db() as conn:
    admin = conn.execute("INSERT INTO users (email, password_hash, role) VALUES ('a@example.invalid', 'x', 'admin') RETURNING id").fetchone()[0]
    worker = conn.execute("INSERT INTO users (email, password_hash, role) VALUES ('w@example.invalid', 'x', 'worker') RETURNING id").fetchone()[0]
    line_access.upsert_line(conn, "line-1", "1라인", True)
    line_access.upsert_line(conn, "line-2", "2라인", True)
    line_access.replace_assignments(conn, worker, ["line-1"], admin)
    codes = line_access.allowed_lines(conn, worker, "worker")
check("[schema] line registry + assignment + allowed_lines", codes == ["line-1"], codes)

rid = str(uuid.uuid4())
db.save_inference({"id": rid, "user_id": admin, "filename": "line-1/a.png", "model_choice": "champion", "prediction": "defect",
                   "total_latency_ms": 10, "detector": {"model_name": "models:/detector/1", "model_version": 1, "anomaly_score": 0.9, "is_defect": True,
                   "latency_ms": 5, "threshold": 0.5}, "classifier": {"model_name": "models:/classifier/1", "model_version": 1, "defect_type": "brown",
                   "confidence": 0.8, "regions": [], "latency_ms": 5}})
with db.connect_db() as conn:
    saved = conn.execute("SELECT 1 FROM inference_requests WHERE id = %s", (rid,)).fetchone()
check("[schema] save_inference (detector · classifier · line)", saved is not None)
with db.connect_db() as conn:
    recs, summary = db.list_inference_requests(conn, worker, "worker", lines=["line-1"])
    recs2, _ = db.list_inference_requests(conn, worker, "worker", lines=["line-2"])
    rows = line_access.list_line_summary(conn, 60, ["line-1"])
check("[schema] history query (UNION · filters · summary) worker scope", len(recs) == 1 and summary["total"] == 1 and not recs2, summary)
check("[schema] line summary", rows and rows[0]["line"] == "line-1", rows)
with db.connect_db() as conn:
    out = line_access.revise_verdict(conn, rid, admin, "normal", None, [], "재수정 시험")
    ch = line_access.list_changes(conn, rid)
check("[schema] revise verdict + change history (024)", out is not None and ch and ch[0]["action"] == "revise", ch[:1])

# ---------------- 비동기 작업 상태: 임대 만료 RUNNING 1건, 큐 유실 QUEUED 1건
with db.connect_db() as conn:
    exp, lost = uuid.uuid4(), uuid.uuid4()
    for jid, status, extra in ((exp, "RUNNING", ", lease_until = now() - interval '1 minute', claim_token = gen_random_uuid(), attempt_count = 1"),
                               (lost, "QUEUED", ", updated_at = now() - interval '5 minutes'")):
        conn.execute("INSERT INTO inspection_jobs (job_id, user_id, filename, content_sha256, status, lease_until, claim_token) "
                     "VALUES (%s, %s, 'line-1/j.png', %s, 'PENDING', NULL, NULL)", (jid, admin, "0" * 64))
        conn.execute("INSERT INTO inspection_outbox (job_id, attempt_no, published_at) VALUES (%s, 1, now())", (jid,))
        conn.execute(f"UPDATE inspection_jobs SET status = %s {extra} WHERE job_id = %s", (status, jid))

# ---------------- 장애 기록 (fixture 후보 → 실제 apply)
stages = [{"id": s["id"], "status": "normal", "reasons": []} for s in observability.PIPELINE_STAGES]
cand = {"fingerprint": "stage:consumer", "source": "prometheus", "rules": ["PipelineWaitTooLong"], "severity": "warning", "title": "Consumer 지연",
        "target": {"tab": "monitor", "view": "pipeline", "type": "stage", "id": "consumer"}, "stage": "consumer", "impact": {"stages": ["model"]},
        "started_at": now - timedelta(minutes=3), "facts": ["최장 대기 90초"], "suspected": ["추정: 처리 멈춤"], "unverified": []}
with db.connect_db() as conn:
    counts = incidents.apply(conn, [cand], {"prometheus"})
inc = incidents.list_incidents("open")[0]
check("[schema] incident apply (026)", counts["opened"] == 1 and inc["fingerprint"] == "stage:consumer", counts)

# ---------------- TX29
fake = {"environment": "dev-podman", "pipeline": {"stages": stages, "kpis": {"queue_ready": 0, "oldest_wait_seconds": 90, "throughput_per_min": 0}}}
observability.overview = lambda: fake   # [fixture] Prometheus 대체
p = recovery.plan(inc)
ids = [r["id"] for r in p["runbooks"]]
check("[TX29] runbooks for consumer-stage incident", {"recover-expired", "restart-consumer"} <= set(ids), ids)
k8s = next(r for r in p["runbooks"] if r["id"] == "restart-consumer")
check("[TX29] K8s runbook blocked without K8s API (DEV)", not k8s["ready"] and any(c["name"] == "실행 환경" and not c["ok"] for c in k8s["checks"]))
rx = next(r for r in p["runbooks"] if r["id"] == "recover-expired")
check("[TX29] recover-expired precheck passes (expired lease 1)", rx["ready"], rx["checks"])
res = recovery.execute(inc, "recover-expired", admin)
with db.connect_db() as conn:
    st = conn.execute("SELECT status FROM inspection_jobs WHERE job_id = %s", (exp,)).fetchone()[0]
check("[TX29] execute → job rescheduled via job_queue.recover_expired", res["ok"] and res["result"]["rescheduled"] == 1 and st != "RUNNING", (res.get("result"), st))
again = recovery.execute(inc, "recover-expired", admin)
check("[TX29] duplicate execution blocked (cooldown)", not again["ok"] and any(c["name"] == "중복 실행 방지" and not c["ok"] for c in again["checks"]))
bad = recovery.execute(inc, "node-not-ready", admin)
check("[TX29] guide-only / unrelated runbook not executed", not bad["ok"])
inc_q = {**inc, "stage": "queue", "fingerprint": "stage:queue", "id": inc["id"]}
rq = recovery.execute(inc_q, "requeue-lost", admin)
check("[TX29] requeue-lost (queue empty + QUEUED stuck) → outbox reset", rq["ok"] and rq["result"]["requeued"] == 1, rq.get("result") or rq["checks"])
detail = incidents.get_incident(inc["id"])
phases = [(e["detail"]["runbook"], e["detail"]["phase"]) for e in detail["events"] if e["kind"] == "recovery"]
check("[TX29] timeline: started + finished with before/after", phases.count(("recover-expired", "started")) == 1
      and ("recover-expired", "finished") in phases and all("before" in e["detail"] for e in detail["events"]
      if e["kind"] == "recovery" and e["detail"]["phase"] == "started"), phases)
recovery.VERIFY_AFTER = 0
fake["pipeline"]["kpis"].update(oldest_wait_seconds=5, throughput_per_min=3)
with db.connect_db() as conn:
    n = recovery.verify_pending(conn)
ver = [e["detail"] for e in incidents.get_incident(inc["id"])["events"] if e["kind"] == "recovery" and e["detail"]["phase"] == "verified"]
check("[TX29] post-run verification recorded (queue · wait · stages)", n == 2 and all(v["recovered"] for v in ver), ver[:1])
with db.connect_db() as conn:
    n2 = recovery.verify_pending(conn)
check("[TX29] verification not duplicated", n2 == 0, n2)

check("[TX29 fixture] missing telemetry never verifies recovery", not recovery._recovered({}, {"queue_ready": 0, "oldest_wait_seconds": 0, "stages": {"consumer": "unavailable"}, "jobs": {"error": "Offline"}})[0])

# ---------------- TX31
ok = incidents.add_note(inc["id"], admin, {"define": "Consumer 지연", "measure": "최장 대기 90초", "analyze": "임대 만료",
                                           "improve": "Runbook 실행", "control": "경보 유지"})
observability._scalar = lambda *a, **k: None   # [fixture] Prometheus 없음 → SLI 미측정
q = incidents.quality(7)
check("[TX31] DMAIC note recorded (027 kind=note)", ok and q["dmaic"] and q["dmaic"][0]["dmaic"]["define"] == "Consumer 지연")
check("[TX31] Prometheus 없으면 SLI 미측정(None) — 0 으로 채우지 않음",
      q["sli"]["availability"]["actual"] is None and q["sli"]["availability"]["met"] is None and q["sli"]["rpo_seconds"]["actual"] is None)
check("[TX31] MTTD from incidents (detected - started)", q["incidents"]["total"] == 1 and q["incidents"]["detect"]["avg"] >= 170, q["incidents"])
check("[TX31] recovery runs counted", sum(r["n"] for r in q["recovery_runs"]) >= 5, q["recovery_runs"])

print(json.dumps({"passed": sum(r["status"] == "PASS" for r in results), "total": len(results)}))
json.dump(results, open("/out/tx29-31-isolated.json", "w"), ensure_ascii=False, indent=1) if len(sys.argv) > 1 else None
sys.exit(0 if all(r["status"] == "PASS" for r in results) else 1)
