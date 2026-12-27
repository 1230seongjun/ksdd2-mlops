"""모델 서버(model_server.py)를 부르는 쪽. 추론 API 와 Consumer 가 쓴다.

MODEL_SERVER_URL 이 비어 있으면 모델 서버를 쓰지 않고, 예전처럼 각자 모델을 올린다.
"""
import asyncio
import json
import os
import urllib.request

from starlette.concurrency import run_in_threadpool

MODEL_SERVER_URL = os.getenv("MODEL_SERVER_URL", "").rstrip("/")
INFER_TIMEOUT = 20    # 검사 한 장을 기다리는 시간. Consumer 의 임대 시간(30초)보다 짧아야 한다
CHECK_SECONDS = 30    # 추론 API 가 모델 서버 상태를 확인하는 간격


def ready():
    """검사를 받을 수 있는 모델 서버가 하나라도 있으면 True."""
    try:
        with urllib.request.urlopen(MODEL_SERVER_URL + "/ready", timeout=3):
            return True
    except OSError:
        return False


def infer(data):
    """사진을 검사해 (저장할 기록, 재검토 필요 여부)를 돌려준다."""
    request = urllib.request.Request(MODEL_SERVER_URL + "/infer", data=data, headers={"Content-Type": "application/octet-stream"})
    with urllib.request.urlopen(request, timeout=INFER_TIMEOUT) as response:
        result = json.load(response)
    return result["record"], result["review_required"]


async def watch(app):
    """추론 API 에서 돈다. 모델 서버가 두 번 잇달아 답하지 않으면 화면에 모델 실패 알림(alerts.py)이 뜬다."""
    misses = 0
    while True:
        misses = 0 if await run_in_threadpool(ready) else misses + 1
        app.state.sets["champion"]["failed"] = misses >= 2
        await asyncio.sleep(CHECK_SECONDS)
