"""[재학습] 일정 · 실행 기록: 예정 시각 계산, trainer 에 학습 요청, 단계 상태(데이터 준비 · 학습 · 등록) 옮겨 적기. 전체 설명은 retrain_engine.py."""
import os
import re
from datetime import datetime, timedelta

from fastapi import HTTPException
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

import db
from routes.training import call_training_gpu
from retrain_common import log, KST, now, locked, mlflow_client, require_enabled
from retrain_rollout import active_rollout

GRACE_MINUTES = int(os.getenv("RETRAIN_GRACE_MINUTES", "10"))
QUEUE_MINUTES = int(os.getenv("RETRAIN_QUEUE_MINUTES", "120"))
KINDS = {
    "daily": {"label": "일별", "model": "anomaly", "profile": "daily", "register": False,
              "summary": "다음 날 작업 준비: 최근 24시간 검사를 더해 이상 탐지 기억 창고만 새로 만든다 (미세조정 없음 · 등록 안 함)"},
    "weekly": {"label": "주별", "model": "both", "profile": "full", "register": True,
               "summary": "정식 후보: 두 모델 전체 학습, 품질 기준을 통과하면 @challenger 로 등록"},
}
MANUAL_LABEL = "직접 실행"   # 버튼으로 시작한 학습(trigger = manual). 하는 일은 고른 종류(일별 · 주별)와 같고 이름만 나눈다
DAILY_HOURS = 24             # 일별 학습에 더하는 검사 기록: 시작 시각 기준 최근 몇 시간 (자동 · 직접 실행 같음)
FINAL = {"succeeded", "failed", "cancelled", "busy"}
# 학습 데이터 준비 (containers/app/runtime/build_dataset.py): model/run_training.sh 가 학습 전에 실행하고 상태를 결과 파일에 남긴다
# → 학습 서버 /jobs 의 data_prep · data_summary. 예전 학습 서버 이미지는 로그에만 남기므로 아래 두 값으로 로그에서 찾는다
DATA_LINE = re.compile(r"\[학습 데이터\] (.+)")
DATA_FAILED = "학습 데이터 준비 실패"
DATA_STATUS = {"running": "running", "succeeded": "succeeded", "failed": "failed", "not_configured": "skipped"}   # 학습 서버 data_prep → 단계 상태
METRIC_PREFIXES = ("val_", "champion_val_", "best_", "holdout_", "champion_holdout_")


def run_label(run):
    """화면 · 안내에 쓰는 실행 이름: 일별 · 주별(일정이 시작) · 직접 실행 (일별 · 주별)(사람이 시작)."""
    label = KINDS[run["kind"]]["label"]
    return f"{MANUAL_LABEL} ({label})" if run["trigger"] == "manual" else label


def step(key, label):
    return {"key": key, "label": label, "status": "pending", "started_at": None, "finished_at": None, "detail": None}


def initial_steps(kind):
    steps = [step("trainer", "학습 서버 확인"), step("data", "학습 데이터 준비"),
             step("anomaly", "이상 탐지 학습 (기억 창고만)" if kind == "daily" else "이상 탐지 학습")]
    if kind == "weekly":
        steps += [step("classifier", "결함 분류 학습"), step("register", "품질 기준 · 후보 등록")]
    return steps


def set_step(steps, key, status, detail=None, started_at=None, finished_at=None):
    for item in steps:
        if item["key"] == key:
            item["status"] = status
            if detail is not None:
                item["detail"] = detail
            item["started_at"] = started_at or item["started_at"] or (now().isoformat() if status == "running" else None)
            if status in ("succeeded", "failed", "skipped"):
                item["finished_at"] = finished_at or item["finished_at"] or now().isoformat()


# ---------------------------------------------------------------- 일정
def due_time(schedule, moment):
    """moment 이전(같은 시각 포함)의 가장 최근 예정 시각."""
    day = moment.date()
    if schedule["kind"] == "daily":
        due = datetime.combine(day, schedule["run_time"], KST)
        return due if due <= moment else due - timedelta(days=1)
    back = (day.weekday() - schedule["weekday"]) % 7
    due = datetime.combine(day - timedelta(days=back), schedule["run_time"], KST)
    return due if due <= moment else due - timedelta(days=7)


def next_due(schedule, moment):
    return due_time(schedule, moment) + timedelta(days=1 if schedule["kind"] == "daily" else 7)


def plan_schedules(conn):
    moment = now()
    with conn.cursor(row_factory=dict_row) as cur:
        for schedule in cur.execute("SELECT * FROM retrain_schedules WHERE enabled").fetchall():
            due = due_time(schedule, moment)
            if due <= schedule["updated_at"]:   # 켜거나 바꾸기 전 시각은 돌리지 않는다
                continue
            late = moment - due > timedelta(minutes=GRACE_MINUTES)
            cur.execute(
                "INSERT INTO retrain_runs (kind, trigger, due_at, status, steps, message, finished_at) "
                "VALUES (%s, 'schedule', %s, %s, %s, %s, %s) ON CONFLICT (kind, due_at) DO NOTHING",
                (schedule["kind"], due, "skipped" if late else "queued", Jsonb(initial_steps(schedule["kind"])),
                 "예정 시각을 놓쳐 건너뜀 (그 시각에 API 가 꺼져 있었음)" if late else None, moment if late else None),
            )


# ---------------------------------------------------------------- 실행 기록 진행
def save_run(conn, run):
    conn.execute(
        "UPDATE retrain_runs SET status = %s, steps = %s, jobs = %s, message = %s, started_at = %s, finished_at = %s WHERE id = %s",
        (run["status"], Jsonb(run["steps"]), Jsonb(run["jobs"]), run["message"], run["started_at"], run["finished_at"], run["id"]),
    )


def finish_run(run, status, message=None):
    run["status"], run["finished_at"] = status, now()
    if message:
        run["message"] = message
    if status == "failed":   # 끝나지 않은 단계는 '건너뜀'으로
        for item in run["steps"]:
            if item["status"] in ("pending", "waiting", "running"):
                set_step(run["steps"], item["key"], "skipped")


def start_run(conn, run, trainer_error):
    spec = KINDS[run["kind"]]
    waited = now() - run["created_at"]
    if run["kind"] == "weekly" and active_rollout(conn):
        finish_run(run, "skipped", f"카나리 · 반영 대기 중이라 이번 {run_label(run)} 학습은 건너뜀 (평가 중인 후보 보호)")
        return
    if trainer_error:
        set_step(run["steps"], "trainer", "waiting", trainer_error)
        if waited > timedelta(minutes=QUEUE_MINUTES):
            set_step(run["steps"], "trainer", "failed")
            finish_run(run, "failed", f"학습 서버에 {QUEUE_MINUTES}분 동안 연결하지 못함")
        return
    set_step(run["steps"], "trainer", "succeeded", "연결됨")
    data_range = run["jobs"].get("data_range")   # [시작, 끝]. 없으면 확정된 검사 전체
    if run["kind"] == "daily":
        until = run["due_at"] or run["created_at"]
        data_range = [(until - timedelta(hours=DAILY_HOURS)).isoformat(), until.isoformat()]
    request = {"model": spec["model"], "register_model": spec["register"], "profile": spec["profile"]}
    if data_range:
        request["data_since"], request["data_until"] = data_range
    try:
        job = call_training_gpu("POST", "/jobs", request)
    except HTTPException as exc:
        if exc.status_code == 409 and waited <= timedelta(minutes=QUEUE_MINUTES):
            run["message"] = "다른 학습이 끝나길 기다리는 중"
            return
        finish_run(run, "failed", str(exc.detail))
        return
    run["jobs"] = {job["model"]: {"job_id": job["job_id"]}, "batch_id": job.get("batch_id"),
                   **({"data_range": data_range} if data_range else {})}
    run["status"], run["started_at"], run["message"] = "running", now(), None
    set_step(run["steps"], "data", "running")


def run_metrics(run_id):
    """MLflow 에 남은 이번 학습의 점수 · 품질 기준 결과. 못 읽으면 빈 값."""
    try:
        data = mlflow_client().get_run(run_id).data
    except Exception:
        return {}, None, None
    metrics = {k: round(v, 4) for k, v in data.metrics.items() if k.startswith(METRIC_PREFIXES)}
    return metrics, data.tags.get("gate_status"), data.tags.get("gate_reason")


def follow_run(conn, run, jobs):
    known = {info["job_id"] for key, info in run["jobs"].items() if isinstance(info, dict)}
    batch = run["jobs"].get("batch_id")
    mine = {j["model"]: j for j in jobs if j["job_id"] in known or (batch and j.get("batch_id") == batch)}
    if not mine:
        finish_run(run, "failed", "학습 서버가 다시 시작되어 작업 기록이 사라짐")
        return
    for model, job in mine.items():
        info = run["jobs"].setdefault(model, {})
        info.update({k: job.get(k) for k in ("job_id", "status", "started_at", "finished_at", "duration_seconds",
                                               "registration_status", "registered_model_version", "run_id")})
        follow_data(info, job)
        status = {"queued": "pending", "running": "running", "stopping": "running",
                  "succeeded": "succeeded"}.get(job["status"], "failed")
        prep = info.get("data", {}).get("status")
        if prep == "running":
            status = "pending"   # 아직 데이터를 만드는 중: 학습은 그다음
        elif prep == "failed":
            status = "skipped"   # 데이터 준비에서 멈춰 학습은 시작하지 않음
        set_step(run["steps"], model, status, started_at=job.get("started_at"), finished_at=job.get("finished_at"))
        if job["status"] in FINAL and job.get("run_id") and "metrics" not in info:
            info["metrics"], info["gate_status"], info["gate_reason"] = run_metrics(job["run_id"])
    set_data_step(run)
    expected = ["anomaly"] if KINDS[run["kind"]]["model"] == "anomaly" else ["anomaly", "classifier"]
    if not all(m in mine and mine[m]["status"] in FINAL for m in expected):
        return
    if run["kind"] == "weekly":
        notes = []
        for model in expected:
            info = run["jobs"][model]
            reg = info.get("registration_status")
            name = "이상 탐지" if model == "anomaly" else "결함 분류"
            notes.append(f"{name}: v{info.get('registered_model_version')} 후보 등록" if reg == "registered"
                         else f"{name}: 기준 미달 ({info.get('gate_reason') or '사유 없음'})" if reg == "rejected"
                         else f"{name}: 등록 안 됨 ({reg or '결과 없음'})")
        set_step(run["steps"], "register", "succeeded", " · ".join(notes))
    ok = all(mine[m]["status"] == "succeeded" for m in expected)
    finish_run(run, "succeeded" if ok else "failed", None if ok else "학습 작업이 실패하거나 중단됨 (로그는 학습 이력에서)")


def read_data_prep(job_id):
    """학습 로그에서 데이터 준비 결과를 읽는다: (상태, [기록 줄]). 로그를 못 읽으면 None."""
    try:
        log = call_training_gpu("GET", f"/jobs/{job_id}/log").get("log", "")
    except HTTPException:
        return None
    if DATA_FAILED in log:
        return "failed", []
    lines = DATA_LINE.findall(log)
    return ("succeeded", lines) if lines else ("running", [])


def follow_data(info, job):
    """작업마다 데이터 준비가 끝날 때까지만 본다 (끝나면 기록 줄을 저장하고 더 읽지 않는다).
    학습 서버가 data_prep 을 주면 그것을 쓰고, 없으면(예전 학습 서버 이미지) 로그의 [학습 데이터] 줄로 판단한다."""
    known = info.get("data", {}).get("status")
    if known in ("succeeded", "failed", "skipped") or job["status"] == "queued":
        return
    if "data_prep" in job:
        status = DATA_STATUS.get(job["data_prep"], "running")
        lines = (job.get("data_summary") or {}).get("lines", [])
        if status == "skipped":
            lines = ["데이터 준비 명령이 없어 학습 서버에 있는 데이터로 학습"]
    else:
        read = read_data_prep(job["job_id"])
        if read is None:
            return
        status, lines = read
    if status == "running" and job["status"] in FINAL:
        # 끝난 작업인데 기록 줄이 없다: 준비 명령이 없는 환경이거나 로그가 길어 앞부분이 잘림
        status = "succeeded" if job["status"] == "succeeded" else "failed"
    info["data"] = {"status": status, "lines": lines}


def set_data_step(run):
    """두 모델의 데이터 준비를 한 단계로 묶는다. 실패 > 진행 중 > 이상 탐지 완료 순으로 본다."""
    preps = {m: run["jobs"][m]["data"] for m in ("anomaly", "classifier") if isinstance(run["jobs"].get(m), dict) and "data" in run["jobs"][m]}
    if not preps:
        return
    states = [p["status"] for p in preps.values()]
    status = ("failed" if "failed" in states else "running" if "running" in states
              else "skipped" if all(s == "skipped" for s in states) else "succeeded")
    set_step(run["steps"], "data", status, {m: p["lines"] for m, p in preps.items()})


def advance_runs(conn):
    with conn.cursor(row_factory=dict_row) as cur:
        runs = cur.execute("SELECT * FROM retrain_runs WHERE status IN ('queued', 'running') ORDER BY created_at").fetchall()
    if not runs:
        return
    jobs, trainer_error = [], None
    try:
        jobs = call_training_gpu("GET", "/jobs")
    except HTTPException as exc:
        trainer_error = str(exc.detail)
    for run in runs:
        if run["status"] == "queued":
            start_run(conn, run, trainer_error)
        elif trainer_error:
            run["message"] = f"학습 서버 응답 없음: {trainer_error}"
        else:
            follow_run(conn, run, jobs)
        save_run(conn, run)
        if run["status"] == "running" and not trainer_error:
            break   # trainer 는 한 번에 한 작업만 하므로 나머지는 다음 확인 때


def usable_count(since=None, until=None):
    """학습에 더할 수 있는 확정 사진 수 (작업자가 확정한 것만, 기간은 검사한 시각). 라인이 반복해서 보낸 같은 사진은 한 장으로 센다.
    build_dataset.py 는 사진 내용으로 합치고 장 수 상한도 두므로 실제로 더해지는 수는 이보다 적을 수 있다."""
    period, values = (" AND created_at >= %s AND created_at < %s", (since, until)) if since else ("", ())
    with db.connect_db() as conn:
        return {"count": conn.execute(
            "SELECT count(DISTINCT CASE WHEN filename LIKE 'line-%%/%%' THEN split_part(filename, '/', 2) ELSE id::text END) "
            "FROM inference_requests WHERE review_status = 'finalized' AND reviewed_label IN ('normal', 'defect')" + period,
            values).fetchone()[0]}


def queue_manual_run(kind, user_id, since=None, until=None):
    """직접 실행. 기간은 주별만 받는다 (일별은 최근 DAILY_HOURS 시간 고정: start_run)."""
    require_enabled()
    jobs = {"data_range": [since.isoformat(), until.isoformat()]} if since and kind == "weekly" else {}
    with db.connect_db() as conn, conn.transaction():
        locked(conn, wait=True)
        busy = conn.execute("SELECT count(*) FROM retrain_runs WHERE status IN ('queued', 'running')").fetchone()[0]
        if busy:
            raise HTTPException(409, "이미 대기 중이거나 진행 중인 재학습이 있습니다.")
        if kind == "weekly" and active_rollout(conn):
            raise HTTPException(409, "카나리 · 반영 대기 중에는 새 후보를 만드는 학습을 시작할 수 없습니다 (평가 중인 후보가 바뀌지 않게).")
        row = conn.execute(
            "INSERT INTO retrain_runs (kind, trigger, status, steps, jobs, requested_by) VALUES (%s, 'manual', 'queued', %s, %s, %s) RETURNING id",
            (kind, Jsonb(initial_steps(kind)), Jsonb(jobs), user_id),
        ).fetchone()
    return {"id": row[0], "status": "queued"}


def delete_run(run_id):
    """실행 기록 한 줄을 지운다 (만들어진 모델은 그대로). 대기 · 진행 중인 학습은 지우지 않는다."""
    require_enabled()
    with db.connect_db() as conn, conn.transaction():
        locked(conn, wait=True)
        row = conn.execute("SELECT kind, status, due_at FROM retrain_runs WHERE id = %s", (run_id,)).fetchone()
        if row is None:
            raise HTTPException(404, "이미 지워진 기록입니다.")
        kind, status, due_at = row
        if status in ("queued", "running"):
            raise HTTPException(409, "대기 중이거나 진행 중인 학습 기록은 지울 수 없습니다.")
        conn.execute("DELETE FROM retrain_runs WHERE id = %s", (run_id,))
        if due_at:   # 일정이 만든 기록: 지운 시각의 학습을 plan_schedules 가 다시 만들지 않게 한다
            conn.execute("UPDATE retrain_schedules SET updated_at = GREATEST(updated_at, %s) WHERE kind = %s", (due_at, kind))
    log.info("재학습 기록 #%s 삭제", run_id)


def update_schedule(kind, enabled, run_time, weekday, user_id):
    require_enabled()
    with db.connect_db() as conn:
        conn.execute(
            "UPDATE retrain_schedules SET enabled = %s, run_time = %s, weekday = %s, updated_at = now(), updated_by = %s WHERE kind = %s",
            (enabled, run_time, weekday if kind == "weekly" else None, user_id, kind),
        )
