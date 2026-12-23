"""TX25 SPOF · N-1 분석, TX26 장애 전후 추적 (순수 함수 + 메모리 추적기).

입력은 두 가지다.
- 실시간: k8s_inventory.collect_inventory() 결과 (workloads 에 template 사실, pdbs, pods 의 requests 포함)
- 선언: from_manifests(kustomize build 결과) → 같은 모양. 클러스터에 실제 떠 있는 상태가 아니라 '설정상' 상태다.
결과의 모든 판단에는 근거(evidence)와 확인 수준(level: 실측 · 설정 · 추정)을 붙인다. 추정을 실측처럼 쓰지 않는다.
"""
import re
import threading
import time
from collections import deque

import observability
from observability import PIPELINE_STAGES, QUERIES, _quantity, _safe, _scalar

HOST_KEY = "kubernetes.io/hostname"
# 복구 주체: K8s 자가 복구(ReplicaSet · kubelet) / 앱 자체 복구(이미 있는 코드) / 정책 자동 복구(없음, 화면 데모만)
APP_RECOVERY = ["임대 만료 작업 재예약 (job_queue.recover_expired)", "큐에서 사라진 작업 재발행 (job_queue.requeue_lost)",
                "Consumer 재시도 · RETRY_WAIT (inspection_consumer)"]
POLICY_RECOVERY = "없음 (장애·복구 화면의 정책 복구 흐름은 데모, 팀원 연동 예정)"


# ---------------------------------------------------------------- 워크로드 사실 (실시간 · 선언 공통)
def _sum_resources(containers, key):
    total, missing = {"cpu": 0.0, "memory": 0.0}, []
    for c in containers:
        res = (c.get("resources") or {}).get(key) or {}
        if not res.get("cpu") and not res.get("memory"):
            missing.append(c.get("name"))
        for k in total:
            if res.get(k):
                total[k] += _quantity(str(res[k]))
    return total, missing


def _depends(containers):
    """env 의 접속 주소로 의존 서비스를 읽는다 (호출 시점은 모름 → 화면에 'env 기준')."""
    out = set()
    for c in containers:
        for e in c.get("env") or []:
            name, value = e.get("name", ""), str(e.get("value") or "")
            if m := re.match(r"https?://([a-z0-9-]+)[:/]", value):
                out.add(m.group(1))
            elif name.endswith("_DB_HOST") and value:
                out.add(re.sub(r"-(rw|ro|r)$", "", value))
            elif name == "RABBITMQ_URL":
                out.add("rabbitmq")
    return sorted(out)


def workload_facts(spec):
    """Deployment · StatefulSet spec → 가용성에 필요한 사실만."""
    template = spec.get("template") or {}
    pod = template.get("spec") or {}
    containers = pod.get("containers") or []
    requests, missing = _sum_resources(containers, "requests")
    limits, _ = _sum_resources(containers, "limits")
    anti = (pod.get("affinity") or {}).get("podAntiAffinity") or {}
    anti_type = ("required" if anti.get("requiredDuringSchedulingIgnoredDuringExecution")
                 else "preferred" if anti.get("preferredDuringSchedulingIgnoredDuringExecution") else None)
    strategy = (spec.get("strategy") or spec.get("updateStrategy") or {}).get("type")
    return {
        "labels": (template.get("metadata") or {}).get("labels") or {},
        "strategy": strategy, "requests": requests, "limits": limits, "missing_requests": missing,
        "anti_affinity": anti_type,
        "spread": [{"key": s.get("topologyKey"), "hard": s.get("whenUnsatisfiable") == "DoNotSchedule"}
                   for s in pod.get("topologySpreadConstraints") or []],
        "node_selector": pod.get("nodeSelector") or {},
        "pvcs": [v["persistentVolumeClaim"]["claimName"] for v in pod.get("volumes") or [] if "persistentVolumeClaim" in v],
        "depends": _depends(containers),
    }


def parse_pdbs(body):
    return [{"name": p["metadata"]["name"], "selector": (p.get("spec", {}).get("selector") or {}).get("matchLabels") or {},
             "min_available": p.get("spec", {}).get("minAvailable"), "max_unavailable": p.get("spec", {}).get("maxUnavailable"),
             "disruptions_allowed": (p.get("status") or {}).get("disruptionsAllowed")} for p in body.get("items", [])]


def pod_requests(spec):
    total, _ = _sum_resources((spec or {}).get("containers") or [], "requests")
    return total


def from_manifests(docs):
    """kustomize build 결과(dict 목록) → 분석 입력. CNPG Cluster 는 instances · 필수 anti-affinity 를 워크로드로 본다."""
    out = {"status": "ok", "source": "manifest", "workloads": [], "pdbs": [], "hpa": [], "pvcs": []}
    for d in docs:
        kind, meta, spec = d.get("kind"), d.get("metadata", {}), d.get("spec") or {}
        if kind in ("Deployment", "StatefulSet"):
            out["workloads"].append({"kind": kind, "name": meta["name"], "desired": spec.get("replicas"), **workload_facts(spec)})
        elif kind == "Cluster" and "instances" in spec:   # CloudNativePG
            aff = spec.get("affinity") or {}
            out["workloads"].append({
                "kind": "Cluster", "name": meta["name"], "desired": spec["instances"], "labels": {"cnpg.io/cluster": meta["name"]},
                "strategy": "CNPG", "requests": pod_requests({"containers": [{"name": "postgres", "resources": spec.get("resources")}]}),
                "limits": {"cpu": 0.0, "memory": 0.0}, "missing_requests": [] if spec.get("resources") else ["postgres"],
                "anti_affinity": (aff.get("podAntiAffinityType") or "preferred") if aff.get("enablePodAntiAffinity", True) else None,
                "spread": [], "node_selector": aff.get("nodeSelector") or {}, "pvcs": [], "depends": [],
                "sync_replicas": spec.get("minSyncReplicas") or (spec.get("postgresql") or {}).get("synchronous", {}).get("number", 0),
                "storage_class": (spec.get("storage") or {}).get("storageClass")})
        elif kind == "PodDisruptionBudget":
            out["pdbs"] += parse_pdbs({"items": [d]})
        elif kind == "HorizontalPodAutoscaler":
            out["hpa"].append({"name": meta["name"], "target": spec["scaleTargetRef"]["name"],
                               "min": spec.get("minReplicas", 1), "max": spec["maxReplicas"]})
        elif kind == "PersistentVolumeClaim":
            out["pvcs"].append({"name": meta["name"], "access_modes": spec.get("accessModes", []),
                                "storage_class": spec.get("storageClassName")})
    return out


# ---------------------------------------------------------------- TX25 SPOF 분석
def _matches(selector, labels):
    return bool(selector) and all(labels.get(k) == v for k, v in selector.items())


def _placement(w):
    hard = w["anti_affinity"] == "required" or any(s["hard"] and s["key"] == HOST_KEY for s in w["spread"])
    soft = w["anti_affinity"] == "preferred" or any(s["key"] == HOST_KEY for s in w["spread"])
    return "hard" if hard else "soft" if soft else "none"


def _live_pods(inv, w):
    return [p for p in inv.get("pods") or [] if _matches(w["labels"], p.get("labels") or {}) and p.get("phase") != "Succeeded"]


def spof_analysis(inv):
    """워크로드마다 복제본 · 배치 보호 · PDB · 실제 노드 분포 · 의존 영향을 보고 위험도를 매긴다."""
    if inv.get("status") != "ok":
        return {"status": inv.get("status", "unavailable"), "reason": inv.get("reason"), "workloads": []}
    live = inv.get("source") != "manifest"
    hpa = {h["target"]: h for h in inv.get("hpa") or []}
    pvc_modes = {p["name"]: p.get("access_modes") or [] for p in inv.get("pvcs") or []}
    rows = []
    for w in inv["workloads"]:
        if "labels" not in w:   # template 사실이 없는 응답(이전 버전)은 판단하지 않는다
            continue
        h = hpa.get(w["name"])
        low = h["min"] if h else (w["desired"] if w["desired"] is not None else 1)
        if low == 0 and not h:
            continue   # 의도적으로 0개 (예: line StatefulSet)
        pdb = next((p for p in inv.get("pdbs") or [] if _matches(p["selector"], w["labels"])), None)
        placement = _placement(w)
        findings = []

        def add(level, text, basis):
            findings.append({"level": level, "text": text, "basis": basis})

        if low <= 1:
            add("spof", "복제본 1개: Pod · 노드 장애 시 재스케줄될 때까지 중단", "설정")
            if w["strategy"] == "Recreate":
                add("warn", "Recreate 배포: 업데이트 중에도 중단", "설정")
        else:
            if placement == "none":
                add("warn", "같은 노드에 몰릴 수 있음 (anti-affinity · hostname 분산 없음)", "설정")
            elif placement == "soft":
                add("info", "노드 분산이 선호(ScheduleAnyway · preferred)라 자원이 부족하면 한 노드에 몰릴 수 있음", "설정")
            if w["kind"] == "Cluster":
                add("info", "PDB 는 CloudNativePG operator 가 만든다 (기본값, 실제 생성은 미확인)", "추정")
            elif not pdb:
                add("warn", "PDB 없음: drain · 업그레이드 때 동시에 내려갈 수 있음", "설정")
        if pdb and isinstance(pdb["min_available"], int) and pdb["min_available"] >= low:
            add("warn", f"PDB minAvailable {pdb['min_available']} ≥ 최소 복제본 {low}: drain 이 막힘", "설정")
        if w["missing_requests"]:
            add("warn", f"requests 없음 ({', '.join(w['missing_requests'])}): 스케줄러 · N-1 계산에서 빠짐", "설정")
        rwo = [c for c in w["pvcs"] if "ReadWriteOnce" in pvc_modes.get(c, [])]
        if rwo and low > 1:
            add("warn", f"RWO 볼륨 공유 ({', '.join(rwo)}): 다른 노드의 복제본이 붙지 못함", "설정")
        nodes = None
        if live:
            pods = _live_pods(inv, w)
            ready = [p for p in pods if p.get("all_ready")]
            nodes = sorted({p["node"] for p in ready if p.get("node")})
            if len(ready) > 1 and len(nodes) == 1:
                add("spof", f"Ready Pod {len(ready)}개가 모두 {nodes[0]} 에 있음", "실측")
            if pods and not ready:
                add("spof", "Ready Pod 없음", "실측")
        level = "spof" if any(f["level"] == "spof" for f in findings) else "warn" if any(f["level"] == "warn" for f in findings) else "ok"
        rows.append({"kind": w["kind"], "name": w["name"], "replicas": {"desired": w["desired"], "min": low, "max": h["max"] if h else None},
                     "placement": placement, "pdb": pdb["name"] if pdb else None, "nodes": nodes, "node_selector": w["node_selector"],
                     "requests": w["requests"], "depends": w["depends"], "level": level, "findings": findings})
    by_name = {r["name"]: r for r in rows}
    for r in rows:   # 영향 범위: 이 워크로드에 의존하는 워크로드 (env 기준)
        r["dependents"] = sorted(x["name"] for x in rows if r["name"] in x["depends"])
    for name, r in by_name.items():
        if r["level"] == "spof" and r["dependents"]:
            r["findings"].append({"level": "info", "text": f"장애 시 영향: {', '.join(r['dependents'])}", "basis": "env 기준"})
    order = {"spof": 0, "warn": 1, "ok": 2}
    rows.sort(key=lambda r: (order[r["level"]], r["name"]))
    return {"status": "ok", "source": inv.get("source", "kubernetes-api"), "workloads": rows,
            "summary": {k: sum(r["level"] == k for r in rows) for k in order}}


def quorum_analysis(inv, control_planes=None):
    """TX30 합의(quorum) · split brain · fencing 관점. 새 수집 없이 인벤토리(노드 역할 · 워크로드)만 본다.
    control_planes: K8s 미연결(선언 분석)일 때 문서 기준 대수 (README: control 1대)."""
    nodes = inv.get("nodes") or []
    cp = [n for n in nodes if {"control-plane", "master"} & set(n.get("roles") or [])]
    n_cp = len(cp) if nodes else control_planes
    basis = "실측" if nodes else "문서" if control_planes else None
    rows = []
    if n_cp:
        tol = (n_cp - 1) // 2
        rows.append({"component": "Control Plane · etcd (kubeadm stacked 가정)", "members": n_cp, "quorum": n_cp // 2 + 1, "tolerates": tol,
                     "level": "spof" if tol == 0 else "ok", "basis": basis,
                     "impact": "과반을 잃으면 API 쓰기 · 스케줄링 · 자가 복구 · CNPG failover 가 모두 멈춘다 (실행 중 Pod 는 유지)",
                     "split_brain": "etcd Raft 가 과반 없는 쪽의 쓰기를 거부", "improve": "control 3대 + API LB (짝수 대수는 내결함성 이득 없음)"})
    else:
        rows.append({"component": "Control Plane · etcd", "members": None, "level": "unknown", "basis": None,
                     "impact": "노드 역할을 읽지 못함 (K8s 미연결)"})
    for w in inv.get("workloads") or []:
        if w.get("kind") == "Cluster":
            n = w.get("desired") or 0
            sync = w.get("sync_replicas") or 0
            rows.append({"component": f"PostgreSQL CNPG {w['name']}", "members": n, "quorum": None, "tolerates": max(n - 1, 0),
                         "level": "warn" if n < 3 or not sync else "ok", "basis": "설정",
                         "impact": f"primary 장애 시 operator 가 replica 를 승격 (K8s API 필요). 복제 {'동기' if sync else '비동기'}: "
                                   + ("승격 시 미전송 WAL 손실 가능 (RPO > 0)" if not sync else "확정 트랜잭션 유실 없음"),
                         "split_brain": "operator 단일 결정 + 이전 primary 자동 강등. 수동 격리는 cnpg.io/fencedInstances annotation",
                         "improve": "instances 3 + minSyncReplicas 1 (local-path 라 노드 디스크 장애 시 replica 재구축 필요)"})
        elif w.get("name") == "rabbitmq":
            rows.append({"component": "RabbitMQ", "members": w.get("desired"), "quorum": None, "tolerates": 0, "level": "spof", "basis": "설정",
                         "impact": "단일 노드 · classic queue. 중단 동안 발행 · 처리 지연, 메시지 유실 시 requeue_lost 가 DB 기준 재발행",
                         "split_brain": "해당 없음 (단일 노드)", "improve": "3노드 + quorum queue 는 자원 대비 이득이 작음 (DB 가 원본): 현행 유지 권장"})
    rows.append({"component": "SeaweedFS (RWX 스토리지)", "members": None, "quorum": None, "level": "unknown", "basis": None,
                 "impact": "deploy/ 밖에서 설치 → master(Raft) · volume 복제 설정 미확인. 장애 시 /mlartifacts · 검사 이미지 · 모델 자산 접근 중단",
                 "split_brain": "master 를 홀수(3)로 둬야 Raft 과반 유지", "improve": "master 3 · volume replication 001 이상 확인 [확인 필요]"})
    return rows


def n_minus_1(inv, nodes=None, reserve_ratio=0.0):
    """노드 1대를 잃었을 때 남은 노드의 할당 가능 자원에 요청량이 들어가는지 (bin-packing 무시 → 추정).
    실시간: Pod 단위 requests 와 노드 allocatable. 선언: 워크로드 requests × 최소/최대 복제본과 문서상 노드 모델."""
    nodes = nodes if nodes is not None else [n for n in inv.get("nodes") or [] if "control-plane" not in n.get("roles", [])]
    if not nodes:
        return {"status": "unavailable", "reason": "노드 정보 없음"}
    cap = {n["name"]: {k: _quantity(str(n["allocatable"][k])) * (1 - reserve_ratio) if n["allocatable"].get(k) else None
                       for k in ("cpu", "memory")} for n in nodes}
    out = {"status": "ok", "basis": "추정 (bin-packing · 다른 namespace · 시스템 Pod 미반영)", "scenarios": []}
    if inv.get("source") == "manifest":
        hpa = {h["target"]: h for h in inv.get("hpa") or []}
        for label, pick in (("최소 복제본", lambda w, h: h["min"] if h else w["desired"] or 0),
                            ("최대 복제본 (HPA max)", lambda w, h: h["max"] if h else w["desired"] or 0)):
            need = {k: sum(w["requests"][k] * pick(w, hpa.get(w["name"])) for w in inv["workloads"]) for k in ("cpu", "memory")}
            left = {k: sum(sorted((c[k] or 0) for c in cap.values())[:-1]) if all(c[k] is not None for c in cap.values()) else None
                    for k in ("cpu", "memory")}   # 가장 큰 노드 1대를 잃는 최악
            out["scenarios"].append({"name": label, "need": need, "left": left,
                                     "fits": {k: None if left[k] is None else need[k] <= left[k] for k in need}})
        return out
    used = {}
    for p in inv.get("pods") or []:
        if p.get("node") and p.get("phase") in ("Running", "Pending") and p.get("requests"):
            for k in ("cpu", "memory"):
                used.setdefault(p["node"], {"cpu": 0.0, "memory": 0.0})[k] += p["requests"][k]
    for lost in cap:
        moving = used.get(lost, {"cpu": 0.0, "memory": 0.0})
        free = {k: sum(max(0.0, (cap[n][k] or 0) - used.get(n, {}).get(k, 0.0)) for n in cap if n != lost) for k in ("cpu", "memory")}
        out["scenarios"].append({"name": f"{lost} 장애", "need": moving, "left": free,
                                 "fits": {k: moving[k] <= free[k] for k in moving}})
    return out


# ---------------------------------------------------------------- TX26 변화 추적 · 복구 시간
STAGE_OF_JOB = {job: s["id"] for s in PIPELINE_STAGES for job in s["jobs"]}
STAGE_OF_APP = {s["app"]: s["id"] for s in PIPELINE_STAGES if s.get("app")}


def diff_targets(prev, cur):
    """Prometheus 수집 대상 health 변화. DEV 에서도 동작한다 (Podman 컨테이너 중지 · 재시작)."""
    before = {(t["job"], t["instance"]): t["health"] for t in prev or []}
    out = []
    for t in cur or []:
        was = before.get((t["job"], t["instance"]))
        if was is not None and was != t["health"]:
            out.append({"kind": "target", "object": f"{t['job']}/{t['instance']}", "from": was, "to": t["health"],
                        "failure": t["health"] != "up", "stage": STAGE_OF_JOB.get(t["job"]), "detail": t.get("last_error")})
    return out


def diff_inventory(prev, cur):
    """K8s 스냅샷 두 개의 차이: 노드 Ready, Pod 사라짐 · 새 Pod(교체) · Ready 변화, Service 의 Ready EndpointSlice 수."""
    if not prev or prev.get("status") != "ok" or cur.get("status") != "ok":
        return []
    out = []
    pn, cn = {n["name"]: n for n in prev.get("nodes") or []}, {n["name"]: n for n in cur.get("nodes") or []}
    for name, n in cn.items():
        if name in pn and pn[name]["ready"] != n["ready"]:
            out.append({"kind": "node", "object": name, "from": "Ready" if pn[name]["ready"] else "NotReady",
                        "to": "Ready" if n["ready"] else "NotReady", "failure": not n["ready"]})
    watched = lambda inv: {p["name"]: p for p in inv.get("pods") or [] if (p.get("owner") or {}).get("kind") != "Job"}   # 일을 마치고 끝나는 Job 파드(사진 정리 등)는 장애가 아니다
    pp, cp = watched(prev), watched(cur)
    owner = lambda p: (p.get("owner") or {}).get("name")
    for name, p in pp.items():
        if name not in cp:
            out.append({"kind": "pod", "object": name, "from": p.get("node"), "to": "삭제됨", "failure": True,
                        "owner": owner(p), "stage": STAGE_OF_APP.get(p.get("app"))})
    for name, p in cp.items():
        if name not in pp:   # 어느 Pod 를 대신하는지는 recoveries() 가 소유자 기준으로 스냅샷을 넘어 짝짓는다
            out.append({"kind": "pod", "object": name, "from": None, "to": p.get("node"), "failure": False, "owner": owner(p),
                        "ready": bool(p.get("all_ready")), "stage": STAGE_OF_APP.get(p.get("app"))})
        elif pp[name].get("all_ready") != p.get("all_ready"):
            out.append({"kind": "pod", "object": name, "from": "Ready" if pp[name].get("all_ready") else "NotReady",
                        "to": "Ready" if p.get("all_ready") else "NotReady", "failure": not p.get("all_ready"),
                        "owner": owner(p), "stage": STAGE_OF_APP.get(p.get("app"))})
    ps = {s["name"]: s["ready_endpoints"] for s in prev.get("services") or []}
    for s in cur.get("services") or []:
        if s["name"] in ps and ps[s["name"]] != s["ready_endpoints"]:
            out.append({"kind": "endpoints", "object": s["name"], "from": ps[s["name"]], "to": s["ready_endpoints"],
                        "failure": s["ready_endpoints"] < ps[s["name"]], "stage": STAGE_OF_APP.get(s["name"])})
    return out


def recoveries(events, now=None):
    """같은 대상의 실패 → 회복을 짝지어 복구 시간을 낸다. Pod 는 같은 소유자의 새 Pod 가 Ready 가 된 시각을 회복으로 본다."""
    open_, done = {}, []
    for e in sorted(events, key=lambda e: e["at"]):
        if e["kind"] == "pod" and e["to"] == "삭제됨" and e.get("owner"):
            open_.setdefault(("owner", e["owner"]), e)
            continue
        if (e["kind"] == "pod" and e.get("owner") and not e["failure"] and ("owner", e["owner"]) in open_
                and (e["to"] == "Ready" or e.get("ready"))):   # 교체 Pod 가 Ready 로 처음 보이거나, 나중에 Ready 로 바뀜
            start = open_.pop(("owner", e["owner"]))
            done.append({"object": start["object"], "kind": "pod", "failed_at": start["at"], "recovered_at": e["at"],
                         "seconds": round(e["at"] - start["at"], 1), "by": "K8s 자가 복구 (ReplicaSet 교체 Pod Ready)",
                         "replacement": e["object"], "stage": start.get("stage")})
            continue
        key = (e["kind"], e["object"])
        if e["failure"]:
            open_.setdefault(key, e)
        elif key in open_:
            start = open_.pop(key)
            by = {"node": "노드 복귀 (주체 미확인)", "endpoints": "Endpoint 복구 (Ready Pod 증가)"}.get(e["kind"], "대상 회복 (복구 주체 미확인)")
            done.append({"object": e["object"], "kind": e["kind"], "failed_at": start["at"], "recovered_at": e["at"],
                         "seconds": round(e["at"] - start["at"], 1), "by": by, "stage": start.get("stage")})
    ongoing = [{"object": e["object"], "kind": e["kind"], "failed_at": e["at"], "stage": e.get("stage"),
                "seconds": round((now or time.time()) - e["at"], 1)} for e in open_.values()]
    return {"recovered": done, "ongoing": ongoing}


class Tracker:
    """조회할 때마다(10초 캐시) 이전 스냅샷과 비교해 변화만 쌓는다. 프로세스 메모리 · 최근 500건 (재시작 시 비워짐)."""

    def __init__(self, size=500):
        self.events = deque(maxlen=size)
        self._last = {}
        self._lock = threading.Lock()

    def observe(self, key, snapshot, differ, now=None):
        now = now or time.time()
        with self._lock:
            prev = self._last.get(key)
            self._last[key] = snapshot
            for e in differ(prev, snapshot) if prev is not None else []:
                self.events.append({**e, "at": now})

    def since(self, seconds, now=None):
        cut = (now or time.time()) - seconds
        with self._lock:
            return [e for e in self.events if e["at"] >= cut]


tracker = Tracker()


# ---------------------------------------------------------------- 장애 전후 지표 (Prometheus 시점 조회)
IMPACT_KPIS = ["throughput_per_min", "rabbitmq_ready", "oldest_wait_seconds", "window_failed", "e2e_p95_seconds"]
SETTLE_SECONDS = 120   # 회복 뒤 이만큼 지난 시점을 '이후' 로 본다 (rate 5분 창이라 그 전에는 장애 구간이 섞임)


def impact(failed_at, recovered_at=None, now=None):
    """장애 직전(-60초) · 장애 중 최댓값 · 회복 후(+120초) 핵심 지표. 처리량은 rate 5분 이동 평균이다."""
    now = now or time.time()
    end = recovered_at or now
    span = max(15, int(end - failed_at))
    after_at = (recovered_at + SETTLE_SECONDS) if recovered_at else None
    return {
        "before": {k: _safe(_scalar, QUERIES[k], failed_at - 60) for k in IMPACT_KPIS},
        "peak": {k: _safe(_scalar, f"max_over_time(({QUERIES[k]})[{span}s:15s])", end) for k in ("rabbitmq_ready", "oldest_wait_seconds")},
        "after": {k: _safe(_scalar, QUERIES[k], after_at) for k in IMPACT_KPIS} if after_at and after_at <= now else None,
        "after_note": None if after_at and after_at <= now else f"회복 후 {SETTLE_SECONDS}초가 지나야 이후 값을 냅니다",
    }


def observe(overview=None, inventory=None, now=None):
    """새로 수집한 overview · inventory 를 추적기에 넣는다 (캐시 적중은 같은 스냅샷이라 넘김).
    overview 는 observability.OBSERVERS 로 수집 즉시 자동으로 들어온다 (누가 수집을 일으켰든 빠지지 않게)."""
    if overview and not overview.get("cached") and overview.get("prometheus", {}).get("source", {}).get("status") == "ok":
        tracker.observe("targets", overview["prometheus"]["targets"], diff_targets, now)
    if inventory and not inventory.get("cached") and inventory.get("status") == "ok":
        tracker.observe("k8s", inventory, diff_inventory, now)


observability.OBSERVERS.append(lambda body: observe(overview=body))


def report(inv, window=3600, impacts=5):
    events = tracker.since(window)
    rec = recoveries(events)
    for item in rec["recovered"][-impacts:]:
        item["impact"] = impact(item["failed_at"], item["recovered_at"])
    for item in rec["ongoing"][:impacts]:
        item["impact"] = impact(item["failed_at"])
    return {"spof": spof_analysis(inv), "quorum": quorum_analysis(inv),
            "n_minus_1": n_minus_1(inv) if inv.get("status") == "ok" else {"status": inv.get("status"), "reason": inv.get("reason")},
            "changes": events[-100:], "recovered": rec["recovered"], "ongoing": rec["ongoing"], "window_seconds": window,
            "tracking": "API 프로세스가 조회할 때마다 이전 스냅샷과 비교 (메모리, 재시작 시 초기화)",
            "recovery_layers": {"kubernetes": "ReplicaSet 교체 · kubelet 재시작 (K8s 자가 복구)", "app": APP_RECOVERY, "policy": POLICY_RECOVERY}}
