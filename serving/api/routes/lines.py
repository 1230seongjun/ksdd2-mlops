"""[실시간 검사 · 라인 현황] 라인 요약 · 피드 · 미분류 · 정지/시작 · 라인 등록/배정. 화면: integrated-inspection.js · line-admin.js · monitor-console.js(작업자 라인 현황)

관리자는 모든 라인, 작업자는 배정된 라인만 (line_access).
"""
import os
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, Field

import db
import line_access
from deps import get_current_user, require_admin
from routes import jobs

router = APIRouter()
router.include_router(jobs.router)   # 라인이 쓰는 비동기 검사 접수


LINE_WINDOW_MINUTES = 10
LINE_FEED_ROWS = 100
FAILED_HOURS = 24   # 최근 이 시간 동안 실패한 검사만 센다
# 이 시간 넘게 새 이미지 접수도 검사 완료도 없으면 "수신 없음". 공급 주기보다 길어야 정상 라인을 장애로 보지 않는다
# (DEV 는 60초 공급이라 150초 = 한 번 빠짐 + 처리 지연 여유. 기본값 30초는 수 초 간격으로 보내는 기존 배포와 같다)
LINE_SILENT_SECONDS = int(os.getenv("LINE_SILENT_SECONDS", "30"))
PROCESS_DELAY_SECONDS = 60    # 끝나지 않은 작업이 이만큼 기다리면 처리 지연 (화면의 지연 경고와 같은 기준)
PROCESS_STALL_SECONDS = 300   # 이만큼 기다리면 처리 멈춤 의심
# 시뮬레이터는 30초마다 보고한다. 이 시간 안의 보고만 현재 값으로 본다 (두 번 빠짐 + 여유)
HEARTBEAT_FRESH_SECONDS = int(os.getenv("LINE_HEARTBEAT_FRESH_SECONDS", "90"))


def read_line_plan(text: str) -> dict:
    """LINE_PLAN="line-0:run,line-2:stop" → {"line-0": "run", "line-2": "stop"}. 잘못 쓴 항목은 버린다 (그 라인은 계획 미확인으로 남는다)."""
    pairs = (item.strip().split(":", 1) for item in text.split(",") if ":" in item)
    return {code.strip(): plan.strip() for code, plan in pairs if line_access.LINE_CODE.fullmatch(code.strip()) and plan.strip() in ("run", "stop")}


# 가동 계획: 배포 설정. production_lines.is_active 는 '사용하는 라인' 표시일 뿐이라 계획으로 쓰지 않는다
LINE_PLAN = read_line_plan(os.getenv("LINE_PLAN", ""))


def check_line_name(line: str) -> None:
    if not line_access.LINE_CODE.fullmatch(line):
        raise HTTPException(404, "라인을 찾을 수 없습니다.")


def count_line_jobs(conn) -> dict:
    """비동기 검사에서 아직 안 끝난 사진 수 · 실패한 사진 수 · 가장 오래 기다린 시간(초)을 라인별로 센다. 비동기를 안 쓰는 환경이면 빈 값.
    (routes/llm.py 도 이 3개 값 모양으로 쓴다: 바꾸지 않는다)"""
    if conn.execute("SELECT to_regclass('inspection_jobs')").fetchone()[0] is None:
        return {}
    rows = conn.execute(
        "SELECT split_part(filename, '/', 1), count(*) FILTER (WHERE status <> 'FAILED'), "
        "       count(*) FILTER (WHERE status = 'FAILED' AND updated_at > now() - %s * interval '1 hour'), "
        "       extract(epoch FROM now() - min(created_at) FILTER (WHERE status <> 'FAILED')) "
        "  FROM inspection_jobs WHERE status IN ('PENDING', 'QUEUED', 'RUNNING', 'RETRY_WAIT', 'FAILED') "
        " GROUP BY 1", (FAILED_HOURS,))
    return {line: (waiting, failed, oldest) for line, waiting, failed, oldest in rows}


def count_line_job_states(conn) -> dict | None:
    """라인별 검사 작업(inspection_jobs) 상태 건수: queued(PENDING·QUEUED) · running(RUNNING) · retry(RETRY_WAIT) · failed(최근 FAILED_HOURS).
    완료 건수는 /lines 의 processed 를 쓴다. 비동기 검사를 안 쓰는 환경이면 None (화면은 미수집으로 표시)."""
    if conn.execute("SELECT to_regclass('inspection_jobs')").fetchone()[0] is None:
        return None
    rows = conn.execute(
        "SELECT split_part(filename, '/', 1), count(*) FILTER (WHERE status IN ('PENDING', 'QUEUED')), "
        "       count(*) FILTER (WHERE status = 'RUNNING'), count(*) FILTER (WHERE status = 'RETRY_WAIT'), "
        "       count(*) FILTER (WHERE status = 'FAILED' AND updated_at > now() - %s * interval '1 hour') "
        "  FROM inspection_jobs WHERE status <> 'COMPLETED' GROUP BY 1", (FAILED_HOURS,))
    return {line: {"queued": q, "running": r, "retry": t, "failed": f} for line, q, r, t, f in rows}


def last_received_by_line(conn) -> dict:
    """라인별 마지막 이미지 접수 시각 (inspection_jobs.created_at, 최근 1시간. 끝난 작업 기록은 1일 뒤 정리됨). 비동기가 없으면 빈 값."""
    if conn.execute("SELECT to_regclass('inspection_jobs')").fetchone()[0] is None:
        return {}
    rows = conn.execute("SELECT split_part(filename, '/', 1), max(created_at) FROM inspection_jobs "
                        " WHERE created_at > now() - interval '1 hour' GROUP BY 1")
    return dict(rows.fetchall())


def line_state(stopped: bool, last_activity, now) -> str:
    """수신 상태: 관리자 정지 · 수신 중(접수 또는 완료가 임계값 안) · 수신 없음.
    접수(inspection_jobs.created_at)도 보므로 Consumer · Publisher · 모델 서버 장애로 완료가 멈춰도 수신 없음이 되지 않는다."""
    if stopped:
        return "stopped"
    if last_activity and (now - last_activity).total_seconds() <= LINE_SILENT_SECONDS:
        return "running"
    return "silent"


def line_plan(stopped: bool, configured: str | None, heartbeat_fresh) -> tuple[str | None, str | None]:
    """(계획, 출처). 관리자 정지 > 배포 설정(LINE_PLAN) > 지금 상태를 보고하는 공급 프로그램. 근거가 없으면 (None, None) = 계획 미확인."""
    if stopped:
        return "stop", "control"
    if configured:
        return configured, "config"
    return ("run", "report") if heartbeat_fresh else (None, None)


def supply_state(plan: str | None, received_age, mode: str | None, heartbeat_fresh, running_for=None) -> str:
    """공급 상태: 이미지 접수만 본다 (검사 완료 · 상태 보고는 수신으로 치지 않는다).
    planned_stop 계획 정지 · receiving 가동 · starting 시작 직후 · waiting_input 직접 투입 대기 · lost 수신 끊김 · unknown 확인 불가"""
    if plan == "stop":
        return "planned_stop"
    if plan is None:
        return "unknown"
    if received_age is not None and received_age <= LINE_SILENT_SECONDS:
        return "receiving"
    if mode == "direct":   # 넣은 이미지가 없으면 조용한 것이 정상. 받을 프로그램이 보고를 멈췄으면 알 수 없다
        return "waiting_input" if heartbeat_fresh else "unknown"
    if running_for is not None and running_for <= LINE_SILENT_SECONDS:
        return "starting"
    return "lost"


def processing_state(waiting: int, oldest_wait) -> str:
    """처리 상태 (접수 뒤 검사 작업): idle 대기 없음 · ok 처리 중 · delayed 지연 · stalled 멈춤 의심"""
    if not waiting:
        return "idle"
    if oldest_wait is None or oldest_wait < PROCESS_DELAY_SECONDS:
        return "ok"
    return "delayed" if oldest_wait < PROCESS_STALL_SECONDS else "stalled"


class LineState(BaseModel):
    stopped: bool


def user_lines(conn, user: tuple[int, str]) -> list[str] | None:
    return line_access.allowed_lines(conn, user[0], user[1])


@router.get("/lines")
def read_lines(response: Response, user: tuple[int, str] = Depends(get_current_user)):
    with db.connect_db() as conn:
        codes = user_lines(conn, user)
        lines = line_access.list_line_summary(conn, LINE_WINDOW_MINUTES, codes)
        jobs_by_line = count_line_jobs(conn)
        job_states = count_line_job_states(conn)
        received_by_line = last_received_by_line(conn)
        beats = heartbeats_by_line(conn)
        resumed = dict(conn.execute("SELECT line, updated_at FROM line_controls WHERE NOT stopped").fetchall())
    now = datetime.now(ZoneInfo("UTC"))
    for line in lines:
        # 라인 상태 판정은 여기 한 곳 (검사 화면 · 작업자 모니터링이 같이 쓴다)
        # oldest_wait_seconds = 아직 안 끝난 작업 중 가장 오래 기다린 시간 (작업자 화면의 처리 지연)
        line["waiting"], line["failed"], line["oldest_wait_seconds"] = jobs_by_line.get(line["line"], (0, 0, None))
        line["last_received"] = received_by_line.get(line["line"])
        # 작업 상태 건수(추가 필드). 비동기 검사가 없으면 None = 미수집 (0 으로 보이지 않게)
        line["jobs"] = None if job_states is None else job_states.get(line["line"], {"queued": 0, "running": 0, "retry": 0, "failed": 0})
        # state (기존 필드, 값 그대로): 마지막 접수 · 마지막 완료(last_seen) 중 늦은 쪽 기준 stopped · running · silent
        activity = max((t for t in (line["last_received"], line["last_seen"]) if t), default=None)
        line["state"] = line_state(line["stopped"], activity, now)
        line["processing_state"] = processing_state(line["waiting"], line["oldest_wait_seconds"])
        line["silent_after_seconds"] = LINE_SILENT_SECONDS
        # 시뮬레이터 보고(030): 마지막 보고 시각 · 입력 방식. 오래된 보고는 heartbeat_fresh=false 로 그대로 내려준다
        # (입력 방식 값은 마지막 보고 기준. 화면이 최신성을 함께 보여 준다. 보고가 없으면 None)
        at, configured, effective, started = beats.get(line["line"], (None, None, None, None))
        line["heartbeat_at"], line["configured_mode"], line["effective_mode"], line["process_started_at"] = at, configured, effective, started
        line["heartbeat_fresh"] = bool(at and (now - at).total_seconds() <= HEARTBEAT_FRESH_SECONDS) if at else None
        line["heartbeat_fresh_seconds"] = HEARTBEAT_FRESH_SECONDS
        # 가동 계획과 공급 상태 (추가 필드, OPS 통합 관제). 비동기 접수 기록이 없는 환경은 접수와 완료가 같은 요청이라 완료 시각을 쓴다
        line["plan"], line["plan_source"] = line_plan(line["stopped"], LINE_PLAN.get(line["line"]), line["heartbeat_fresh"])
        received = line["last_seen"] if job_states is None else line["last_received"]
        line["received_age_seconds"] = max(0, round((now - received).total_seconds())) if received else None
        fresh_start = max((t for t in (started if line["heartbeat_fresh"] else None, resumed.get(line["line"])) if t), default=None)
        line["supply_state"] = supply_state(line["plan"], line["received_age_seconds"], effective, line["heartbeat_fresh"],
                                            (now - fresh_start).total_seconds() if fresh_start else None)
    response.headers["Cache-Control"] = "no-store"
    return {"window_minutes": LINE_WINDOW_MINUTES, "failed_hours": FAILED_HOURS, "role": user[1], "allowed": codes, "lines": lines}


@router.get("/lines/feed")
def read_line_feed(response: Response, after: datetime | None = None, line: str | None = None,
                   user: tuple[int, str] = Depends(get_current_user)):
    after = after or datetime.now(ZoneInfo("UTC")) - timedelta(minutes=LINE_WINDOW_MINUTES)
    with db.connect_db() as conn:
        records = line_access.list_line_records(conn, after, LINE_FEED_ROWS, user_lines(conn, user), line)
    response.headers["Cache-Control"] = "no-store"
    return {"records": records}


@router.get("/lines/metrics")
def read_line_metrics(response: Response, line: str | None = None,
                      trend_minutes: int = Query(default=60, ge=10, le=24 * 60),
                      user: tuple[int, str] = Depends(get_current_user)):
    """생산라인 모니터링: 단계별 처리 건수 · p95(저장된 값만), 라인별 추세(정상 · 불량 · 판정 대기), 판정 대기 사유 · 최장 대기.
    조회 전용 · 권한 범위는 /lines 와 같다. 단계 p95 는 서로 더하지 않는다 (E2E 는 따로)."""
    if line is not None:
        check_line_name(line)
    bucket = 5 if trend_minutes <= 60 else 15 if trend_minutes <= 180 else 60
    with db.connect_db() as conn:
        codes = user_lines(conn, user)
        if line is not None and not line_access.can_access_line(codes, line):
            raise HTTPException(404, "라인을 찾을 수 없습니다.")
        body = line_access.line_metrics(conn, LINE_WINDOW_MINUTES, trend_minutes, bucket, codes, line)
    response.headers["Cache-Control"] = "no-store"
    return body


@router.get("/lines/reviews")
def read_line_reviews(response: Response, line: str | None = None,
                      user: tuple[int, str] = Depends(get_current_user)):
    after = datetime.now(ZoneInfo("UTC")) - timedelta(days=7)
    with db.connect_db() as conn:
        records = line_access.list_line_records(
            conn, after, LINE_FEED_ROWS, user_lines(conn, user), line, pending_only=True)
    response.headers["Cache-Control"] = "no-store"
    return {"records": records}


# ---------------------------------------------------------------- 라인 등록 · 작업자 배정 (관리자)

class LineRegistration(BaseModel):
    code: str = Field(pattern=r"^line-[0-9]{1,3}$")
    name: str = Field(min_length=1, max_length=50)
    is_active: bool = True


class LineAssignment(BaseModel):
    lines: list[str] = Field(default_factory=list, max_length=200)


@router.get("/lines/registry", dependencies=[Depends(require_admin)])
def read_registry(response: Response):
    with db.connect_db() as conn:
        lines = line_access.list_registered_lines(conn)
    response.headers["Cache-Control"] = "no-store"
    return {"lines": lines}


@router.put("/lines/registry/{code}", dependencies=[Depends(require_admin)])
def save_line(code: str, line: LineRegistration):
    if code != line.code:
        raise HTTPException(422, "주소와 본문의 라인 코드가 다릅니다.")
    with db.connect_db() as conn:
        return line_access.upsert_line(conn, line.code, line.name.strip(), line.is_active)


@router.get("/lines/assignments", dependencies=[Depends(require_admin)])
def read_assignments(response: Response):
    with db.connect_db() as conn:
        users = line_access.list_assignments(conn)
    response.headers["Cache-Control"] = "no-store"
    return {"users": users}


@router.put("/lines/assignments/{user_id}")
def save_assignments(user_id: int, body: LineAssignment, admin: tuple[int, str] = Depends(require_admin)):
    with db.connect_db() as conn:
        try:
            lines = line_access.replace_assignments(conn, user_id, sorted(set(body.lines)), admin[0])
        except ValueError as exc:
            raise HTTPException(422, f"등록되지 않은 라인입니다: {exc}") from None
    if lines is None:
        raise HTTPException(404, "작업자 계정을 찾을 수 없습니다.")
    return {"user_id": user_id, "lines": lines}

def heartbeats_by_line(conn) -> dict:
    """라인별 마지막 시뮬레이터 보고 (030). 테이블이 없는 환경이면 빈 값."""
    if conn.execute("SELECT to_regclass('line_heartbeats')").fetchone()[0] is None:
        return {}
    rows = conn.execute("SELECT line, reported_at, configured_mode, effective_mode, started_at FROM line_heartbeats")
    return {line: (at, configured, effective, started) for line, at, configured, effective, started in rows}


class LineHeartbeat(BaseModel):
    configured_mode: str | None = Field(default=None, pattern="^(auto|direct|hybrid)$")
    effective_mode: str = Field(pattern="^(auto|direct|hybrid)$")
    started_at: datetime | None = None


@router.post("/lines/{line}/heartbeat")
def report_heartbeat(line: str, body: LineHeartbeat, user: tuple[int, str] = Depends(get_current_user)):
    """시뮬레이터 상태 보고. 접수와 같은 권한: 이 라인에 접근할 수 있는 계정만 (라인 계정 · 관리자)"""
    check_line_name(line)
    with db.connect_db() as conn:
        if not line_access.can_access_line(user_lines(conn, user), line):
            raise HTTPException(404, "라인을 찾을 수 없습니다.")
        if conn.execute("SELECT to_regclass('line_heartbeats')").fetchone()[0] is None:
            raise HTTPException(503, "상태 보고 저장소가 없습니다 (마이그레이션 030 미적용).")
        conn.execute(
            "INSERT INTO line_heartbeats (line, reported_at, configured_mode, effective_mode, started_at, reporter_id) "
            "VALUES (%s, now(), %s, %s, %s, %s) ON CONFLICT (line) DO UPDATE SET reported_at = now(), "
            "configured_mode = EXCLUDED.configured_mode, effective_mode = EXCLUDED.effective_mode, "
            "started_at = EXCLUDED.started_at, reporter_id = EXCLUDED.reporter_id",
            (line, body.configured_mode, body.effective_mode, body.started_at, user[0]))
    return {"line": line, "fresh_seconds": HEARTBEAT_FRESH_SECONDS}


def line_boost(conn, line: str) -> dict:
    """진행 중인 장애 주입(chaos_engine.py)이 이 라인에 잠시 올린 값. 없으면 {}.
    끝나는 시각을 여기서도 확인한다: 장애 주입 서비스가 멈춰도 라인은 제때 원래 값으로 돌아간다."""
    if conn.execute("SELECT to_regclass('incidents')").fetchone()[0] is None:
        return {}
    rows = conn.execute(
        "SELECT impact->'chaos' FROM incidents WHERE source = 'chaos' AND status <> 'resolved' "
        "   AND impact->'chaos'->>'phase' = 'injected' AND impact->'chaos'->>'restored_at' IS NULL "
        "   AND (impact->'chaos'->>'restore_at')::float8 > extract(epoch FROM now())").fetchall()
    boost = {}
    for (chaos,) in rows:
        if chaos.get("rate"):
            boost["rate"] = chaos["rate"]
        if chaos.get("defect_ratio") and chaos.get("target") == line:
            boost["defect_ratio"] = chaos["defect_ratio"]
    return boost


@router.get("/lines/{line}/state")
def read_line_state(line: str, user: tuple[int, str] = Depends(get_current_user)):
    check_line_name(line)
    with db.connect_db() as conn:
        if not line_access.can_access_line(user_lines(conn, user), line):
            raise HTTPException(404, "라인을 찾을 수 없습니다.")
        return {"line": line, "stopped": db.read_line_stopped(conn, line), "boost": line_boost(conn, line)}


@router.put("/lines/{line}/state")
def update_line_state(line: str, state: LineState, user: tuple[int, str] = Depends(require_admin)):
    check_line_name(line)
    with db.connect_db() as conn:
        db.set_line_stopped(conn, line, state.stopped, user[0])
    return {"line": line, "stopped": state.stopped}
