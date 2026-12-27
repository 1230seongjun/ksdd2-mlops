"""LLM 전용 API (llm-api 파드). 같은 이미지에서 LLM 라우터만 띄운다.

검사 API(main.py)와 나눈 이유: LLM 질문이 몰리거나 응답(SSE)이 길어져도 검사 · 로그인 · 이력 조회에 영향을 주지 않게.
- 모델을 올리지 않는다 (model_state.lifespan 없음). 경보 · 장애 동기화 스레드 · 재학습 같은 백그라운드 작업도 돌리지 않는다.
- nginx 의 /api/llm/ 만 Service llm-api 로 온다. 이 파드가 없는 환경(prod · 로컬)에서는 Service llm-api 가 api 파드를 가리키고,
  main.py 에도 같은 LLM 라우터가 있으므로 지금과 똑같이 동작한다.
"""
import logging

from fastapi import FastAPI

from routes import llm

logging.basicConfig(format="%(asctime)s %(levelname)s %(name)s: %(message)s")

app = FastAPI(title="ZeroDefect LLM API")
app.include_router(llm.router)


# main.py 의 /ready 는 모델이 올라왔는지 보므로 여기서는 쓰지 않는다. 프로세스가 요청을 받으면 준비된 것
@app.get("/ready")
def ready():
    return {"status": "ready"}
