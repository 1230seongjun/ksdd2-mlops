"""비동기 검사 공용 함수: RabbitMQ 연결, 재시도 예약, 멈춘 작업 되살리기, 오래된 작업 · 사진 정리.

outbox_publisher.py 와 inspection_consumer.py 가 같이 쓴다. 작업 상태는 RabbitMQ 가 아니라 DB(inspection_jobs)가 기준이다.
"""
import os
import random
import time
from pathlib import Path

import pika

QUEUE = "zerodefect.inspection.jobs"
RETRY_SECONDS = 10           # 검사 오류 뒤 다시 시도하기까지 (두 번째부터 두 배씩)
LOST_AFTER = "1 minute"      # 큐가 비었는데 이만큼 QUEUED 로 남아 있으면 메시지를 잃은 것으로 본다
KEEP_COMPLETED = "1 day"     # 끝난 작업 기록 보관 (검사 결과는 다른 테이블에 있어 지워지지 않음)
KEEP_FAILED = "7 days"       # 실패한 작업과 사진 보관 (원인 확인용)
ORPHAN_SECONDS = 3600        # 작업이 없는 사진을 지우기까지


def open_channel():
    params = pika.URLParameters(os.environ["RABBITMQ_URL"])
    params.heartbeat = 30   # 죽은 연결을 알아채는 시간. Consumer 가 사진 한 장을 쥐고 있는 최대 시간(약 25초)보다 길어야 한다
    params.socket_timeout = params.blocked_connection_timeout = 10
    connection = pika.BlockingConnection(params)
    channel = connection.channel()
    channel.queue_declare(queue=QUEUE, durable=True)   # RabbitMQ 가 다시 떠도 큐가 남는다
    channel.confirm_delivery()                         # 보낸 메시지를 RabbitMQ 가 받았는지 확인받는다
    return connection, channel


def close(connection):
    try:
        if connection is not None and connection.is_open:
            connection.close()
    except Exception:
        pass   # 이미 끊긴 연결


def retry_or_fail(conn, job_id, attempt_no, max_attempts, error, *, permanent=False, delay=None):
    """검사 중이던 작업을 다시 예약하거나 FAILED 로 끝낸다. 부르는 쪽이 작업 행을 FOR UPDATE 로 잡고 있어야 한다."""
    if permanent or attempt_no >= max_attempts:
        conn.execute(
            "UPDATE inspection_jobs SET status = 'FAILED', last_error = %s, claim_token = NULL, "
            "lease_until = NULL, updated_at = now() WHERE job_id = %s", (error, job_id))
        return "failed"
    if delay is None:
        delay = RETRY_SECONDS * 2 ** (attempt_no - 1) + random.random()
    conn.execute(
        "UPDATE inspection_jobs SET status = 'RETRY_WAIT', last_error = %s, claim_token = NULL, lease_until = NULL, "
        "next_retry_at = now() + %s * interval '1 second', updated_at = now() WHERE job_id = %s", (error, delay, job_id))
    conn.execute(
        "INSERT INTO inspection_outbox (job_id, attempt_no, available_at) "
        "SELECT job_id, %s, next_retry_at FROM inspection_jobs WHERE job_id = %s", (attempt_no + 1, job_id))
    return "retry"


def recover_expired(db):
    """검사 중에 Consumer 가 죽은 작업(임대 시간이 지난 RUNNING)을 바로 다시 예약한다."""
    with db.connect_db() as conn:
        rows = conn.execute(
            "SELECT job_id, attempt_count, max_attempts FROM inspection_jobs "
            "WHERE status = 'RUNNING' AND lease_until <= now() "
            "ORDER BY lease_until LIMIT 100 FOR UPDATE SKIP LOCKED").fetchall()
        for job_id, attempt_no, max_attempts in rows:
            retry_or_fail(conn, job_id, attempt_no, max_attempts, "LeaseExpired", delay=0)
        return len(rows)


def requeue_lost(db):
    """RabbitMQ 가 메시지를 잃어 QUEUED 에 멈춘 작업을 다시 보내게 한다. 큐가 비어 있을 때만 부른다."""
    with db.connect_db() as conn:
        return conn.execute(
            "WITH lost AS (UPDATE inspection_jobs SET status = 'PENDING', updated_at = now() WHERE job_id IN ("
            "  SELECT job_id FROM inspection_jobs WHERE status = 'QUEUED' AND updated_at < now() - %s::interval "
            "  ORDER BY created_at LIMIT 100 FOR UPDATE SKIP LOCKED) RETURNING job_id, attempt_count) "
            "UPDATE inspection_outbox AS o SET published_at = NULL, available_at = now() FROM lost "
            "WHERE o.job_id = lost.job_id AND o.attempt_no = lost.attempt_count + 1", (LOST_AFTER,)).rowcount


def cleanup(db, root):
    """오래된 작업 기록과, 기다리는 작업이 없는 사진을 지운다. 검사 결과와 검사 이력 사진은 건드리지 않는다."""
    with db.connect_db() as conn:
        jobs = conn.execute(
            "DELETE FROM inspection_jobs WHERE (status = 'COMPLETED' AND completed_at < now() - %s::interval) "
            "OR (status = 'FAILED' AND updated_at < now() - %s::interval)", (KEEP_COMPLETED, KEEP_FAILED)).rowcount
        keep = {str(row[0]) for row in conn.execute("SELECT job_id FROM inspection_jobs WHERE status <> 'COMPLETED'")}
    photos = 0
    for path in Path(root, "images").glob("*"):   # 파일 이름 앞 36자가 작업 ID (job_images.py)
        try:
            if path.name[:36] not in keep and path.stat().st_mtime < time.time() - ORPHAN_SECONDS:
                path.unlink()
                photos += 1
        except FileNotFoundError:
            pass   # Consumer 가 방금 지움
    return jobs, photos
