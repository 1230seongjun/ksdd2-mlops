"""TX12~16 관측성 통합 조회: Prometheus 지표 · 경보 · 수집 대상 + 비동기 파이프라인 단계 상태 (짧은 캐시).

원칙
- 값을 못 읽으면 None + 출처 상태(unavailable/disconnected)와 이유를 돌려준다. 0 이나 예시 값으로 채우지 않는다.
- 공유 DB 파이프라인 지표는 Publisher 단일 출처라 max(), 프로세스 지표는 sum() 으로 읽는다.
- K8s 오브젝트 · Metrics API 는 k8s_inventory.py 한 곳에서만 읽는다 (여기서는 연결 정보 helper 만 제공).
- PIPELINE_STAGES 의 단계 id 는 화면 · 알림 · Incident Manager(incidents.py)가 같이 쓰는 식별자다.
"""
import json
import os
import ssl
import threading
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

PROMETHEUS_URL = os.getenv("PROMETHEUS_URL", "http://127.0.0.1:9090").rstrip("/")
CACHE_SECONDS = float(os.getenv("OBSERVABILITY_CACHE_SECONDS", "5"))
SA_DIR = Path("/var/run/secrets/kubernetes.io/serviceaccount")
TIMEOUT = 2.5
QUEUE = "zerodefect.inspection.jobs"

# 화면 지표: (키, PromQL). 결과가 없으면 None (수집 불가).
QUERIES = {
    "intake_per_min": 'sum(rate(zerodefect_jobs_submitted_total{result="accepted"}[5m])) * 60',
    "rejected_per_min": 'sum(rate(zerodefect_jobs_submitted_total{result="rejected"}[5m])) * 60',
    "throughput_per_min": 'sum(rate(zerodefect_consumer_messages_total{result="completed"}[5m])) * 60',
    "consumer_errors_per_min": 'sum(rate(zerodefect_consumer_messages_total{result=~"error|failed|lease_lost"}[5m])) * 60',
    "process_p95_seconds": 'histogram_quantile(0.95, sum by (le) (rate(zerodefect_consumer_process_seconds_bucket[5m])))',
    "published_per_min": 'sum(rate(zerodefect_publisher_published_total[5m])) * 60',
    "db_snapshot_up": 'max(zerodefect_pipeline_db_up)',
    "oldest_wait_seconds": 'max(zerodefect_pipeline_oldest_wait_seconds)',
    "outbox_unpublished": 'max(zerodefect_pipeline_outbox_unpublished)',
    "outbox_oldest_seconds": 'max(zerodefect_pipeline_outbox_oldest_seconds)',
    "window_submitted": 'max(zerodefect_pipeline_window_jobs{event="submitted"})',
    "window_completed": 'max(zerodefect_pipeline_window_jobs{event="completed"})',
    "window_failed": 'max(zerodefect_pipeline_window_jobs{event="failed"})',
    "e2e_p50_seconds": 'max(zerodefect_pipeline_e2e_seconds{quantile="0.5"})',
    "e2e_p95_seconds": 'max(zerodefect_pipeline_e2e_seconds{quantile="0.95"})',
    "e2e_max_seconds": 'max(zerodefect_pipeline_e2e_seconds{quantile="max"})',
    "predict_per_min": 'sum(rate(defectcatch_predict_requests_total[5m])) * 60',
    "predict_p95_seconds": 'histogram_quantile(0.95, sum by (le) (rate(defectcatch_predict_request_duration_seconds_bucket[5m])))',
    "predict_5xx_per_min": 'sum(rate(defectcatch_predict_requests_total{status_code=~"5.."}[5m])) * 60',
    # TX15 모델 서버 /infer (라인 검사 경로). 요청이 없으면 비율 · p95 는 0/0 = NaN → None ("요청 없음", 0 아님)
    "infer_per_min": 'sum(rate(defectcatch_infer_requests_total[5m])) * 60',
    "infer_5xx_ratio": '(sum(rate(defectcatch_infer_requests_total{status_code=~"5.."}[5m])) or vector(0)) / sum(rate(defectcatch_infer_requests_total[5m]))',
    "infer_p95_seconds": 'histogram_quantile(0.95, sum by (le) (rate(defectcatch_infer_request_duration_seconds_bucket[5m])))',
    "inference_p95_seconds": 'histogram_quantile(0.95, sum by (le) (rate(defectcatch_infer_inference_seconds_bucket[5m])))',
    "detector_p95_seconds": 'histogram_quantile(0.95, sum by (le) (rate(defectcatch_infer_model_seconds_bucket{model="detector"}[5m])))',
    "classifier_p95_seconds": 'histogram_quantile(0.95, sum by (le) (rate(defectcatch_infer_model_seconds_bucket{model="classifier"}[5m])))',
    "infer_in_progress": 'sum(defectcatch_infer_in_progress)',
    "model_ready": 'min(defectcatch_model_ready{set="champion"})',
    # Consumer → 모델 서버 호출 시도 결과 (작업 최종 실패와 별개)
    "infer_call_fail_per_min": 'sum(rate(zerodefect_consumer_infer_calls_total{result!="ok"}[5m])) * 60',
    "infer_call_timeout_per_min": 'sum(rate(zerodefect_consumer_infer_calls_total{result="timeout"}[5m])) * 60',
    # TX15 API HTTP (scope="api" 만, /metrics · /health · /ready 는 probe 로 분리). 지연은 응답 헤더까지 (스트리밍 본문 제외)
    "api_per_min": 'sum(rate(zerodefect_http_scope_requests_total{scope="api"}[5m])) * 60',
    "api_5xx_ratio": 'sum(rate(zerodefect_http_scope_requests_total{scope="api",status_class="5xx"}[5m])) / sum(rate(zerodefect_http_scope_requests_total{scope="api"}[5m]))',
    "api_4xx_ratio": 'sum(rate(zerodefect_http_scope_requests_total{scope="api",status_class="4xx"}[5m])) / sum(rate(zerodefect_http_scope_requests_total{scope="api"}[5m]))',
    "api_p95_seconds": 'histogram_quantile(0.95, sum by (le) (rate(zerodefect_http_scope_request_duration_seconds_bucket{scope="api"}[5m])))',
    "api_in_progress": 'sum(zerodefect_http_in_progress{scope="api"})',
    "rabbitmq_ready": f'max(rabbitmq_queue_messages_ready{{queue="{QUEUE}"}})',
    # 알림 관리의 지금 값. 뒤 3개는 kubelet · node-exporter 지표가 있어야 나온다 (규칙과 같은 식)
    "pod_restarts_1h": 'max(round(max by (pod) (increase(zerodefect_pod_restarts[1h]))))',
    "db_disk_percent": 'max(100 * kubelet_volume_stats_used_bytes{persistentvolumeclaim=~"zd-pg-.*"} / kubelet_volume_stats_capacity_bytes{persistentvolumeclaim=~"zd-pg-.*"})',
    "node_disk_percent": 'max(100 * (1 - node_filesystem_avail_bytes{mountpoint="/"} / node_filesystem_size_bytes{mountpoint="/"}))',
    "node_memory_percent": 'max(100 * (1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes))',
    "rabbitmq_unacked": f'max(rabbitmq_queue_messages_unacked{{queue="{QUEUE}"}})',
}
VECTOR_QUERIES = {
    "jobs_by_status": ("max by (status) (zerodefect_pipeline_jobs)", "status"),
    "consumer_states": ("sum by (state) (zerodefect_consumer_state)", "state"),
    # 프로세스 지표: prometheus_client 기본 process_* (컨테이너 cgroup 아님)
    "process_cpu_cores": ("sum by (job, instance) (rate(process_cpu_seconds_total[2m]))", None),
    "process_memory_bytes": ("sum by (job, instance) (process_resident_memory_bytes)", None),
    "rabbitmq_memory_bytes": ("sum by (job, instance) (rabbitmq_process_resident_memory_bytes)", None),
}

# Additive metadata only: legacy scalar keys and LLM snapshot contract remain unchanged.
# 5m remains the default for detection sensitivity; 15m is a comparison, not a bucket-error fix.
LATENCY_SERIES = {
    "infer": ("defectcatch_infer_request_duration_seconds", "", "model-server"),
    "inference": ("defectcatch_infer_inference_seconds", "", "model-server"),
    "detector": ("defectcatch_infer_model_seconds", '{model="detector"}', "model-server"),
    "classifier": ("defectcatch_infer_model_seconds", '{model="classifier"}', "model-server"),
    "api": ("zerodefect_http_scope_request_duration_seconds", '{scope="api"}', "defectcatch-api"),
}
METRIC_DEFINITIONS = {
    "inference_p95_seconds": "추론 처리 시간: 스레드풀·락 대기 + 전처리 + 모델 실행 + 후처리; 이미지 수신·검증과 응답 직렬화 제외",
    "detector_p95_seconds": "detector run_model 호출 전체(전처리 포함); 스레드풀·락 대기 제외",
    "classifier_p95_seconds": "classifier run_model 및 결과 사전 구성(전처리 포함); 이상 후보만 실행",
    "db_p95": "DB 저장 latency_ms; 최근 10분, 정수 ms 반올림; Prometheus 요청 처리 시간과 다름",
}


def _observed_delta(points):
    """Actual observed counter increments, no range-edge extrapolation. Resets handled."""
    values = [float(p[1]) for p in points]
    return sum(b - a if b >= a else b for a, b in zip(values, values[1:]))


def latency_windows(targets, at=None):
    at = time.time() if at is None else at
    out = {}
    for key, (metric, selector, job) in LATENCY_SERIES.items():
        matching = [t for t in targets if t["labels"].get("job") == job]
        state = "collected"
        if not matching:
            state = "series_absent"
        elif any(t.get("health") != "up" for t in matching):
            state = "scrape_failed"
        else:
            try:
                if any(at - datetime.fromisoformat(t["lastScrape"].replace("Z", "+00:00")).timestamp() > 90 for t in matching):
                    state = "stale"
            except (KeyError, TypeError, ValueError):
                state = "stale"
        windows = {}
        for minutes in (5, 15):
            entry = {"status": state, "p95_seconds": None, "observed_count": None,
                     "count_basis": "counter increments between observed scrapes; no extrapolation; events before first scrape excluded",
                     "minimum_samples": 20, "insufficient_samples": None}
            if state == "collected":
                try:
                    matrix = _prom("/api/v1/query", query=f"{metric}_count{selector}[{minutes}m]", time=f"{at:.3f}")["result"]
                    if not matrix:
                        entry["status"] = "series_absent"
                    elif all(not s.get("values") or float(s["values"][-1][0]) < at - 90 for s in matrix):
                        entry["status"] = "stale"
                    elif any(len(s.get("values", [])) < 2 for s in matrix):
                        entry["status"] = "insufficient_history"
                    else:
                        count = sum(_observed_delta(s["values"]) for s in matrix)
                        entry.update(observed_count=count, insufficient_samples=count < 20)
                        entry["status"] = "no_requests" if count == 0 else "insufficient_samples" if count < 20 else "collected"
                        # Do not synthesize zero p95 for an idle histogram.
                        entry["p95_seconds"] = _scalar(f"histogram_quantile(0.95, sum by (le) (rate({metric}_bucket{selector}[{minutes}m])))", at) if count else None
                except Exception:
                    entry["status"] = "query_failed"
            windows[str(minutes)] = entry
        out[key] = windows
    return {"default_minutes": 5, "windows": out, "definitions": METRIC_DEFINITIONS,
            "interpolation_note": "15분 조회도 Histogram 버킷 보간 오차를 해결하지 않습니다. observed_count는 실제 관측된 Counter 차이로 범위 경계의 미관측 요청을 포함하지 않습니다."}


def _get(url, *, headers=None, context=None):
    request = urllib.request.Request(url, headers=headers or {})
    with urllib.request.urlopen(request, timeout=TIMEOUT, context=context) as response:
        return json.loads(response.read())


def _prom(path, **params):
    query = urllib.parse.urlencode(params)
    body = _get(f"{PROMETHEUS_URL}{path}{'?' + query if query else ''}")
    if body.get("status") != "success":
        raise RuntimeError("prometheus error")
    return body["data"]


def _scalar(promql, at=None):
    result = _prom("/api/v1/query", query=promql, **({"time": f"{at:.3f}"} if at else {}))["result"]
    if not result:
        return None
    value = float(result[0]["value"][1])
    return None if value != value else value   # NaN(0/0) → 수집 불가


def _vector(promql, key):
    out = []
    for item in _prom("/api/v1/query", query=promql)["result"]:
        value = float(item["value"][1])
        labels = item["metric"]
        out.append({"labels": labels, "value": None if value != value else value} if key is None
                   else {"key": labels.get(key, ""), "value": value})
    return out


def _unavailable(reason):
    return {"status": "unavailable", "reason": reason}


def collect_prometheus():
    try:
        targets = _prom("/api/v1/targets", state="active")["activeTargets"]
    except Exception as exc:
        return {"source": _unavailable(f"Prometheus 연결 실패 ({type(exc).__name__})")}
    with ThreadPoolExecutor(max_workers=8) as pool:
        scalars = dict(zip(QUERIES, pool.map(lambda q: _safe(_scalar, q), QUERIES.values())))
        vectors = dict(zip(VECTOR_QUERIES, pool.map(lambda kv: _safe(_vector, *kv), VECTOR_QUERIES.values())))
        alerts = _safe(lambda: _prom("/api/v1/alerts")["alerts"])
        rules = _safe(lambda: _prom("/api/v1/rules", type="alert")["groups"])
    return {
        "source": {"status": "ok"},
        "targets": [{
            "job": t["labels"].get("job"), "component": t["labels"].get("component"),
            "instance": t["labels"].get("instance"), "health": t.get("health"),
            "last_error": t.get("lastError") or None, "last_scrape": t.get("lastScrape"),
            "scrape_seconds": t.get("lastScrapeDuration"),
        } for t in targets],
        "values": scalars,
        "latency": latency_windows(targets),
        "vectors": vectors,
        "alerts": None if alerts is None else [{
            "name": a["labels"].get("alertname"), "severity": a["labels"].get("severity"),
            "state": a.get("state"), **{k: a.get("annotations", {}).get(k) for k in ("summary", "title", "action")},
            "active_at": a.get("activeAt"), "labels": a.get("labels", {}), "value": a.get("value"),
        } for a in alerts if a["labels"].get("severity") != "none"],   # Watchdog(경보 경로 확인용)은 장애가 아니다
        "alert_rules": None if rules is None else sum(len(g.get("rules", [])) for g in rules),
    }


def alert_rules():
    """알림 관리 화면: Prometheus 경보 규칙 · 지금 상태 · Alertmanager 연결. 규칙 원본은 Git(infra/service/monitoring/alert-rules.yml)."""
    try:
        groups = _prom("/api/v1/rules", type="alert")["groups"]
    except Exception as exc:
        return {"source": _unavailable(f"Prometheus 연결 실패 ({type(exc).__name__})"), "rules": None, "alertmanagers": None}
    managers = _safe(lambda: _prom("/api/v1/alertmanagers"))
    rules = []
    for g in groups:
        for r in g.get("rules", []):
            labels, ann, active = r.get("labels", {}), r.get("annotations", {}), r.get("alerts", [])
            rules.append({
                "group": g.get("name"), "file": g.get("file"), "name": r.get("name"), "severity": labels.get("severity"), "labels": labels,
                "expr": r.get("query"), "for_seconds": r.get("duration"), "summary": ann.get("summary"), "description": ann.get("description"), "annotations": ann,
                "health": r.get("health"), "last_error": r.get("lastError") or None, "state": r.get("state"),
                "last_evaluation": r.get("lastEvaluation"), "evaluation_ms": round(r.get("evaluationTime", 0) * 1000, 2),
                "active": [{"state": a.get("state"), "active_at": a.get("activeAt"), "labels": a.get("labels", {}), "value": a.get("value")} for a in active],
            })
    return {"source": {"status": "ok"}, "generated_at": datetime.now(timezone.utc).isoformat(), "rules": rules,
            "alertmanagers": None if managers is None else {"active": len(managers.get("activeAlertmanagers", [])), "dropped": len(managers.get("droppedAlertmanagers", []))}}


def _safe(fn, *args):
    try:
        return fn(*args)
    except Exception:
        return None


def _k8s_context():
    if not (os.getenv("KUBERNETES_SERVICE_HOST") and (SA_DIR / "token").exists()):
        return None
    host = os.environ["KUBERNETES_SERVICE_HOST"]
    port = os.getenv("KUBERNETES_SERVICE_PORT", "443")
    return {
        "base": f"https://{host}:{port}",
        "namespace": (SA_DIR / "namespace").read_text().strip(),
        "headers": {"Authorization": f"Bearer {(SA_DIR / 'token').read_text().strip()}"},
        "ssl": ssl.create_default_context(cafile=str(SA_DIR / "ca.crt")),
    }


def _quantity(value):
    """K8s 수량 문자열 → CPU 코어 / 바이트."""
    units = {"n": 1e-9, "u": 1e-6, "m": 1e-3, "Ki": 1024, "Mi": 1024**2, "Gi": 1024**3, "k": 1e3, "M": 1e6, "G": 1e9}
    for suffix in sorted(units, key=len, reverse=True):
        if value.endswith(suffix):
            return float(value[: -len(suffix)]) * units[suffix]
    return float(value)


def _http_reason(exc):
    code = getattr(exc, "code", None)
    return f"HTTP {code}" if code else type(exc).__name__


# ---------------------------------------------------------------- 비동기 검사 파이프라인 단계
# 실제 흐름 (routes/jobs.py → outbox_publisher.py → inspection_consumer.py):
#   접수 API 가 이미지 저장 + inspection_jobs · inspection_outbox 를 한 트랜잭션으로 기록 → Publisher 가 outbox 를 RabbitMQ 로 발행
#   → Consumer 가 꺼내 Model Server 를 HTTP 로 호출 → 결과를 inference_requests(또는 재검토 대기열)에 저장, 작업 COMPLETED.
# jobs = Prometheus scrape job, logs = Loki service 라벨 후보 (DEV: 컨테이너 이름에서 ksdd2-/tx03- 를 뗀 값 · K8s: app), alerts = alert-rules.yml 규칙 이름.
PIPELINE_STAGES = (
    {"id": "intake", "label": "접수 API", "jobs": ["defectcatch-api"], "logs": ["api"], "alerts": ["ApiAbsent"],
     "app": "api", "metrics": ["intake_per_min", "rejected_per_min", "window_submitted"]},
    {"id": "outbox", "label": "DB · Outbox", "jobs": [], "logs": ["db", "zd-pg"], "alerts": ["OutboxBacklog", "PipelineSnapshotDown"],
     "app": "zd-pg", "metrics": ["outbox_unpublished", "outbox_oldest_seconds", "db_snapshot_up"]},
    {"id": "publisher", "label": "Publisher", "jobs": ["inspection-publisher"], "logs": ["publisher", "inspection-publisher"],
     "alerts": ["PublisherAbsent"], "app": "inspection-publisher", "metrics": ["published_per_min"]},
    {"id": "queue", "label": "RabbitMQ", "jobs": ["rabbitmq"], "logs": ["rabbitmq"], "alerts": ["QueueBacklog", "RabbitMQQuorumAtRisk"],
     "app": "rabbitmq", "metrics": ["rabbitmq_ready", "rabbitmq_unacked"]},
    {"id": "consumer", "label": "Consumer", "jobs": ["inspection-consumer"], "logs": ["consumer", "inspection-consumer"],
     "alerts": ["ConsumerAbsent", "ConsumerWaitingModel"], "app": "inspection-consumer",
     "metrics": ["throughput_per_min", "consumer_errors_per_min", "process_p95_seconds"]},
    {"id": "model", "label": "Model Server", "jobs": ["model-server"], "logs": ["model-server"],
     "alerts": ["ModelServerAbsent", "PredictErrorRateHigh", "PredictLatencyHigh"], "app": "model-server", "metrics": ["predict_per_min", "predict_p95_seconds", "predict_5xx_per_min",
                 "infer_per_min", "infer_5xx_ratio", "infer_p95_seconds", "inference_p95_seconds", "detector_p95_seconds",
                 "classifier_p95_seconds", "infer_in_progress", "model_ready", "infer_call_fail_per_min", "infer_call_timeout_per_min"]},
    {"id": "result", "label": "결과 저장", "jobs": [], "logs": ["db", "zd-pg"], "alerts": ["PipelineFailureRateHigh", "PipelineWaitTooLong", "PipelineLatencyHigh"],
     "app": "zd-pg", "metrics": ["window_completed", "window_failed", "e2e_p95_seconds", "oldest_wait_seconds"]},
)
STAGE_BY_ID = {s["id"]: s for s in PIPELINE_STAGES}
WAIT_LIMIT, OUTBOX_LIMIT, QUEUE_LIMIT, FAIL_LIMIT = 60, 30, 100, 0.2   # alert-rules.yml 과 같은 기준
RANK = {"normal": 0, "unavailable": 1, "disconnected": 1, "delayed": 2, "failed": 3}


def stage_of_alert(alert):
    """경보 → 단계 id. 규칙 이름이 우선, ScrapeTargetDown 처럼 job 라벨만 있으면 job 으로."""
    for s in PIPELINE_STAGES:
        if alert.get("name") in s["alerts"]:
            return s["id"]
    job = (alert.get("labels") or {}).get("job")
    return next((s["id"] for s in PIPELINE_STAGES if job in s["jobs"]), None)


def failure_rate(values):
    done, failed = values.get("window_completed"), values.get("window_failed")
    if done is None or failed is None or done + failed == 0:
        return None   # 처리 건수가 없으면 실패율을 만들지 않는다 (0% 아님)
    return failed / (done + failed)


def build_pipeline(prom):
    """단계별 상태: normal · delayed · failed · unavailable(미수집) · disconnected(미연결). 근거가 없으면 normal 로 두지 않는다.
    첫 장애 단계(없으면 첫 지연 단계)를 병목 의심(suspect, 추정)으로, 그 뒤 단계를 영향(impacted)으로 표시한다."""
    if prom.get("source", {}).get("status") != "ok":
        return {"status": "unavailable", "reason": prom.get("source", {}).get("reason"), "stages": [], "kpis": None}
    v, targets = prom["values"], prom["targets"]
    firing = [a for a in prom.get("alerts") or [] if a["state"] == "firing"]
    states = {x["key"]: x["value"] for x in (prom["vectors"].get("consumer_states") or [])}
    rate = failure_rate(v)
    stages = []
    for spec in PIPELINE_STAGES:
        own = [t for t in targets if t["job"] in spec["jobs"]]
        up = [t for t in own if t["health"] == "up"]
        alerts = [a for a in firing if stage_of_alert(a) == spec["id"]]
        status, reasons = "normal", []
        metrics = {k: v.get(k) for k in spec["metrics"]}
        if spec["jobs"] and not own:
            status, reasons = "disconnected", ["수집 대상 없음 (Prometheus 설정에 없음)"]
        elif spec["jobs"] and not up:
            status, reasons = "failed", [f"수집 실패: {', '.join(t['last_error'] or t['health'] for t in own)}"]
        elif all(metrics[k] is None for k in spec["metrics"]):
            status, reasons = "unavailable", ["지표 없음"]
        sid = spec["id"]
        if status == "normal":
            if sid == "outbox":
                if v.get("db_snapshot_up") == 0:
                    status, reasons = "failed", ["Publisher 의 DB 상태 조회 실패"]
                elif (v.get("outbox_oldest_seconds") or 0) > OUTBOX_LIMIT:
                    status, reasons = "delayed", [f"Outbox 미전송 {int(v['outbox_oldest_seconds'])}초"]
            elif sid == "queue":
                if (v.get("rabbitmq_ready") or 0) > QUEUE_LIMIT:
                    status, reasons = "delayed", [f"대기 메시지 {int(v['rabbitmq_ready'])}건"]
                # Consumer 는 basic_get 폴링이라 RabbitMQ 의 구독 Consumer 수는 항상 0 이다. 살아 있는 Consumer 수집 대상으로 판단한다.
                if (v.get("rabbitmq_ready") or 0) > 0 and not any(t["health"] == "up" for t in targets if t["job"] == "inspection-consumer"):
                    status, reasons = "delayed", ["대기 메시지가 있는데 살아 있는 Consumer 없음"]
            elif sid == "consumer":
                metrics["consumer_states"] = states or None
                metrics["consumer_targets_up"] = len(up)
                if states.get("waiting_model"):
                    status, reasons = "delayed", ["모델 서버 응답 대기"]
                elif (v.get("consumer_errors_per_min") or 0) > 0:
                    status, reasons = "delayed", [f"처리 오류 {v['consumer_errors_per_min']:.1f}/분"]
            elif sid == "model":
                if v.get("model_ready") == 0:
                    status, reasons = "failed", ["운영 모델 미적재 (서버는 응답)"]
                elif (v.get("predict_5xx_per_min") or 0) > 0 or (v.get("infer_5xx_ratio") or 0) > 0:
                    status, reasons = "delayed", ["5xx 응답 발생"]
                elif (v.get("infer_call_fail_per_min") or 0) > 0:
                    status, reasons = "delayed", [f"Consumer 의 모델 호출 실패 {v['infer_call_fail_per_min']:.1f}/분"]
            elif sid == "result":
                metrics["failure_rate"] = rate
                if rate is not None and rate > FAIL_LIMIT:
                    status, reasons = "failed", [f"실패율 {rate * 100:.0f}%"]
                elif (v.get("oldest_wait_seconds") or 0) > WAIT_LIMIT:
                    status, reasons = "delayed", [f"최장 대기 {int(v['oldest_wait_seconds'])}초"]
        for a in alerts:   # 발생 중 경보가 있으면 그 심각도까지 올린다
            level = "failed" if a.get("severity") == "critical" else "delayed"
            status = level if RANK[level] > RANK[status] else status
            reasons.append(a.get("summary") or a["name"])
        stages.append({"id": sid, "label": spec["label"], "status": status, "reasons": reasons, "metrics": metrics,
                       "targets": [{"instance": t["instance"], "health": t["health"], "last_error": t["last_error"]} for t in own],
                       "alerts": [a["name"] for a in alerts], "logs": spec["logs"], "app": spec["app"]})
    # 병목 의심: 첫 '장애' 단계, 없으면 첫 '지연' 단계. 장애 앞단의 지연(적체)은 원인이 아니라 증상이라 의심으로 두지 않는다.
    abnormal = ([i for i, s in enumerate(stages) if s["status"] == "failed"]
                or [i for i, s in enumerate(stages) if s["status"] == "delayed"])
    if abnormal:
        stages[abnormal[0]]["suspect"] = True
        for s in stages[abnormal[0] + 1:]:
            s["impacted"] = True
    kpis = {"submitted": v.get("window_submitted"), "completed": v.get("window_completed"),
            "intake_per_min": v.get("intake_per_min"), "throughput_per_min": v.get("throughput_per_min"),
            "queue_ready": v.get("rabbitmq_ready"), "queue_unacked": v.get("rabbitmq_unacked"),
            "oldest_wait_seconds": v.get("oldest_wait_seconds"), "failure_rate": rate, "failed": v.get("window_failed"),
            "e2e_p95_seconds": v.get("e2e_p95_seconds"), "e2e_p50_seconds": v.get("e2e_p50_seconds"), "window_minutes": 5}
    return {"status": "ok", "stages": stages, "kpis": kpis}


_cache = {"at": 0.0, "body": None}
OBSERVERS = []   # fn(body): 새 수집 결과를 받는 쪽 (순환 import 없이 resilience 가 붙는다)
_lock = threading.Lock()


def overview():
    """CACHE_SECONDS 동안 같은 결과를 돌려준다. 동시에 여러 요청이 와도 수집은 한 번만."""
    with _lock:
        now = time.monotonic()
        if _cache["body"] is not None and now - _cache["at"] < CACHE_SECONDS:
            return {**_cache["body"], "cached": True}
        prom = collect_prometheus()
        body = {
            "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "environment": "kubernetes" if _k8s_context() else "dev-podman",
            "cache_seconds": CACHE_SECONDS,
            "prometheus": prom,
            "pipeline": build_pipeline(prom),
        }
        _cache.update(at=time.monotonic(), body=body)
    for observe in OBSERVERS:   # 새로 수집했을 때만 (누가 불렀든). resilience 추적기가 등록한다
        try:
            observe(body)
        except Exception:
            pass
    return {**body, "cached": False}
