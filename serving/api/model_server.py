"""모델 서버 진입점: 모델을 올리고 검사만 한다. 로그인 · 이력 · 라인 · 재학습은 추론 API(main.py)에 있다.

  sh /app/local/start-model.sh
화면 검사(/predict · /models · /health)는 nginx 가 보내고, 라인 사진(/infer)은 Consumer 가 보낸다.
"""
import logging

from fastapi import FastAPI, HTTPException, Request
from starlette.concurrency import run_in_threadpool

import metrics
import obs_metrics
import time
from model_state import lifespan
from routes import inspection, system
from run_inference import ImageInputError, run_inference, validate_image

logging.basicConfig(format="%(asctime)s %(levelname)s %(name)s: %(message)s")

app = FastAPI(title="DefectCatch Model Server", lifespan=lifespan)
app.middleware("http")(metrics.record_predict_metrics)
app.middleware("http")(obs_metrics.record_infer_metrics)   # TX15 /infer 지표
obs_metrics.register_model_ready(app)
for module in (metrics, system, inspection):
    app.include_router(module.router)


@app.post("/infer")
async def infer(request: Request):
    """사진 한 장을 운영 모델로 검사해 저장할 기록을 돌려준다. 저장은 Consumer 가 한다. nginx 는 이 주소로 보내지 않는다."""
    data = await request.body()
    champion = request.app.state.sets["champion"]
    if champion["detector"] is None:
        raise HTTPException(503, "모델을 불러오는 중입니다.")
    try:
        width, height = validate_image(data, inspection.MAX_FILE_SIZE)
    except ImageInputError as exc:
        raise HTTPException(exc.status_code, str(exc)) from None
    started = time.perf_counter()
    record, review_required = await run_in_threadpool(
        run_inference, champion["detector"], champion["classifier"], champion["detector_uri"], champion["classifier_uri"],
        data, width, height, request_id=None, user_id=None, filename=None,
    )
    obs_metrics.observe_inference(time.perf_counter() - started, record)
    return {"record": record, "review_required": review_required}
