"""경량 로컬 실행 진입점: 기존 추론 API(main.py)에 라인 검사 처리 스레드 하나를 붙인다.

기존 구성은 접수(DB) → Publisher → RabbitMQ → Consumer → 모델 서버로 프로세스 네 개를 거친다.
여기서는 같은 함수(publish_one · process)를 한 스레드에서 차례로 불러, API 가 이미 올려 둔 모델로 검사한다.
작업 상태는 원래도 DB(inspection_jobs)가 기준이라, 재시도 · 중단된 작업 복구 · 정리도 그대로 동작한다.
"""
import json
import logging
import os
import threading
import time
from contextlib import asynccontextmanager

from starlette.concurrency import run_in_threadpool

import db
import pipeline_metrics
from inspection_consumer import process
from job_queue import cleanup, recover_expired, requeue_lost
from main import app
from outbox_publisher import CLEANUP_SECONDS, IDLE_SECONDS, RECOVER_SECONDS, publish_one
from run_inference import run_inference, validate_image

logger = logging.getLogger("lite")
logger.setLevel(logging.INFO)
MAX_FILE_SIZE = 5 * 1024 * 1024


def register_lines(count):
    """라인 시뮬레이터가 보낼 라인을 등록한다 (있으면 그대로 둔다)."""
    with db.connect_db() as conn:
        for number in range(count):
            conn.execute("INSERT INTO production_lines (code, name) VALUES (%s, %s) ON CONFLICT (code) DO NOTHING",
                         (f"line-{number}", f"생산라인 {number + 1}"))


def infer(job, data):
    champion = app.state.sets["champion"]
    width, height = validate_image(data, MAX_FILE_SIZE)
    return run_inference(champion["detector"], champion["classifier"], champion["detector_uri"], champion["classifier_uri"],
                         data, width, height, request_id=str(job["job_id"]), user_id=job["user_id"], filename=job["filename"])


def handle_next(root):
    """예약된 작업 하나를 꺼내 검사한다. 없으면 False."""
    messages = []
    if not publish_one(db, lambda job_id, attempt_no: messages.append(
            json.dumps({"job_id": str(job_id), "attempt_no": attempt_no}))):
        return False
    process(db, root, messages[0], infer)
    return True


def work(stop):
    root = os.environ["INSPECTION_STORAGE_DIR"]
    next_recover = next_cleanup = 0.0
    while not stop.is_set():
        try:
            champion = app.state.sets.get("champion")
            # 분류 모델은 탐지 모델 다음에 올라온다. 올리는 중에 검사하면 결함 종류가 비므로 둘 다 기다린다
            loading = champion and champion["classifier_uri"] and champion["classifier"] is None and not champion["failed"]
            if champion is None or champion["detector"] is None or loading:
                stop.wait(1)
                continue
            if time.monotonic() >= next_recover:
                next_recover = time.monotonic() + RECOVER_SECONDS
                recover_expired(db)
                requeue_lost(db)
            if time.monotonic() >= next_cleanup:
                next_cleanup = time.monotonic() + CLEANUP_SECONDS
                cleanup(db, root)
            if not handle_next(root):
                stop.wait(IDLE_SECONDS)
        except Exception:
            logger.exception("라인 검사 처리 오류, 잠시 뒤 다시 시도")
            stop.wait(2)


api_lifespan = app.router.lifespan_context


@asynccontextmanager
async def lifespan(application):
    register_lines(int(os.getenv("LITE_LINES", "2")))
    pipeline_metrics.init_consumer()
    pipeline_metrics.init_publisher(db)
    stop = threading.Event()
    async with api_lifespan(application) as state:
        worker = threading.Thread(target=work, args=(stop,), name="lite-worker", daemon=True)
        worker.start()
        yield state
        stop.set()
        await run_in_threadpool(worker.join, 5)   # 하던 검사를 끝낸다. 못 끝내면 다음 실행 때 복구된다


app.router.lifespan_context = lifespan
