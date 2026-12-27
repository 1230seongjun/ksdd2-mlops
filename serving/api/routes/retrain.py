"""[재학습 탭] 일정 · 실행 기록 · 모델 승격(카나리). 계산과 백그라운드는 retrain_engine.py, 화면은 retrain-pipeline.js.

모두 관리자 전용. retrain 피처를 켠 환경(표 029 가 있는 곳)에서만 동작하고, 없으면 enabled=false 로 답한다.
/api/models 는 nginx 가 모델 서버로 보내므로 여기 경로는 모두 /api/retrain/ 아래에 둔다.
"""
from typing import Literal

import psycopg
from fastapi import APIRouter, Depends, HTTPException
from pydantic import AwareDatetime, BaseModel, Field
from starlette.concurrency import run_in_threadpool

import retrain_engine
from deps import require_admin

router = APIRouter()


class SchedulePayload(BaseModel):
    enabled: bool
    run_time: str = Field(pattern=r"^([01]\d|2[0-3]):[0-5]\d$")   # 서울 시각 HH:MM
    weekday: int | None = Field(default=None, ge=0, le=6)          # 주별만 (0 = 월요일)


class RunPayload(BaseModel):
    kind: Literal["daily", "weekly"]
    since: AwareDatetime | None = None   # 학습에 더할 검사 기록의 기간 (주별만). 비우면 전체
    until: AwareDatetime | None = None


class StartPayload(BaseModel):
    force: bool = False   # 검증셋에서 운영보다 나빴던 후보도 시험 (RETRAIN_FORCE=on 인 환경만)


class SettlePayload(BaseModel):
    action: Literal["promote", "abort"]


def check_period(since, until):
    if (since is None) != (until is None) or (since and since >= until):
        raise HTTPException(422, "데이터 기간의 끝은 시작보다 늦어야 합니다.")


async def guarded(fn, *args):
    """표가 없는 환경(retrain 피처를 안 켠 곳)과 MLflow 장애를 화면이 이해할 수 있는 답으로 바꾼다."""
    try:
        return await run_in_threadpool(fn, *args)
    except psycopg.errors.UndefinedTable:
        raise HTTPException(503, "재학습 일정 기능이 이 환경에서 꺼져 있습니다.") from None
    except HTTPException:
        raise
    except psycopg.Error:
        raise HTTPException(503, "DB 에 연결하지 못했습니다.") from None
    except Exception as exc:
        raise HTTPException(502, f"모델 저장소(MLflow) 처리에 실패했습니다 ({type(exc).__name__}).") from None


@router.get("/retrain/overview", dependencies=[Depends(require_admin)])
async def retrain_overview():
    try:
        return await guarded(retrain_engine.overview)
    except HTTPException as exc:
        if exc.status_code == 503 and "꺼져" in str(exc.detail):
            return {"enabled": False}
        raise


@router.put("/retrain/schedules/{kind}")
async def put_schedule(kind: Literal["daily", "weekly"], payload: SchedulePayload, user=Depends(require_admin)):
    if kind == "weekly" and payload.weekday is None:
        raise HTTPException(422, "주별 일정은 요일이 필요합니다.")
    await guarded(retrain_engine.update_schedule, kind, payload.enabled, payload.run_time, payload.weekday, user[0])
    return {"status": "ok"}


@router.post("/retrain/runs", status_code=202)
async def post_run(payload: RunPayload, user=Depends(require_admin)):
    check_period(payload.since, payload.until)
    return await guarded(retrain_engine.queue_manual_run, payload.kind, user[0], payload.since, payload.until)


@router.delete("/retrain/runs/{run_id}")
async def delete_run(run_id: int, user=Depends(require_admin)):
    await guarded(retrain_engine.delete_run, run_id)
    return {"status": "ok"}


@router.get("/retrain/data-count", dependencies=[Depends(require_admin)])
async def data_count(since: AwareDatetime | None = None, until: AwareDatetime | None = None):
    check_period(since, until)
    return await guarded(retrain_engine.usable_count, since, until)


@router.post("/retrain/rollouts", status_code=202)
async def post_rollout(payload: StartPayload | None = None, user=Depends(require_admin)):
    return await guarded(retrain_engine.start_rollout, user[0], bool(payload and payload.force))


@router.post("/retrain/rollouts/current")
async def settle_rollout(payload: SettlePayload, user=Depends(require_admin)):
    await guarded(retrain_engine.settle_rollout, payload.action == "promote", user[0])
    return {"status": "ok"}


@router.post("/retrain/rollback")
async def post_rollback(user=Depends(require_admin)):
    await guarded(retrain_engine.rollback, user[0])
    return {"status": "ok"}
