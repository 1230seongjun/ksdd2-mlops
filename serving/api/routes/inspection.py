"""[이미지 검사 탭] 모델 버전 · 선택지 · 준비, 이미지 검사(/predict). 화면: inspection.js
검사 흐름: 파일 확인 → 모델 선택 → 이상 탐지 → 결함 분류 → 기록 저장."""
import asyncio
import logging
import re
import time
import uuid
from io import BytesIO

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, Request, UploadFile
from mlflow import MlflowClient
from PIL import Image, UnidentifiedImageError
from starlette.concurrency import run_in_threadpool

import db
import image_store
from deps import get_current_user
from model_service import build_boxes, run_model
from model_state import (
    MLFLOW_TRACKING_URI,
    MODEL_SETS,
    load_registry_pair,
    ready_model_versions,
    registry_model_options,
    set_status,
)

logger = logging.getLogger(__name__)
logger.setLevel(logging.INFO)
router = APIRouter()


MAX_FILE_SIZE = 5 * 1024 * 1024

DETECTOR_CONTRACT = "tensor_v1"
CLASSIFIER_CONTRACT = "classifier_v1"


DEFECT_TYPES = {"brown", "black", "blue", "surface"}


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
    async with request.app.state.registry_prepare_lock:
        prepared = request.app.state.registry_models
        current = prepared.get(model_choice)
        if current is not None and (
            current["status"] != "failed" or time.monotonic() < current["retry_at"]
        ):
            return {"status": current["status"]}

        task = request.app.state.registry_load_task
        if task is not None and not task.done():
            return {"status": "busy"}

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
        request.app.state.registry_load_task = asyncio.create_task(load_registry_pair(selection))
        return {"status": "loading"}


@router.post("/predict")
async def predict(
    request: Request,
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    model_choice: str = Form("champion"),
    user: tuple[int, str] = Depends(get_current_user),
):
    user_id, _ = user
    started_at = time.perf_counter()

    registry_pair = request.app.state.registry_models.get(model_choice)

    if model_choice not in request.app.state.sets and registry_pair is None:
        if model_choice.startswith("registry-"):
            raise HTTPException(409, "선택한 모델을 먼저 준비해 주세요.")
        raise HTTPException(422, "지원하지 않는 모델 선택값입니다.")

    if file.content_type not in (
        "image/jpeg",
        "image/png"
    ):
        raise HTTPException(
            status_code=415,
            detail="JPEG 또는 PNG만 지원합니다."
        )

    # 최대 허용 크기보다 1바이트 더 읽어 초과 여부 확인
    data = await file.read(MAX_FILE_SIZE + 1)

    if not data:
        raise HTTPException(
            status_code=400,
            detail="빈 파일입니다."
        )

    if len(data) > MAX_FILE_SIZE:
        raise HTTPException(
            status_code=413,
            detail="파일 크기 초과"
        )

    try:
        with Image.open(BytesIO(data)) as image:

            if image.format not in ("JPEG", "PNG"):
                raise ValueError("지원하지 않는 이미지 형식")

            image.verify()

            # image.size 순서는 (가로, 세로)
            
            width, height = image.size
            if image.size != (184, 597):

                raise HTTPException(
                    status_code=422,
                    detail=(
                        "이미지 크기가 맞지 않습니다. "
                        "필요 크기: 가로 184px × 세로 597px, "
                        f"입력 크기: 가로 {width}px × 세로 {height}px"
                    ),
                )

    except (
        UnidentifiedImageError,
        OSError,
        ValueError,
        Image.DecompressionBombError,
    ):
        raise HTTPException(
            status_code=400,
            detail="올바른 이미지가 아닙니다."
        )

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

    selected_model = state["detector"]
    classifier = state["classifier"]

    detector_started = time.perf_counter()

    try:
        result = await run_in_threadpool(
            run_model,
            selected_model,
            DETECTOR_CONTRACT,
            data,
        )
    except Exception:
        logger.exception("Prediction failed")

        raise HTTPException(
            status_code=500,
            detail="모델 추론 실패"
        )

    detector_ms = round((time.perf_counter() - detector_started) * 1000)

    prediction = (
        "defect"
        if result["is_anomaly"]
        else "normal"
    )

    # 분류가 실패해도 판정 결과는 그대로 반환한다.
    defect = {
        "defect_type": None,
        "defect_subtype": None,
        "confidence": None,
        "regions": [],
    }
    classified = False
    classifier_ms = None

    if result["is_anomaly"] and classifier is not None:
        classifier_started = time.perf_counter()

        try:
            defect = await run_in_threadpool(
                run_model,
                classifier,
                CLASSIFIER_CONTRACT,
                data,
            )
            classified = True
            classifier_ms = round(
                (time.perf_counter() - classifier_started) * 1000
            )
        except Exception:
            logger.exception("Defect classification failed")

    request_id = str(uuid.uuid4())

    boxes = build_boxes(defect["regions"], width, height)
    review_required = prediction == "defect" and (
        not boxes or defect["defect_type"] not in DEFECT_TYPES
    )
    record = {
        "id": request_id,
        "user_id": user_id,
        "filename": file.filename or "",
        "model_choice": "challenger" if registry_pair is not None else model_choice,
        "prediction": prediction,
        "total_latency_ms": round((time.perf_counter() - started_at) * 1000),
        "detector": {
            "model_name": selected_model_name,
            "anomaly_score": result["anomaly_score"],
            "threshold": result["threshold"],
            "is_defect": result["is_anomaly"],
            "latency_ms": detector_ms,
        },
        "classifier": {
            "model_name": classifier_name,
            "defect_type": defect["defect_type"],
            "confidence": defect["confidence"],
            "regions": defect["regions"],
            "latency_ms": classifier_ms,
        } if classified else None,
    }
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
        "filename": file.filename,
        "model_name": selected_model_name,
        "prediction": prediction,
        "anomaly_score": result["anomaly_score"],
        "threshold": result["threshold"],
        "is_anomaly": result["is_anomaly"],
        "defect_type": defect["defect_type"],
        "defect_subtype": defect["defect_subtype"],
        "classifier_name": classifier_name if classified else None,
        "confidence": defect["confidence"],
        "boxes": boxes,
        "review_required": review_required,
    }
