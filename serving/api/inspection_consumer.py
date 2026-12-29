"""비동기 검사 Consumer: 큐에서 작업을 하나씩 꺼내 검사하고 결과를 저장한다.

  sh /app/local/start-consumer.sh      환경변수: RABBITMQ_URL, INSPECTION_STORAGE_DIR, INFERENCE_DB_*, MLFLOW_TRACKING_URI
여러 개를 띄워도 된다. 검사 중에 죽으면 임대 시간이 지난 뒤 Publisher 가 작업을 다시 예약한다.
결과는 동기 검사(/predict)와 같은 테이블에 저장해서 검사 이력 · 라인 모니터 · 재검토에 똑같이 보인다.
"""
import json
import logging
import os
import signal
import threading
import time
from pathlib import Path
from uuid import UUID, uuid4

from psycopg.types.json import Jsonb

import db
import image_store
import model_client
import obs_metrics   # TX15 모델 호출 결과 지표
import pipeline_metrics as pm   # TX15 지표 (검사 로직과 무관)
from job_images import ImageIntegrityError, image_relative_path, read_image
from job_queue import QUEUE, close, open_channel, retry_or_fail
from run_inference import ImageInputError, run_inference, validate_image

logger = logging.getLogger("inspection_consumer")
MAX_FILE_SIZE = 5 * 1024 * 1024
LEASE_SECONDS = int(os.getenv("INSPECTION_LEASE_SECONDS", "30"))   # 이 시간 안에 못 끝내면 죽은 것으로 본다
MODEL_CHECK_SECONDS = 30   # 운영 모델이 바뀌었는지 확인하는 간격 (API 의 MODEL_POLL_INTERVAL 과 같음)
IMAGE_WAIT_SECONDS = 5   # 방금 저장된 사진이 다른 노드에서 보일 때까지 기다리는 시간

# 내가 맡은 작업이 맞고 임대 시간도 남았을 때만 결과를 쓴다 (늦게 끝난 검사가 덮어쓰지 않게)
MINE = "job_id = %s AND status = 'RUNNING' AND claim_token = %s AND lease_until > clock_timestamp()"


def claim_job(db, job_id, attempt_no):
    """작업을 RUNNING 으로 바꾸고 정보를 돌려준다. 이미 끝났거나 다른 Consumer 가 맡았으면 None."""
    with db.connect_db() as conn:
        # Publisher 가 QUEUED 로 커밋하기 전에 메시지를 받을 수 있어, 상태 조건 없이 잡고 기다린 뒤 확인한다
        row = conn.execute("SELECT status, attempt_count, max_attempts, user_id, filename, content_sha256 "
                           "FROM inspection_jobs WHERE job_id = %s FOR UPDATE", (job_id,)).fetchone()
        if row is None or row[0] != "QUEUED" or attempt_no != row[1] + 1:
            return None
        token = uuid4()
        conn.execute("UPDATE inspection_jobs SET status = 'RUNNING', attempt_count = %s, claim_token = %s, "
                     "started_at = now(), updated_at = now(), lease_until = clock_timestamp() + %s * interval '1 second' "
                     "WHERE job_id = %s", (attempt_no, token, LEASE_SECONDS, job_id))
    return {"job_id": job_id, "attempt_no": attempt_no, "token": token, "max_attempts": row[2],
            "user_id": row[3], "filename": row[4], "digest": row[5]}


def complete_job(db, job, record, review_required):
    """검사 결과와 작업 완료를 한 번에 저장한다. 하나라도 실패하면 둘 다 취소된다."""
    with db.connect_db() as conn:
        if conn.execute(f"SELECT 1 FROM inspection_jobs WHERE {MINE} FOR UPDATE", (job["job_id"], job["token"])).fetchone() is None:
            return False
        if review_required:
            conn.execute("INSERT INTO inference_review_queue (request_id, user_id, payload) VALUES (%s, %s, %s)",
                         (record["id"], record["user_id"], Jsonb(record)))
        else:
            db.insert_inference(conn, record)
        conn.execute("UPDATE inspection_jobs SET status = 'COMPLETED', completed_at = now(), updated_at = now(), "
                     "claim_token = NULL, lease_until = NULL, last_error = NULL WHERE job_id = %s", (job["job_id"],))
    return True


def fail_job(db, job, error, permanent=False):
    with db.connect_db() as conn:
        if conn.execute(f"SELECT 1 FROM inspection_jobs WHERE {MINE} FOR UPDATE", (job["job_id"], job["token"])).fetchone():
            return retry_or_fail(conn, job["job_id"], job["attempt_no"], job["max_attempts"], error, permanent=permanent)


def read_photo(root, job):
    """대기 사진을 읽는다. 공유 저장소라 API 가 방금 저장한 사진이 잠깐 안 보이거나 빈 파일로 보일 수 있어 다시 읽어 본다."""
    deadline = time.monotonic() + IMAGE_WAIT_SECONDS
    while True:
        try:
            return read_image(root, job["job_id"], job["digest"], MAX_FILE_SIZE)
        except (FileNotFoundError, ImageIntegrityError):
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.2)


def process(db, root, body, infer):
    """메시지 하나를 처리한다. DB 오류는 그대로 올려서 메시지가 큐로 돌아가게 한다."""
    try:
        message = json.loads(body)
        job_id, attempt_no = UUID(message["job_id"]), int(message["attempt_no"])
    except (ValueError, TypeError, KeyError, AttributeError):
        logger.warning("형식이 잘못된 메시지를 버림")
        pm.consumer_messages.labels("invalid").inc()
        return
    job = claim_job(db, job_id, attempt_no)
    if job is None:
        pm.consumer_messages.labels("duplicate").inc()
        return   # 중복 메시지. 남은 일이 있으면 DB 에 예약돼 있다
    try:
        data = read_photo(root, job)
        record, review_required = infer(job, data)
    except ImageInputError as exc:   # 다시 해도 같은 결과라 재시도하지 않는다
        logger.warning("검사할 수 없는 사진 %s: %s", job_id, exc)
        fail_job(db, job, type(exc).__name__, permanent=True)
        pm.consumer_messages.labels("failed").inc()
        return
    except Exception as exc:
        logger.exception("검사 실패 %s (%s번째 시도)", job_id, attempt_no)
        fail_job(db, job, type(exc).__name__)
        pm.consumer_messages.labels("error").inc()   # 재시도 또는 최대 횟수 초과 시 실패 (DB 지표로 구분)
        return
    # 이력 · 재검토 화면이 사진을 찾는 자리에 저장 (/predict 와 같음)
    image_store.save_image(str(job_id), data, "image/png" if data.startswith(b"\x89PNG") else "image/jpeg")
    if complete_job(db, job, record, review_required):
        Path(root, image_relative_path(job_id, job["digest"])).unlink(missing_ok=True)
        logger.info("검사 완료 %s %s %s", job_id, job["filename"], record["prediction"])
        pm.consumer_messages.labels("completed").inc()
    else:
        logger.warning("임대 시간이 지나 결과를 버림 %s", job_id)
        pm.consumer_messages.labels("lease_lost").inc()


def load_models():
    """API 와 같은 모델을 올린다. 분류 모델이 없으면 API 처럼 탐지만 한다."""
    from model_service import load_model   # 모델 서버를 쓰면 필요 없어 여기서 불러온다 (mlflow · pandas 메모리)

    tracking_uri = os.environ["MLFLOW_TRACKING_URI"]
    detector_uri, classifier_uri = os.environ["MODEL_URI"], os.getenv("CLASSIFIER_MODEL_URI", "")
    detector, classifier = load_model(tracking_uri, detector_uri), None
    if classifier_uri:
        try:
            classifier = load_model(tracking_uri, classifier_uri)
        except Exception:
            logger.exception("분류 모델을 올리지 못해 탐지만 함")

    def infer(job, data):
        width, height = validate_image(data, MAX_FILE_SIZE)
        return run_inference(detector, classifier, detector_uri, classifier_uri, data, width, height,
                             request_id=str(job["job_id"]), user_id=job["user_id"], filename=job["filename"])
    return infer


def infer_remote(job, data):
    """모델 서버에 검사를 맡긴다. 잘못된 사진은 보내기 전에 거른다."""
    validate_image(data, MAX_FILE_SIZE)
    record, review_required = obs_metrics.timed_infer_call(model_client.infer, data)
    record.update(id=str(job["job_id"]), user_id=job["user_id"], filename=job["filename"])
    return record, review_required


def champion_changed(client, uris):
    """지금 쓰는 모델(models:/이름/번호)이 MLflow 의 @champion 과 다르면 True. 확인하지 못하면 그대로 쓴다."""
    for uri in filter(None, uris):
        _, name, version = uri.split("/")
        try:
            champion = client.get_model_version_by_alias(name, "champion")
        except Exception:
            continue   # MLflow 가 꺼져 있거나 별칭이 없음
        if champion.status == "READY" and str(champion.version) != version:
            logger.info("운영 모델이 바뀜: %s v%s -> v%s", name, version, champion.version)
            return True
    return False


def watch_model(stop):
    """운영 모델이 바뀌면 하던 검사를 끝내고 꺼진다. 쿠버네티스가 다시 켜면 새 모델을 올린다 (모델 두 벌을 올리지 않음)."""
    from mlflow import MlflowClient   # 모델을 직접 올릴 때만 쓴다

    client = MlflowClient(tracking_uri=os.environ["MLFLOW_TRACKING_URI"])
    uris = os.environ["MODEL_URI"], os.getenv("CLASSIFIER_MODEL_URI", "")
    while not stop.wait(MODEL_CHECK_SECONDS):
        if champion_changed(client, uris):
            stop.set()


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    logging.getLogger("pika").setLevel(logging.CRITICAL)
    root = os.environ["INSPECTION_STORAGE_DIR"]
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())   # 파드를 줄일 때: 하던 검사를 끝내고 꺼진다
    if model_client.MODEL_SERVER_URL:
        infer = infer_remote
    else:
        infer = load_models()
        threading.Thread(target=watch_model, args=(stop,), daemon=True).start()   # MLflow 가 느려도 검사는 계속된다
    logger.info("Consumer 시작")
    pm.init_consumer()
    obs_metrics.init_consumer_calls()
    pm.serve("CONSUMER_METRICS_PORT", 9101)
    while not stop.is_set():
        connection = None
        pm.set_consumer_state("connecting")
        try:
            connection, channel = open_channel()
            logger.info("RabbitMQ 연결됨")
            while not stop.is_set():
                if infer is infer_remote and not model_client.ready():   # 꺼내지 않고 기다려야 재시도 횟수를 쓰지 않는다
                    logger.warning("모델 서버가 답하지 않아 기다림")
                    pm.set_consumer_state("waiting_model")
                    connection.sleep(3)
                    continue
                method, _, body = channel.basic_get(QUEUE)   # 한 번에 하나만 꺼내서, 바쁜 Consumer 에 쌓이지 않는다
                if method is None:
                    pm.set_consumer_state("idle")
                    connection.sleep(0.5)
                    continue
                pm.set_consumer_state("busy")
                with pm.consumer_duration.time():
                    process(db, root, body, infer)
                channel.basic_ack(method.delivery_tag)
        except Exception as exc:   # 확인(ack)하지 않은 메시지는 연결이 끊기면 큐로 돌아간다
            logger.warning("DB 또는 RabbitMQ 오류, 잠시 뒤 다시 시도: %s", type(exc).__name__)
            stop.wait(2)
        finally:
            close(connection)
    logger.info("Consumer 종료")


if __name__ == "__main__":
    main()
