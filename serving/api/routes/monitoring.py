"""[모니터링 탭] 운영 콘솔 조회 API (관리자) + Grafana 접근 확인 (nginx auth_request 가 /_internal/grafana-auth 로 부른다).

조회 주기 = 실제 갱신 주기: 파이프라인 overview 5초 캐시, K8s API 10초, 자원 · 트래픽 · 저장 공간 15초(스크레이프 15초).
작업자 화면은 /api/lines (배정 라인만, 서버에서 거름)를 쓰고, 이 모듈의 인프라 조회와 Grafana 는 관리자만 쓴다.
"""
import threading
import time

from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, Field, StringConstraints
from starlette.concurrency import run_in_threadpool

import alerts
import db
import incidents
import k8s_inventory
import log_query
import observability
import ops_view
import resilience
from deps import get_current_user, require_admin
from routes.lines import LINE_SILENT_SECONDS

router = APIRouter()


@router.get("/auth/grafana-proxy", include_in_schema=False)
def authorize_grafana(user: tuple[int, str] = Depends(get_current_user)) -> Response:
    # Grafana 데이터소스는 라인 구분 없이 전체 DB 를 읽는다 → 작업자에게 열면 배정 라인 제한이 무너진다. 관리자만.
    user_id, role = user
    if role != "admin":
        raise HTTPException(status_code=403, detail="Grafana 접근 권한이 없습니다.")
    return Response(status_code=204, headers={"X-DefectCatch-User": f"defectcatch-{user_id}"})


_caches: dict[str, tuple[float, dict]] = {}
_cache_lock = threading.RLock()   # resources · resilience 가 안에서 k8s 캐시를 다시 부른다


def _cached(key: str, ttl: float, build):
    with _cache_lock:
        hit = _caches.get(key)
        if hit and time.monotonic() - hit[0] < ttl:
            return {**hit[1], "cached": True}
        body = {**build(), "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "refresh_seconds": ttl}
        _caches[key] = (time.monotonic(), body)
        return {**body, "cached": False}


def inventory():
    inv = _cached("k8s", 10, k8s_inventory.collect_inventory)
    resilience.observe(inventory=inv)
    return inv


def _resources():
    inventory_ok = k8s_inventory._k8s_context() is not None
    traffic = k8s_inventory.collect_traffic()
    if inventory_ok and traffic.get("nodes"):
        nodes_by_ip = {n["internal_ip"]: n["name"] for n in inventory().get("nodes", []) if n.get("internal_ip")}
        traffic["nodes"] = {nodes_by_ip.get(instance.rsplit(":", 1)[0], instance): v for instance, v in traffic["nodes"].items()}
    prom = observability.overview()["prometheus"]   # 수집 대상 · 프로세스 자원은 overview 캐시를 그대로 쓴다 (중복 조회 없음)
    vectors = prom.get("vectors") or {}
    # 인프라 화면 3가지 보기(배치 · 네트워크 · 목록)가 같은 응답을 나눠 쓴다: Hubble Flow 도 여기서 함께 (별도 조회 · 폴링 없음)
    return {"usage": k8s_inventory.collect_usage(), "traffic": traffic, "storage": k8s_inventory.collect_storage(),
            "hubble": k8s_inventory.collect_hubble(),
            "pod_network": None if inventory_ok else k8s_inventory.collect_pod_netdev(),
            "prometheus": {"source": prom["source"], "targets": prom.get("targets"),
                           "process": {k: vectors.get(k) for k in ("process_cpu_cores", "process_memory_bytes", "rabbitmq_memory_bytes")}}}


@router.get("/monitoring/overview")
async def monitoring_overview(user: tuple[int, str] = Depends(require_admin)):
    """파이프라인 단계 · KPI · 경보 (Prometheus). 수집 실패 항목은 None + 이유."""
    return await run_in_threadpool(observability.overview)


def _ops():
    with db.connect_db() as conn:
        return ops_view.snapshot(conn, LINE_SILENT_SECONDS)


@router.get("/monitoring/ops")
async def monitoring_ops(user: tuple[int, str] = Depends(require_admin)):
    """OPS 통합 관제: 라인별 최근 검사 20건 · 최근 불량 · 전체 판정 대기 · 처리 실패와 재검사 · 수신 공백 (읽기 전용)."""
    return await run_in_threadpool(_cached, "ops", 3, _ops)


@router.get("/monitoring/trend")
async def monitoring_trend(user: tuple[int, str] = Depends(require_admin)):
    """최근 1시간 접수 · 완료 · 큐 대기 · E2E. Prometheus 에 저장된 이력이라 새로고침해도 남는다."""
    return await run_in_threadpool(_cached, "ops-trend", 20, ops_view.trend)


@router.get("/monitoring/alert-rules")
async def monitoring_alert_rules(user: tuple[int, str] = Depends(require_admin)):
    """경보 규칙 원본 · 상태 · Alertmanager 연결 (읽기 전용). 무음 · 기준값은 아래 /monitoring/alarms."""
    return await run_in_threadpool(_cached, "alert-rules", 15, observability.alert_rules)


@router.get("/monitoring/kubernetes")
async def monitoring_kubernetes(user: tuple[int, str] = Depends(require_admin)):
    return await run_in_threadpool(inventory)


@router.get("/monitoring/resources")
async def monitoring_resources(user: tuple[int, str] = Depends(require_admin)):
    return await run_in_threadpool(_cached, "resources", 15, _resources)


@router.get("/monitoring/resilience")
async def monitoring_resilience(user: tuple[int, str] = Depends(require_admin)):
    """TX25 SPOF · N-1 (K8s 실시간) + TX26 최근 1시간 변화 · 복구 시간 · 장애 전후 지표."""
    return await run_in_threadpool(_cached, "resilience", 15, lambda: resilience.report(inventory()))


@router.get("/monitoring/incidents")
async def monitoring_incidents(user: tuple[int, str] = Depends(require_admin),
                               status: str = Query("all", pattern="^(open|resolved|all)$"), limit: int = Query(50, ge=1, le=200)):
    """TX27 장애 목록. 백그라운드 동기화(INCIDENT_SYNC_SECONDS)가 꺼졌거나 늦으면 여기서 한 번 동기화한다."""
    await run_in_threadpool(incidents.maybe_sync, inventory)
    rows = await run_in_threadpool(incidents.list_incidents, None if status == "all" else status, limit)
    return {"incidents": rows, "sync": {k: incidents._state[k] for k in ("last_sync", "last_error")},
            "sync_seconds": incidents.SYNC_SECONDS}


@router.get("/monitoring/incidents/{incident_id}")
async def monitoring_incident(incident_id: int, user: tuple[int, str] = Depends(require_admin)):
    """상세: 기록 · 타임라인 + 관련 지표(장애 전후) · 로그(발생 시각 기준 창). TX28 LLM 분석이 같은 구조를 입력으로 쓴다."""
    found = await run_in_threadpool(incidents.get_incident, incident_id)
    if found is None:
        raise HTTPException(404, "장애 기록을 찾을 수 없습니다.")
    return {**found, "related": await run_in_threadpool(incidents.related, found, log_query)}


@router.post("/monitoring/incidents/{incident_id}/acknowledge")
async def monitoring_incident_ack(incident_id: int, user: tuple[int, str] = Depends(require_admin)):
    if not await run_in_threadpool(incidents.acknowledge, incident_id, user[0]):
        raise HTTPException(409, "열린 장애만 확인 처리할 수 있습니다.")
    return {"ok": True}


@router.get("/monitoring/logs")
async def monitoring_logs(
    user: tuple[int, str] = Depends(require_admin),
    service: str | None = Query(None, max_length=63), level: str | None = Query(None, max_length=10),
    q: str | None = Query(None, max_length=100), minutes: int = Query(15, ge=1, le=1440), limit: int = Query(200, ge=1, le=500),
    until: int | None = Query(None, ge=0, description="창의 끝 (epoch 초). 없으면 지금"),
):
    try:
        return await run_in_threadpool(log_query.query, service or None, level or None, q or None, minutes, limit, until)
    except ValueError as exc:
        raise HTTPException(422, f"잘못된 필터: {exc}") from None


# ---------------------------------------------------------------- 알림 관리 (alerts.py). team = factory(공장 관리자) | infra(인프라 관리자)
# 지금은 관리자가 두 팀을 모두 쓴다. 역할을 나눌 때는 여기서 team 과 역할만 맞춰 보면 된다.
Team = Literal["factory", "infra"]
Reason = Annotated[str, StringConstraints(strip_whitespace=True, min_length=2, max_length=200)]


class RuleConfig(BaseModel):
    metric: Literal["defect", "volume", "review", "fail", "latency", "queue", "wait", "outbox", "job_fail", "job_p95", "predict_error", "predict_p95"]   # 뒤 7개는 인프라
    line: str = Field("all", max_length=20)
    value: float = Field(allow_inf_nan=False)
    window: Literal[10, 30, 60] = 30
    hold: int = Field(0, ge=0, le=60)
    min_count: int = Field(20, ge=1, le=1000)
    severity: Literal["critical", "warning"] = "warning"
    action: Reason


class RuleBody(BaseModel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=60)]
    config: RuleConfig
    reason: Reason


class SwitchBody(BaseModel):
    enabled: bool
    reason: Reason


class LimitBody(BaseModel):
    threshold: float | None = Field(None, allow_inf_nan=False)
    enabled: bool = True
    reason: Reason


class SilenceBody(BaseModel):
    team: Team
    target: str = Field(max_length=100, description="factory = 규칙 번호, infra = 규칙 이름")
    minutes: int
    reason: Reason
    only: str | None = Field(None, min_length=1, max_length=253, description="infra: 대상 하나만 (파드 · 노드 · 서비스 이름). 없으면 규칙 전체")


class AckBody(BaseModel):
    team: Team
    alarm: str = Field(min_length=1, max_length=2000, description="화면이 받은 경보 id")


class NoteBody(BaseModel):
    note: Annotated[str, StringConstraints(strip_whitespace=True, min_length=2, max_length=1000)]


async def _alarm(fn, *args):
    try:
        return await run_in_threadpool(fn, *args)
    except LookupError:
        raise HTTPException(404, "대상을 찾을 수 없습니다. 이미 바뀌었을 수 있습니다.") from None
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None
    except alerts.AlarmUnavailable:
        raise HTTPException(503, "Alertmanager 에 연결할 수 없어 무음을 바꿀 수 없습니다.") from None


@router.get("/monitoring/alarms")
async def alarms(team: Team, user: tuple[int, str] = Depends(require_admin)):
    return await _alarm(alerts.alarm_overview, team, user[0])


@router.get("/monitoring/alarms/rules")
async def alarm_rules(team: Team, user: tuple[int, str] = Depends(require_admin)):
    return await _alarm(alerts.alarm_rules_view, team)


@router.get("/monitoring/alarms/history")
async def alarm_history(team: Team, user: tuple[int, str] = Depends(require_admin)):
    return await _alarm(alerts.alarm_history, team)


@router.post("/monitoring/alarms/rules/preview")
async def alarm_rule_preview(body: RuleConfig, user: tuple[int, str] = Depends(require_admin)):
    """저장하지 않고 지금 값으로 울리는지만 본다."""
    return await _alarm(alerts.preview_rule, body.model_dump())


@router.post("/monitoring/alarms/rules", status_code=201)
async def alarm_rule_create(body: RuleBody, user: tuple[int, str] = Depends(require_admin)):
    return {"id": await _alarm(alerts.save_rule, user[0], body.name, body.config.model_dump(), body.reason)}


@router.put("/monitoring/alarms/rules/{rule_id}")
async def alarm_rule_update(rule_id: int, body: RuleBody, user: tuple[int, str] = Depends(require_admin)):
    return {"id": await _alarm(alerts.save_rule, user[0], body.name, body.config.model_dump(), body.reason, rule_id)}


@router.post("/monitoring/alarms/rules/{rule_id}/switch")
async def alarm_rule_switch(rule_id: int, body: SwitchBody, user: tuple[int, str] = Depends(require_admin)):
    await _alarm(alerts.switch_rule, user[0], rule_id, body.reason, body.enabled)
    return {"ok": True}


@router.delete("/monitoring/alarms/rules/{rule_id}")
async def alarm_rule_delete(rule_id: int, reason: Reason, user: tuple[int, str] = Depends(require_admin)):
    await _alarm(alerts.switch_rule, user[0], rule_id, reason)
    return {"ok": True}


@router.put("/monitoring/alarms/system/{name}")
async def alarm_limit(name: str, body: LimitBody, user: tuple[int, str] = Depends(require_admin)):
    await _alarm(alerts.save_limit, user[0], name, body.threshold, body.enabled, body.reason)
    return {"ok": True}


@router.post("/monitoring/alarms/silences", status_code=201)
async def alarm_silence(body: SilenceBody, user: tuple[int, str] = Depends(require_admin)):
    await _alarm(alerts.create_silence, user[0], body.team, body.target, body.minutes, body.reason, body.only)
    return {"ok": True}


@router.post("/monitoring/alarms/ack", status_code=201)
async def alarm_ack(body: AckBody, user: tuple[int, str] = Depends(require_admin)):
    await _alarm(alerts.ack_alarm, user[0], body.team, body.alarm)
    return {"ok": True}


@router.post("/monitoring/alarms/silences/{silence_id}/extend")
async def alarm_silence_extend(silence_id: str, team: Team, user: tuple[int, str] = Depends(require_admin)):
    await _alarm(alerts.extend_silence, user[0], team, silence_id)
    return {"ok": True}


@router.delete("/monitoring/alarms/silences/{silence_id}")
async def alarm_silence_end(silence_id: str, team: Team, user: tuple[int, str] = Depends(require_admin)):
    await _alarm(alerts.end_silence, user[0], team, silence_id)
    return {"ok": True}


@router.get("/monitoring/alarms/handover")
async def alarm_handover(user: tuple[int, str] = Depends(require_admin)):
    return await _alarm(alerts.handover_view)


@router.post("/monitoring/alarms/handover", status_code=201)
async def alarm_handover_send(body: NoteBody, user: tuple[int, str] = Depends(require_admin)):
    await _alarm(alerts.send_handover, user[0], body.note)
    return {"ok": True}


@router.post("/monitoring/alarms/handover/{handover_id}/accept")
async def alarm_handover_accept(handover_id: int, user: tuple[int, str] = Depends(require_admin)):
    await _alarm(alerts.accept_handover, user[0], handover_id)
    return {"ok": True}
