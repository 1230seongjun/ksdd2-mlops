"""TX15 관측성 계측: 모델 서버 /infer, API HTTP 공통, Consumer → 모델 서버 호출.

검사 로직 · 판정 · 입출력 계약은 바꾸지 않고 숫자만 센다. 기존 defectcatch_predict_* (metrics.py) 는 그대로 두며
/infer 와 /predict 는 경로가 달라 같은 요청이 두 지표에 함께 잡히지 않는다.

라벨 규칙: 동적 URL · ID · 사용자 · 파일명 · 예외 메시지는 라벨로 쓰지 않는다 (카디널리티 고정).
모든 프로세스는 uvicorn 단일 워커라 기본 REGISTRY 를 쓴다 (multiprocess 모드 불필요).
"""
import socket
import time
import urllib.error

from prometheus_client import Counter, Gauge, Histogram
from prometheus_client.core import GaugeMetricFamily, REGISTRY

# 모델 추론 시간 분포(DEV DB: detector p95 ≈ 1s, classifier ≈ 0.25s)와 Consumer 타임아웃 20s 를 함께 담는다.
LATENCY_BUCKETS = (0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 10, 20, 30)

# ── A. 모델 서버 /infer ─────────────────────────────────────────
infer_requests = Counter("defectcatch_infer_requests_total",
                         "HTTP responses of model-server /infer (consumer inference calls)", ["status_code"])
infer_duration = Histogram("defectcatch_infer_request_duration_seconds",
                           "Model-server /infer HTTP handling time (body read .. response)", buckets=LATENCY_BUCKETS)
infer_in_progress = Gauge("defectcatch_infer_in_progress", "Model-server /infer requests being handled")
inference_seconds = Histogram("defectcatch_infer_inference_seconds",
                              "Inference processing time: threadpool/lock wait, preprocessing, models and postprocessing; excludes body read/validation and response encoding", buckets=LATENCY_BUCKETS)
model_latency = Histogram("defectcatch_infer_model_seconds",
                          "Per-model latency reported by run_inference (classifier only runs on anomalies)",
                          ["model"], buckets=LATENCY_BUCKETS)
for _m in ("detector", "classifier"):
    model_latency.labels(_m)
# Fixed outcomes only: do not materialize method/route/status Cartesian products.
for _status in ("200", "400", "413", "500", "503"):
    infer_requests.labels(_status)


async def record_infer_metrics(request, call_next):
    """모델 서버 미들웨어: /infer 만 센다 (다른 경로는 통과). 예외면 500 으로 세고 in-flight 를 되돌린다."""
    if request.url.path != "/infer":
        return await call_next(request)
    start = time.perf_counter()
    status_code = 500
    infer_in_progress.inc()
    try:
        response = await call_next(request)
        status_code = response.status_code
        return response
    finally:
        infer_in_progress.dec()
        infer_requests.labels(str(status_code)).inc()
        infer_duration.observe(time.perf_counter() - start)


def observe_inference(seconds, record):
    """락·스레드풀 대기와 전후처리를 포함하는 추론 처리 시간 및 모델별 run_model 지연(ms)."""
    inference_seconds.observe(seconds)
    try:
        det = (record.get("detector") or {}).get("latency_ms")
        if det is not None:
            model_latency.labels("detector").observe(det / 1000)
        cls = record.get("classifier") or {}
        if cls.get("latency_ms") is not None:
            model_latency.labels("classifier").observe(cls["latency_ms"] / 1000)
    except (AttributeError, TypeError):
        pass   # 기록 형식이 달라도 검사 결과에는 영향 없게


class ModelReadyCollector:
    """수집 시점에 app.state.sets 를 읽어 모델 적재 상태를 낸다. 서버 응답(up)과 모델 적재(ready)를 분리한다."""

    def __init__(self, app):
        self.app = app

    def collect(self):
        # Reuse the serving contract without modifying model_state or model algorithms.
        from model_state import set_status
        loaded = GaugeMetricFamily("defectcatch_model_loaded", "Model object loaded in this process (1/0)",
                                   labels=["set", "model"])
        ready = GaugeMetricFamily("defectcatch_model_ready", "Model set ready to infer (1/0, model_state.set_status)",
                                  labels=["set"])
        sets = getattr(self.app.state, "sets", None) or {}
        for name, state in sets.items():
            loaded.add_metric([name, "detector"], 1 if state.get("detector") is not None else 0)
            if state.get("require_classifier") or state.get("classifier_uri") or state.get("classifier") is not None:
                loaded.add_metric([name, "classifier"], 1 if state.get("classifier") is not None else 0)
            is_ready = set_status(self.app, name) == "ready"
            ready.add_metric([name], 1 if is_ready else 0)
        yield loaded
        yield ready


def register_model_ready(app):
    REGISTRY.register(ModelReadyCollector(app))


# ── B. API HTTP 공통 ────────────────────────────────────────────
PROBE_PATHS = {"/metrics", "/health", "/ready"}
http_requests = Counter("zerodefect_http_requests_total",
                        "API HTTP responses (route = matched template or <unmatched>)",
                        ["method", "route", "status_class", "scope"])
http_duration = Histogram("zerodefect_http_request_duration_seconds",
                          "API time until response headers are ready (streaming bodies are NOT included)",
                          ["method", "route", "scope"], buckets=LATENCY_BUCKETS)
http_in_progress = Gauge("zerodefect_http_in_progress", "API HTTP requests being handled", ["scope"])
http_scope_requests = Counter("zerodefect_http_scope_requests_total",
                              "API HTTP responses by fixed scope and status class (no route expansion)",
                              ["scope", "status_class"])
http_scope_duration = Histogram("zerodefect_http_scope_request_duration_seconds",
                                "HTTP handling time until response headers by fixed scope; excludes streaming body",
                                ["scope"], buckets=LATENCY_BUCKETS)
for _scope in ("api", "probe"):
    http_in_progress.labels(_scope)
    http_scope_duration.labels(_scope)
    for _class in ("1xx", "2xx", "3xx", "4xx", "5xx"):
        http_scope_requests.labels(_scope, _class)
METHODS = {"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}


def _route(request):
    route = request.scope.get("route")
    return getattr(route, "path", None) or "<unmatched>"


async def record_http_metrics(request, call_next):
    """API 미들웨어. 헤더가 나갈 때까지만 잰다 (스트리밍 본문 전송 시간 제외). 예외면 5xx 로 센다."""
    scope = "probe" if request.url.path in PROBE_PATHS else "api"
    method = request.method if request.method in METHODS else "OTHER"
    start = time.perf_counter()
    status_code = 500
    http_in_progress.labels(scope).inc()
    try:
        response = await call_next(request)
        status_code = response.status_code
        return response
    finally:
        http_in_progress.labels(scope).dec()
        route = _route(request)
        http_requests.labels(method, route, f"{status_code // 100}xx", scope).inc()
        http_scope_requests.labels(scope, f"{status_code // 100}xx").inc()
        seconds = time.perf_counter() - start
        http_duration.labels(method, route, scope).observe(seconds)
        http_scope_duration.labels(scope).observe(seconds)


# ── Consumer → 모델 서버 호출 ──────────────────────────────────
# 작업 최종 실패와 섞지 않는다: 호출 시도마다 결과를 센다. 재시도는 작업 단위(DB retry_or_fail)로 일어난다.
INFER_CALL_RESULTS = ("ok", "timeout", "http", "connect", "other")
infer_calls = None
infer_call_seconds = None


def init_consumer_calls():
    global infer_calls, infer_call_seconds
    infer_calls = Counter("zerodefect_consumer_infer_calls_total",
                          "Consumer -> model-server /infer call attempts by result", ["result"])
    infer_call_seconds = Histogram("zerodefect_consumer_infer_call_seconds",
                                   "Consumer -> model-server /infer round trip (client side)", buckets=LATENCY_BUCKETS)
    for r in INFER_CALL_RESULTS:
        infer_calls.labels(r)


def classify_call_error(exc):
    if isinstance(exc, urllib.error.HTTPError):
        return "http"
    if isinstance(exc, (socket.timeout, TimeoutError)):
        return "timeout"
    if isinstance(exc, urllib.error.URLError):
        reason = exc.reason
        if isinstance(reason, (socket.timeout, TimeoutError)):
            return "timeout"
        if isinstance(reason, OSError):
            return "connect"
    if isinstance(exc, ConnectionError):
        return "connect"
    return "other"


def timed_infer_call(call, data):
    """model_client.infer 를 감싸 결과만 센다. 예외는 그대로 다시 던져 기존 실패 처리를 유지한다."""
    if infer_calls is None:
        return call(data)
    start = time.perf_counter()
    try:
        result = call(data)
    except Exception as exc:
        infer_calls.labels(classify_call_error(exc)).inc()
        raise
    finally:
        infer_call_seconds.observe(time.perf_counter() - start)
    infer_calls.labels("ok").inc()
    return result
