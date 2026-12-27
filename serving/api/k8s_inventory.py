"""TX12·14 후속 · TX24: K8s 오브젝트 인벤토리, Metrics API 실사용량, 네트워크 트래픽, 토폴로지.

출처를 섞지 않는다.
- 오브젝트 상태: Kubernetes API (Node · Pod · Deployment · StatefulSet · ReplicaSet · Service · EndpointSlice · PVC · HPA · PDB · Event)
- 현재 CPU/메모리: Metrics API (metrics.k8s.io, metrics-server)
- 트래픽: Prometheus 의 node-exporter(node_network_*) · kubelet/cAdvisor(container_network_*). 없으면 수집 불가.
  DEV(Podman)는 Pod 네트워크 네임스페이스의 /proc/net/dev 를 직접 두 번 읽어 속도를 낸다 (API 컨테이너가 같은 Pod).
- 통신 경로: EndpointSlice(설정상 연결)와 Hubble Flow(실제 관측, Prometheus hubble_* 지표)를 구분한다. 관계 그림은 화면이 같은 인벤토리로 그린다.
파서는 K8s 응답 dict 만 받는 순수 함수라 fixture 로 검증한다 (tests/api/tx24-k8s-inventory.py).
"""
import logging
import os
import re
import time
from datetime import datetime, timezone

from observability import _k8s_context, _get, _quantity, _safe, _prom, _http_reason
from resilience import parse_pdbs, pod_requests, workload_facts

log = logging.getLogger("k8s.inventory")

VIRTUAL_IFACES = r"lo|veth.*|lxc.*|cilium.*|docker.*|br-.*|flannel.*|cni.*|vxlan.*|tunl.*|kube-.*|genev.*|virbr.*"
NODE_RX = f'sum by (instance) (rate(node_network_receive_bytes_total{{device!~"{VIRTUAL_IFACES}"}}[2m]))'
NODE_TX = f'sum by (instance) (rate(node_network_transmit_bytes_total{{device!~"{VIRTUAL_IFACES}"}}[2m]))'
NODE_IFACES = 'count by (device) (node_network_receive_bytes_total)'
# Pod 안 컨테이너들은 같은 네트워크 네임스페이스라 cAdvisor 가 같은 값을 여러 번 낼 수 있다 → 인터페이스별 max 후 합산
POD_RX = 'sum by (namespace, pod) (max by (namespace, pod, interface) (rate(container_network_receive_bytes_total{pod!="", interface!="lo"}[2m])))'
POD_TX = 'sum by (namespace, pod) (max by (namespace, pod, interface) (rate(container_network_transmit_bytes_total{pod!="", interface!="lo"}[2m])))'
HUBBLE_FLOWS = 'sum by (source_workload, destination_workload, verdict) (rate(hubble_flows_processed_total[5m]))'
HUBBLE_DROPS = 'sum by (source_workload, destination_workload, reason) (rate(hubble_drop_total[5m]))'


def _age_seconds(iso):
    if not iso:
        return None
    try:
        return int((datetime.now(timezone.utc) - datetime.fromisoformat(iso.replace("Z", "+00:00"))).total_seconds())
    except ValueError:
        return None


def _number(quantity):
    return _quantity(quantity) if quantity else None


def parse_nodes(body):
    out = []
    for n in body.get("items", []):
        status = n.get("status", {})
        conditions = {c["type"]: c["status"] for c in status.get("conditions", [])}
        ready = next((c for c in status.get("conditions", []) if c["type"] == "Ready"), {})
        pressure = [t for t in ("MemoryPressure", "DiskPressure", "PIDPressure", "NetworkUnavailable") if conditions.get(t) == "True"]
        labels = n["metadata"].get("labels", {})
        out.append({
            "name": n["metadata"]["name"],
            "ready": conditions.get("Ready") == "True",
            # Unknown = kubelet 소식이 끊김(전원 · 네트워크를 구분할 수 없음), False = kubelet 이 스스로 준비 안 됨이라고 알림
            "ready_status": ready.get("status"), "ready_since": ready.get("lastTransitionTime"), "ready_message": ready.get("message"),
            "pressure": pressure,
            "unschedulable": bool(n.get("spec", {}).get("unschedulable")),
            "roles": sorted(k.split("/", 1)[1] for k in labels if k.startswith("node-role.kubernetes.io/")) or ["worker"],
            "internal_ip": next((a["address"] for a in status.get("addresses", []) if a.get("type") == "InternalIP"), None),
            "kubelet": status.get("nodeInfo", {}).get("kubeletVersion"),
            "os_image": status.get("nodeInfo", {}).get("osImage"),
            "capacity": {k: status.get("capacity", {}).get(k) for k in ("cpu", "memory", "pods")},
            "allocatable": {k: status.get("allocatable", {}).get(k) for k in ("cpu", "memory", "pods")},
            # 사용률(Metrics API 사용량 / 할당 가능) 계산용 숫자. 없으면 None
            "allocatable_cpu_cores": _number(status.get("allocatable", {}).get("cpu")),
            "allocatable_memory_bytes": _number(status.get("allocatable", {}).get("memory")),
            "age_seconds": _age_seconds(n["metadata"].get("creationTimestamp")),
        })
    return out


def parse_pods(body):
    out = []
    for p in body.get("items", []):
        meta, spec, status = p["metadata"], p.get("spec", {}), p.get("status", {})
        containers = []
        for c in status.get("containerStatuses") or []:
            state = c.get("state", {})
            last = c.get("lastState", {}).get("terminated") or {}
            containers.append({
                "name": c["name"], "ready": bool(c.get("ready")), "restarts": c.get("restartCount", 0),
                "state": next(iter(state), "unknown"),
                "reason": (state.get("waiting") or state.get("terminated") or {}).get("reason"),
                "last_terminated_reason": last.get("reason"), "last_terminated_at": last.get("finishedAt"), "last_exit_code": last.get("exitCode"),
                "image": c.get("image"),
            })
        owner = next(iter(meta.get("ownerReferences") or []), {})
        waiting = next((c["reason"] for c in containers if c["state"] in ("waiting", "terminated") and c["reason"]), None)
        scheduled = next((c for c in status.get("conditions", []) if c["type"] == "PodScheduled"), {})
        out.append({
            "name": meta["name"], "namespace": meta.get("namespace"),
            "app": meta.get("labels", {}).get("app"), "labels": meta.get("labels", {}),
            "node": spec.get("nodeName"), "phase": status.get("phase"), "pod_ip": status.get("podIP"),
            "ready": f"{sum(c['ready'] for c in containers)}/{len(containers)}",
            "all_ready": bool(containers) and all(c["ready"] for c in containers),
            "restarts": sum(c["restarts"] for c in containers),
            "reason": waiting or status.get("reason"),
            "unschedulable_reason": scheduled.get("message") if scheduled.get("status") == "False" else None,
            "owner": {"kind": owner.get("kind"), "name": owner.get("name")} if owner else None,
            "containers": containers, "requests": pod_requests(spec),
            "pvcs": [v["persistentVolumeClaim"]["claimName"] for v in spec.get("volumes") or [] if v.get("persistentVolumeClaim")],
            "age_seconds": _age_seconds(status.get("startTime") or meta.get("creationTimestamp")),
        })
    return out


def pod_health(pod):
    """화면 상태 필터 값: running · pending · failed · crashloop · not_ready · succeeded"""
    if pod["reason"] in ("CrashLoopBackOff", "ImagePullBackOff", "ErrImagePull", "CreateContainerConfigError", "OOMKilled"):
        return "crashloop"
    if pod["phase"] == "Running":
        return "running" if pod["all_ready"] else "not_ready"
    return {"Pending": "pending", "Failed": "failed", "Succeeded": "succeeded"}.get(pod["phase"], "not_ready")


# 사람이 적은 워크로드 설명 (작성 규칙: docs/monitoring-panel-contract.md 7장)
# annotation 은 이 두 키만 읽는다. last-applied-configuration 에는 env 까지 들어 있어 통째로 넘기지 않는다
NOTE_DESCRIPTION, NOTE_ALIASES = "zerodefect.io/description", "zerodefect.io/aliases"
NOTE_LIMIT, ALIAS_LIMIT = 200, 1   # 별칭은 팀에서 쓰는 한글 이름 하나만 (부르는 말을 다 모으지 않는다)
NOTE_HIDDEN = re.compile(
    r"[a-z][a-z0-9+.-]*://\S+"                                                      # URL
    r"|(?:password|passwd|token|secret|api[_-]?key|비밀번호|비번|토큰)\s*[=:]\s*\S+"   # 비밀값 형태
    r"|(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?!\d)(?::\d+)?"                          # IPv4
    r"|(?<![0-9a-z:])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![0-9a-z:])"            # IPv6
    r"|(?<![a-z0-9])[a-z0-9][a-z0-9.-]*:\d{2,5}(?!\d)", re.IGNORECASE)            # host:port
_note_warned = set()


def workload_note(name, annotations):
    """{"description", "aliases"}. 한 줄 · 200자로 줄이고 IP · 주소 · 비밀값처럼 보이는 부분은 가린다."""
    raw = " ".join((annotations.get(NOTE_DESCRIPTION) or "")[:1000].split())
    text = NOTE_HIDDEN.sub("[가림]", raw)
    aliases = [" ".join(a.split()) for a in (annotations.get(NOTE_ALIASES) or "")[:1000].split(",")]
    safe = [a for a in aliases if len(a) >= 2 and not NOTE_HIDDEN.search(a)][:ALIAS_LIMIT]
    if (text != raw or any(NOTE_HIDDEN.search(a) for a in aliases)) and name not in _note_warned:   # 10초마다 조회하므로 한 번만
        _note_warned.add(name)
        log.warning("워크로드 설명에 주소 · 비밀값처럼 보이는 부분이 있어 가림: %s", name)
    return {"description": text[:NOTE_LIMIT] or None, "aliases": safe}


def parse_workloads(deployments, statefulsets, replicasets):
    out = []
    for kind, body in (("Deployment", deployments), ("StatefulSet", statefulsets)):
        for item in body.get("items", []):
            st = item.get("status", {})
            out.append({"kind": kind, "name": item["metadata"]["name"], "desired": item.get("spec", {}).get("replicas", 0),
                        "ready": st.get("readyReplicas", 0), "available": st.get("availableReplicas", st.get("readyReplicas", 0)),
                        "updated": st.get("updatedReplicas", 0), **workload_facts(item.get("spec", {})),
                        **workload_note(item["metadata"]["name"], item["metadata"].get("annotations") or {})})
    active_rs = []
    for rs in replicasets.get("items", []):
        desired = rs.get("spec", {}).get("replicas", 0)
        if desired:   # 롤아웃 이력(0개짜리 RS)은 빼고 현재 RS 만
            owner = next(iter(rs["metadata"].get("ownerReferences") or []), {})
            active_rs.append({"name": rs["metadata"]["name"], "owner": owner.get("name"), "desired": desired,
                              "ready": rs.get("status", {}).get("readyReplicas", 0)})
    return out, active_rs


def parse_services(services, slices):
    endpoints = {}
    for s in slices.get("items", []):
        service = s["metadata"].get("labels", {}).get("kubernetes.io/service-name")
        for ep in s.get("endpoints") or []:
            target = (ep.get("targetRef") or {})
            endpoints.setdefault(service, []).append({
                "pod": target.get("name") if target.get("kind") == "Pod" else None,
                "ready": (ep.get("conditions") or {}).get("ready", True) is not False,
                "addresses": ep.get("addresses", []), "node": ep.get("nodeName"),
            })
    out = []
    for svc in services.get("items", []):
        spec, name = svc.get("spec", {}), svc["metadata"]["name"]
        eps = endpoints.get(name, [])
        out.append({"name": name, "type": spec.get("type"), "cluster_ip": spec.get("clusterIP"),
                    "selector": spec.get("selector") or {},
                    "ports": [f"{p.get('port')}/{p.get('protocol', 'TCP')}" for p in spec.get("ports", [])],
                    "endpoints": eps, "ready_endpoints": sum(e["ready"] for e in eps)})
    return out


def parse_pvcs(body):
    return [{"name": p["metadata"]["name"], "phase": p.get("status", {}).get("phase"),
             "capacity": p.get("status", {}).get("capacity", {}).get("storage"),
             "requested": p.get("spec", {}).get("resources", {}).get("requests", {}).get("storage"),
             "storage_class": p.get("spec", {}).get("storageClassName"), "volume": p.get("spec", {}).get("volumeName"),
             "access_modes": p.get("spec", {}).get("accessModes", [])} for p in body.get("items", [])]


def parse_hpa(body):
    return [{"name": h["metadata"]["name"], "target": h["spec"]["scaleTargetRef"]["name"],
             "min": h["spec"].get("minReplicas", 1), "max": h["spec"]["maxReplicas"],
             "current": h.get("status", {}).get("currentReplicas"), "desired": h.get("status", {}).get("desiredReplicas"),
             "cpu_utilization": next((m["resource"]["current"].get("averageUtilization")
                                      for m in h.get("status", {}).get("currentMetrics") or []
                                      if m.get("type") == "Resource" and m["resource"]["name"] == "cpu"), None)}
            for h in body.get("items", [])]


def parse_events(body, limit=60):
    events = [{"type": e.get("type"), "reason": e.get("reason"), "message": e.get("message"),
               "object": f"{e.get('involvedObject', {}).get('kind')}/{e.get('involvedObject', {}).get('name')}",
               "count": e.get("count") or 1,
               "last_seen": e.get("lastTimestamp") or e.get("eventTime") or e["metadata"].get("creationTimestamp")}
              for e in body.get("items", [])]
    events.sort(key=lambda e: e["last_seen"] or "", reverse=True)
    return events[:limit]


def parse_usage(body, key):
    """Metrics API 응답 → {이름: {cpu_cores, memory_bytes}}. Pod 는 컨테이너 합계."""
    out = {}
    for item in body.get("items", []):
        if key == "node":
            usage = item.get("usage", {})
            out[item["metadata"]["name"]] = {"cpu_cores": _quantity(usage["cpu"]), "memory_bytes": _quantity(usage["memory"])}
        else:
            cs = item.get("containers", [])
            out[item["metadata"]["name"]] = {"cpu_cores": sum(_quantity(c["usage"]["cpu"]) for c in cs),
                                             "memory_bytes": sum(_quantity(c["usage"]["memory"]) for c in cs)}
    return out


def collect_inventory():
    ctx = _k8s_context()
    if ctx is None:
        return {"status": "disconnected", "reason": "K8s API 없음 (DEV: Podman 환경)"}
    ns, base = ctx["namespace"], ctx["base"]

    def get(path):
        return _get(base + path, headers=ctx["headers"], context=ctx["ssl"])

    out = {"status": "ok", "namespace": ns, "source": "kubernetes-api", "errors": {}}
    calls = {
        "pods": f"/api/v1/namespaces/{ns}/pods", "deployments": f"/apis/apps/v1/namespaces/{ns}/deployments",
        "statefulsets": f"/apis/apps/v1/namespaces/{ns}/statefulsets", "replicasets": f"/apis/apps/v1/namespaces/{ns}/replicasets",
        "services": f"/api/v1/namespaces/{ns}/services", "endpointslices": f"/apis/discovery.k8s.io/v1/namespaces/{ns}/endpointslices",
        "pvcs": f"/api/v1/namespaces/{ns}/persistentvolumeclaims", "hpa": f"/apis/autoscaling/v2/namespaces/{ns}/horizontalpodautoscalers",
        "events": f"/api/v1/namespaces/{ns}/events", "nodes": "/api/v1/nodes",
        "pdbs": f"/apis/policy/v1/namespaces/{ns}/poddisruptionbudgets",
    }
    raw = {}
    for key, path in calls.items():
        try:
            raw[key] = get(path)
        except Exception as exc:   # 권한(ClusterRole nodes 등)이 없으면 그 항목만 수집 불가
            raw[key] = {"items": []}
            out["errors"][key] = _http_reason(exc)
    if len(out["errors"]) == len(calls):   # 하나도 못 읽음 → 인증 실패와 그 밖의 수집 실패를 구분
        auth = any(v in ("HTTP 401", "HTTP 403") for v in out["errors"].values())
        return {"status": "auth_failed" if auth else "unavailable", "errors": out["errors"],
                "reason": f"K8s API {'인증 · 권한 실패' if auth else '조회 실패'} ({', '.join(sorted(set(out['errors'].values())))})"}
    out["nodes"] = parse_nodes(raw["nodes"])
    out["pods"] = [{**p, "health": pod_health(p)} for p in parse_pods(raw["pods"])]
    out["workloads"], out["replicasets"] = parse_workloads(raw["deployments"], raw["statefulsets"], raw["replicasets"])
    out["services"] = parse_services(raw["services"], raw["endpointslices"])
    out["pvcs"], out["hpa"], out["events"] = parse_pvcs(raw["pvcs"]), parse_hpa(raw["hpa"]), parse_events(raw["events"])
    out["pdbs"] = parse_pdbs(raw["pdbs"])
    return out


def collect_usage():
    ctx = _k8s_context()
    if ctx is None:
        return {"status": "disconnected", "reason": "Metrics API 없음 (DEV: Podman 환경)"}
    ns, base = ctx["namespace"], ctx["base"]
    out = {"status": "ok", "source": "metrics.k8s.io"}
    for key, path in (("nodes", "/apis/metrics.k8s.io/v1beta1/nodes"), ("pods", f"/apis/metrics.k8s.io/v1beta1/namespaces/{ns}/pods")):
        try:
            out[key] = parse_usage(_get(base + path, headers=ctx["headers"], context=ctx["ssl"]), key[:-1])
        except Exception as exc:
            out[key] = None
            out.setdefault("errors", {})[key] = _http_reason(exc)
    if out.get("nodes") is None and out.get("pods") is None:
        return {"status": "unavailable", "reason": f"Metrics API 조회 실패 ({out['errors']})"}
    return out


def _labelled(promql, *keys):
    result = _prom("/api/v1/query", query=promql)["result"]
    return {tuple(r["metric"].get(k, "") for k in keys): float(r["value"][1]) for r in result}


def collect_traffic():
    """Prometheus 의 node-exporter · cAdvisor 시계열. 시계열이 없으면 이유와 함께 수집 불가."""
    out = {"nodes": None, "pods": None, "interfaces": None}
    try:
        ifaces = _prom("/api/v1/query", query=NODE_IFACES)["result"]
    except Exception as exc:
        return {"status": "unavailable", "reason": f"Prometheus 연결 실패 ({type(exc).__name__})", **out}
    if ifaces:
        import re
        virtual = re.compile(f"^({VIRTUAL_IFACES})$")
        devices = sorted(r["metric"].get("device", "") for r in ifaces)
        out["interfaces"] = {"counted": [d for d in devices if not virtual.match(d)], "excluded": [d for d in devices if virtual.match(d)]}
        rx, tx = _labelled(NODE_RX, "instance"), _labelled(NODE_TX, "instance")
        out["nodes"] = {k[0]: {"rx_bps": rx.get(k), "tx_bps": tx.get(k)} for k in rx.keys() | tx.keys()}
    pod_rx = _safe(_labelled, POD_RX, "namespace", "pod") or {}
    pod_tx = _safe(_labelled, POD_TX, "namespace", "pod") or {}
    if pod_rx or pod_tx:
        out["pods"] = {f"{k[0]}/{k[1]}": {"rx_bps": pod_rx.get(k), "tx_bps": pod_tx.get(k)} for k in pod_rx.keys() | pod_tx.keys()}
    reasons = []
    if out["nodes"] is None:
        reasons.append("node-exporter 시계열 없음 (node_network_*)")
    if out["pods"] is None:
        reasons.append("kubelet/cAdvisor 시계열 없음 (container_network_*)")
    status = "ok" if not reasons else "partial" if out["nodes"] or out["pods"] else "unavailable"
    return {"status": status, "reason": " · ".join(reasons) or None, "source": "prometheus", "window": "2m", **out}


_netdev_last = {}


def read_netdev(path="/proc/net/dev"):
    """현재 네트워크 네임스페이스(DEV: Podman Pod ksdd2)의 인터페이스별 누적 바이트."""
    counters = {}
    with open(path) as f:
        for line in f.readlines()[2:]:
            name, data = line.split(":", 1)
            fields = data.split()
            counters[name.strip()] = (int(fields[0]), int(fields[8]))
    return counters


def collect_pod_netdev(now=None, counters=None):
    """두 번 읽은 차이로 속도를 낸다. 첫 측정은 속도 없이 누적값만 (가짜 0 을 만들지 않음)."""
    now = now or time.monotonic()
    try:
        counters = counters or read_netdev()
    except OSError as exc:
        return {"status": "unavailable", "reason": type(exc).__name__}
    previous = _netdev_last.get("sample")
    _netdev_last["sample"] = (now, counters)
    rows = []
    for name, (rx, tx) in sorted(counters.items()):
        # lo = Pod 안 컨테이너끼리 주고받는 트래픽 (API↔DB 등), 그 밖 = Pod 밖과의 트래픽. 합치지 않고 따로 표시한다.
        row = {"interface": name, "scope": "internal" if name == "lo" else "external", "rx_total_bytes": rx, "tx_total_bytes": tx, "rx_bps": None, "tx_bps": None}
        if previous and name in previous[1] and now > previous[0]:
            dt = now - previous[0]
            prx, ptx = previous[1][name]
            if rx >= prx and tx >= ptx:   # 카운터 리셋이면 이번 회차는 속도 없음
                row["rx_bps"], row["tx_bps"] = (rx - prx) / dt, (tx - ptx) / dt
        rows.append(row)
    return {"status": "ok", "source": "/proc/net/dev (Podman Pod 공유 네트워크 네임스페이스: Pod 전체 합계, 컨테이너별 아님)",
            "interval_seconds": round(now - previous[0], 1) if previous else None, "interfaces": rows}


STORAGE_PATHS = [p for p in os.getenv("STORAGE_PATHS", "/data/inference,/mlartifacts,/opt/ksdd2").split(",") if p.strip()]
PVC_STATS = {k: f"max by (persistentvolumeclaim) (kubelet_volume_stats_{k}_bytes)" for k in ("capacity", "used", "available")}


def filesystems(paths=None, stat=os.statvfs, device=lambda p: os.stat(p).st_dev):
    """API 가 마운트한 저장 경로의 용량. 같은 파일시스템(st_dev)에 있는 경로는 한 번만 센다 (중복 합산 방지)."""
    groups = {}
    for path in paths or STORAGE_PATHS:
        try:
            dev = device(path)
        except OSError:
            continue
        if dev in groups:
            groups[dev]["mounts"].append(path)
            continue
        st = stat(path)
        total, free = st.f_blocks * st.f_frsize, st.f_bavail * st.f_frsize   # free = 일반 사용자 가용 (예약 블록 제외)
        used = (st.f_blocks - st.f_bfree) * st.f_frsize
        groups[dev] = {"mounts": [path], "total_bytes": total, "used_bytes": used, "available_bytes": free,
                       "used_ratio": used / (used + free) if used + free else None}   # df 와 같은 사용률 기준
    return list(groups.values())


def collect_storage():
    """파일시스템(statvfs, API 가 직접 읽음) + PVC 사용량(kubelet_volume_stats, Prometheus). 출처를 나눠 표시한다."""
    try:
        fs = {"status": "ok", "source": "statvfs (API 컨테이너 마운트)", "filesystems": filesystems()}
    except OSError as exc:
        fs = {"status": "unavailable", "reason": type(exc).__name__}
    try:
        stats = {k: _labelled(q, "persistentvolumeclaim") for k, q in PVC_STATS.items()}
        names = sorted({k[0] for v in stats.values() for k in v})
        pvc = {"status": "ok" if names else "disconnected", "source": "kubelet_volume_stats (Prometheus)",
               "reason": None if names else "kubelet_volume_stats_* 시계열 없음 (DEV 또는 kubelet 미수집)",
               "pvcs": [{"name": n, **{f"{k}_bytes": stats[k].get((n,)) for k in stats}} for n in names]}
    except Exception as exc:
        pvc = {"status": "unavailable", "reason": f"Prometheus 연결 실패 ({type(exc).__name__})"}
    return {"filesystem": fs, "pvc": pvc}


def collect_hubble():
    try:
        flows = _prom("/api/v1/query", query=HUBBLE_FLOWS)["result"]
        drops = _prom("/api/v1/query", query=HUBBLE_DROPS)["result"]
    except Exception as exc:
        return {"status": "unavailable", "reason": f"Prometheus 연결 실패 ({type(exc).__name__})"}
    if not flows and not drops:
        return {"status": "disconnected", "reason": "Hubble 지표 없음 (hubble_flows_processed_total · hubble_drop_total 미수집)"}
    pick = lambda r, k: r["metric"].get(k) or "unknown"
    return {"status": "ok", "source": "hubble (Prometheus)",
            "flows": [{"source": pick(r, "source_workload"), "destination": pick(r, "destination_workload"),
                       "verdict": pick(r, "verdict"), "rate": float(r["value"][1])} for r in flows],
            "drops": [{"source": pick(r, "source_workload"), "destination": pick(r, "destination_workload"),
                       "reason": pick(r, "reason"), "rate": float(r["value"][1])} for r in drops]}
