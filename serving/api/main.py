"""추론 API 진입점: 앱을 만들고 라우터를 붙인다. 기능별 코드는 routes/ 에 있다.

routes/ 파일 하나 = 화면 탭 하나:
  inspection.py  이미지 검사      history.py  검사 이력      monitoring.py  모니터링 (장애 주입: chaos.py)
  lines.py       라인 모니터      training.py 재학습         invite.py      작업자 초대
  공통: auth.py(로그인 · 로그아웃 · 내 정보) · system.py(/health · /ready) · alerts.py(알림 배너, 루트)
그 밖: deps.py(로그인 · 관리자 확인) · model_state.py(모델 로딩) · metrics.py(Prometheus)
새 탭을 만들면: routes/<탭>.py 에 router = APIRouter() → 아래 ROUTERS 에 이름 추가
"""
import logging

from fastapi import FastAPI

import alerts
import incidents
import metrics
from deps import get_current_user
from model_state import lifespan
from routes import auth, chaos, history, inspection, invite, lines, llm, monitoring, system, training
from routes.training import call_training_gpu

logging.basicConfig(format="%(asctime)s %(levelname)s %(name)s: %(message)s")

app = FastAPI(
    title="DefectCatch API",
    lifespan=lifespan
)

app.middleware("http")(metrics.record_predict_metrics)
app.include_router(metrics.router)

ROUTERS = (system, auth, inspection, history, monitoring, chaos, lines, training, invite, llm)
for module in ROUTERS:
    app.include_router(module.router)

alerts.register(app, get_current_user, call_training_gpu)
# TX27: 경보 · 이벤트 → 장애 기록 동기화 (INCIDENT_SYNC_SECONDS, 0 이면 끔). 모니터링 API 의 인벤토리 캐시를 같이 쓴다.
incidents.start_background(monitoring.inventory)
