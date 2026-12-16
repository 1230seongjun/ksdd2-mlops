"""비동기 검사의 이미지 확인과 모델 실행. 이미지 확인은 접수 API 와 Consumer 가 같이 쓰고, 모델 실행은 Consumer 만 쓴다."""

import logging
import time
from io import BytesIO

from PIL import Image, UnidentifiedImageError

from model_service import build_boxes, run_model

logger = logging.getLogger(__name__)
DEFECT_TYPES = {"brown", "black", "blue", "surface"}   # routes/inspection.py 와 같은 값


class ImageInputError(Exception):
    def __init__(self, status_code, detail):
        super().__init__(detail)
        self.status_code = status_code


def validate_content_type(content_type):
    if content_type not in ("image/jpeg", "image/png"):
        raise ImageInputError(415, "JPEG 또는 PNG만 지원합니다.")


def validate_image(data, max_file_size):
    if not data:
        raise ImageInputError(400, "빈 파일입니다.")

    if len(data) > max_file_size:
        raise ImageInputError(413, "파일 크기 초과")

    try:
        with Image.open(BytesIO(data)) as image:
            if image.format not in ("JPEG", "PNG"):
                raise ValueError("지원하지 않는 이미지 형식")

            image.verify()
            width, height = image.size

            if image.size != (184, 597):
                raise ImageInputError(
                    422,
                    "이미지 크기가 맞지 않습니다. "
                    "필요 크기: 가로 184px × 세로 597px, "
                    f"입력 크기: 가로 {width}px × 세로 {height}px",
                )

    except (
        UnidentifiedImageError,
        OSError,
        ValueError,
        Image.DecompressionBombError,
    ):
        raise ImageInputError(400, "올바른 이미지가 아닙니다.")

    return width, height


def run_inference(detector, classifier, detector_uri, classifier_uri, data, width, height, *, request_id, user_id, filename):
    """모델 두 개를 돌려 (DB 에 저장할 기록, 재검토 필요 여부)를 돌려준다.

    routes/inspection.py 의 /predict 와 같은 규칙이다. 한쪽을 바꾸면 다른 쪽도 같이 바꿔야 한다.
    """
    started = time.perf_counter()
    result = run_model(detector, "tensor_v1", data)
    detector_ms = round((time.perf_counter() - started) * 1000)
    prediction = "defect" if result["is_anomaly"] else "normal"

    classified = None
    if result["is_anomaly"] and classifier is not None:
        classifier_started = time.perf_counter()
        try:
            defect = run_model(classifier, "classifier_v1", data)
            classified = {
                "model_name": classifier_uri,
                "defect_type": defect["defect_type"],
                "confidence": defect["confidence"],
                "regions": defect["regions"],
                "latency_ms": round((time.perf_counter() - classifier_started) * 1000),
            }
        except Exception:   # 분류가 실패해도 판정 결과는 저장한다
            logger.exception("Defect classification failed")

    boxes = build_boxes(classified["regions"] if classified else [], width, height)
    review_required = prediction == "defect" and (
        not boxes or classified["defect_type"] not in DEFECT_TYPES
    )
    return {
        "id": request_id,
        "user_id": user_id,
        "filename": filename,
        "model_choice": "champion",
        "prediction": prediction,
        "total_latency_ms": round((time.perf_counter() - started) * 1000),
        "detector": {
            "model_name": detector_uri,
            "anomaly_score": result["anomaly_score"],
            "threshold": result["threshold"],
            "is_defect": result["is_anomaly"],
            "latency_ms": detector_ms,
        },
        "classifier": classified,
    }, review_required
