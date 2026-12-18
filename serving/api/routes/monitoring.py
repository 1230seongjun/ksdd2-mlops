"""[모니터링 탭] 운영 콘솔 조회 API (관리자) + Grafana 접근 확인 (nginx auth_request 가 /_internal/grafana-auth 로 부른다).

조회 주기 = 실제 갱신 주기: 파이프라인 overview 5초 캐시, K8s API 10초, 자원 · 트래픽 · 저장 공간 15초(스크레이프 15초).
작업자 화면은 /api/lines (배정 라인만, 서버에서 거름)를 쓰고, 이 모듈의 인프라 조회와 Grafana 는 관리자만 쓴다.
"""
import threading
import time

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

import incidents
import k8s_inventory
import log_query
import observability
import recovery
import resilience
from deps import get_current_user, require_admin

router = APIRouter()


@router.get("/auth/grafana-proxy", include_in_schema=False)
def authorize_grafana(user: tuple[int, str] = Depends(get_current_user)) -> Response:
    # Grafana 데이터소스는 라인 구분 없이 전체 DB 를 읽는다 → 작업자에게 열면 배정 라인 제한이 무너진다. 관리자만.
    user_id, role = user
    if role != "admin":
        raise HTTPException(status_code=403, detail="Grafana 접근 권한이 없습니다.")
    return Response(status_code=204, headers={"X-DefectCatch-User": f"defectcatch-{user_id}"})


_caches: dict[str, tuple[float, dict]] = {}
_cache_lock = threading.RLock()   # topology · resources 가 안에서 k8s 캐시를 다시 부른다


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
    return {"usage": k8s_inventory.collect_usage(), "traffic": traffic, "storage": k8s_inventory.collect_storage(),
            "pod_network": None if inventory_ok else k8s_inventory.collect_pod_netdev(),
            "prometheus": {"source": prom["source"], "targets": prom.get("targets"),
                           "process": {k: vectors.get(k) for k in ("process_cpu_cores", "process_memory_bytes", "rabbitmq_memory_bytes")}}}


@router.get("/monitoring/overview")
async def monitoring_overview(user: tuple[int, str] = Depends(require_admin)):
    """파이프라인 단계 · KPI · 경보 (Prometheus). 수집 실패 항목은 None + 이유."""
    return await run_in_threadpool(observability.overview)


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
    return {**found, "related": await run_in_threadpool(incidents.related, found, log_query),
            "recovery": await run_in_threadpool(recovery.plan, found)}


def _needs_027(exc):
    # 027 미적용 DB: incident_events.kind 에 recovery · note 가 없어 CHECK 위반
    if type(exc).__name__ == "CheckViolation":
        raise HTTPException(409, "DB 마이그레이션 027_incident_recovery.sql 적용이 필요합니다.") from None
    raise exc


class RecoveryRequest(BaseModel):
    runbook: str = Field(pattern=r"^[a-z-]{3,40}$")
    confirm: bool                                   # 화면의 승인 단계를 거쳤다는 표시 (false 면 실행하지 않음)
    recommended_by: Literal["rule", "llm", "operator"] = "rule"


@router.post("/monitoring/incidents/{incident_id}/recovery")
async def monitoring_incident_recovery(incident_id: int, body: RecoveryRequest, user: tuple[int, str] = Depends(require_admin)):
    """TX29 Runbook 실행 (관리자 승인). 사전 조건이 하나라도 실패하면 아무것도 실행하지 않고 409 + 조건 목록."""
    if not body.confirm:
        raise HTTPException(422, "승인(confirm)이 필요합니다.")
    found = await run_in_threadpool(incidents.get_incident, incident_id)
    if found is None:
        raise HTTPException(404, "장애 기록을 찾을 수 없습니다.")
    try:
        result = await run_in_threadpool(recovery.execute, found, body.runbook, user[0], body.recommended_by)
    except Exception as exc:
        _needs_027(exc)
    if not result["ok"] and "result" not in result:
        raise HTTPException(409, {"message": "사전 조건을 통과하지 못해 실행하지 않았습니다.", "checks": result["checks"]})
    return result


class DmaicNote(BaseModel):
    define: str = Field(min_length=1, max_length=500)
    measure: str = Field(default="", max_length=500)
    analyze: str = Field(default="", max_length=500)
    improve: str = Field(default="", max_length=500)
    control: str = Field(default="", max_length=500)


@router.post("/monitoring/incidents/{incident_id}/notes")
async def monitoring_incident_note(incident_id: int, body: DmaicNote, user: tuple[int, str] = Depends(require_admin)):
    """TX31 DMAIC 개선 기록 (장애 타임라인에 남음)."""
    try:
        saved = await run_in_threadpool(incidents.add_note, incident_id, user[0], body.model_dump())
    except Exception as exc:
        _needs_027(exc)
    if not saved:
        raise HTTPException(404, "장애 기록을 찾을 수 없습니다.")
    return {"ok": True}


@router.get("/monitoring/quality")
async def monitoring_quality(user: tuple[int, str] = Depends(require_admin), days: int = Query(7, ge=1, le=30)):
    """TX31 SLI · SLO · Error Budget · MTTD · RTO(실측) · RPO(미측정 표시) · DMAIC 기록. 60초 캐시."""
    return await run_in_threadpool(_cached, f"quality-{days}", 60, lambda: incidents.quality(days))


@router.post("/monitoring/incidents/{incident_id}/acknowledge")
async def monitoring_incident_ack(incident_id: int, user: tuple[int, str] = Depends(require_admin)):
    if not await run_in_threadpool(incidents.acknowledge, incident_id, user[0]):
        raise HTTPException(409, "열린 장애만 확인 처리할 수 있습니다.")
    return {"ok": True}


@router.get("/monitoring/topology")
async def monitoring_topology(user: tuple[int, str] = Depends(require_admin)):
    def build():
        hubble = k8s_inventory.collect_hubble()
        return {"graph": k8s_inventory.build_topology(inventory(), hubble), "hubble": hubble}
    return await run_in_threadpool(_cached, "topology", 10, build)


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
