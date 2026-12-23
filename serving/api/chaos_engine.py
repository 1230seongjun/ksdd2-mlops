"""장애 주입 실행 로직 (NAMESPACES 에 적은 환경에서만, 표준 라이브러리만). HTTP · DB 연결은 chaos_console.py 가 맡는다.

- 주입 대상은 FAULTS 고정 목록뿐이다. 화면은 장애 id 만 보내고 파드 이름이나 명령은 받지 않는다.
- 파드 직접 삭제는 PDB 를 거치지 않으므로, 주입 직전에 Ready 수를 확인하고 모자라면 넣지 않는다.
- DB 에 먼저 기록한 뒤 주입한다. 이 서비스가 다시 시작해도 라인 원복과 복구 확인을 이어 간다.
- 삭제된 파드는 쿠버네티스 · CNPG 가 되살린다.
- 처리량 급증 · 불량 증가는 기록(rate · defect_ratio · restore_at)만 남긴다. 라인이 /lines/<라인>/state 로 읽어 적용하고, 시각이 지나면 스스로 돌아온다.
- kubelet 중지는 zd-control 의 실행기(ops/worker04/arm.py)에 맡긴다. 대상은 양쪽 코드에 워커 4번으로 고정돼 있다.
"""
import json
import logging
import random
import re
import ssl
import threading
import time
import urllib.parse
import urllib.request
import uuid
from datetime import datetime
from pathlib import Path

log = logging.getLogger("chaos")
NAMESPACES = ("stage", "prod")   # 여기 없는 네임스페이스에서는 시작하지 않는다. "prod" 는 발표용: 발표가 끝나면 지운다
SURGE_RATE, SURGE_MAX = 8, 20   # 전송 속도 배수의 기본값 · 최댓값. 라인 5개 × 2초에 1장 × 8 = 초당 20장으로 처리량의 2배라 대기가 쌓인다
LINE_PER_SECOND, CAPACITY_PER_SECOND = 0.5, 9.5   # 화면의 예상치 계산용: 라인 1개의 평소 속도(lines.json) · Consumer 5대의 처리량(stage 실측)
SURGE_SECONDS = 120          # 길게 두면 사진 저장 공간(2Gi)이 찬다
DEFECT_RATIOS = (0.3, 0.5, 0.8)
NODE = "zd-worker-04.novalocal"   # kubelet 을 멈출 수 있는 단 하나의 노드 (시연용)
NODE_SESSION = "zd-worker04-session"
NODE_DOWN_SECONDS = 150      # 이 안에 노드가 끊긴 것이 보이지 않으면 들어가지 않은 것으로 본다
SETTLE_SECONDS = 45          # 복구 뒤 기록을 열어 두는 시간. 기존 감시(30초 주기)가 변화를 이 기록에 남길 수 있게
HOLD_SECONDS = (180, 300, 600)
INTERVAL_SECONDS = (10, 30, 60)
SA_DIR = Path("/var/run/secrets/kubernetes.io/serviceaccount")

# order = 실행 순서. DB 는 로그인 · 기록이 잠시 끊기므로 항상 마지막
FAULTS = {
    "model": {"label": "Model Server 파드 삭제", "impact": "추론 지연", "recovery": "새 파드 자동 생성",
              "selector": "app=model-server", "min_ready": 2, "stage": "model", "order": 2},
    "consumer": {"label": "Consumer 파드 삭제", "impact": "처리량 감소", "recovery": "새 파드 자동 생성",
                 "selector": "app=inspection-consumer", "min_ready": 2, "stage": "consumer", "order": 3},
    "surge": {"label": "처리량 급증", "impact": "모든 라인의 전송 속도를 고른 배수로", "recovery": f"{SURGE_SECONDS // 60}분 뒤 원래 속도로",
              "stage": "intake", "order": 1},
    "defect": {"label": "특정 라인 불량 증가", "impact": "고른 라인의 불량 사진 비율 상승", "recovery": "유지 시간이 지나면 원래 비율로",
               "stage": None, "order": 0},
    "rabbitmq": {"label": "RabbitMQ 1대 삭제", "impact": "큐 여유 감소", "recovery": "같은 자리에 다시 합류",
                 "selector": "app=rabbitmq", "min_ready": 3, "stage": "queue", "order": 4},
    "db": {"label": "DB primary 삭제", "impact": "로그인 · 저장 잠시 중단", "recovery": "대기 DB 승격",
           "selector": "cnpg.io/cluster=zd-pg", "min_ready": 2, "stage": "outbox", "order": 6, "primary": True},
    "prometheus": {"label": "Prometheus 1대 삭제", "impact": "지표 일부 공백", "recovery": "파드 자동 재생성",
                   "selector": "app=prometheus", "min_ready": 2, "stage": None, "order": 5},
    "kubelet": {"label": "워커 4번 kubelet 중지", "impact": "노드 연결 끊김", "recovery": "운영 자동화에서 복구 (4분 뒤 자동 시작)",
                "stage": None, "order": 7, "only": "stage"},   # 실행기가 stage 에만 있다. 다른 장애와 함께 넣지 않는다
}
BUNDLES = [
    {"id": "inference", "label": "추론 경로 복합", "faults": ["surge", "model", "consumer"]},
    {"id": "data", "label": "데이터 계층", "faults": ["rabbitmq", "db"]},
    {"id": "observability", "label": "관측 계층", "faults": ["prometheus"]},
]


class Refused(Exception):
    """주입하지 않은 이유 (화면에 그대로 보인다)."""


def reason_of(exc):
    if isinstance(exc, Refused):
        return str(exc)
    code = getattr(exc, "code", None)
    return f"쿠버네티스 API HTTP {code}" if code else f"연결 실패 ({type(exc).__name__})"


class Kube:
    """필요한 것만: 파드 목록 · 파드 삭제 · line 대수 읽기 · 워커 4번 실행기에 요청."""

    def __init__(self, host, port):
        self.base = f"https://{host}:{port}"
        self.namespace = (SA_DIR / "namespace").read_text().strip()
        self.ssl = ssl.create_default_context(cafile=str(SA_DIR / "ca.crt"))

    def _call(self, method, path, body=None, content_type="application/json"):
        # 토큰은 주기적으로 바뀌므로 매번 읽는다
        headers = {"Authorization": f"Bearer {(SA_DIR / 'token').read_text().strip()}", "Content-Type": content_type}
        request = urllib.request.Request(self.base + path, method=method, headers=headers,
                                         data=json.dumps(body).encode() if body is not None else None)
        with urllib.request.urlopen(request, timeout=5, context=self.ssl) as response:
            return json.loads(response.read())

    def pods(self, selector):
        query = urllib.parse.urlencode({"labelSelector": selector})
        return self._call("GET", f"/api/v1/namespaces/{self.namespace}/pods?{query}")["items"]

    def delete_pod(self, name, uid):
        # uid 조건: 확인한 바로 그 파드만 지운다 (그 사이 같은 이름으로 다시 뜬 파드는 지우지 않음)
        self._call("DELETE", f"/api/v1/namespaces/{self.namespace}/pods/{name}",
                   {"apiVersion": "v1", "kind": "DeleteOptions", "preconditions": {"uid": uid}})

    def line_count(self):
        body = self._call("GET", f"/apis/apps/v1/namespaces/{self.namespace}/statefulsets/line/scale")
        return (body.get("status") or {}).get("replicas", 0)

    def node_session(self):
        return self._call("GET", f"/api/v1/namespaces/{self.namespace}/configmaps/{NODE_SESSION}")

    def stop_kubelet(self, session, actor, at):
        # resourceVersion 조건: 그 사이 다른 요청(점검 · 복구)이 먼저 들어갔으면 409 로 거절된다
        self._call("PATCH", f"/api/v1/namespaces/{self.namespace}/configmaps/{NODE_SESSION}",
                   {"metadata": {"resourceVersion": session["metadata"]["resourceVersion"]},
                    "data": {"target": NODE, "action": "stop", "state": "pending", "message": "요청 접수", "actor": str(actor),
                             "at": str(at), "until": str(at + 20), "uid": "", "transition": ""}}, "application/merge-patch+json")


def live_pods(items):
    """종료 중 · 끝난 파드를 뺀 목록 [{name, uid, ready, role}]."""
    out = []
    for p in items:
        meta, status = p["metadata"], p.get("status") or {}
        if meta.get("deletionTimestamp") or status.get("phase") in ("Succeeded", "Failed"):
            continue
        ready = any(c["type"] == "Ready" and c["status"] == "True" for c in status.get("conditions") or [])
        out.append({"name": meta["name"], "uid": meta["uid"], "ready": ready,
                    "role": (meta.get("labels") or {}).get("cnpg.io/instanceRole")})
    return out


class Engine:
    """한 번에 한 묶음만 실행한다. tick() 을 2초마다 부르는 스레드 하나가 주입 · 원복 · 복구 확인을 모두 맡는다.

    store: insert(record) → id, update(record), finish(record), detect(record) → epoch|None, load_open() → [record]
    """

    def __init__(self, kube, store, clock=time.time):
        if kube.namespace not in NAMESPACES:
            raise RuntimeError(f"장애 주입은 {' · '.join(NAMESPACES)} 에서만 실행합니다 (지금: {kube.namespace})")
        self.kube, self.store, self.clock = kube, store, clock
        self.lock = threading.RLock()
        self.run = None        # 아직 넣지 않은 장애가 있는 묶음
        self.records = []      # 끝나지 않은 기록
        self.errors = []       # 최근 주입 실패 [{at, label, reason}]
        self.loaded = False

    # ------------------------------------------------------------ 요청
    def faults(self):
        return {k: v for k, v in FAULTS.items() if v.get("only") in (None, self.kube.namespace)}

    def start(self, faults, hold, interval, confirm, actor, line=None, ratio=None, rate=SURGE_RATE):
        if confirm != self.kube.namespace:
            raise Refused(f"확인란에 {self.kube.namespace} 를 입력하세요.")
        if not faults or len(set(faults)) != len(faults) or any(f not in self.faults() for f in faults):
            raise Refused("장애 선택이 올바르지 않습니다.")
        if "kubelet" in faults and len(faults) > 1:
            raise Refused("워커 4번 kubelet 중지는 다른 장애와 함께 넣을 수 없습니다.")
        if "defect" in faults and (not re.fullmatch(r"line-[0-9]{1,3}", line or "") or ratio not in DEFECT_RATIOS):
            raise Refused("불량을 늘릴 라인과 비율을 고르세요.")
        if "surge" in faults and not (isinstance(rate, int) and 2 <= rate <= SURGE_MAX):
            raise Refused(f"전송 속도는 2 ~ {SURGE_MAX}배 사이에서 고르세요.")
        if hold not in HOLD_SECONDS or interval not in INTERVAL_SECONDS:
            raise Refused("시간 설정이 올바르지 않습니다.")
        with self.lock:
            if not self.loaded:
                raise Refused("이전 기록을 확인하는 중입니다. 잠시 뒤 다시 시도하세요.")
            if self.run or any(r["phase"] == "injected" for r in self.records):
                raise Refused("앞선 장애가 아직 끝나지 않았습니다.")
            ordered = sorted(faults, key=lambda f: FAULTS[f]["order"])
            for fault in ordered:
                try:
                    self._target(fault, line)
                except Refused as exc:
                    raise Refused(f"{FAULTS[fault]['label']}: {exc}") from None
            self.run = {"id": uuid.uuid4().hex[:8], "left": ordered, "next_at": self.clock(),
                        "hold": hold, "interval": interval, "actor": actor, "line": line, "ratio": ratio, "rate": rate}

    def restore(self):
        """아직 넣지 않은 장애를 취소하고, 올린 전송 속도 · 불량 비율을 지금 되돌린다."""
        with self.lock:
            cancelled = len(self.run["left"]) if self.run else 0
            self.run = None
            for r in self.records:
                if r["fault"] in ("surge", "defect") and not r["restored_at"]:
                    r["restore_at"] = self.clock()
            return cancelled

    def snapshot(self):
        # 실행 중인 작업을 기다리지 않도록 잠금 없이 참조만 복사한다
        run = self.run
        return {"waiting": [FAULTS[f]["label"] for f in run["left"]] if run else [],
                "next_at": run["next_at"] if run else None,
                "busy": bool(run) or any(r["phase"] == "injected" for r in list(self.records)),
                "ready": self.loaded, "errors": self.errors[-5:]}

    # ------------------------------------------------------------ 주입
    def _node_pods(self):
        """워커 4번에 있는 우리 파드. 노드가 끊기면 쿠버네티스가 모두 Ready 아님으로 바꾼다 (노드를 직접 읽을 권한이 필요 없다)."""
        return live_pods([p for p in self.kube.pods("") if (p.get("spec") or {}).get("nodeName") == NODE])

    def _target(self, fault, line=None):
        """사전 점검을 통과한 대상. 파드 장애는 (파드, 지금 있는 uid 목록), kubelet 은 (실행기 세션, [])."""
        spec = FAULTS[fault]
        if fault in ("surge", "defect"):
            count = self.kube.line_count()
            if not count or (fault == "defect" and int(line[5:]) >= count):
                raise Refused(f"{line if fault == 'defect' else '라인'} 파드가 없습니다 (지금 {count}대).")
            return None, []
        if fault == "kubelet":
            session = self.kube.node_session()
            data = session.get("data") or {}
            if data.get("stop") != "worker-04":
                raise Refused("zd-control 의 실행기를 새 버전으로 설치해야 합니다.")
            if data.get("state") != "armed" or int(data.get("until") or 0) <= self.clock():
                raise Refused("zd-control 의 실행기가 대기 상태가 아닙니다. 잠시 뒤 다시 시도하세요.")
            pods = self._node_pods()
            if not pods or not all(p["ready"] for p in pods):
                raise Refused("워커 4번의 파드가 모두 정상일 때만 실행합니다.")
            return session, []
        pods = live_pods(self.kube.pods(spec["selector"]))
        if spec.get("primary"):
            pods = [p for p in pods if p["role"] in ("primary", "replica")]   # 초기화 · 복제 작업 파드 제외
        ready = [p for p in pods if p["ready"]]
        if len(ready) < spec["min_ready"]:
            raise Refused(f"정상 파드가 {len(ready)}대입니다 (필요 {spec['min_ready']}대).")
        choices = [p for p in ready if p["role"] == "primary"] if spec.get("primary") else ready
        if not choices or (spec.get("primary") and len(choices) != 1):
            raise Refused("primary 파드를 하나로 확인하지 못했습니다.")
        return random.choice(choices), [p["uid"] for p in pods]

    def _inject(self, fault):
        spec, run, now = FAULTS[fault], self.run, self.clock()
        pod, before = self._target(fault, run["line"])
        record = {"run": run["id"], "fault": fault, "phase": "injected", "actor": run["actor"],
                  "target": {"surge": "모든 라인", "defect": run["line"], "kubelet": NODE}.get(fault) or pod["name"],
                  "uid": pod.get("uid") if pod else None, "before": before, "injected_at": now, "detected_at": None, "recovered_at": None,
                  "restore_at": {"surge": now + SURGE_SECONDS, "defect": now + run["hold"]}.get(fault), "restored_at": None,
                  "rate": run["rate"] if fault == "surge" else None, "defect_ratio": run["ratio"] if fault == "defect" else None,
                  "down_at": None, "note": None, "dirty": False}
        record["id"] = self.store.insert(record)   # 기록하지 못하면 주입하지 않는다
        self.records.append(record)
        try:
            if fault == "kubelet":
                self.kube.stop_kubelet(pod, run["actor"], int(now))
            elif fault not in ("surge", "defect"):   # 이 둘은 위의 기록이 곧 주입이다
                self.kube.delete_pod(pod["name"], pod["uid"])
        except Exception as exc:
            if 400 <= getattr(exc, "code", 0) < 500:
                self._fail(record)   # API 서버가 거절함: 주입되지 않은 것이 확실
                raise
            # 응답을 못 받았거나 5xx: 들어갔을 수도 있다. 기록을 열어 두고 원복 · 복구 확인을 그대로 진행한다
            record.update(note=f"주입 응답 확인 못 함 ({type(exc).__name__})", dirty=True)
        log.warning("장애 주입: %s (%s)", spec["label"], record["target"])

    def _fail(self, record, note="주입되지 않음"):
        record.update(phase="failed", recovered_at=self.clock(), note=note, dirty=True)

    # ------------------------------------------------------------ 원복 · 복구 확인
    def _watch(self, r):
        now = self.clock()
        if r["fault"] in ("surge", "defect"):
            done = now >= r["restore_at"]
            if done:
                r["restored_at"] = now
        elif r["fault"] == "kubelet":
            pods = self._node_pods()
            if not r.get("down_at"):
                if pods and not any(p["ready"] for p in pods):
                    r.update(down_at=now, dirty=True)
                    return
                data = self.kube.node_session().get("data") or {}
                if data.get("action") == "stop" and data.get("state") == "failed" and data.get("at") == str(int(r["injected_at"])):
                    self._fail(r, data.get("message") or "실행기 실패")
                elif now - r["injected_at"] > NODE_DOWN_SECONDS:
                    self._fail(r, "노드가 끊긴 것을 확인하지 못함: 운영 자동화에서 상태 확인")
                return
            done = bool(pods) and all(p["ready"] for p in pods)
        else:
            spec = FAULTS[r["fault"]]
            pods = live_pods(self.kube.pods(spec["selector"]))
            if spec.get("primary"):
                pods = [p for p in pods if p["role"] in ("primary", "replica")]
            if any(p["uid"] == r["uid"] for p in pods):   # 아직 지워지지 않음 (요청이 들어가지 않았을 때)
                if now - r["injected_at"] > 60:
                    self._fail(r)
                return
            ready = [p for p in pods if p["ready"]]
            done = (any(p["uid"] not in r["before"] for p in ready) and len(ready) == len(pods) and len(ready) >= spec["min_ready"]
                    and (not spec.get("primary") or any(p["role"] == "primary" for p in ready)))
        if done:
            r.update(phase="recovered", recovered_at=now, dirty=True)

    def tick(self):
        with self.lock:
            if not self.loaded:
                self.records = self.store.load_open()
                self.loaded = True
            now = self.clock()
            for r in self.records:
                if r["phase"] == "injected":
                    try:
                        self._watch(r)
                    except Exception as exc:   # 일시 실패: 다음 tick 에 다시 (원복을 포기하지 않는다)
                        log.warning("상태 확인 실패 (계속 재시도): %s", reason_of(exc))
            if self.run and now >= self.run["next_at"]:
                fault = self.run["left"].pop(0)
                try:
                    self._inject(fault)
                except Exception as exc:
                    self.errors.append({"at": now, "label": FAULTS[fault]["label"], "reason": reason_of(exc)})
                    self.errors = self.errors[-5:]
                    log.warning("주입 안 함: %s (%s)", FAULTS[fault]["label"], reason_of(exc))
                if self.run["left"]:
                    self.run["next_at"] = self.clock() + self.run["interval"]
                else:
                    self.run = None
            self._save()

    def _save(self):
        """DB 반영. DB 전환 중에는 메모리에 두었다가 연결되면 실제 시각으로 남긴다."""
        try:
            for r in list(self.records):
                if r["phase"] != "failed" and r["detected_at"] is None:
                    at = self.store.detect(r)
                    if at:
                        r.update(detected_at=at, dirty=True)
                if r["dirty"]:
                    self.store.update(r)
                    r["dirty"] = False
                if r["phase"] == "failed" or (r["phase"] == "recovered" and self.clock() - r["recovered_at"] >= SETTLE_SECONDS):
                    self.store.finish(r)
                    self.records.remove(r)
        except Exception as exc:
            log.warning("기록 저장 실패 (계속 재시도): %s", type(exc).__name__)

    def loop(self):
        while True:
            try:
                self.tick()
            except Exception as exc:
                log.warning("실행 루프 오류 (계속 재시도): %s", type(exc).__name__)
            time.sleep(2)


def iso(epoch):
    return datetime.fromtimestamp(epoch).astimezone().isoformat() if epoch else None
