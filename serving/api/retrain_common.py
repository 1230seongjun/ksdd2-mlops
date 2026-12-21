"""[재학습] 여러 파일이 같이 쓰는 설정 · 도구: 실행기 켜짐 여부, 시각, DB 잠금, MLflow 별칭 읽기. 전체 설명은 retrain_engine.py."""
import logging
import os
from datetime import datetime
from zoneinfo import ZoneInfo

from fastapi import HTTPException

from model_state import CLASSIFIER_NAME, DETECTOR_NAME, MLFLOW_TRACKING_URI

log = logging.getLogger(__name__)
log.setLevel(logging.INFO)

ENABLED = os.getenv("RETRAIN_SCHEDULER", "").strip().lower() == "on"

KST = ZoneInfo("Asia/Seoul")
LOCK_KEY = "retrain-tick"   # 백그라운드와 버튼 처리가 같이 쓰는 DB 잠금 이름
MODELS = {"detector": DETECTOR_NAME, "classifier": CLASSIFIER_NAME}


# ---------------------------------------------------------------- 공통
def now():
    return datetime.now(KST)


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


def require_enabled():
    """실행기가 꺼진 곳(카나리 서버 · 일정 판단이 없는 환경)에서는 바꾸는 요청을 받지 않는다."""
    if not ENABLED:
        raise HTTPException(503, "재학습 기능이 꺼져 있습니다 (RETRAIN_SCHEDULER).")
