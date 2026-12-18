"""비동기 검사 Publisher: DB 에 적힌 보낼 작업(inspection_outbox)을 RabbitMQ 로 보낸다. 모델은 쓰지 않는다.

  python outbox_publisher.py      환경변수: RABBITMQ_URL, INSPECTION_STORAGE_DIR, INFERENCE_DB_*
RabbitMQ 가 꺼져 있으면 작업은 DB 에 남아 있다가 다시 켜졌을 때 보내진다. 멈춘 작업 되살리기와 정리도 여기서 한다.
"""
import json
import logging
import os
import signal
import threading
import time

import pika

import db
import pipeline_metrics as pm   # TX15 지표 (전송 로직과 무관)
from job_queue import QUEUE, cleanup, close, open_channel, recover_expired, requeue_lost

logger = logging.getLogger("outbox_publisher")
IDLE_SECONDS = 0.5       # 보낼 것이 없을 때 다시 확인하는 간격
RECOVER_SECONDS = 5      # 멈춘 작업을 찾는 간격
CLEANUP_SECONDS = 600    # 오래된 작업 · 사진을 지우는 간격

NEXT_EVENT = """
    SELECT o.id, o.job_id, o.attempt_no
      FROM inspection_outbox AS o JOIN inspection_jobs AS j ON j.job_id = o.job_id
     WHERE o.published_at IS NULL AND o.available_at <= now()
       AND o.attempt_no = j.attempt_count + 1 AND j.status IN ('PENDING', 'RETRY_WAIT')
     ORDER BY o.available_at, o.id LIMIT 1 FOR UPDATE OF o, j SKIP LOCKED
"""


def publish_one(db, publish):
    """한 건을 보내고 QUEUED 로 바꾼다. 보내다 실패하면 모두 취소되어 그대로 남는다.

    보낸 직후 커밋 전에 꺼지면 같은 메시지가 한 번 더 갈 수 있다. Consumer 가 작업 상태를 보고 걸러낸다.
    """
    with db.connect_db() as conn:
        row = conn.execute(NEXT_EVENT).fetchone()
        if row is None:
            return False
        event_id, job_id, attempt_no = row
        publish(job_id, attempt_no)
        pm.publisher_published.inc()
        conn.execute("UPDATE inspection_jobs SET status = 'QUEUED', next_retry_at = NULL, updated_at = now() "
                     "WHERE job_id = %s", (job_id,))
        conn.execute("UPDATE inspection_outbox SET published_at = now(), publish_attempts = publish_attempts + 1 "
                     "WHERE id = %s", (event_id,))
    return True


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    logging.getLogger("pika").setLevel(logging.CRITICAL)
    root = os.environ["INSPECTION_STORAGE_DIR"]
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    connection = channel = None
    next_recover = next_cleanup = 0.0

    def publish(job_id, attempt_no):
        channel.basic_publish("", QUEUE, json.dumps({"job_id": str(job_id), "attempt_no": attempt_no}).encode(),
                              pika.BasicProperties(delivery_mode=2), mandatory=True)

    logger.info("Publisher 시작")
    pm.init_publisher(db)
    pm.serve("PUBLISHER_METRICS_PORT", 9102)
    while not stop.is_set():
        try:
            if time.monotonic() >= next_recover:
                next_recover = time.monotonic() + RECOVER_SECONDS
                if count := recover_expired(db):
                    logger.warning("Consumer 가 끝내지 못한 작업 %s건 다시 예약", count)
                    pm.publisher_recovered.labels("lease_expired").inc(count)
            if time.monotonic() >= next_cleanup:
                next_cleanup = time.monotonic() + CLEANUP_SECONDS
                logger.info("정리: 작업 %s건, 사진 %s장", *cleanup(db, root))
            if connection is None or not connection.is_open:
                connection, channel = open_channel()
                logger.info("RabbitMQ 연결됨")
            if publish_one(db, publish):
                continue
            if channel.queue_declare(queue=QUEUE, passive=True).method.message_count == 0 and (count := requeue_lost(db)):
                logger.warning("큐에서 사라진 작업 %s건 다시 보냄", count)
                pm.publisher_recovered.labels("lost_message").inc(count)
            connection.sleep(IDLE_SECONDS)
        except Exception as exc:   # 접속 주소(비밀번호)가 로그에 남지 않게 종류만 적는다
            logger.warning("DB 또는 RabbitMQ 오류, 잠시 뒤 다시 시도: %s", type(exc).__name__)
            pm.publisher_errors.labels(type(exc).__name__).inc()
            close(connection)
            connection = None
            stop.wait(2)
    close(connection)
    logger.info("Publisher 종료")


if __name__ == "__main__":
    main()
