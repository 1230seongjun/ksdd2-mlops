"""재학습 일정 · 실행 기록 · 모델 승격(카나리). 화면 경로는 routes/retrain.py, 표는 infra/mlops/db/029_retrain.sql.

흐름
  일정(retrain_schedules) → 실행 기록(retrain_runs) 한 줄 → trainer 에 학습 요청 → 끝날 때까지 단계 상태를 옮겨 적는다
  승격 버튼 → MLflow @canary → 카나리 모델 서버 1대만 새 모델로 검사 → CANARY_MINUTES 뒤 비교 → @champion 확정 또는 취소
  (모델 서버는 30초마다 별칭을 확인해 바뀌면 새 모델을 다 올린 뒤 갈아 끼운다: model_state.py)
백그라운드는 api 파드마다 돌지만 DB 잠금으로 한 번에 한 파드만 일한다. RETRAIN_SCHEDULER=on 일 때만 돈다 (retrain 피처).

학습 종류 (KINDS)
  일별: 다음 날 작업 준비. 이상 탐지만, 미세조정 없이 기억 창고(메모리 뱅크)만 새로 만든다. 등록하지 않는다
  주별: 정식 후보. 두 모델 전체 학습, 품질 기준(model/model_gate.py)을 통과하면 @challenger 로 등록한다

조절값 (환경변수)
  RETRAIN_TICK_SECONDS     30    몇 초마다 일정 · 진행 · 카나리를 확인할지
  RETRAIN_GRACE_MINUTES    10    예정 시각보다 이만큼 늦게 알면 실행하지 않고 '건너뜀'으로 남긴다 (API 가 꺼져 있던 경우)
  RETRAIN_QUEUE_MINUTES    120   다른 학습이 끝나길 기다리는 최대 시간
  CANARY_MINUTES           30    카나리로 지켜보는 시간 (발표 때는 3 정도)
  CANARY_WARMUP_SECONDS    60    카나리 서버가 새 모델을 올리는 시간. 이 뒤의 검사만 비교한다
  CANARY_MIN_SAMPLES       20    판단에 필요한 카나리 검사 수
  CANARY_MAX_DEFECT_RISE   0.15  불량 판정 비율이 기존보다 이만큼(비율 차이) 넘게 오르면 취소
  CANARY_MAX_LATENCY_RATIO 1.5   검사 시간이 기존의 몇 배를 넘으면 취소
"""
import logging
import os
import re
import threading
import time
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

import db
from model_state import CLASSIFIER_NAME, DETECTOR_NAME, MLFLOW_TRACKING_URI
from routes.training import call_training_gpu

log = logging.getLogger(__name__)
log.setLevel(logging.INFO)

ENABLED = os.getenv("RETRAIN_SCHEDULER", "").strip().lower() == "on"
TICK_SECONDS = int(os.getenv("RETRAIN_TICK_SECONDS", "30"))
GRACE_MINUTES = int(os.getenv("RETRAIN_GRACE_MINUTES", "10"))
QUEUE_MINUTES = int(os.getenv("RETRAIN_QUEUE_MINUTES", "120"))
CANARY_MINUTES = float(os.getenv("CANARY_MINUTES", "30"))
CANARY_WARMUP_SECONDS = int(os.getenv("CANARY_WARMUP_SECONDS", "60"))
CANARY_MIN_SAMPLES = int(os.getenv("CANARY_MIN_SAMPLES", "20"))
CANARY_MAX_DEFECT_RISE = float(os.getenv("CANARY_MAX_DEFECT_RISE", "0.15"))
CANARY_MAX_LATENCY_RATIO = float(os.getenv("CANARY_MAX_LATENCY_RATIO", "1.5"))   # 평균 · P95 검사 시간 둘 다
CANARY_MAX_DEFECT_DROP = float(os.getenv("CANARY_MAX_DEFECT_DROP", "0.05"))       # 불량 판정이 크게 줄어도 막는다 (미검출 의심)
CANARY_MAX_REVIEW_RISE = float(os.getenv("CANARY_MAX_REVIEW_RISE", "0.15"))       # 재검토 요청 비율 상승 한도
CANARY_MIN_REVIEWED = int(os.getenv("CANARY_MIN_REVIEWED", "5"))                  # 작업자 확정 미검출 비교에 필요한 건수 (모자라면 표시만)

KST = ZoneInfo("Asia/Seoul")
LOCK_KEY = "retrain-tick"   # 백그라운드와 버튼 처리가 같이 쓰는 DB 잠금 이름
MODELS = {"detector": DETECTOR_NAME, "classifier": CLASSIFIER_NAME}
KINDS = {
    "daily": {"label": "일별", "model": "anomaly", "profile": "daily", "register": False,
              "summary": "다음 날 작업 준비: 이상 탐지 기억 창고만 새로 만든다 (미세조정 없음 · 등록 안 함)"},
    "weekly": {"label": "주별", "model": "both", "profile": "full", "register": True,
               "summary": "정식 후보: 두 모델 전체 학습, 품질 기준을 통과하면 @challenger 로 등록"},
}
FINAL = {"succeeded", "failed", "cancelled", "busy"}
# 학습 데이터 준비 (containers/app/runtime/build_dataset.py): model/run_training.sh 가 학습 전에 실행하고 결과를 학습 로그에 남긴다
DATA_LINE = re.compile(r"\[학습 데이터\] (.+)")
DATA_FAILED = "학습 데이터 준비 실패"
METRIC_PREFIXES = ("val_", "champion_val_", "best_")

_state = {"thread": None, "last_tick": None, "last_error": None}


# ---------------------------------------------------------------- 공통
def now():
    return datetime.now(KST)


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


def locked(conn, wait):
    """한 번에 한 파드만 일하게 하는 잠금 (트랜잭션이 끝나면 풀린다)."""
    sql = "SELECT pg_advisory_xact_lock(hashtext(%s))" if wait else "SELECT pg_try_advisory_xact_lock(hashtext(%s))"
    row = conn.execute(sql, (LOCK_KEY,)).fetchone()
    return True if wait else row[0]


def mlflow_client():
    from mlflow import MlflowClient
    return MlflowClient(tracking_uri=MLFLOW_TRACKING_URI, registry_uri=MLFLOW_TRACKING_URI)


def aliases(client=None):
    """{'detector': {'champion': 3, ...}, 'classifier': {...}}"""
    client = client or mlflow_client()
    out = {}
    for key, name in MODELS.items():
        try:
            out[key] = {alias: int(version) for alias, version in (client.get_registered_model(name).aliases or {}).items()}
        except Exception:
            out[key] = {}
    return out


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
        finish_run(run, "skipped", "카나리 · 반영 대기 중이라 이번 주별 학습은 건너뜀 (평가 중인 후보 보호)")
        return
    if trainer_error:
        set_step(run["steps"], "trainer", "waiting", trainer_error)
        if waited > timedelta(minutes=QUEUE_MINUTES):
            set_step(run["steps"], "trainer", "failed")
            finish_run(run, "failed", f"학습 서버에 {QUEUE_MINUTES}분 동안 연결하지 못함")
        return
    set_step(run["steps"], "trainer", "succeeded", "연결됨")
    try:
        job = call_training_gpu("POST", "/jobs", {"model": spec["model"], "register_model": spec["register"], "profile": spec["profile"]})
    except HTTPException as exc:
        if exc.status_code == 409 and waited <= timedelta(minutes=QUEUE_MINUTES):
            run["message"] = "다른 학습이 끝나길 기다리는 중"
            return
        finish_run(run, "failed", str(exc.detail))
        return
    run["jobs"] = {job["model"]: {"job_id": job["job_id"]}, "batch_id": job.get("batch_id")}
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
    """작업마다 데이터 준비가 끝날 때까지만 로그를 본다 (끝나면 기록 줄을 저장하고 더 읽지 않는다)."""
    known = info.get("data", {}).get("status")
    if known in ("succeeded", "failed") or job["status"] == "queued":
        return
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
    status = "failed" if "failed" in states else "running" if "running" in states else "succeeded"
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


def require_enabled():
    """실행기가 꺼진 곳(카나리 서버 · 일정 판단이 없는 환경)에서는 바꾸는 요청을 받지 않는다."""
    if not ENABLED:
        raise HTTPException(503, "재학습 기능이 꺼져 있습니다 (RETRAIN_SCHEDULER).")


def queue_manual_run(kind, user_id):
    require_enabled()
    with db.connect_db() as conn, conn.transaction():
        locked(conn, wait=True)
        busy = conn.execute("SELECT count(*) FROM retrain_runs WHERE status IN ('queued', 'running')").fetchone()[0]
        if busy:
            raise HTTPException(409, "이미 대기 중이거나 진행 중인 재학습이 있습니다.")
        if kind == "weekly" and active_rollout(conn):
            raise HTTPException(409, "카나리 · 반영 대기 중에는 주별 학습을 시작할 수 없습니다 (평가 중인 후보가 바뀌지 않게).")
        row = conn.execute(
            "INSERT INTO retrain_runs (kind, trigger, status, steps, requested_by) VALUES (%s, 'manual', 'queued', %s, %s) RETURNING id",
            (kind, Jsonb(initial_steps(kind)), user_id),
        ).fetchone()
    return {"id": row[0], "status": "queued"}


def update_schedule(kind, enabled, run_time, weekday, user_id):
    require_enabled()
    with db.connect_db() as conn:
        conn.execute(
            "UPDATE retrain_schedules SET enabled = %s, run_time = %s, weekday = %s, updated_at = now(), updated_by = %s WHERE kind = %s",
            (enabled, run_time, weekday if kind == "weekly" else None, user_id, kind),
        )


# ---------------------------------------------------------------- 카나리 승격
def group_stats(cur, table, since, versions, detector):
    """라인 검사(line_id 있음) · 운영 슬롯(model_choice = champion) 기록만 버전별로 센다. 수동 검사 · 후보 모델 검사는 뺀다."""
    defect = "avg(t.is_defect::int)::float" if detector else "NULL::float"
    missed = ("count(*) FILTER (WHERE r.review_status = 'finalized' AND NOT t.is_defect AND r.reviewed_label = 'defect')"
              if detector else "NULL::bigint")
    rows = cur.execute(
        f"SELECT t.model_version AS version, count(*) AS samples, {defect} AS defect_rate, "
        f"avg(r.total_latency_ms)::float AS latency_ms, "
        f"percentile_cont(0.95) WITHIN GROUP (ORDER BY r.total_latency_ms)::float AS p95_ms, "
        f"avg((r.review_status <> 'not_required')::int)::float AS review_rate, "
        f"count(*) FILTER (WHERE r.review_status = 'finalized') AS reviewed, {missed} AS missed "
        f"FROM inference_requests r JOIN {table} t ON t.request_id = r.id "
        f"WHERE r.created_at >= %s AND t.model_version = ANY(%s) AND r.line_id IS NOT NULL AND r.model_choice = 'champion' "
        f"GROUP BY t.model_version",
        (since, list(versions)),
    ).fetchall()
    return {row["version"]: row for row in rows}


EMPTY = {"samples": 0, "defect_rate": None, "latency_ms": None, "p95_ms": None, "review_rate": None, "reviewed": 0, "missed": None}


def check_pair(name, stable, canary, detector):
    """카나리가 운영 모델보다 나빠졌는지. 막을 이유 목록과 참고 메모를 돌려준다."""
    reasons, notes = [], []
    for side, label in ((stable, "운영"), (canary, "카나리")):
        if side["samples"] < CANARY_MIN_SAMPLES:
            reasons.append(f"{name} {label} 검사 수 부족 ({side['samples']}건, 필요 {CANARY_MIN_SAMPLES}건)")
    if reasons:
        return reasons, notes
    if detector:
        change = canary["defect_rate"] - stable["defect_rate"]
        if change > CANARY_MAX_DEFECT_RISE:
            reasons.append(f"불량 판정 비율이 {stable['defect_rate']:.0%} → {canary['defect_rate']:.0%} 로 올라감")
        if -change > CANARY_MAX_DEFECT_DROP:
            reasons.append(f"불량 판정 비율이 {stable['defect_rate']:.0%} → {canary['defect_rate']:.0%} 로 줄어듦 (미검출 의심)")
        if canary["review_rate"] - stable["review_rate"] > CANARY_MAX_REVIEW_RISE:
            reasons.append(f"재검토 요청 비율이 {stable['review_rate']:.0%} → {canary['review_rate']:.0%} 로 올라감")
        if min(stable["reviewed"], canary["reviewed"]) >= CANARY_MIN_REVIEWED:
            if canary["missed"] / canary["reviewed"] > stable["missed"] / stable["reviewed"]:
                reasons.append(f"작업자 확정 기준 미검출이 늘어남 (운영 {stable['missed']}/{stable['reviewed']} → 카나리 {canary['missed']}/{canary['reviewed']})")
        else:
            notes.append(f"작업자 확정 기록 부족으로 미검출 비교 못 함 (운영 {stable['reviewed']}건 · 카나리 {canary['reviewed']}건, 필요 {CANARY_MIN_REVIEWED}건)")
    for key, label in (("latency_ms", "평균"), ("p95_ms", "P95")):
        if stable[key] and canary[key] and canary[key] > stable[key] * CANARY_MAX_LATENCY_RATIO:
            reasons.append(f"{name} {label} 검사 시간이 {stable[key]:.0f}ms → {canary[key]:.0f}ms 로 느려짐")
    return reasons, notes


def compare(conn, rollout):
    """카나리(새 모델)와 운영 모델의 라인 검사 결과를 같은 시간대로 비교한다. 바뀐 모델마다 따로 본다."""
    since = rollout["started_at"] + timedelta(seconds=CANARY_WARMUP_SECONDS)
    result = {"since": since.isoformat(), "models": {},
              "rules": {"min_samples": CANARY_MIN_SAMPLES, "max_defect_rise": CANARY_MAX_DEFECT_RISE,
                        "max_defect_drop": CANARY_MAX_DEFECT_DROP, "max_review_rise": CANARY_MAX_REVIEW_RISE,
                        "max_latency_ratio": CANARY_MAX_LATENCY_RATIO, "min_reviewed": CANARY_MIN_REVIEWED}}
    reasons, notes = [], []
    with conn.cursor(row_factory=dict_row) as cur:
        for key, table, name in (("detector", "detector_results", "이상 탐지"), ("classifier", "classifier_results", "결함 분류")):
            old, new = rollout[f"{key}_from"], rollout[f"{key}_to"]
            if not new or new == old:
                continue
            groups = group_stats(cur, table, since, (old, new), key == "detector")
            stable, canary = groups.get(old, EMPTY), groups.get(new, EMPTY)
            more, extra = check_pair(name, stable, canary, key == "detector")
            reasons += more; notes += extra
            result["models"][key] = {"stable": {"version": old, **{k: stable[k] for k in EMPTY}},
                                     "canary": {"version": new, **{k: canary[k] for k in EMPTY}}}
    # 화면 호환: 예전 키(compared_by · stable · canary)는 이상 탐지(없으면 분류) 기준으로 남긴다
    first = result["models"].get("detector") or result["models"].get("classifier") or {"stable": {}, "canary": {}}
    result.update(compared_by="detector" if "detector" in result["models"] else "classifier",
                  stable=first["stable"], canary=first["canary"], notes=notes)
    return result, reasons


def apply_aliases(client, changes):
    """changes: [(모델 이름, 별칭, 버전 또는 None=삭제)]. 중간에 실패하면 이미 바꾼 것을 원래대로 돌리고 오류를 낸다
    (DB 기록은 같은 트랜잭션이 롤백되므로 MLflow 와 DB 가 어긋나지 않게)."""
    done = []
    try:
        for name, alias, version in changes:
            try:
                before = str(client.get_model_version_by_alias(name, alias).version)
            except Exception:
                before = None
            if version is None:
                if before is not None:
                    client.delete_registered_model_alias(name, alias)
            else:
                client.set_registered_model_alias(name, alias, str(version))
            done.append((name, alias, before))
    except Exception:
        for name, alias, before in reversed(done):
            try:
                if before is None:
                    client.delete_registered_model_alias(name, alias)
                else:
                    client.set_registered_model_alias(name, alias, before)
            except Exception:
                log.exception("별칭 원복 실패: %s @%s", name, alias)
        raise


def clear_canary(client):
    for name in MODELS.values():
        try:
            client.delete_registered_model_alias(name, "canary")
        except Exception:
            pass


def finish_rollout(conn, rollout, promote, reason, result, user_id=None):
    client = mlflow_client()
    if promote:
        current = aliases(client)
        changes = []
        for key, name in MODELS.items():
            old, new = rollout[f"{key}_from"], rollout[f"{key}_to"]
            if new and new != old:
                if old:
                    changes.append((name, "previous", old))
                changes.append((name, "champion", new))
                if current[key].get("challenger") == new:
                    changes.append((name, "challenger", None))
        apply_aliases(client, changes)
    clear_canary(client)
    result = {**(result or {}), "decided_by": user_id}
    conn.execute(
        "UPDATE model_rollouts SET status = %s, finished_at = now(), reason = %s, result = %s WHERE id = %s",
        ("promoted" if promote else "aborted", reason, Jsonb(result or {}), rollout["id"]),
    )
    log.info("카나리 %s: %s", "확정" if promote else "취소", reason)


def active_rollout(conn):
    with conn.cursor(row_factory=dict_row) as cur:
        return cur.execute("SELECT * FROM model_rollouts WHERE status = 'canary'").fetchone()


def passed(rollout):
    return bool(rollout and (rollout.get("result") or {}).get("verdict") == "passed")


def decide_rollout(conn):
    """판단 시각이 되면 카나리를 끝낸다. 기준 미달은 취소, 통과는 '반영 대기'(상태는 canary 그대로)로 두고
    운영 모델(@champion) 변경은 사람이 '운영 반영' 버튼으로만 한다."""
    rollout = active_rollout(conn)
    if rollout is None or passed(rollout) or now() < rollout["decide_at"]:
        return
    result, reasons = compare(conn, rollout)
    if reasons:
        finish_rollout(conn, rollout, False, " · ".join(reasons), result)
        return
    clear_canary(mlflow_client())
    result.update(verdict="passed", decided_at=now().isoformat())
    conn.execute("UPDATE model_rollouts SET result = %s, reason = %s WHERE id = %s",
                 (Jsonb(result), "기준 통과 · 운영 반영 대기 (사람이 확인 후 반영)", rollout["id"]))
    log.info("카나리 기준 통과: 운영 반영 대기")


def start_rollout(user_id):
    require_enabled()
    client = mlflow_client()
    current = aliases(client)
    plan = {}
    for key in MODELS:
        champion, challenger = current[key].get("champion"), current[key].get("challenger")
        plan[key] = (champion, challenger if challenger and challenger != champion else champion)
    if not plan["detector"][0]:
        raise HTTPException(409, "운영 모델(@champion)이 없습니다.")
    if all(old == new for old, new in plan.values()):
        raise HTTPException(409, "승격할 후보 모델(@challenger)이 없습니다.")
    with db.connect_db() as conn, conn.transaction():
        locked(conn, wait=True)
        if active_rollout(conn):
            raise HTTPException(409, "이미 카나리가 진행 중이거나 반영 대기 중입니다.")
        if conn.execute("SELECT 1 FROM retrain_runs WHERE kind = 'weekly' AND status IN ('queued', 'running')").fetchone():
            raise HTTPException(409, "주별 학습이 진행 중입니다. 끝난 뒤 후보를 올리세요.")
        row = conn.execute(
            "INSERT INTO model_rollouts (status, detector_from, detector_to, classifier_from, classifier_to, decide_at, requested_by) "
            "VALUES ('canary', %s, %s, %s, %s, now() + make_interval(secs => %s), %s) RETURNING id",
            (*plan["detector"], *plan["classifier"], CANARY_MINUTES * 60, user_id),
        ).fetchone()
        # 카나리 서버가 볼 별칭. 바뀌지 않는 모델은 운영 버전을 그대로 단다 (분류만 바뀌어도 한 쌍으로 올라가게)
        apply_aliases(client, [(name, "canary", plan[key][1]) for key, name in MODELS.items() if plan[key][1]])
    return {"id": row[0], "status": "canary"}


def settle_rollout(promote, user_id):
    """운영 반영 / 취소 버튼. 운영 반영은 카나리 판단에서 기준을 통과한 뒤에만 된다 (비교를 건너뛰는 즉시 확정은 없음)."""
    require_enabled()
    with db.connect_db() as conn, conn.transaction():
        locked(conn, wait=True)
        rollout = active_rollout(conn)
        if rollout is None:
            raise HTTPException(409, "진행 중인 카나리가 없습니다.")
        if promote and not passed(rollout):
            raise HTTPException(409, "카나리 판단에서 기준을 통과한 뒤에만 운영에 반영할 수 있습니다.")
        result = rollout["result"] if passed(rollout) else compare(conn, rollout)[0]
        finish_rollout(conn, rollout, promote, "관리자가 확인 후 운영 반영" if promote else "관리자가 취소", result, user_id)


def rollback(user_id):
    """운영 모델을 @previous 로 되돌린다 (되돌린 모델은 @previous 로 남겨 다시 바꿀 수 있게)."""
    require_enabled()
    client = mlflow_client()
    with db.connect_db() as conn, conn.transaction():
        locked(conn, wait=True)
        if active_rollout(conn):
            raise HTTPException(409, "카나리가 진행 중이거나 반영 대기 중입니다. 먼저 끝내세요.")
        current = aliases(client)
        plan = {key: (current[key].get("champion"), current[key].get("previous")) for key in MODELS}
        if not any(prev and prev != champ for champ, prev in plan.values()):
            raise HTTPException(409, "되돌릴 이전 모델(@previous)이 없습니다.")
        changes = []
        for key, name in MODELS.items():
            champ, prev = plan[key]
            if prev and prev != champ:
                changes.append((name, "champion", prev))
                if champ:
                    changes.append((name, "previous", champ))
        apply_aliases(client, changes)   # 중간에 실패하면 원래대로 돌리고 기록도 남기지 않음 → 다시 눌러도 같은 결과
        conn.execute(
            "INSERT INTO model_rollouts (status, detector_from, detector_to, classifier_from, classifier_to, finished_at, reason, requested_by) "
            "VALUES ('rolled_back', %s, %s, %s, %s, now(), '관리자가 이전 모델로 되돌림', %s)",
            (plan["detector"][0], plan["detector"][1] or plan["detector"][0],
             plan["classifier"][0], plan["classifier"][1] or plan["classifier"][0], user_id),
        )


# ---------------------------------------------------------------- 화면 조회
def overview():
    moment = now()
    with db.connect_db() as conn, conn.cursor(row_factory=dict_row) as cur:
        schedules = cur.execute("SELECT kind, enabled, run_time, weekday, updated_at FROM retrain_schedules ORDER BY kind").fetchall()
        runs = cur.execute("SELECT * FROM retrain_runs ORDER BY created_at DESC LIMIT 20").fetchall()
        rollouts = cur.execute("SELECT * FROM model_rollouts ORDER BY started_at DESC LIMIT 8").fetchall()
        live = None
        if rollouts and rollouts[0]["status"] == "canary":
            live = rollouts[0]["result"] if passed(rollouts[0]) else compare(conn, rollouts[0])[0]
        # 그림의 '라인 검사 요청' 흐름: 최근 1분 검사 수 (기존 검사 기록을 읽기만, created_at 인덱스)
        traffic = cur.execute("SELECT count(*) AS n FROM inference_requests WHERE created_at > now() - interval '1 minute'").fetchone()["n"]
    for schedule in schedules:
        schedule["next_at"] = next_due(schedule, moment).isoformat() if schedule["enabled"] else None
        schedule["run_time"] = schedule["run_time"].strftime("%H:%M")
        schedule.update(label=KINDS[schedule["kind"]]["label"], summary=KINDS[schedule["kind"]]["summary"])
    try:
        current = aliases()
    except Exception:
        current = None
    return {
        "enabled": True, "scheduler": ENABLED, "now": moment.isoformat(), "schedules": schedules, "runs": runs,
        "rollouts": rollouts, "canary_live": live, "aliases": current, "traffic_1m": traffic,
        "settings": {"canary_minutes": CANARY_MINUTES, "warmup_seconds": CANARY_WARMUP_SECONDS,
                     "min_samples": CANARY_MIN_SAMPLES, "max_defect_rise": CANARY_MAX_DEFECT_RISE,
                     "max_defect_drop": CANARY_MAX_DEFECT_DROP, "max_review_rise": CANARY_MAX_REVIEW_RISE,
                     "max_latency_ratio": CANARY_MAX_LATENCY_RATIO, "min_reviewed": CANARY_MIN_REVIEWED},
        "last_tick": _state["last_tick"], "last_error": _state["last_error"],
    }


# ---------------------------------------------------------------- 백그라운드
def tick():
    with db.connect_db() as conn, conn.transaction():
        if not locked(conn, wait=False):
            return
        plan_schedules(conn)
        advance_runs(conn)
        decide_rollout(conn)
    _state["last_tick"] = now().isoformat()


def start_background():
    if not ENABLED or TICK_SECONDS <= 0 or _state["thread"]:
        return

    def loop():
        failing = False
        while True:
            try:
                tick()
                _state["last_error"], failing = None, False
            except Exception as exc:   # 표가 아직 없거나 DB · MLflow 장애: 한 번만 경고하고 계속 시도
                _state["last_error"] = type(exc).__name__
                if not failing:
                    log.warning("재학습 확인 실패 (계속 재시도): %s", exc)
                failing = True
            time.sleep(TICK_SECONDS)

    _state["thread"] = threading.Thread(target=loop, name="retrain-scheduler", daemon=True)
    _state["thread"].start()
