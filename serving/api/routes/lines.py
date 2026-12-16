"""[라인 모니터 탭] 라인 요약 · 피드 · 미분류 · 정지/시작. 화면: line-monitor.js"""
import re
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel

import db
from deps import get_current_user, require_admin
from routes import jobs

router = APIRouter()
router.include_router(jobs.router)   # 라인이 쓰는 비동기 검사 접수


LINE_NAME = re.compile(r"line-[0-9]{1,3}")
LINE_WINDOW_MINUTES = 10
LINE_FEED_ROWS = 100


def check_line_name(line: str) -> None:
    if not LINE_NAME.fullmatch(line):
        raise HTTPException(404, "라인을 찾을 수 없습니다.")


class LineState(BaseModel):
    stopped: bool


@router.get("/lines", dependencies=[Depends(require_admin)])
def read_lines(response: Response):
    with db.connect_db() as conn:
        lines = db.list_line_summary(conn, LINE_WINDOW_MINUTES)
    response.headers["Cache-Control"] = "no-store"
    return {"window_minutes": LINE_WINDOW_MINUTES, "lines": lines}


@router.get("/lines/feed", dependencies=[Depends(require_admin)])
def read_line_feed(response: Response, after: datetime | None = None):
    after = after or datetime.now(ZoneInfo("UTC")) - timedelta(minutes=LINE_WINDOW_MINUTES)
    with db.connect_db() as conn:
        records = db.list_line_feed(conn, after, LINE_FEED_ROWS)
    response.headers["Cache-Control"] = "no-store"
    return {"records": records}


@router.get("/lines/reviews", dependencies=[Depends(require_admin)])
def read_line_reviews(response: Response):
    with db.connect_db() as conn:
        records = db.list_line_reviews(conn, LINE_FEED_ROWS)
    response.headers["Cache-Control"] = "no-store"
    return {"records": records}


@router.get("/lines/{line}/state")
def read_line_state(line: str, user: tuple[int, str] = Depends(get_current_user)):
    check_line_name(line)
    with db.connect_db() as conn:
        return {"line": line, "stopped": db.read_line_stopped(conn, line)}


@router.put("/lines/{line}/state")
def update_line_state(line: str, state: LineState, user: tuple[int, str] = Depends(require_admin)):
    check_line_name(line)
    with db.connect_db() as conn:
        db.set_line_stopped(conn, line, state.stopped, user[0])
    return {"line": line, "stopped": state.stopped}
