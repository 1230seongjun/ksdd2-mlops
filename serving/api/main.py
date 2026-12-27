"""추론 API 진입점: 앱을 만들고 라우터를 붙인다. 기능별 코드는 routes/ 에 있다.

routes/ 파일 하나 = 화면 탭 하나:
  inspection.py  이미지 검사      history.py  검사 이력      monitoring.py  모니터링 (장애 주입: chaos.py)
  lines.py       라인 모니터      training.py 재학습         invite.py      작업자 초대
  retrain.py     재학습 탭의 일정 · 실행 기록 · 모델 승격(카나리) (계산은 retrain_engine.py)
  공통: auth.py(로그인 · 로그아웃 · 내 정보) · system.py(/health · /ready) · alerts.py(알림 배너, 루트)
그 밖: deps.py(로그인 · 관리자 확인) · model_state.py(모델 로딩) · metrics.py(Prometheus)
새 탭을 만들면: routes/<탭>.py 에 router = APIRouter() → 아래 ROUTERS 에 이름 추가
"""
import logging
import os

from fastapi import FastAPI

import alerts
import incidents
import metrics
import obs_metrics
import retrain_engine
from deps import get_current_user
from model_state import lifespan
from routes import auth, chaos, history, inspection, invite, lines, llm, monitoring, retrain, system, training
from routes.training import call_training_gpu

logging.basicConfig(format="%(asctime)s %(levelname)s %(name)s: %(message)s")

app = FastAPI(
    title="DefectCatch API",
    lifespan=lifespan
)

app.middleware("http")(metrics.record_predict_metrics)
app.middleware("http")(obs_metrics.record_http_metrics)   # TX15 API HTTP 공통 지표
app.include_router(metrics.router)

ROUTERS = (system, auth, inspection, history, monitoring, chaos, lines, training, invite, llm, retrain)
for module in ROUTERS:
    app.include_router(module.router)

if os.getenv("ZD_LOCAL_DEMO") == "1" and "KUBERNETES_SERVICE_HOST" not in os.environ:
    from routes import runner_demo
    app.include_router(runner_demo.router)

if os.getenv("KUBERNETES_SERVICE_HOST"):
    from routes import worker04
    if worker04.in_stage():
        app.include_router(worker04.router)

alerts.register(app, get_current_user, call_training_gpu)
# TX27: 경보 · 이벤트 → 장애 기록 동기화 (INCIDENT_SYNC_SECONDS, 0 이면 끔). 모니터링 API 의 인벤토리 캐시를 같이 쓴다.
incidents.start_background(monitoring.inventory)
# 재학습 일정 실행 · 카나리 판단 (RETRAIN_SCHEDULER=on 인 환경만: features/retrain)
retrain_engine.start_background()
