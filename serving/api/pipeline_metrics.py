"""TX15 비동기 검사 파이프라인 지표. 검사 로직은 바꾸지 않고 숫자만 센다.

중복 집계 방지 규칙
- 프로세스 지표(Counter/Histogram, `zerodefect_consumer_*` · `zerodefect_publisher_*` · `zerodefect_jobs_submitted_total`)는
  각 레플리카가 자기 몫만 센다. PromQL 에서 sum() 해도 정확하다.
- 공유 DB 지표(`zerodefect_pipeline_*`)는 DB 전체 상태라 레플리카마다 같은 값이 나온다.
  그래서 Publisher(replicas 1, Recreate) 한 곳에서만 노출한다. 대시보드에서는 max() 로 읽는다.
"""
import logging
import os
import time

from prometheus_client import Counter, Gauge, Histogram, start_http_server
from prometheus_client.core import GaugeMetricFamily, REGISTRY

logger = logging.getLogger("pipeline_metrics")

# API: 비동기 검사 접수 (result = accepted | duplicate | rejected)
jobs_submitted = Counter("zerodefect_jobs_submitted_total", "Async inspection submissions by result", ["result"])
for _result in ("accepted", "duplicate", "rejected"):
    jobs_submitted.labels(_result)   # 알려진 라벨을 0 으로 미리 만든다 (발생 없음 = 0, 수집 불가와 구분)

# Consumer/Publisher 지표는 해당 프로세스에서만 만든다 (다른 역할의 0 값 시계열이 섞여 보이지 않게).
consumer_messages = consumer_duration = consumer_state = None
publisher_published = publisher_errors = publisher_recovered = None
CONSUMER_STATES = ("connecting", "idle", "busy", "waiting_model")


def init_consumer():
    global consumer_messages, consumer_duration, consumer_state
    # result: completed | error(재시도/실패는 DB 지표) | failed(영구) | duplicate | invalid | lease_lost
    consumer_messages = Counter("zerodefect_consumer_messages_total", "Messages handled by this consumer", ["result"])
    consumer_duration = Histogram("zerodefect_consumer_process_seconds", "Read + inference + save time per message",
                                  buckets=(0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60))
    consumer_state = Gauge("zerodefect_consumer_state", "Current consumer state (1 = active)", ["state"])
    for result in ("completed", "error", "failed", "duplicate", "invalid", "lease_lost"):
        consumer_messages.labels(result)


def init_publisher(db):
    global publisher_published, publisher_errors, publisher_recovered
    publisher_published = Counter("zerodefect_publisher_published_total", "Outbox events published to RabbitMQ")
    publisher_errors = Counter("zerodefect_publisher_errors_total", "DB/RabbitMQ errors in publisher loop", ["kind"])
    publisher_recovered = Counter("zerodefect_publisher_recovered_total", "Jobs rescheduled by publisher", ["reason"])
    REGISTRY.register(PipelineDbCollector(db))   # 공유 DB 지표는 Publisher(replicas 1) 한 곳에서만


def set_consumer_state(state):
    for name in CONSUMER_STATES:
        consumer_state.labels(name).set(1 if name == state else 0)


def serve(env_name, default_port):
    """별도 /metrics 포트를 연다. 포트가 이미 쓰이면 지표만 포기하고 검사는 계속한다."""
    port = int(os.getenv(env_name, str(default_port)))
    if port <= 0:
        return None
    try:
        start_http_server(port)
        logger.info("metrics on :%s", port)
        return port
    except OSError as exc:
        logger.warning("metrics port %s unavailable: %s", port, type(exc).__name__)
        return None


# 공유 DB 상태: 스크레이프할 때 한 번 조회한다 (짧은 statement_timeout).
DB_SNAPSHOT = """
SELECT
  (SELECT json_object_agg(status, n) FROM (SELECT status, count(*) n FROM inspection_jobs GROUP BY status) s),
  (SELECT EXTRACT(EPOCH FROM now() - min(created_at)) FROM inspection_jobs
    WHERE status IN ('PENDING', 'QUEUED', 'RETRY_WAIT')),
  (SELECT count(*) FROM inspection_outbox WHERE published_at IS NULL),
  (SELECT EXTRACT(EPOCH FROM now() - min(created_at)) FROM inspection_outbox WHERE published_at IS NULL),
  (SELECT count(*) FROM inspection_jobs WHERE created_at > now() - interval '5 minutes'),
  (SELECT count(*) FROM inspection_jobs WHERE status = 'COMPLETED' AND completed_at > now() - interval '5 minutes'),
  (SELECT count(*) FROM inspection_jobs WHERE status = 'FAILED' AND updated_at > now() - interval '5 minutes'),
  (SELECT json_build_array(
      percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM completed_at - created_at)),
      percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM completed_at - created_at)),
      max(EXTRACT(EPOCH FROM completed_at - created_at)))
     FROM inspection_jobs WHERE status = 'COMPLETED' AND completed_at > now() - interval '5 minutes')
"""
JOB_STATUSES = ("PENDING", "QUEUED", "RUNNING", "RETRY_WAIT", "COMPLETED", "FAILED")


class PipelineDbCollector:
    """Publisher 에만 등록한다. DB 를 못 읽으면 zerodefect_pipeline_db_up 0 만 내보낸다 (가짜 0 을 만들지 않음)."""

    def __init__(self, db):
        self.db = db

    def collect(self):
        up = GaugeMetricFamily("zerodefect_pipeline_db_up", "1 if the shared-DB pipeline snapshot was read")
        started = time.perf_counter()
        try:
            with self.db.connect_db() as conn:
                conn.execute("SET LOCAL statement_timeout = '3s'")
                row = conn.execute(DB_SNAPSHOT).fetchone()
        except Exception as exc:
            logger.warning("pipeline snapshot failed: %s", type(exc).__name__)
            up.add_metric([], 0)
            yield up
            return
        up.add_metric([], 1)
        yield up
        counts, oldest_wait, outbox, outbox_age, created5, done5, failed5, latency = row
        jobs = GaugeMetricFamily("zerodefect_pipeline_jobs", "inspection_jobs rows by status (shared DB)", labels=["status"])
        for status in JOB_STATUSES:
            jobs.add_metric([status], (counts or {}).get(status, 0))
        yield jobs
        yield GaugeMetricFamily("zerodefect_pipeline_oldest_wait_seconds",
                                "Age of oldest job not yet running (0 = none waiting)", value=oldest_wait or 0)
        yield GaugeMetricFamily("zerodefect_pipeline_outbox_unpublished", "Outbox events not yet published", value=outbox)
        yield GaugeMetricFamily("zerodefect_pipeline_outbox_oldest_seconds",
                                "Age of oldest unpublished outbox event (0 = none)", value=outbox_age or 0)
        window = GaugeMetricFamily("zerodefect_pipeline_window_jobs", "Jobs in the last 5 minutes (shared DB)", labels=["event"])
        window.add_metric(["submitted"], created5)
        window.add_metric(["completed"], done5)
        window.add_metric(["failed"], failed5)
        yield window
        lat = GaugeMetricFamily("zerodefect_pipeline_e2e_seconds",
                                "Submit-to-complete latency over completed jobs in last 5 minutes", labels=["quantile"])
        for name, value in zip(("0.5", "0.95", "max"), latency or (None, None, None)):
            if value is not None:   # 완료 건이 없으면 시계열을 비워 둔다 (수집 불가와 0 을 구분)
                lat.add_metric([name], value)
        yield lat
        yield GaugeMetricFamily("zerodefect_pipeline_snapshot_seconds", "Snapshot query time",
                                value=time.perf_counter() - started)

