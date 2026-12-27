"""[분석 LLM 탭] runbook 보기 · 고치기 (관리자 전용). 항목을 합치고 고르는 규칙은 llm/runbook.py, 화면은 llm-runbook.js.

llm.py 가 자기 라우터에 붙이므로 api · llm-api 두 파드에 같이 들어간다. nginx 가 /api/llm/ 만 llm-api 로 보내므로 경로는 그 아래에 둔다.
"""
import logging
import uuid
from datetime import datetime

import psycopg
from fastapi import APIRouter, Depends, HTTPException, Response
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field

import db
from deps import require_admin
from llm import runbook as llm_runbook
from llm.focus import KST

log = logging.getLogger("llm")
router = APIRouter()
MAX_ITEMS = 200
CONFLICT = "다른 사람이 먼저 고쳤습니다. 창을 닫았다 열어 확인하세요."


class ItemPayload(BaseModel):
    name: str = Field(max_length=40)
    match: list[str] = Field(default=[], max_length=30)
    log: str = Field(default="", max_length=120)
    cause: str = Field(default="", max_length=200)
    steps: list[str] = Field(max_length=8)
    checked: bool = False                 # 실제로 이 순서로 해결해 봤음 → 날짜는 서버가 적는다
    seen: str | None = None               # 화면이 읽은 updated_at. 그 사이 다른 사람이 고쳤으면 막는다


def _read() -> list[dict]:
    with db.connect_db() as conn, conn.cursor(row_factory=dict_row) as cur:
        rows = cur.execute("SELECT r.id, r.item, r.updated_at, split_part(u.email, '@', 1) AS updated_by"
                           " FROM runbook_items r LEFT JOIN users u ON u.id = r.updated_by").fetchall()
    return llm_runbook.merge([{**r, "updated_at": r["updated_at"].isoformat()} for r in rows])


def load() -> list[dict]:
    """진단에 쓸 항목. 표가 없거나 DB 를 못 읽으면 기본 항목만 쓴다."""
    try:
        return _read()
    except psycopg.Error as e:
        log.warning("runbook 조회 실패, 기본 항목 사용: %s", type(e).__name__)
        return llm_runbook.merge([])


def _editable() -> dict[str, dict]:
    try:
        return {r["id"]: r for r in _read()}
    except psycopg.Error as e:
        log.warning("runbook 조회 실패: %s", type(e).__name__)
        raise HTTPException(503, "runbook 을 불러오지 못했습니다.") from e


def _save(item_id: str, payload: ItemPayload, before: dict | None, user_id: int) -> dict:
    if any(len(s) > 200 for s in payload.steps):
        raise HTTPException(422, "조치는 한 줄에 200자까지 쓸 수 있습니다.")
    try:
        item = llm_runbook.clean(payload.model_dump(), before, f"{datetime.now(KST):%Y-%m-%d}")
    except ValueError as e:
        raise HTTPException(422, str(e)) from None
    try:
        with db.connect_db() as conn:
            saved = conn.execute("INSERT INTO runbook_items AS r (id, item, updated_by) VALUES (%s, %s, %s)"
                                 " ON CONFLICT (id) DO UPDATE SET item = EXCLUDED.item, updated_by = EXCLUDED.updated_by, updated_at = now()"
                                 " WHERE r.updated_at = %s::timestamptz", (item_id, Jsonb(item), user_id, payload.seen)).rowcount
    except psycopg.Error as e:
        log.warning("runbook 저장 실패: %s", type(e).__name__)
        raise HTTPException(503, "runbook 을 저장하지 못했습니다.") from e
    if not saved:
        raise HTTPException(409, CONFLICT)
    return {"id": item_id}


@router.get("/llm/runbook", dependencies=[Depends(require_admin)])
def read_runbook(response: Response):
    response.headers["Cache-Control"] = "no-store"
    return {"items": list(_editable().values()), "signals": llm_runbook.SIGNALS, "symptoms": sorted(llm_runbook.SYMPTOMS)}


@router.post("/llm/runbook", status_code=201)
def add_item(payload: ItemPayload, user: tuple[int, str] = Depends(require_admin)):
    if len(_editable()) >= MAX_ITEMS:
        raise HTTPException(409, f"runbook 은 {MAX_ITEMS}개까지 만들 수 있습니다.")
    return _save(f"custom-{uuid.uuid4().hex[:12]}", payload, None, user[0])


@router.put("/llm/runbook/{item_id}")
def edit_item(item_id: str, payload: ItemPayload, user: tuple[int, str] = Depends(require_admin)):
    before = _editable().get(item_id)
    if not before:
        raise HTTPException(404, "이미 지워진 항목입니다.")
    if before["updated_at"] != payload.seen:
        raise HTTPException(409, CONFLICT)
    return _save(item_id, payload, before, user[0])


@router.delete("/llm/runbook/{item_id}")
def reset_item(item_id: str, user: tuple[int, str] = Depends(require_admin)):
    """기본 항목은 처음 내용으로 되돌리고, 새로 만든 항목은 지운다."""
    try:
        with db.connect_db() as conn:
            gone = conn.execute("DELETE FROM runbook_items WHERE id = %s RETURNING item", (item_id,)).fetchone()
    except psycopg.Error as e:
        log.warning("runbook 되돌리기 실패: %s", type(e).__name__)
        raise HTTPException(503, "runbook 을 바꾸지 못했습니다.") from e
    if not gone:
        raise HTTPException(404, "고친 내용이 없습니다.")
    log.warning("runbook 되돌림: id=%s user=%s 이전 내용=%s", item_id, user[0], gone[0])   # 표에서 사라지므로 로그에 남긴다
    return {"id": item_id}
