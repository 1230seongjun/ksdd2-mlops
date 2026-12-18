"""[이미지 검사 탭] 모델 버전 · 선택지 · 준비, 이미지 검사(/predict). 화면: inspection.js
검사 흐름: 파일 확인 → 모델 선택 → 이상 탐지 → 결함 분류 → 기록 저장."""
import asyncio
import logging
import re
import time
import uuid

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, Request, UploadFile
from mlflow import MlflowClient
from starlette.concurrency import run_in_threadpool

import db
import image_store
from deps import get_current_user, require_admin
from line_access import manual_filename
from model_service import build_boxes
from model_state import (
    MLFLOW_TRACKING_URI,
    MODEL_SETS,
    load_registry_pair,
    ready_model_versions,
    registry_model_options,
    set_status,
)
from run_inference import ImageInputError, run_inference, validate_content_type, validate_image

logger = logging.getLogger(__name__)
logger.setLevel(logging.INFO)
router = APIRouter()


MAX_FILE_SIZE = 5 * 1024 * 1024
# 사진을 받은 모델 서버에 고른 모델이 아직 없을 때, 그 자리에서 불러오며 기다리는 최대 시간(초).
# nginx 가 응답을 기다리는 기본 시간(60초)보다 짧아야 한다. 넘으면 지금처럼 503 "불러오는 중"으로 답한다.
REGISTRY_WAIT = 40

@router.get("/models/versions")
def list_model_versions():
    client = MlflowClient(
        tracking_uri=MLFLOW_TRACKING_URI,
        registry_uri=MLFLOW_TRACKING_URI,
    )

    def options(model_name):
        versions = ready_model_versions(client, model_name, ready_only=False)
        return [
            {"version": version, "status": versions[version].status}
            for version in sorted(versions, key=int, reverse=True)
        ]

    return {
        "detectors": options("Zero-Defects"),
        "classifiers": options("Zero-Defects-Classifier"),
    }


@router.get("/models")
def list_models(request: Request):
    models = [
        {
            "id": key,
            "label": state["label"],
            "model_name": state["detector_uri"],
            "classifier_name": state["classifier_uri"] or None,
            "status": set_status(request.app, key),
        }
        for key, state in request.app.state.sets.items()
    ]

    try:
        models.extend(registry_model_options(request.app.state.sets))
    except Exception:
        logger.exception("MLflow 모델 목록 조회 실패")

    return {"models": models}


@router.post("/models/{model_choice}/prepare")
async def prepare_model(
    request: Request,
    model_choice: str,
    user: tuple[int, str] = Depends(get_current_user),
):
    return {"status": await start_registry_pair(request.app, model_choice)}


async def start_registry_pair(app, model_choice):
    """고른 모델을 이 서버에 불러오기 시작하고 상태(loading · ready · failed · busy)를 돌려준다.
    모델 서버가 여러 대면 서버마다 따로 불러온다."""
    async with app.state.registry_prepare_lock:
        prepared = app.state.registry_models
        current = prepared.get(model_choice)
        if current is not None and (
            current["status"] != "failed" or time.monotonic() < current["retry_at"]
        ):
            return current["status"]

        task = app.state.registry_load_task
        if task is not None and not task.done():
            return "busy"

        match = re.fullmatch(r"registry-d([1-9][0-9]*)-c([1-9][0-9]*)", model_choice)
        if match is None:
            raise HTTPException(422, "모델 선택값 형식이 올바르지 않습니다.")

        detector_version, classifier_version = match.groups()
        client = MlflowClient(
            tracking_uri=MLFLOW_TRACKING_URI,
            registry_uri=MLFLOW_TRACKING_URI,
        )

        try:
            detectors = await run_in_threadpool(
                ready_model_versions, client, "Zero-Defects"
            )
            classifiers = await run_in_threadpool(
                ready_model_versions, client, "Zero-Defects-Classifier"
            )
        except Exception as exc:
            logger.exception("MLflow 모델 버전 조회 실패")
            raise HTTPException(503, "모델 버전을 확인하지 못했습니다.") from exc

        if detector_version not in detectors or classifier_version not in classifiers:
            raise HTTPException(409, "선택한 모델 버전이 없거나 아직 준비되지 않았습니다.")

        option = {
            "id": model_choice,
            "model_name": f"models:/Zero-Defects/{detector_version}",
            "classifier_name": f"models:/Zero-Defects-Classifier/{classifier_version}",
        }

        prepared.pop(model_choice, None)
        if len(prepared) >= 2:
            del prepared[next(iter(prepared))]

        selection = {**option, "status": "loading"}
        prepared[model_choice] = selection
        app.state.registry_load_task = asyncio.create_task(load_registry_pair(selection))
        return "loading"


async def wait_registry_pair(app, model_choice):
    """화면은 한 서버에서 준비 완료를 받으면 사진을 보내는데, 사진은 다른 서버로 갈 수 있다.
    그 서버에 모델이 없으면 409 로 거절하지 않고 여기서 불러오며 REGISTRY_WAIT 초까지 기다린다."""
    deadline = time.monotonic() + REGISTRY_WAIT
    while await start_registry_pair(app, model_choice) not in ("ready", "failed") and time.monotonic() < deadline:
        await asyncio.sleep(0.5)
    return app.state.registry_models.get(model_choice)


@router.post("/predict")
async def predict(
    request: Request,
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    model_choice: str = Form("champion"),
    user: tuple[int, str] = Depends(require_admin),   # 수동 이미지 검사는 관리자 기능 (목업 V2 · TX08)
):
    user_id, _ = user
    filename = manual_filename(file.filename)   # 수동 검사는 라인 통계와 분리 (line-N/ 접두사 불가)
    started_at = time.perf_counter()

    registry_pair = request.app.state.registry_models.get(model_choice)
    registry = model_choice not in request.app.state.sets and model_choice.startswith("registry-")

    if model_choice not in request.app.state.sets and not registry:
        raise HTTPException(422, "지원하지 않는 모델 선택값입니다.")

    try:
        validate_content_type(file.content_type)
        data = await file.read(MAX_FILE_SIZE + 1)   # 1바이트 더 읽어 크기 초과를 확인한다
        width, height = validate_image(data, MAX_FILE_SIZE)
    except ImageInputError as exc:
        raise HTTPException(exc.status_code, str(exc)) from None

    if registry and (registry_pair is None or registry_pair["status"] != "ready"):
        registry_pair = await wait_registry_pair(request.app, model_choice)
        if registry_pair is None:   # 기다리는 사이 이 서버가 다른 모델에 자리를 내줌 (서버마다 2쌍까지)
            raise HTTPException(503, "모델을 불러오는 중입니다. 잠시 후 다시 시도해 주세요.", headers={"Retry-After": "30"})

    status = (
        registry_pair["status"]
        if registry_pair is not None
        else set_status(request.app, model_choice)
    )

    if status == "loading":
        raise HTTPException(
            status_code=503,
            detail="모델을 불러오는 중입니다. 잠시 후 다시 시도해 주세요.",
            headers={"Retry-After": "30"},
        )

    if status != "ready":
        raise HTTPException(
            status_code=503,
            detail="선택한 모델을 불러오지 못했습니다."
        )

    if registry_pair is not None:
        state = registry_pair
        selected_model_name = registry_pair["model_name"]
        classifier_name = registry_pair["classifier_name"]
    else:
        state = request.app.state.sets[model_choice]
        selected_model_name = state["detector_uri"]
        classifier_name = state["classifier_uri"]

    request_id = str(uuid.uuid4())
    try:
        record, review_required = await run_in_threadpool(
            run_inference, state["detector"], state["classifier"], selected_model_name, classifier_name,
            data, width, height, request_id=request_id, user_id=user_id, filename=filename,
        )
    except Exception:
        logger.exception("Prediction failed")
        raise HTTPException(500, "모델 추론 실패")

    record["model_choice"] = "challenger" if registry_pair is not None else model_choice
    record["total_latency_ms"] = round((time.perf_counter() - started_at) * 1000)
    detected, classified = record["detector"], record["classifier"] or {}
    if review_required:
        # The browser can finalize or cancel as soon as it receives the request ID.
        if not db.ENABLED or not await run_in_threadpool(db.stage_inference_review, record):
            raise HTTPException(503, "재검토 대기 기록을 저장할 수 없습니다.")
    elif db.ENABLED:
        background_tasks.add_task(db.save_inference, record)

    # 이미지 저장을 켠 경우(로컬 실행): 원본 이미지를 요청 ID 이름으로 응답 뒤에 저장 (재학습 데이터용)
    if image_store.ENABLED:
        background_tasks.add_task(image_store.save_image, request_id, data, file.content_type)

    return {
        "id": request_id,
        "filename": filename,
        "model_name": selected_model_name,
        "prediction": record["prediction"],
        "anomaly_score": detected["anomaly_score"],
        "threshold": detected["threshold"],
        "is_anomaly": detected["is_defect"],
        "defect_type": classified.get("defect_type"),
        "classifier_name": classified.get("model_name"),
        "confidence": classified.get("confidence"),
        "boxes": build_boxes(classified.get("regions", []), width, height),
        "review_required": review_required,
    }
