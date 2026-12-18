"""[실시간 검사 · 라인 현황] 라인 요약 · 피드 · 미분류 · 정지/시작 · 라인 등록/배정. 화면: integrated-inspection.js · line-admin.js · monitor-console.js(작업자 라인 현황)

관리자는 모든 라인, 작업자는 배정된 라인만 (line_access).
"""
import re
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field

import db
import line_access
from deps import get_current_user, require_admin
from routes import jobs

router = APIRouter()
router.include_router(jobs.router)   # 라인이 쓰는 비동기 검사 접수


LINE_NAME = re.compile(r"line-[0-9]{1,3}")
LINE_WINDOW_MINUTES = 10
LINE_FEED_ROWS = 100
FAILED_HOURS = 24   # 최근 이 시간 동안 실패한 검사만 센다
LINE_SILENT_SECONDS = 30   # 이 시간 넘게 검사가 안 들어오면 "수신 없음" (라인은 수 초 간격으로 보낸다)


def check_line_name(line: str) -> None:
    if not LINE_NAME.fullmatch(line):
        raise HTTPException(404, "라인을 찾을 수 없습니다.")


def count_line_jobs(conn) -> dict:
    """비동기 검사에서 아직 안 끝난 사진 수 · 실패한 사진 수 · 가장 오래 기다린 시간(초)을 라인별로 센다. 비동기를 안 쓰는 환경이면 빈 값."""
    if conn.execute("SELECT to_regclass('inspection_jobs')").fetchone()[0] is None:
        return {}
    rows = conn.execute(
        "SELECT split_part(filename, '/', 1), count(*) FILTER (WHERE status <> 'FAILED'), "
        "       count(*) FILTER (WHERE status = 'FAILED' AND updated_at > now() - %s * interval '1 hour'), "
        "       extract(epoch FROM now() - min(created_at) FILTER (WHERE status <> 'FAILED')) "
        "  FROM inspection_jobs WHERE status IN ('PENDING', 'QUEUED', 'RUNNING', 'RETRY_WAIT', 'FAILED') "
        " GROUP BY 1", (FAILED_HOURS,))
    return {line: (waiting, failed, oldest) for line, waiting, failed, oldest in rows}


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
    now = datetime.now(ZoneInfo("UTC"))
    for line in lines:
        # 라인 상태 판정은 여기 한 곳 (검사 화면 · 작업자 모니터링이 같이 쓴다): stopped · running · silent
        line["state"] = "stopped" if line["stopped"] else "running" if line["last_seen"] and (
            now - line["last_seen"]).total_seconds() <= LINE_SILENT_SECONDS else "silent"
        # oldest_wait_seconds = 아직 안 끝난 작업 중 가장 오래 기다린 시간 (작업자 화면의 처리 지연)
        line["waiting"], line["failed"], line["oldest_wait_seconds"] = jobs_by_line.get(line["line"], (0, 0, None))
    response.headers["Cache-Control"] = "no-store"
    return {"window_minutes": LINE_WINDOW_MINUTES, "role": user[1], "allowed": codes, "lines": lines}


@router.get("/lines/feed")
def read_line_feed(response: Response, after: datetime | None = None, line: str | None = None,
                   user: tuple[int, str] = Depends(get_current_user)):
    after = after or datetime.now(ZoneInfo("UTC")) - timedelta(minutes=LINE_WINDOW_MINUTES)
    with db.connect_db() as conn:
        records = line_access.list_line_records(conn, after, LINE_FEED_ROWS, user_lines(conn, user), line)
    response.headers["Cache-Control"] = "no-store"
    return {"records": records}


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


@router.get("/lines/{line}/state")
def read_line_state(line: str, user: tuple[int, str] = Depends(get_current_user)):
    check_line_name(line)
    with db.connect_db() as conn:
        if not line_access.can_access_line(user_lines(conn, user), line):
            raise HTTPException(404, "라인을 찾을 수 없습니다.")
        return {"line": line, "stopped": db.read_line_stopped(conn, line)}


@router.put("/lines/{line}/state")
def update_line_state(line: str, state: LineState, user: tuple[int, str] = Depends(require_admin)):
    check_line_name(line)
    with db.connect_db() as conn:
        db.set_line_stopped(conn, line, state.stopped, user[0])
    return {"line": line, "stopped": state.stopped}
