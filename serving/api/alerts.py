"""화면 위 알림 배너용 API. main.py 끝에서 register(...) 한 줄로 붙인다.

GET  /alerts       로그인한 사용자. 지금 띄울 알림 목록 (화면이 30초마다 묻는다)

알림은 따로 저장하지 않고 물을 때마다 지금 상태로 만든다 (트리거 = 조건을 넘으면 뜨고, 내려가면 사라짐).
  defect_rate · business  알림 관리 화면에서 만든 업무 경보 (이것만 울린 기록을 DB 에 남긴다. 무음 · 보류 중이면 빠진다)
  training     재학습 완료·실패 (최근 TRAINING_HOURS 시간, 관리자만. 학습 이력은 관리자 화면이라서)
  model        기본 검사 모델을 불러오지 못함
  review       배정 라인의 검토 요청(판정 대기) — 최신 건이 바뀌면 새 알림 (최근 REVIEW_HOURS 시간)
  storage      저장 공간 사용률이 STORAGE_LIMIT 이상 (관리자)
  incident     열린 장애 (TX27, 관리자). 같은 장애가 반복 · 승격되면 occurrences 가 id 에 들어가 새 알림이 된다
각 알림의 group = 같은 문제의 반복인지 가르는 기준 (화면의 알림 묶음). 검토 요청 = 하나, 업무 경보 = 규칙 번호, 시스템 장애 = 지문(fingerprint),
저장 공간 = 마운트, 재학습 = 작업. 규칙이나 대상이 다르면 group 도 달라 따로 보인다. id 는 그대로라 읽음 · 지움 기록은 바뀌지 않는다.
각 알림의 target = 화면이 이동할 내부 위치 {tab, view?, type, id?}. 허용 값은 화면(console-nav)이 다시 검사하고,
대상 데이터는 이동한 화면이 기존 API(서버 인가 그대로)로 다시 읽는다. 임의 URL 은 만들지 않는다.
서버 자체가 응답하지 않는 경우와 테스트 알림은 화면(alert-banner.js)이 직접 띄운다.
테스트 알림을 서버에 두지 않는 이유: api Pod가 여러 개(HPA 2~3)라 메모리에 두면 Pod마다 보였다 안 보였다 한다.
can_send_test 는 관리자 화면에만 "알림 테스트" 버튼을 보이게 하는 표시다.
조절 포인트: 아래 환경변수, 업무 경보는 알림 관리 화면
"""
import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

from fastapi import Depends, FastAPI, HTTPException
from prometheus_client.core import REGISTRY, GaugeMetricFamily

import db
import k8s_inventory
import line_access
import observability

log = logging.getLogger("alerts")
# LLM 도우미(routes/llm.py)가 라인 상태를 설명할 때 쓰는 기준. 알림 기준은 알림 관리 화면(alarm_rules)에서 정한다
DEFECT_RATE = float(os.getenv("ALERT_DEFECT_RATE", "0.3"))
DEFECT_MIN_COUNT = int(os.getenv("ALERT_DEFECT_MIN_COUNT", "20"))
TRAINING_HOURS = int(os.getenv("ALERT_TRAINING_HOURS", "24"))
REVIEW_HOURS = int(os.getenv("ALERT_REVIEW_HOURS", "24"))
STORAGE_LIMIT = float(os.getenv("ALERT_STORAGE_LIMIT", "0.9"))


def _now() -> datetime:
    return datetime.now(timezone.utc)


# ================================================================ 알림 관리 (업무 경보 · 무음 · 기준값 · 인수인계)
# 화면: 관리 > 알림 관리 (alert-admin.js), 경로: routes/monitoring.py 의 /monitoring/alarms
# team 하나가 화면 탭 하나다. factory = 공장 관리자(업무 경보), infra = 인프라 관리자(시스템 경보).
#   서로에게는 건수와 상태만 보낸다. 나중에 역할을 나눌 때 team 만 검사하면 된다.
# 업무 경보: 아래 tick() 이 DB 로 계산 → incidents(source = business) 에 기록 → Alertmanager 로 보냄
# 시스템 경보: Prometheus 규칙(alert-rules.yml) → Alertmanager. 기준값만 alarm_rules 에 두고 /metrics 로 내보내 규칙이 읽는다
TICK_SECONDS = int(os.getenv("ALARM_TICK_SECONDS", "30"))   # 0 = 계산 끔
ALERTMANAGER_URLS = [u.strip().rstrip("/") for u in os.getenv("ALERTMANAGER_URLS", "http://127.0.0.1:9093").split(",") if u.strip()]
LOCK_KEY = 31031   # 여러 API Pod 중 하나만 계산한다 (pg advisory lock)
TEAMS = ("factory", "infra")
SILENCE_MINUTES = (30, 60, 120, 240)
SILENCE_MAX = timedelta(hours=4)
HEALTH_DAYS = 7
KST = timezone(timedelta(hours=9))
METRICS = {   # sys_dep: 검사 시스템이 멈추면 라인과 관계없이 변하는 값 → 시스템 장애 때 보류
    "defect": {"label": "불량률", "unit": "%", "op": ">=", "alertname": "LineDefectRateHigh", "sys_dep": False, "max": 100, "ratio": True},
    "volume": {"label": "검사 건수", "unit": "건", "op": "<=", "alertname": "LineVolumeLow", "sys_dep": True, "max": 100000},
    "review": {"label": "판정 대기", "unit": "건", "op": ">=", "alertname": "ReviewBacklogHigh", "sys_dep": True, "max": 100000, "now": True},
    "fail": {"label": "처리 실패율", "unit": "%", "op": ">=", "alertname": "LineFailureRateHigh", "sys_dep": True, "max": 100, "ratio": True},
    "latency": {"label": "평균 처리 시간", "unit": "초", "op": ">=", "alertname": "LineLatencyHigh", "sys_dep": True, "max": 600, "ratio": True},
}
INFRA_METRICS = {   # 인프라 관리자가 화면에서 추가하는 경보. 값은 Prometheus 에서 읽는다 (key = observability.QUERIES). api · DB · Prometheus 가 죽으면 울리지 않는다
    "queue": {"label": "검사 대기열", "unit": "건", "key": "rabbitmq_ready", "stage": "queue", "alertname": "CustomQueueHigh", "max": 100000},
    "wait": {"label": "가장 오래 기다린 작업", "unit": "초", "key": "oldest_wait_seconds", "stage": "result", "alertname": "CustomWaitHigh", "max": 86400},
    "outbox": {"label": "Outbox 미전송 시간", "unit": "초", "key": "outbox_oldest_seconds", "stage": "outbox", "alertname": "CustomOutboxHigh", "max": 86400},
    "job_fail": {"label": "최근 5분 검사 실패율", "unit": "%", "key": "job_fail", "stage": "result", "alertname": "CustomJobFailureHigh", "max": 100},
    "job_p95": {"label": "검사 처리 시간 p95", "unit": "초", "key": "e2e_p95_seconds", "stage": "result", "alertname": "CustomJobLatencyHigh", "max": 3600},
    "predict_error": {"label": "화면 검사 오류 비율", "unit": "%", "key": "predict_error", "stage": "model", "alertname": "CustomPredictErrorHigh", "max": 100},
    "predict_p95": {"label": "화면 검사 응답 p95", "unit": "초", "key": "predict_p95_seconds", "stage": "model", "alertname": "CustomPredictLatencyHigh", "max": 600},
}
METRICS |= {k: {**v, "op": ">=", "sys_dep": False, "now": True, "team": "infra"} for k, v in INFRA_METRICS.items()}
SYSTEM_LIMITS = {   # 화면에서 바꿀 수 있는 기준값. default 는 alert-rules.yml 의 vector(기본값) 과 같아야 한다 (test_alarms.py 가 확인)
    "QueueBacklog": {"unit": "건", "default": 100, "min": 20, "max": 2000},
    "PipelineWaitTooLong": {"unit": "초", "default": 60, "min": 10, "max": 600},
    "OutboxBacklog": {"unit": "초", "default": 30, "min": 5, "max": 600},
    "PipelineFailureRateHigh": {"unit": "%", "default": 20, "min": 1, "max": 80},
    "PredictErrorRateHigh": {"unit": "%", "default": 10, "min": 1, "max": 50},
    "PipelineLatencyHigh": {"unit": "초", "default": 5, "min": 1, "max": 60},
    "PredictLatencyHigh": {"unit": "초", "default": 3, "min": 0.5, "max": 30},
    "PodRestartsFrequent": {"unit": "회", "default": 3, "min": 1, "max": 20},
    "DBDiskUsageHigh": {"unit": "%", "default": 80, "min": 50, "max": 95},
    "NodeDiskUsageHigh": {"unit": "%", "default": 85, "min": 60, "max": 95},
    "NodeMemoryHigh": {"unit": "%", "default": 90, "min": 60, "max": 98},
}
SOURCES = {   # 지표가 있어야 동작하는 규칙 → 필요한 값 (_k8s 의 항목 또는 observability.QUERIES 의 key). 값이 없으면 화면에 "수집 준비 전"
    "PodCrashLooping": "pods", "PodNotReady": "pods", "PodRestartsFrequent": "pods", "HPAMaxedOut": "hpa", "NodeNotReady": "nodes", "DBInstanceDown": "db", "DBReplicaMissing": "db",
    "DBDiskUsageHigh": "db_disk_percent", "NodeDiskUsageHigh": "node_disk_percent", "NodeMemoryHigh": "node_memory_percent",
}
STAGE_ONLY = {   # alert-rules-stage.yml 의 규칙. 로컬에는 이 서비스가 없어 화면에 이름만 보인다 (test_alarms.py 가 비교)
    "ConsumerAbsent": "Consumer 전부 중단", "ModelServerAbsent": "모델 서버 전부 중단", "PublisherAbsent": "Publisher 전부 중단",
    "RabbitMQQuorumAtRisk": "RabbitMQ 과반 위험", "AlertmanagerClusterDegraded": "Alertmanager 이중화 깨짐", "ScrapeTargetDown": "수집 대상 1대 응답 없음",
}
TARGETS = {   # 한 규칙이 여러 대상에서 따로 울리는 경우: 대상을 가르는 라벨. 무음을 "이 대상만"으로 좁힐 때 쓴다 (test_alarms.py 가 규칙 파일과 비교)
    "ScrapeTargetDown": "job", "PodCrashLooping": "pod", "PodRestartsFrequent": "pod", "PodNotReady": "pod", "HPAMaxedOut": "hpa",
    "NodeNotReady": "node", "NodeDiskUsageHigh": "instance", "NodeMemoryHigh": "instance", "AlertThresholdInvalid": "rule",
}
STAGE_LABELS = {"infra": "파드 · 노드", "db": "DB", "platform": "플랫폼"}
DB_CLUSTER = observability.STAGE_BY_ID["outbox"]["app"]   # CNPG 클러스터 이름
CAUSES = {"ConsumerAbsent", "ModelServerAbsent", "PublisherAbsent", "ApiAbsent"}   # alertmanager.yml 의 보류 규칙과 같다
_k8s = {}           # 파드 · HPA · 노드 · DB 상태 (tick 이 갱신, /metrics 가 읽음). 읽지 못한 항목은 넣지 않는다
_system = {}        # 규칙 이름 → {threshold, enabled} (tick 이 갱신, /metrics 가 읽음)
_am_cache = {"at": 0.0, "body": None}
_health_cache = {"at": 0.0, "body": None}
_alarm_thread = None


class AlarmUnavailable(Exception):
    """Alertmanager 에 연결할 수 없음."""


def _iso(value) -> str | None:
    return value.astimezone(timezone.utc).isoformat() if value else None


def _parse(value: str) -> datetime:
    return datetime.fromisoformat(re.sub(r"\.\d+", "", value).replace("Z", "+00:00"))


# ---------------------------------------------------------------- 업무 경보 계산
_RECENT = """
    SELECT prediction, total_latency_ms FROM inference_requests
     WHERE created_at >= %(since)s AND (%(line)s::text = 'all' OR split_part(filename, '/', 1) = %(line)s::text)
    UNION ALL
    SELECT payload->>'prediction', (payload->>'total_latency_ms')::float8::int FROM inference_review_queue
     WHERE payload IS NOT NULL AND created_at >= %(since)s AND (%(line)s::text = 'all' OR split_part(payload->>'filename', '/', 1) = %(line)s::text)
"""


def measure(conn, cfg: dict) -> dict:
    """규칙의 지금 값. 판단할 수 없으면 value = None 과 이유를 돌려준다 (0 으로 채우지 않는다)."""
    line, metric = cfg["line"], cfg["metric"]
    if METRICS[metric].get("team") == "infra":
        prom = observability.overview()["prometheus"]
        if prom["source"]["status"] != "ok":
            return {"value": None, "count": 0, "reason": "Prometheus 연결 실패", "unknown": True}
        value = _system_values(prom.get("values") or {}).get(METRICS[metric]["key"])
        return {"value": None if value is None else round(value, 1), "count": 0, "reason": "지표 없음 또는 최근 요청 없음" if value is None else None}
    params = {"since": _now() - timedelta(minutes=cfg["window"]), "line": line}
    if line != "all" or metric == "volume":
        running, known = conn.execute(
            "SELECT count(*) FILTER (WHERE pl.is_active AND NOT COALESCE(lc.stopped, false)), count(*) FILTER (WHERE pl.is_active) "
            "FROM production_lines pl LEFT JOIN line_controls lc ON lc.line = pl.code WHERE %(line)s::text = 'all' OR pl.code = %(line)s::text", params).fetchone()
        if not known:
            return {"value": None, "count": 0, "reason": "등록된 라인 없음" if line == "all" else "사용 중인 라인이 아님"}
        if metric == "volume" and not running:
            return {"value": None, "count": 0, "reason": "라인 일시정지 중"}
    if metric == "review":
        count = conn.execute("SELECT count(*) FROM inference_review_queue WHERE payload IS NOT NULL "
                             "AND (%(line)s::text = 'all' OR split_part(payload->>'filename', '/', 1) = %(line)s::text)", params).fetchone()[0]
        return {"value": count, "count": count, "reason": None}
    if metric == "fail":
        total, part = conn.execute(
            "SELECT count(*), count(*) FILTER (WHERE status = 'FAILED') FROM inspection_jobs "
            "WHERE ((status = 'COMPLETED' AND completed_at >= %(since)s) OR (status = 'FAILED' AND updated_at >= %(since)s)) "
            "AND (%(line)s::text = 'all' OR split_part(filename, '/', 1) = %(line)s::text)", params).fetchone()
        value = 100 * part / total if total else None
    else:
        total, part, latency = conn.execute("SELECT count(*), count(*) FILTER (WHERE prediction = 'defect'), avg(total_latency_ms)::float8 / 1000 "
                                            f"FROM ({_RECENT}) AS recent", params).fetchone()
        if metric == "volume":
            return {"value": total, "count": total, "reason": None}
        value = latency if metric == "latency" else 100 * part / total if total else None
    if value is None or total < cfg["min_count"]:
        return {"value": None, "count": total, "reason": f"검사 {total}건 (최소 {cfg['min_count']}건 필요)"}
    return {"value": round(value, 1), "count": total, "part": part, "reason": None}


def _system_values(values: dict) -> dict:
    """observability 의 지금 값에 비율(%) 두 개를 더한다. 요청이 없으면 비율을 만들지 않는다."""
    rate, predicts = observability.failure_rate(values), values.get("predict_per_min")
    return {**values, "job_fail": None if rate is None else rate * 100, "predict_error": 100 * (values.get("predict_5xx_per_min") or 0) / predicts if predicts else None}


def breached(cfg: dict, value) -> bool:
    if value is None:
        return False
    return value <= cfg["value"] if cfg["op"] == "<=" else value >= cfg["value"]


def _summary(cfg: dict, value) -> str:
    m = METRICS[cfg["metric"]]
    return f"{'지금' if m.get('now') else '최근 %d분' % cfg['window']} {m['label']} {value:g}{m['unit']} (기준 {cfg['value']:g}{m['unit']} {'이하' if cfg['op'] == '<=' else '이상'})"


def _custom_rules(conn, team: str | None = None, enabled_only=False) -> list[dict]:
    """화면에서 만든 규칙 (config 에 metric 이 있다). metric 이 없는 infra 행은 Prometheus 규칙의 기준값이다."""
    rows = conn.execute("SELECT id, name, enabled, config, pending_since, updated_at FROM alarm_rules WHERE config ? 'metric' AND deleted_at IS NULL "
                        "AND team = COALESCE(%s, team) AND (enabled OR NOT %s) ORDER BY id", (team, enabled_only)).fetchall()
    return [dict(zip(("id", "name", "enabled", "config", "pending_since", "updated_at"), r)) for r in rows]


def evaluate(conn) -> list[dict] | None:
    """켜진 규칙을 계산해 incidents 를 열고 닫는다. 반환: Alertmanager 로 보낼 경보, 다른 Pod 가 계산 중이면 None."""
    import incidents
    if not conn.execute("SELECT pg_try_advisory_xact_lock(%s)", (LOCK_KEY,)).fetchone()[0]:
        return None
    now, out, live = _now(), [], set()
    for rule in _custom_rules(conn, enabled_only=True):
        cfg, m = rule["config"], measure(conn, rule["config"])
        if m.get("unknown"):   # 값을 못 읽는 동안에는 울리던 경보를 해결로 바꾸지 않는다
            live.add(f"business:{rule['id']}")
            continue
        hit = breached(cfg, m["value"])
        since = (rule["pending_since"] or now) if hit else None
        if since != rule["pending_since"]:
            conn.execute("UPDATE alarm_rules SET pending_since = %s WHERE id = %s", (since, rule["id"]))
        if not hit or now - since < timedelta(minutes=cfg["hold"]):
            continue
        live.add(f"business:{rule['id']}")
        spec = METRICS[cfg["metric"]]
        impact = {**{k: cfg[k] for k in ("line", "metric", "op", "window", "action")}, "rule_id": rule["id"], "alertname": spec["alertname"], "team": _team(cfg),
                  "sys_dep": spec["sys_dep"], "value": m["value"], "limit": cfg["value"], "unit": spec["unit"], "count": m["count"], "part": m.get("part")}
        facts = json.dumps([_summary(cfg, m["value"])], ensure_ascii=False)
        found = conn.execute("UPDATE incidents SET last_seen_at = now(), title = %s, severity = %s, impact = %s, facts = %s "
                             "WHERE fingerprint = %s AND status <> 'resolved' RETURNING started_at",
                             (rule["name"], cfg["severity"], json.dumps(impact, ensure_ascii=False), facts, f"business:{rule['id']}")).fetchone()
        if found is None:
            new_id, *found = conn.execute(
                "INSERT INTO incidents (fingerprint, source, rules, severity, title, target, impact, started_at, facts) "
                "VALUES (%s, 'business', %s, %s, %s, %s, %s, %s, %s) RETURNING id, started_at",
                (f"business:{rule['id']}", [spec["alertname"]], cfg["severity"], rule["name"], json.dumps({"tab": "alerts", "type": "lines"}),
                 json.dumps(impact, ensure_ascii=False), since, facts)).fetchone()
            incidents._event(conn, new_id, "opened", {"facts": json.loads(facts)})
        out.append({"labels": _labels(rule["id"], cfg), "annotations": {"summary": _summary(cfg, m["value"]), "title": rule["name"], "action": cfg["action"]},
                    "startsAt": _iso(found[0]), "endsAt": _iso(now + timedelta(seconds=TICK_SECONDS * 4 or 120))})
    for id_, fingerprint, severity, impact, started in conn.execute(
            "SELECT id, fingerprint, severity, impact, started_at FROM incidents WHERE source = 'business' AND status <> 'resolved'").fetchall():
        if fingerprint not in live:
            conn.execute("UPDATE incidents SET status = 'resolved', resolved_at = now() WHERE id = %s", (id_,))
            incidents._event(conn, id_, "resolved", {"reason": "조건 해소 또는 규칙 변경"})
            out.append({"labels": _labels(impact["rule_id"], {**impact, "severity": severity}), "startsAt": _iso(started), "endsAt": _iso(now)})
    return out


def _team(cfg: dict) -> str:
    return METRICS[cfg["metric"]].get("team", "factory")


def _labels(rule_id: int, cfg: dict) -> dict:
    spec, team = METRICS[cfg["metric"]], _team(cfg)
    where = {"stage": spec["stage"]} if team == "infra" else {"line": cfg["line"], "sys_dep": str(spec["sys_dep"]).lower()}
    return {"alertname": spec["alertname"], "team": team, "severity": cfg["severity"], "rule_id": str(rule_id), **where}


def read_k8s(inv: dict) -> dict:
    """인벤토리 → 경보 규칙이 쓰는 값. 권한이 없거나 못 읽은 항목은 뺀다 (0 으로 채우지 않음)."""
    if inv.get("status") != "ok":
        return {}
    out, errors = {"ns": inv.get("namespace")}, inv.get("errors") or {}
    if "pods" not in errors:
        alive = [p for p in inv["pods"] if p["phase"] in ("Running", "Pending")]   # 끝난 Job 은 뺀다
        out["pods"] = [{"pod": p["name"], "restarts": p["restarts"], "ready": p["all_ready"], "crashloop": p["health"] == "crashloop"} for p in alive]
        db_pods = [p for p in alive if p["labels"].get("cnpg.io/cluster") == DB_CLUSTER and p["labels"].get("cnpg.io/podRole", "instance") == "instance"]
        disks = [v for v in inv["pvcs"] if re.fullmatch(re.escape(DB_CLUSTER) + r"-\d+", v["name"])]   # 파드가 사라져도 디스크는 남으므로 원래 대수로 쓴다
        if disks and "pvcs" not in errors:
            role = lambda p: p["labels"].get("cnpg.io/instanceRole") or p["labels"].get("role")
            ready = [p for p in db_pods if p["all_ready"]]
            out["db"] = {"total": len(disks), "ready": len(ready), "replicas": sum(role(p) == "replica" for p in ready)}
    if "hpa" not in errors:
        out["hpa"] = [{"hpa": h["name"], "current": h["current"], "max": h["max"]} for h in inv["hpa"] if h["current"] is not None and h["max"] > h["min"]]
    if "nodes" not in errors:
        out["nodes"] = [{"node": n["name"], "ready": n["ready"]} for n in inv["nodes"]]
    return out


LIMIT_ROWS = "SELECT name, enabled, config FROM alarm_rules WHERE team = 'infra' AND NOT config ? 'metric'"


def tick() -> None:
    """기준값 읽기 → 화면에서 만든 경보 계산 → Alertmanager 2대 모두에게 보내기."""
    with db.connect_db() as conn:
        rows = conn.execute(LIMIT_ROWS).fetchall()
        _system.clear()
        _system.update({name: {"enabled": enabled, "threshold": config.get("threshold")} for name, enabled, config in rows})
        found = evaluate(conn)
    if found:
        for base in ALERTMANAGER_URLS:
            try:
                _am("POST", "/alerts", found, base)
            except AlarmUnavailable:
                pass   # 연결 상태는 화면이 따로 보여 준다. 경보 자체는 DB 에 남아 있다
    _am_cache["at"] = 0.0


class _LimitCollector:
    """alert-rules.yml 이 읽는 값: 화면에서 바꾼 기준값 · 꺼진 규칙(없으면 규칙이 Git 기본값을 쓴다)과 쿠버네티스 상태.
    여러 api 파드가 같은 값을 내므로 규칙은 max · min 으로 읽는다."""
    def collect(self):
        limit = GaugeMetricFamily("zerodefect_alert_threshold", "Alert threshold set on the alert admin screen", labels=["rule"])
        enabled = GaugeMetricFamily("zerodefect_alert_enabled", "0 when the rule is turned off on the alert admin screen", labels=["rule"])
        for name, state in list(_system.items()):
            if state["threshold"] is not None:
                limit.add_metric([name], state["threshold"])
            enabled.add_metric([name], int(state["enabled"]))
        yield from (limit, enabled)
        k8s = dict(_k8s)
        for key, label, fields in (("pods", "pod", ("restarts", "ready", "crashloop")), ("hpa", "hpa", ("current", "max")), ("nodes", "node", ("ready",))):
            for field in fields if key in k8s else ():
                family = GaugeMetricFamily(f"zerodefect_{label}_{field}", f"Kubernetes API: {label} {field} (read by api)", labels=[label])
                for item in k8s[key]:
                    family.add_metric([item[label]], int(item[field]))
                yield family
        for field, value in k8s.get("db", {}).items():
            yield GaugeMetricFamily(f"zerodefect_db_instances_{field}", f"Kubernetes API: {DB_CLUSTER} instances {field}", value=value)


def start_alarms() -> None:
    global _alarm_thread
    if TICK_SECONDS <= 0 or _alarm_thread:
        return
    REGISTRY.register(_LimitCollector())

    def loop():
        failing = False
        from routes.monitoring import inventory   # 모니터링 화면과 같은 10초 캐시를 쓴다
        while True:
            try:
                fresh = read_k8s(inventory())
            except Exception:
                fresh = {}
            for key in _k8s.keys() - fresh.keys():
                _k8s.pop(key, None)
            _k8s.update(fresh)
            try:
                tick()
                failing = False
            except Exception as exc:   # DB 전환 전 · DB 중단: 한 번만 경고하고 계속 시도
                if not failing:
                    log.warning("업무 경보 계산 실패 (계속 재시도): %s", type(exc).__name__)
                failing = True
            time.sleep(TICK_SECONDS)

    _alarm_thread = threading.Thread(target=loop, name="alarm-tick", daemon=True)
    _alarm_thread.start()


# ---------------------------------------------------------------- Alertmanager (무음 · 억제)
def _am(method: str, path: str, body=None, base: str | None = None):
    for url in [base] if base else ALERTMANAGER_URLS:
        request = urllib.request.Request(f"{url}/api/v2{path}", method=method, headers={"Content-Type": "application/json"},
                                         data=None if body is None else json.dumps(body).encode())
        try:
            with urllib.request.urlopen(request, timeout=2.5) as response:
                text = response.read()
                return json.loads(text) if text else None
        except urllib.error.HTTPError as exc:
            raise ValueError(f"Alertmanager 가 요청을 거절했습니다 (HTTP {exc.code})") from None
        except (OSError, ValueError):
            continue
    raise AlarmUnavailable


def alertmanager() -> dict:
    """연결 수 · 경보 상태 · 무음. 연결되지 않으면 alerts · silences = None."""
    if _am_cache["body"] is not None and time.monotonic() - _am_cache["at"] < 5:
        return _am_cache["body"]
    up = []
    for base in ALERTMANAGER_URLS:
        try:
            _am("GET", "/status", base=base)
            up.append(base)
        except (AlarmUnavailable, ValueError):
            continue
    body = {"up": len(up), "total": len(ALERTMANAGER_URLS), "alerts": None, "silences": None}
    if up:
        try:
            body |= {"alerts": _am("GET", "/alerts", base=up[0]), "silences": _am("GET", "/silences", base=up[0])}
        except (AlarmUnavailable, ValueError):
            body |= {"alerts": None, "silences": None}
    _am_cache.update(at=time.monotonic(), body=body)
    return body


def _silence_target(silence: dict) -> dict:
    return {m["name"]: m["value"] for m in silence["matchers"] if m.get("isEqual", True) and not m.get("isRegex")}


def _silence_only(target: dict) -> str | None:
    """대상 하나만 끈 무음이면 그 대상 이름 (규칙 전체를 껐으면 None)."""
    return target.get(TARGETS.get(target.get("alertname"), ""))


def _silence_view(silence: dict) -> dict:
    start, end = _parse(silence["startsAt"]), _parse(silence["endsAt"])
    target = _silence_target(silence)
    return {"id": silence["id"], "team": target.get("team"), "alertname": target.get("alertname"), "only": _silence_only(target), "rule_id": int(target["rule_id"]) if "rule_id" in target else None,
            "by": silence["createdBy"], "reason": silence["comment"], "starts_at": _iso(start), "ends_at": _iso(end),
            "can_extend": end + timedelta(hours=1) <= start + SILENCE_MAX}


def _system_titles() -> dict[str, str]:
    """시스템 경보 이름 → 화면 제목. Prometheus 를 못 읽으면 빈 값 (이름 그대로 쓴다)."""
    return {r["name"]: r["annotations"].get("title") or r["name"] for r in observability.alert_rules()["rules"] or []}


def _silence_title(conn, silence: dict) -> str:
    target = _silence_target(silence)
    if name := target.get("alertname"):
        only = _silence_only(target)
        return _system_titles().get(name, name) + (f" ({only})" if only else "")
    row = conn.execute("SELECT name FROM alarm_rules WHERE id::text = %s", (target.get("rule_id"),)).fetchone()
    return row[0] if row else "삭제된 경보"


def alarm_state(team: str, labels: dict, started_at: datetime, am: dict) -> dict:
    """active · silenced(사람이 끔) · held(시스템 장애 때문에 보류) · inhibited(더 큰 경보에 가려짐) · unknown(Alertmanager 확인 불가)."""
    out = {"state": "unknown", "silence": None, "because": [], "unmuted_at": None}
    if am["alerts"] is None:
        return out
    by_print = {a["fingerprint"]: a for a in am["alerts"]}
    found = next((a for a in am["alerts"] if all(a["labels"].get(k) == v for k, v in labels.items())), None)
    status = found["status"] if found else {}
    silences = am["silences"] or []
    mine = [s for s in silences if _silence_target(s).get("team") == team
            and all(labels.get(k) == v for k, v in _silence_target(s).items())]
    active = next((s for s in mine if s["status"]["state"] == "active"), None)
    sources = [by_print[f]["labels"] for f in status.get("inhibitedBy") or [] if f in by_print]
    out["state"] = "active"
    if active:
        out |= {"state": "silenced", "silence": _silence_view(active)}
    elif status.get("inhibitedBy"):
        held = team == "factory" and any(s.get("team") == "infra" for s in sources)
        out |= {"state": "held" if held else "inhibited", "because": [] if held else sorted({s["alertname"] for s in sources})}
    else:   # 무음이 끝났는데 같은 경보가 계속 울리고 있음 → 원인을 확인해야 한다
        ended = [_parse(s["endsAt"]) for s in mine if s["status"]["state"] == "expired" and _parse(s["endsAt"]) > started_at]
        out["unmuted_at"] = _iso(max(ended)) if ended else None
    return out


def _stage_label(stage: str | None) -> str:
    known = observability.STAGE_BY_ID.get(stage)
    return known["label"] if known else STAGE_LABELS.get(stage, "플랫폼")


def _business(conn, am: dict) -> list[dict]:
    """화면에서 만든 경보 중 울리는 것 (두 팀 모두)."""
    rows = conn.execute("SELECT id, title, severity, impact, started_at, facts FROM incidents WHERE source = 'business' AND status <> 'resolved' "
                        "ORDER BY (severity = 'critical') DESC, started_at").fetchall()
    return [{"id": f"business-{id_}", "incident_id": id_, "name": impact["alertname"], "title": title, "severity": severity, "line": impact["line"], "team": impact.get("team", "factory"),
             "summary": facts[0], "action": impact["action"], "rule_id": impact["rule_id"], "started_at": _iso(started), "impact": impact,
             "stage": METRICS[impact["metric"]].get("stage"), "stage_label": _stage_label(METRICS[impact["metric"]].get("stage")) if impact.get("team") == "infra" else None,
             **alarm_state(impact.get("team", "factory"), {"team": impact.get("team", "factory"), "rule_id": str(impact["rule_id"])}, started, am)}
            for id_, title, severity, impact, started, facts in rows]


def _steps(rule: dict | None, labels: dict) -> list[dict]:
    """규칙의 steps → 확인 순서. "$ " 로 시작하는 줄은 바로 앞 설명의 명령이다. 쿠버네티스가 없는 환경에서는 명령을 뺀다."""
    text, out = ((rule or {}).get("annotations") or {}).get("steps") or "", []
    text = re.sub(r"\{\{\s*\$labels\.(\w+)\s*\}\}", lambda m: labels.get(m[1], "?"), text)
    for line in filter(None, map(str.strip, text.splitlines())):
        if not line.startswith("$ "):
            out.append({"text": line, "command": None})
        elif out and _k8s.get("ns"):
            out[-1]["command"] = line[2:].replace("NAMESPACE", _k8s["ns"])
    return out


def _link(name: str, labels: dict) -> dict | None:
    """파이프라인 단계가 아닌 경보가 열 인프라 모니터링 대상 (파드 · 노드 · 워크로드 이름)."""
    kind, target = TARGETS.get(name), labels.get(TARGETS.get(name))
    if kind in ("pod", "node"):
        found = {"type": kind, "id": target}
    elif labels.get("stage") == "db":
        found = {"type": "topology", "id": DB_CLUSTER}
    elif name == "AlertThresholdInvalid":
        found = {"type": "topology", "id": "api"}
    elif kind == "instance":
        found = {"type": "topology", "id": ""}
    else:
        found = {"type": "topology", "id": target or ("prometheus" if name == "PrometheusRuleFailures" else "alertmanager")}
    return {"tab": "monitor", "view": "infra", **found}


def _system_alarms(am: dict) -> list[dict] | None:
    """Prometheus 가 본 시스템 경보 (Watchdog 제외). 조회 실패면 None."""
    prom = observability.overview()["prometheus"]
    if prom["source"]["status"] != "ok" or prom.get("alerts") is None:
        return None
    out, rules = [], {r["name"]: r for r in observability.alert_rules()["rules"] or []}
    for a in prom["alerts"]:
        labels, started = a["labels"], _parse(a["active_at"])
        state = {"state": "pending", "silence": None, "because": [], "unmuted_at": None} if a["state"] != "firing" else alarm_state("infra", labels, started, am)
        stage = observability.STAGE_BY_ID.get(labels.get("stage"))
        out.append({"id": "|".join(f"{k}={v}" for k, v in sorted(labels.items())), "name": a["name"], "title": a.get("title") or a["name"], "severity": a["severity"],
                    "stage": stage and stage["id"], "stage_label": _stage_label(labels.get("stage")), "only": labels.get(TARGETS.get(a["name"], "")), "rule_id": None,
                    "link": None if stage else _link(a["name"], labels), "steps": _steps(rules.get(a["name"]), labels),
                    "due_at": _iso(started + timedelta(seconds=rules[a["name"]]["for_seconds"] or 0)) if a["state"] != "firing" and a["name"] in rules else None,
                    "summary": a.get("summary"), "action": a.get("action"), "started_at": _iso(started), "logs": stage["logs"][0] if stage else None, **state})
    return sorted(out, key=lambda x: (x["severity"] != "critical", x["started_at"]))


def _system_status(system: list[dict] | None) -> dict:
    """공장 관리자에게 보이는 한 줄. 경보 이름은 넣지 않는다."""
    if system is None:
        return {"status": "unknown", "since": None}
    firing = [a for a in system if a["state"] != "pending"]
    down = [a for a in firing if a["name"] in CAUSES]
    worst = down or firing
    return {"status": "down" if down else "degraded" if firing else "ok", "since": min((a["started_at"] for a in worst), default=None)}


def other_incidents(alarms: list[dict] | None, rows: list[dict]) -> list[dict]:
    """열린 장애 중 경보 목록에 없는 것 (쿠버네티스 이벤트 · 저장 공간 등). 경보로 열린 장애는 위에 이미 있으므로 뺀다."""
    names = {a["name"] for a in alarms or []}
    return [{"id": i["id"], "title": i["title"], "severity": i["severity"], "source": i["source"], "summary": next(iter(i["facts"]), ""), "started_at": i["started_at"],
             "acknowledged_at": i.get("acknowledged_at"), "acknowledged_by": i.get("acknowledged_by")}
            for i in rows if not (i["rules"] and set(i["rules"]) <= names)]


# 확인(담당자) 기록은 변경 이력(incident_events)에 detail.ack = 경보 id 로 남긴다. 경보가 풀렸다가 다시 울리면 그 전의 확인은 치지 않는다.
def with_acks(alarms: list[dict], acks: list[tuple], user_id: int | None = None) -> list[dict]:
    """acks = (경보 id, 시각, 이름, 사용자 번호) 최신순. 지금 울림이 시작된 뒤의 가장 최근 확인만 붙인다."""
    latest = {}
    for id_, at, by, actor in acks:
        latest.setdefault(id_, (at, by, actor))
    out = []
    for a in alarms:
        at, by, actor = latest.get(a["id"], (None, None, None))
        valid = at is not None and at >= datetime.fromisoformat(a["started_at"])
        out.append({**a, "ack": {"by": by or "알 수 없음", "at": _iso(at), "mine": actor == user_id} if valid else None})
    return out


def _acks(conn, alarms: list[dict]) -> list[tuple]:
    return conn.execute("SELECT e.detail->>'ack', e.at, split_part(u.email, '@', 1), e.actor FROM incident_events e LEFT JOIN users u ON u.id = e.actor "
                        "WHERE e.incident_id IS NULL AND e.detail->>'ack' = ANY(%s) ORDER BY e.at DESC, e.id DESC", ([a["id"] for a in alarms],)).fetchall()


def ack_alarm(user_id: int, team: str, alarm_id: str) -> None:
    """울리는 경보를 내가 맡는다. 다른 사람이 맡은 경보는 이어받는다."""
    am = alertmanager()
    system = _system_alarms(am) if team == "infra" else []
    with db.connect_db() as conn:
        conn.execute("SELECT pg_advisory_xact_lock(%s)", (LOCK_KEY + 3,))
        found = [a for a in (system or []) + [b for b in _business(conn, am) if b["team"] == team] if a["id"] == alarm_id and a["state"] != "pending"]
        if not found:
            raise LookupError
        alarm = with_acks(found, _acks(conn, found), user_id)[0]
        if alarm["ack"] and alarm["ack"]["mine"]:
            raise ValueError("이미 확인한 경보입니다.")
        title = alarm["title"] + (f" ({alarm['only']})" if alarm.get("only") else "")
        _log(conn, "alarm_rule", team, user_id, f"경보 확인 · {title}", f"{alarm['ack']['by']} 담당을 이어받음" if alarm["ack"] else "", ack=alarm_id)


def alarm_overview(team: str, user_id: int | None = None) -> dict:
    import incidents
    am = alertmanager()
    system = _system_alarms(am)
    others = other_incidents(system, incidents.list_incidents("open", 50)) if team == "infra" else []
    with db.connect_db() as conn:
        business = _business(conn, am)
        shown = [*(system or []), *business]
        acked = with_acks(shown, _acks(conn, shown), user_id)
        system, business = system and acked[:len(system)], acked[len(system or []):]
        names = dict(conn.execute("SELECT id, split_part(email, '@', 1) FROM users WHERE id = ANY(%s)", ([i["acknowledged_by"] for i in others if i["acknowledged_by"]],)).fetchall())
        for i in others:
            i["acknowledged_by"] = names.get(i["acknowledged_by"])
        silences = [{**_silence_view(s), "title": _silence_title(conn, s)} for s in am["silences"] or []
                    if _silence_target(s).get("team") == team and s["status"]["state"] == "active"]
    beat = next((a for a in am["alerts"] or [] if a["labels"].get("alertname") == "Watchdog"), None)
    body = {"generated_at": _iso(_now()), "team": team, "alertmanager": {"up": am["up"], "total": am["total"], "readable": am["alerts"] is not None},
            "silences": sorted(silences, key=lambda s: s["ends_at"])}
    custom, business = [a for a in business if a["team"] == "infra"], [a for a in business if a["team"] == "factory"]
    if team == "factory":
        return {**body, "alarms": business, "system": _system_status(system)}
    alarms = None if system is None else sorted(system + custom, key=lambda x: (x["severity"] != "critical", x["started_at"]))
    return {**body, "alarms": alarms, "incidents": others, "watchdog_at": _iso(_parse(beat["updatedAt"])) if beat else None,
            "factory": {"active": sum(a["state"] in ("active", "unknown") for a in business), "held": [a["title"] for a in business if a["state"] == "held"]}}


# ---------------------------------------------------------------- 규칙 (화면에서 추가 · 수정)
def _log(conn, kind: str, team: str, actor: int, what: str, change: str = "", reason: str = "", **extra) -> int:
    detail = {"team": team, "what": what, "change": change, "reason": reason, **extra}
    return conn.execute("INSERT INTO incident_events (kind, actor, detail) VALUES (%s, %s, %s) RETURNING id",
                        (kind, actor, json.dumps(detail, ensure_ascii=False))).fetchone()[0]


def _line_names(conn) -> dict[str, str]:
    return dict(conn.execute("SELECT code, name FROM production_lines").fetchall())


def _condition(cfg: dict, lines: dict[str, str]) -> str:
    m = METRICS[cfg["metric"]]
    line = "" if m.get("team") else "전체 라인 " if cfg["line"] == "all" else f"{lines.get(cfg['line'], cfg['line'])} "
    span = "지금" if m.get("now") else f"최근 {cfg['window']}분"
    hold = f", {cfg['hold']}분 지속" if cfg["hold"] else ""
    return f"{line}{span} {m['label']} {cfg['value']:g}{m['unit']} {'이하' if cfg['op'] == '<=' else '이상'}{hold} · {'심각' if cfg['severity'] == 'critical' else '경고'}"


def check_config(conn, cfg: dict) -> dict:
    """화면에서 온 값을 저장할 모양으로. 잘못된 값은 ValueError."""
    spec = METRICS[cfg["metric"]]
    if not 0 <= cfg["value"] <= spec["max"]:
        raise ValueError(f"기준값은 0~{spec['max']}{spec['unit']} 사이여야 합니다.")
    if spec["op"] == ">=" and cfg["value"] <= 0:
        raise ValueError("기준값은 0보다 커야 합니다.")
    if _team(cfg) == "infra":
        cfg = {**cfg, "line": "all"}
    if cfg["line"] != "all" and not conn.execute("SELECT 1 FROM production_lines WHERE code = %s AND is_active", (cfg["line"],)).fetchone():
        raise ValueError("사용 중인 생산라인이 아닙니다.")
    return {**cfg, "op": spec["op"], "min_count": cfg["min_count"] if spec.get("ratio") else 0, "window": 60 if spec.get("now") else cfg["window"]}


def preview_rule(cfg: dict) -> dict:
    with db.connect_db() as conn:
        cfg = check_config(conn, cfg)
        m, lines = measure(conn, cfg), _line_names(conn)
    return {**m, "breached": breached(cfg, m["value"]), "condition": _condition(cfg, lines)}


def save_rule(user_id: int, name: str, cfg: dict, reason: str, rule_id: int | None = None) -> int:
    with db.connect_db() as conn:
        cfg, team, lines = check_config(conn, cfg), _team(cfg), _line_names(conn)
        if rule_id is None:
            rule_id = conn.execute("INSERT INTO alarm_rules (team, name, config, updated_by) VALUES (%s, %s, %s, %s) RETURNING id",
                                   (team, name, json.dumps(cfg, ensure_ascii=False), user_id)).fetchone()[0]
            _log(conn, "alarm_rule", team, user_id, f"경보 추가 · {name}", _condition(cfg, lines), reason, rule_id=rule_id)
        else:
            old = conn.execute("SELECT config FROM alarm_rules WHERE id = %s AND team = %s AND config ? 'metric' AND deleted_at IS NULL FOR UPDATE", (rule_id, team)).fetchone()
            if old is None:
                raise LookupError
            conn.execute("UPDATE alarm_rules SET name = %s, config = %s, pending_since = NULL, updated_at = now(), updated_by = %s WHERE id = %s",
                         (name, json.dumps(cfg, ensure_ascii=False), user_id, rule_id))
            _log(conn, "alarm_rule", team, user_id, f"경보 수정 · {name}", f"{_condition(old[0], lines)} → {_condition(cfg, lines)}", reason, rule_id=rule_id)
    tick()
    return rule_id


def switch_rule(user_id: int, rule_id: int, reason: str, enabled: bool | None = None) -> None:
    """켜기 · 끄기. enabled = None 이면 삭제 (기록은 남는다)."""
    with db.connect_db() as conn:
        row = conn.execute("UPDATE alarm_rules SET enabled = COALESCE(%s, false), deleted_at = CASE WHEN %s::boolean IS NULL THEN now() END, pending_since = NULL, "
                           "updated_at = now(), updated_by = %s WHERE id = %s AND config ? 'metric' AND deleted_at IS NULL RETURNING name, team",
                           (enabled, enabled, user_id, rule_id)).fetchone()
        if row is None:
            raise LookupError
        what = "삭제" if enabled is None else "켜기" if enabled else "끄기"
        _log(conn, "alarm_rule", row[1], user_id, f"경보 {what} · {row[0]}", "", reason, rule_id=rule_id)
    tick()


def save_limit(user_id: int, name: str, threshold: float | None, enabled: bool, reason: str) -> None:
    """시스템 규칙의 기준값 · 켜기. threshold = None 이면 Git 기본값으로."""
    spec = SYSTEM_LIMITS.get(name)
    known = {r["name"] for r in observability.alert_rules()["rules"] or [] if r["severity"] != "none"}
    if name not in known:
        raise LookupError
    if threshold is not None and spec is None:
        raise ValueError("숫자 기준이 없는 규칙입니다. 켜고 끄기만 할 수 있습니다.")
    if threshold is not None and not spec["min"] <= threshold <= spec["max"]:
        raise ValueError(f"기준값은 {spec['min']}~{spec['max']}{spec['unit']} 사이여야 합니다.")
    if spec and threshold == spec["default"]:
        threshold = None
    with db.connect_db() as conn:
        conn.execute("SELECT pg_advisory_xact_lock(%s)", (LOCK_KEY + 1,))
        old = conn.execute("SELECT enabled, config FROM alarm_rules WHERE team = 'infra' AND name = %s AND NOT config ? 'metric'", (name,)).fetchone() or (True, {})
        conn.execute("INSERT INTO alarm_rules (team, name, enabled, config, updated_by) VALUES ('infra', %s, %s, %s, %s) "
                     "ON CONFLICT (name) WHERE team = 'infra' AND NOT config ? 'metric' DO UPDATE SET enabled = EXCLUDED.enabled, config = EXCLUDED.config, updated_at = now(), updated_by = EXCLUDED.updated_by",
                     (name, enabled, json.dumps({} if threshold is None else {"threshold": threshold}), user_id))
        changes = []
        if spec and old[1].get("threshold") != threshold:
            changes.append(f"{old[1].get('threshold') or spec['default']:g}{spec['unit']} → {threshold or spec['default']:g}{spec['unit']}")
        if old[0] != enabled:
            changes.append("꺼짐 → 켜짐" if enabled else "켜짐 → 꺼짐")
        if not changes:
            raise ValueError("바뀐 값이 없습니다.")
        _log(conn, "alarm_rule", "infra", user_id, f"기준 변경 · {_system_titles().get(name, name)}", ", ".join(changes), reason, rule=name)
    tick()


def _custom_view(conn, team: str) -> dict:
    rules, lines = _custom_rules(conn, team), _line_names(conn)
    for r in rules:
        m = measure(conn, r["config"])
        r |= {"now": m, "breached": breached(r["config"], m["value"]), "condition": _condition(r["config"], lines),
              "pending_since": _iso(r["pending_since"]), "updated_at": _iso(r["updated_at"])}
    return {"metrics": {k: m for k, m in METRICS.items() if m.get("team", "factory") == team}, "rules": rules}


def alarm_rules_view(team: str) -> dict:
    with db.connect_db() as conn:
        custom = _custom_view(conn, team)
        if team == "factory":
            return {**custom, "lines": [{"code": code, "name": name} for code, name in conn.execute(
                "SELECT code, name FROM production_lines WHERE is_active ORDER BY length(code), code").fetchall()]}
        saved = {name: (enabled, config.get("threshold")) for name, enabled, config in conn.execute(LIMIT_ROWS).fetchall()}
    found = observability.alert_rules()
    values = _system_values(observability.overview()["prometheus"].get("values") or {})
    keys = {"QueueBacklog": "rabbitmq_ready", "PipelineWaitTooLong": "oldest_wait_seconds", "OutboxBacklog": "outbox_oldest_seconds", "PipelineFailureRateHigh": "job_fail",
            "PredictErrorRateHigh": "predict_error", "PipelineLatencyHigh": "e2e_p95_seconds", "PredictLatencyHigh": "predict_p95_seconds", "PodRestartsFrequent": "pod_restarts_1h",
            "DBDiskUsageHigh": "db_disk_percent", "NodeDiskUsageHigh": "node_disk_percent", "NodeMemoryHigh": "node_memory_percent"}
    now = {name: values.get(key) for name, key in keys.items()}
    rules = []
    for r in found["rules"] or []:
        if r["severity"] == "none":
            continue
        spec, (enabled, threshold) = SYSTEM_LIMITS.get(r["name"]), saved.get(r["name"], (True, None))
        source = SOURCES.get(r["name"])
        rules.append({"name": r["name"], "title": r["annotations"].get("title") or r["name"], "action": r["annotations"].get("action"), "severity": r["severity"],
                      "stage_label": _stage_label(r["labels"].get("stage")), "ready": source is None or source in _k8s or values.get(source) is not None, "for_seconds": r["for_seconds"], "state": r["state"], "health": r["health"],
                      "last_error": r["last_error"], "enabled": enabled, "limit": spec and {**spec, "value": threshold or spec["default"], "changed": threshold is not None},
                      "now": None if now.get(r["name"]) is None else round(now[r["name"]], 1)})
    known = {r["name"] for r in rules}
    return {"source": found["source"], "rules": rules, "custom": custom, "elsewhere": [t for n, t in STAGE_ONLY.items() if n not in known]}


# ---------------------------------------------------------------- 무음
def _email(conn, user_id: int) -> str:
    return conn.execute("SELECT email FROM users WHERE id = %s", (user_id,)).fetchone()[0].split("@")[0]


def _find_silence(team: str, silence_id: str) -> dict:
    """그 팀의 살아 있는 무음만. 다른 팀 것은 없는 것으로 본다."""
    _am_cache["at"] = 0.0
    silences = alertmanager()["silences"]
    if silences is None:
        raise AlarmUnavailable
    found = next((s for s in silences if s["id"] == silence_id and s["status"]["state"] == "active" and _silence_target(s).get("team") == team), None)
    if found is None:
        raise LookupError
    return found


def create_silence(user_id: int, team: str, target: str, minutes: int, reason: str, only: str | None = None) -> None:
    """경보 하나를 정해진 시간 동안 끈다. only = 대상 하나(파드 · 노드 · 서비스)만, 없으면 그 규칙 전체. 조건은 서버가 만들고 team 이 항상 들어가므로 다른 팀 경보는 끌 수 없다."""
    if minutes not in SILENCE_MINUTES:
        raise ValueError("무음은 30분, 1시간, 2시간, 4시간 중에서 고릅니다.")
    with db.connect_db() as conn:
        by = _email(conn, user_id)
        if team == "factory" or target.isdigit():   # 화면에서 만든 규칙은 번호로
            row = conn.execute("SELECT name FROM alarm_rules WHERE team = %s AND config ? 'metric' AND deleted_at IS NULL AND id::text = %s", (team, target)).fetchone()
            if row is None:
                raise LookupError
            title, wanted = row[0], {"team": team, "rule_id": target}
        else:
            rule = next((r for r in observability.alert_rules()["rules"] or [] if r["name"] == target and r["severity"] != "none"), None)
            if rule is None:
                raise LookupError
            title, wanted = rule["annotations"].get("title") or target, {"team": team, "alertname": target}
            if only is not None:   # 지금 그 대상에서 울리는(또는 곧 울릴) 경보가 있을 때만
                label = TARGETS.get(target)
                if label is None or not any(a["labels"].get(label) == only for a in rule["active"]):
                    raise LookupError
                title, wanted = f"{title} ({only})", {**wanted, label: only}
    _am_cache["at"] = 0.0
    current = alertmanager()["silences"]
    if current is None:
        raise AlarmUnavailable
    if any(s["status"]["state"] == "active" and _silence_target(s) == wanted for s in current):
        raise ValueError("이미 무음 중인 경보입니다. 적용 중인 무음에서 연장하거나 해제하세요.")
    now = _now()
    _am("POST", "/silences", {"matchers": [{"name": k, "value": v, "isRegex": False, "isEqual": True} for k, v in wanted.items()],
                              "startsAt": _iso(now), "endsAt": _iso(now + timedelta(minutes=minutes)), "createdBy": by, "comment": reason})
    _am_cache["at"] = 0.0
    with db.connect_db() as conn:
        _log(conn, "alarm_silence", team, user_id, f"무음 · {title}", f"{minutes}분" if minutes < 60 else f"{minutes // 60}시간", reason)


def extend_silence(user_id: int, team: str, silence_id: str) -> None:
    s = _find_silence(team, silence_id)
    end = _parse(s["endsAt"]) + timedelta(hours=1)
    if end > _parse(s["startsAt"]) + SILENCE_MAX:
        raise ValueError("무음은 시작부터 4시간을 넘길 수 없습니다.")
    _am("POST", "/silences", {**{k: s[k] for k in ("id", "matchers", "startsAt", "createdBy", "comment")}, "endsAt": _iso(end)})
    _am_cache["at"] = 0.0
    with db.connect_db() as conn:
        _log(conn, "alarm_silence", team, user_id, f"무음 1시간 연장 · {_silence_title(conn, s)}", f"{end.astimezone(KST):%H:%M}까지")


def end_silence(user_id: int, team: str, silence_id: str) -> None:
    s = _find_silence(team, silence_id)
    _am("DELETE", f"/silence/{urllib.parse.quote(silence_id, safe='')}")
    _am_cache["at"] = 0.0
    with db.connect_db() as conn:
        _log(conn, "alarm_silence", team, user_id, f"무음 해제 · {_silence_title(conn, s)}")


# ---------------------------------------------------------------- 기록 · 건강도 · 인수인계
def _events(conn, team: str, kinds=("alarm_rule", "alarm_silence", "alarm_handover"), limit=50, since=None) -> list[dict]:
    rows = conn.execute("SELECT e.id, e.at, e.kind, split_part(u.email, '@', 1), e.detail FROM incident_events e LEFT JOIN users u ON u.id = e.actor "
                        "WHERE e.incident_id IS NULL AND e.detail->>'team' = %s AND e.kind = ANY(%s) AND (%s::timestamptz IS NULL OR e.at >= %s) "
                        "ORDER BY e.at DESC, e.id DESC LIMIT %s", (team, list(kinds), since, since, limit)).fetchall()
    return [{"id": id_, "at": _iso(at), "kind": kind, "by": by, **detail} for id_, at, kind, by, detail in rows]


def _custom_health(conn, team: str) -> dict:
    """화면에서 만든 경보가 울린 기록 (incidents)."""
    since = _now() - timedelta(days=HEALTH_DAYS)
    first = conn.execute("SELECT min(created_at) FROM alarm_rules WHERE team = %s", (team,)).fetchone()[0]
    rows = conn.execute("SELECT title, count(*), avg(extract(epoch FROM COALESCE(resolved_at, now()) - started_at))::float8 FROM incidents "
                        "WHERE source = 'business' AND started_at >= %s AND COALESCE(impact->>'team', 'factory') = %s GROUP BY fingerprint, title ORDER BY 2 DESC", (since, team)).fetchall()
    return {"since": _iso(max(first, since)) if first else None, "total": sum(r[1] for r in rows),
            "top": [{"title": t, "count": n, "avg_seconds": round(avg)} for t, n, avg in rows[:5]]}


def _infra_health() -> dict | None:
    """Prometheus 에 남은 기록으로 센다. 1분 간격이라 1분 안에 꺼졌다 켜진 것은 한 번으로 본다."""
    if _health_cache["body"] is not None and time.monotonic() - _health_cache["at"] < 300:
        return _health_cache["body"]
    firing = 'ALERTS{alertstate="firing",team="infra",severity!="none"}'   # 항상 울리는 Watchdog 은 세지 않는다
    try:
        counts = observability._vector(f"sum by (alertname) (count_over_time(({firing} unless {firing} offset 1m)[{HEALTH_DAYS}d:1m]))", "alertname")
        first = observability._scalar(f"min(min_over_time(timestamp(up)[{HEALTH_DAYS}d:10m]))")
    except Exception:
        return None
    titles = _system_titles()
    top = sorted(({"title": titles.get(c["key"], c["key"]), "count": int(c["value"])} for c in counts), key=lambda c: -c["count"])
    body = {"since": _iso(datetime.fromtimestamp(first, timezone.utc)) if first else None, "total": sum(c["count"] for c in top), "top": top}
    _health_cache.update(at=time.monotonic(), body=body)
    return body


def _plain(title: str, fact: str, titles: dict[str, str]) -> dict:
    """장애 기록의 규칙 이름 · 내부 값 표기를 화면 말로 바꾼다 (기록 자체는 그대로)."""
    name, _, rest = title.partition(" ")
    return {"title": f"{titles.get(name, name)} {rest}".strip(), "summary": re.sub(r"^경보 \w+: (.+?)(?: \(값 [^)]*\))?$", r"\1", fact)}


def _occurrences(conn, team: str) -> list[dict]:
    """언제 발생해 언제 해결됐는지 (최근 50건). 공장 = 업무 경보, 인프라 = 시스템 장애와 화면에서 추가한 경보."""
    rows = conn.execute("SELECT id, title, severity, source, started_at, resolved_at, facts FROM incidents "
                        "WHERE CASE WHEN source = 'business' THEN COALESCE(impact->>'team', 'factory') ELSE 'infra' END = %s ORDER BY started_at DESC, id DESC LIMIT 50", (team,)).fetchall()
    titles = _system_titles() if team == "infra" else {}
    return [{"id": id_, **_plain(title, next(iter(facts), ""), titles), "severity": severity, "source": source, "started_at": _iso(started), "resolved_at": _iso(resolved)}
            for id_, title, severity, source, started, resolved, facts in rows]


def alarm_history(team: str) -> dict:
    with db.connect_db() as conn:
        events, health, occurrences = _events(conn, team), _custom_health(conn, team), _occurrences(conn, team)
    if team == "infra":
        system = _infra_health()
        health = system and {**system, "total": system["total"] + health["total"], "top": sorted(system["top"] + health["top"], key=lambda t: -t["count"])[:5]}
    return {"events": events, "days": HEALTH_DAYS, "health": health, "occurrences": occurrences}


def shift(now: datetime) -> dict:
    """주간조 08~20시, 야간조 20~08시 (한국 시각). 근무표가 없으므로 이름은 만들지 않는다."""
    local = now.astimezone(KST)
    start = local.replace(hour=8 if 8 <= local.hour < 20 else 20, minute=0, second=0, microsecond=0)
    if local.hour < 8:
        start -= timedelta(days=1)
    day = start.hour == 8
    return {"name": "주간조" if day else "야간조", "next": "야간조" if day else "주간조", "start": start, "end": start + timedelta(hours=12)}


def _handover_facts(conn) -> dict:
    import incidents
    now = _now()
    current, am = shift(now), alertmanager()
    system, custom = _system_alarms(am), [a for a in _business(conn, am) if a["team"] == "infra"]
    firing = None if system is None else [a for a in system + custom if a["state"] not in ("pending", "inhibited")]   # 더 큰 경보에 가려진 것은 뺀다
    firing = firing and with_acks(firing, _acks(conn, firing))
    ending = None if am["silences"] is None else [s for s in am["silences"] if s["status"]["state"] == "active" and _silence_target(s).get("team") == "infra"
                                                  and _parse(s["endsAt"]) <= current["end"]]
    return {"firing": firing if not firing else [f"{a['title']}{' (' + a['only'] + ')' if a.get('only') else ''}{' · 무음 중' if a['state'] == 'silenced' else ''} · {a['ack']['by'] + ' 확인' if a['ack'] else '확인한 사람 없음'}" for a in firing],
            "silences": None if ending is None else [f"{_silence_title(conn, s)} ({_parse(s['endsAt']).astimezone(KST):%H:%M}까지)" for s in ending],
            "changes": [f"{e['what']} {e['change']}" for e in _events(conn, "infra", ("alarm_rule",), since=current["start"]) if "ack" not in e],
            "incidents": [f"#{i['id']} {i['title']}" for i in other_incidents(system, incidents.list_incidents("open", 50))]}


def handover_view() -> dict:
    current = shift(_now())
    with db.connect_db() as conn:
        facts = _handover_facts(conn)
        events = _events(conn, "infra", ("alarm_handover",), 20)
    accepted = {e["handover_id"]: {"by": e["by"], "at": e["at"]} for e in events if e.get("handover_id")}
    sent = [{**e, "accepted": accepted.get(e["id"])} for e in events if not e.get("handover_id")]
    return {"shift": {**current, "start": _iso(current["start"]), "end": _iso(current["end"])}, "facts": facts, "last": sent[:5]}


def send_handover(user_id: int, note: str) -> None:
    current = shift(_now())
    with db.connect_db() as conn:
        _log(conn, "alarm_handover", "infra", user_id, f"교대 인계 · {current['name']} → {current['next']}", "", note, facts=_handover_facts(conn))


def accept_handover(user_id: int, handover_id: int) -> None:
    with db.connect_db() as conn:
        conn.execute("SELECT pg_advisory_xact_lock(%s)", (LOCK_KEY + 2,))
        row = conn.execute("SELECT detail->>'what', EXISTS (SELECT 1 FROM incident_events a WHERE a.kind = 'alarm_handover' AND a.detail->>'handover_id' = %s) "
                           "FROM incident_events WHERE id = %s AND kind = 'alarm_handover' AND NOT detail ? 'handover_id'", (str(handover_id), handover_id)).fetchone()
        if row is None:
            raise LookupError
        if row[1]:
            raise ValueError("이미 인수한 인계입니다.")
        _log(conn, "alarm_handover", "infra", user_id, f"인수 확인 · {row[0].removeprefix('교대 인계 · ')}", handover_id=handover_id)


# ================================================================ 종 알림
def business_alerts(user_id: int, role: str) -> list[dict]:
    """화면에서 만든 경보 중 울리는 것 (관리자는 두 팀 모두). 무음 · 보류 중인 것은 뺀다. 작업자에게는 지금까지처럼 불량률만 (배정 라인 또는 전체 라인)."""
    with db.connect_db() as conn:
        found = _business(conn, alertmanager())
        codes = line_access.allowed_lines(conn, user_id, role)
    out = []
    for a in found:
        i = a["impact"]
        if a["state"] not in ("active", "unknown") or (codes is not None and (i["metric"] != "defect" or i["line"] not in ("all", *codes))):
            continue
        alert = {"id": f"alarm-{a['incident_id']}", "group": f"rule-{a['rule_id']}", "level": "error" if a["severity"] == "critical" else "warning", "at": a["started_at"],
                 "target": {"tab": "alerts", "type": "lines", "id": a["team"]} if codes is None else {"tab": "monitor", "view": "worker", "type": "lines"}}
        if i["metric"] == "defect":   # 생산라인 관제(noc.js)도 이 kind 를 읽는다
            alert |= {"kind": "defect_rate", "data": {"rate": i["value"] / 100, "defects": i["part"], "total": i["count"], "minutes": i["window"],
                                                      "limit": i["limit"] / 100, **({} if i["line"] == "all" else {"line": i["line"]})}}
        else:
            alert |= {"kind": "business", "data": {"title": a["title"], "summary": a["summary"]}}
        out.append(alert)
    return out


def training_alerts(call_training_gpu) -> list[dict]:
    try:
        jobs = call_training_gpu("GET", "/jobs")
    except HTTPException:
        return []  # 학습 서비스가 없거나 응답이 없으면 알림을 만들지 않는다 (재학습 화면이 따로 알려 준다)
    since = _now() - timedelta(hours=TRAINING_HOURS)
    alerts = []
    for job in jobs:
        if job.get("status") not in ("succeeded", "failed") or not job.get("finished_at"):
            continue
        if datetime.fromisoformat(job["finished_at"]) < since:
            continue
        alerts.append({
            "id": "training-" + job["job_id"],
            "group": "training-" + job["job_id"],
            "level": "info" if job["status"] == "succeeded" else "warning",
            "kind": "training",
            "data": {"status": job["status"], "model": job.get("model"),
                     "version": job.get("registered_model_version")},
            "target": {"tab": "training", "type": "training-job", "id": job["job_id"]},
            "at": job["finished_at"],
        })
    return alerts


def review_alert(user_id: int, role: str) -> dict | None:
    """배정 라인(관리자는 전체)의 검토 대기 건. 최신 건 하나로 묶어 알리고 누르면 그 검사 이미지로 간다."""
    with db.connect_db() as conn:
        codes = line_access.allowed_lines(conn, user_id, role)
        if codes == []:
            return None
        records = line_access.list_line_records(conn, _now() - timedelta(hours=REVIEW_HOURS), 100, codes, pending_only=True)
    if not records:
        return None
    newest = records[0]
    return {"id": f"review-{newest['id']}", "group": "review", "level": "warning", "kind": "review",
            "data": {"count": len(records), "line": newest["line"], "filename": newest["filename"].split("/")[-1]},
            "target": {"tab": "inspect", "type": "inspection", "id": str(newest["id"]), "filename": newest["filename"]},
            "at": newest["created_at"].isoformat()}


def storage_alerts() -> list[dict]:
    out = []
    for fs in k8s_inventory.filesystems():
        if fs["used_ratio"] is not None and fs["used_ratio"] >= STORAGE_LIMIT:
            out.append({"id": f"storage-{fs['mounts'][0]}-{_now():%Y%m%d}", "group": f"storage-{fs['mounts'][0]}", "level": "error", "kind": "storage",
                        "data": {"mounts": fs["mounts"], "ratio": round(fs["used_ratio"], 3), "limit": STORAGE_LIMIT},
                        "target": {"tab": "monitor", "view": "infra", "type": "storage"}, "at": _now().isoformat()})
    return out


def incident_alerts() -> list[dict]:
    import incidents
    am = alertmanager()   # 사람이 무음으로 둔 시스템 경보만으로 열린 장애는 종에도 띄우지 않는다
    muted = {_silence_target(s).get("alertname") for s in am["silences"] or [] if s["status"]["state"] == "active" and _silence_target(s).get("team") == "infra"}
    return [{"id": f"incident-{i['id']}-{i['occurrences']}-{i['severity']}", "group": f"incident-{i['fingerprint']}", "level": "error" if i["severity"] == "critical" else "warning",
             "kind": "incident", "data": {"title": i["title"], "severity": i["severity"], "status": i["status"], "occurrences": i["occurrences"]},
             "target": {"tab": "monitor", "view": "incidents", "type": "incident", "id": str(i["id"])}, "at": i["detected_at"]}
            for i in incidents.list_incidents("open", 20) if i["source"] != "storage" and not (i["rules"] and set(i["rules"]) <= muted)]   # 저장 공간은 storage 알림이 이미 있음


def register(app: FastAPI, get_current_user, call_training_gpu) -> None:
    @app.get("/alerts")
    def list_alerts(user: tuple[int, str] = Depends(get_current_user)):
        is_admin = user[1] == "admin"
        alerts = []
        champion = app.state.sets.get("champion", {})
        if champion.get("failed") and champion.get("detector") is None:
            alerts.append({"id": "model-failed", "group": "model", "level": "error", "kind": "model", "data": {},
                           "target": {"tab": "monitor", "view": "pipeline", "type": "stage", "id": "model"} if is_admin else None,
                           "at": _now().isoformat()})
        for build in (lambda: business_alerts(*user), lambda: review_alert(*user)) + ((lambda: training_alerts(call_training_gpu), storage_alerts, incident_alerts) if is_admin else ()):
            try:
                found = build()
            except Exception:
                continue  # 한 출처가 실패해도 다른 알림은 보낸다 (각 화면이 따로 오류를 알려 준다)
            alerts.extend(found if isinstance(found, list) else [found] if found else [])
        return {"alerts": alerts, "can_send_test": is_admin}

    start_alarms()
