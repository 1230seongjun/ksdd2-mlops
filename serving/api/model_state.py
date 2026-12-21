"""모델 설정 · 로딩 상태 · MLflow 레지스트리 조회. 라우터(routes/models.py · routes/predict.py)와 main.py 의 lifespan 이 같이 쓴다."""
import asyncio
import logging
import os
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI
from mlflow import MlflowClient
from starlette.concurrency import run_in_threadpool

import model_client
from model_service import load_model

logger = logging.getLogger(__name__)
logger.setLevel(logging.INFO)

MLFLOW_TRACKING_URI = os.getenv(
    "MLFLOW_TRACKING_URI",
    "http://mlflow:5000"
)

MODEL_URI = os.getenv("MODEL_URI", "").strip()

# 결함 종류 분류 모델은 선택 사항이다. 비어 있거나 로드에 실패하면 종류 없이 동작한다.
CLASSIFIER_MODEL_URI = os.getenv("CLASSIFIER_MODEL_URI", "").strip()

# 신규 모델은 운영 모델과 나란히 올려 두고 고를 수 있게 한다. 비어 있으면 선택지에 나오지 않는다.
CHALLENGER_MODEL_URI = os.getenv("CHALLENGER_MODEL_URI", "").strip()
CHALLENGER_CLASSIFIER_MODEL_URI = os.getenv(
    "CHALLENGER_CLASSIFIER_MODEL_URI",
    ""
).strip()

# 신규 모델은 분류까지 올라와야 선택할 수 있고, 운영 모델은 분류 없이도 동작한다.
MODEL_SETS = {
    "champion": {
        "label": "운영 모델",
        "detector_uri": MODEL_URI,
        "classifier_uri": CLASSIFIER_MODEL_URI,
        "require_classifier": False,
    },
}

if CHALLENGER_MODEL_URI:
    MODEL_SETS["challenger"] = {
        "label": "신규 모델",
        "detector_uri": CHALLENGER_MODEL_URI,
        "classifier_uri": CHALLENGER_CLASSIFIER_MODEL_URI,
        "require_classifier": True,
    }


DETECTOR_NAME = "Zero-Defects"
CLASSIFIER_NAME = "Zero-Defects-Classifier"

# 카나리 모델 서버(features/retrain)만 canary 로 설정한다. 이 별칭이 있으면 운영 모델 자리에 그 모델을 올리고, 없으면 @champion 을 쓴다.
CANARY_ALIAS = os.getenv("CANARY_ALIAS", "").strip()
# 판단 시각이 이만큼 지나도 카나리가 끝나지 않으면(실행기 · api 가 멈춤) 카나리 서버가 스스로 운영 모델로 돌아간다
CANARY_GRACE_SECONDS = int(os.getenv("CANARY_GRACE_SECONDS", "180"))
MODEL_POLL_INTERVAL = int(os.getenv("MODEL_POLL_INTERVAL", "30"))


def make_slot(key: str, detector_uri: str, classifier_uri: str, *, detector=None, classifier=None, failed=False):
    return {
        "label": "운영 모델" if key == "champion" else "신규 모델",
        "detector_uri": detector_uri,
        "classifier_uri": classifier_uri,
        "require_classifier": key == "challenger",
        "detector": detector,
        "classifier": classifier,
        "failed": failed,
    }


def set_status(app: FastAPI, key: str):
    state = app.state.sets[key]

    if state["detector"] is not None:
        needs_classifier = state["require_classifier"] and state["classifier_uri"]

        if not needs_classifier or state["classifier"] is not None:
            return "ready"

    return "failed" if state["failed"] else "loading"


async def load_part(app: FastAPI, key: str, role: str, uri: str):
    started = time.perf_counter()

    try:
        app.state.sets[key][role] = await run_in_threadpool(
            load_model,
            MLFLOW_TRACKING_URI,
            uri
        )

        logger.info(
            "Model loaded: %s %s %s (%.0fs)",
            key,
            role,
            uri,
            time.perf_counter() - started
        )

    except Exception:
        app.state.sets[key]["failed"] = True
        logger.exception("Model loading failed: %s %s %s", key, role, uri)


# 한 번에 하나씩 올려 다운로드와 메모리 사용이 겹치지 않게 한다.
async def load_in_background(app: FastAPI):
    for key in list(app.state.sets):
        state = app.state.sets[key]
        for role in ("detector", "classifier"):
            uri = state[f"{role}_uri"]

            if uri and state[role] is None and not state["failed"]:
                await load_part(app, key, role, uri)


def resolve_alias_pair(client: MlflowClient, alias: str) -> tuple[str, str] | None:
    """MLflow 별칭(@champion / @challenger)을 실제 숫자 버전 URI 쌍으로 풀어 돌려준다."""
    try:
        detector_version = client.get_model_version_by_alias(DETECTOR_NAME, alias)
        if detector_version.status != "READY":
            return None
        detector_uri = f"models:/{DETECTOR_NAME}/{detector_version.version}"
    except Exception:
        return None

    classifier_uri = ""
    try:
        classifier_version = client.get_model_version_by_alias(CLASSIFIER_NAME, alias)
        if classifier_version.status == "READY":
            classifier_uri = f"models:/{CLASSIFIER_NAME}/{classifier_version.version}"
    except Exception:
        pass

    return detector_uri, classifier_uri


def canary_active() -> bool:
    """카나리 서버 전용. 진행 중인 카나리(029 model_rollouts)가 있고 판단 시각 + CANARY_GRACE_SECONDS 가 안 지났을 때만 True.
    읽기 전용 연결로 조회만 한다. 표가 없거나 DB 에 못 붙으면 False (= 운영 모델로)."""
    import db   # 카나리 서버에서만 쓰므로 여기서 불러온다

    try:
        with db.connect_db() as conn:
            conn.read_only = True
            row = conn.execute(
                "SELECT decide_at + make_interval(secs => %s) > now() FROM model_rollouts WHERE status = 'canary'",
                (CANARY_GRACE_SECONDS,),
            ).fetchone()
        return bool(row and row[0])
    except Exception:
        logger.warning("카나리 상태를 확인하지 못해 운영 모델을 씁니다")
        return False


def resolve_served_pair(client: MlflowClient, alias: str) -> tuple[str, str] | None:
    if alias == "champion" and CANARY_ALIAS:
        if canary_active():
            return resolve_alias_pair(client, CANARY_ALIAS) or resolve_alias_pair(client, "champion")
        return resolve_alias_pair(client, "champion")
    return resolve_alias_pair(client, alias)


async def sync_alias_slot(app: FastAPI, alias: str) -> None:
    client = MlflowClient(
        tracking_uri=MLFLOW_TRACKING_URI,
        registry_uri=MLFLOW_TRACKING_URI,
    )
    pair = await run_in_threadpool(resolve_served_pair, client, alias)

    if pair is None:
        if alias == "challenger":
            app.state.sets.pop("challenger", None)
        return

    detector_uri, classifier_uri = pair
    current = app.state.sets.get(alias)
    if (
        current is not None
        and current["detector_uri"] == detector_uri
        and current["classifier_uri"] == classifier_uri
        and current["detector"] is not None
        and (not classifier_uri or current["classifier"] is not None)
    ):
        return

    try:
        new_detector = await run_in_threadpool(load_model, MLFLOW_TRACKING_URI, detector_uri)
        new_classifier = None
        if classifier_uri:
            try:
                new_classifier = await run_in_threadpool(load_model, MLFLOW_TRACKING_URI, classifier_uri)
            except Exception:
                if alias == "challenger":
                    raise
                logger.exception("Classifier reload failed: %s %s", alias, classifier_uri)

        app.state.sets[alias] = make_slot(
            alias,
            detector_uri,
            classifier_uri,
            detector=new_detector,
            classifier=new_classifier,
        )
        logger.info("Model hot-swapped: %s -> %s + %s", alias, detector_uri, classifier_uri or "-")
    except Exception:
        logger.exception("Model hot-swap failed: %s -> %s", alias, detector_uri)


async def load_and_poll(app: FastAPI):
    await load_in_background(app)
    if "challenger" not in app.state.sets:
        try:
            await sync_alias_slot(app, "challenger")
        except Exception:
            logger.exception("Initial challenger alias check failed")

    if MODEL_POLL_INTERVAL <= 0:
        return

    while True:
        await asyncio.sleep(MODEL_POLL_INTERVAL)
        for alias in ("champion", "challenger"):
            try:
                await sync_alias_slot(app, alias)
            except Exception:
                logger.exception("Alias poll error: %s", alias)


@asynccontextmanager
async def lifespan(app: FastAPI):

    app.state.sets = {
        key: make_slot(key, spec["detector_uri"], spec["classifier_uri"])
        for key, spec in MODEL_SETS.items()
    }
    app.state.registry_models = {}
    app.state.registry_load_task = None
    app.state.registry_prepare_lock = asyncio.Lock()
    # 모델은 모두 백그라운드에서 올린다. 모델 파일을 받는 동안에도 로그인 · 화면 · 이력 조회는 바로 되고,
    # 검사는 모델이 준비될 때까지 503 "모델을 불러오는 중"으로 답한다. 준비 여부는 /ready 가 알려 준다.
    # (예전에는 기본 이상 탐지 모델을 다 받을 때까지 서버가 요청을 받지 않아 로그인까지 502 로 실패했다)
    # MODEL_SERVER_URL 이 있으면 검사는 모델 서버가 하므로 여기서는 올리지 않고 상태만 확인한다.
    loading_task = asyncio.create_task(model_client.watch(app) if model_client.MODEL_SERVER_URL else load_and_poll(app))

    yield

    loading_task.cancel()
    if app.state.registry_load_task is not None:
        app.state.registry_load_task.cancel()
    app.state.sets = {}


def ready_model_versions(client, model_name, *, ready_only=True):
    versions = {}
    page_token = None

    while True:
        page = client.search_model_versions(
            filter_string=f"name = '{model_name}'",
            max_results=100,
            page_token=page_token,
        )

        for model in page:
            if not ready_only or model.status == "READY":
                versions[model.version] = model

        page_token = page.token
        if not page_token:
            return versions


def registry_model_options(active_sets=None):
    client = MlflowClient(
        tracking_uri=MLFLOW_TRACKING_URI,
        registry_uri=MLFLOW_TRACKING_URI,
    )
    detectors = ready_model_versions(client, "Zero-Defects")
    classifiers = ready_model_versions(client, "Zero-Defects-Classifier")
    source_sets = active_sets if active_sets is not None else MODEL_SETS
    configured_pairs = {
        (spec["detector_uri"], spec["classifier_uri"])
        for spec in source_sets.values()
    }

    options = []
    for detector_version in sorted(detectors, key=int, reverse=True):
        tags = detectors[detector_version].tags
        classifier_version = tags.get("classifier_version")
        if tags.get("ui_selectable") != "true" or classifier_version not in classifiers:
            continue

        detector_uri = f"models:/Zero-Defects/{detector_version}"
        classifier_uri = f"models:/Zero-Defects-Classifier/{classifier_version}"
        if (detector_uri, classifier_uri) in configured_pairs:
            continue

        options.append({
            "id": f"registry-d{detector_version}-c{classifier_version}",
            "label": f"Detector v{detector_version} + Classifier v{classifier_version}",
            "model_name": detector_uri,
            "classifier_name": classifier_uri,
            "status": "available",
        })

    return options


async def load_registry_pair(selection):
    try:
        selection["detector"] = await run_in_threadpool(
            load_model, MLFLOW_TRACKING_URI, selection["model_name"]
        )
        selection["classifier"] = await run_in_threadpool(
            load_model, MLFLOW_TRACKING_URI, selection["classifier_name"]
        )
        selection["status"] = "ready"
    except Exception:
        selection["status"] = "failed"
        selection["retry_at"] = time.monotonic() + 30
        logger.exception("선택 모델 로드 실패: %s", selection["id"])
