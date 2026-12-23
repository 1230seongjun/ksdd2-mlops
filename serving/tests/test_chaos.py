"""장애 주입 로직 검사 (가짜 쿠버네티스 · 가짜 기록 저장소). 실제 클러스터에는 아무 요청도 보내지 않는다."""
import copy
import sys
import urllib.error
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "api"))
import chaos_engine as chaos  # noqa: E402

APPS = {"app=model-server": 2, "app=inspection-consumer": 5, "app=rabbitmq": 3, "cnpg.io/cluster=zd-pg": 2, "app=prometheus": 2}


class Kube:
    namespace = "stage"

    def __init__(self):
        self.serial, self.lines, self.deleted, self.stopped, self.fail = 0, 5, [], [], None
        self.session = {"metadata": {"resourceVersion": "1"}, "data": {"stop": "worker-04", "state": "armed", "until": "9999"}}
        self.items = {s: [self.pod(s, i, "primary" if i == 0 else "replica") for i in range(n)] for s, n in APPS.items()}

    def pod(self, selector, index, role="replica", ready=True):
        self.serial += 1
        labels = {"cnpg.io/instanceRole": role} if "zd-pg" in selector else {}
        return {"metadata": {"name": f"{selector.split('=')[1]}-{index}", "uid": f"uid-{self.serial}", "labels": labels},
                "spec": {"nodeName": chaos.NODE if "model-server" in selector else "other"},
                "status": {"phase": "Running", "conditions": [{"type": "Ready", "status": str(ready)}]}}

    def pods(self, selector):
        return copy.deepcopy(self.items[selector] if selector else [p for pods in self.items.values() for p in pods])

    def delete_pod(self, name, uid):
        if self.fail:
            raise self.fail
        self.deleted.append(name)
        for selector, pods in self.items.items():
            self.items[selector] = [p for p in pods if p["metadata"]["uid"] != uid]

    def line_count(self):
        return self.lines

    def node_session(self):
        return copy.deepcopy(self.session)

    def stop_kubelet(self, session, actor, at):
        if self.fail:
            raise self.fail
        self.stopped.append(at)


class Store:
    def __init__(self):
        self.rows, self.finished, self.down, self.seen = {}, [], False, None

    def check(self):
        if self.down:
            raise ConnectionError

    def insert(self, r):
        self.check()
        self.rows[len(self.rows) + 1] = copy.deepcopy(r)
        return len(self.rows)

    def update(self, r):
        self.check()
        self.rows[r["id"]] = copy.deepcopy(r)

    def finish(self, r):
        self.check()
        self.finished.append(r["fault"])

    def detect(self, r):
        self.check()
        return self.seen

    def load_open(self):
        self.check()
        return [{**copy.deepcopy(r), "id": i, "dirty": False} for i, r in self.rows.items() if r["fault"] not in self.finished]


@pytest.fixture
def env():
    class Env:
        now, kube, store = 1000.0, Kube(), Store()

        def make(self):
            self.engine = chaos.Engine(self.kube, self.store, lambda: self.now)
            self.engine.tick()

        def tick(self, seconds=0):
            self.now += seconds
            self.engine.tick()

        def start(self, *faults, confirm="stage", line=None, ratio=None, **rate):
            self.engine.start(list(faults), 300, 30, confirm, 1, line, ratio, **rate)
            self.tick()

    e = Env()
    e.make()
    return e


def test_only_listed_namespaces():
    kube = Kube()
    kube.namespace = "default"
    with pytest.raises(RuntimeError):
        chaos.Engine(kube, Store())


@pytest.mark.skipif("prod" not in chaos.NAMESPACES, reason="발표 뒤 prod 를 뺀 상태")
def test_prod_needs_its_own_name(env):
    env.kube.namespace = "prod"
    with pytest.raises(chaos.Refused):
        env.start("model", confirm="stage")
    assert not env.kube.deleted
    env.start("model", confirm="prod")
    assert len(env.kube.deleted) == 1


@pytest.mark.parametrize("faults,confirm", [(["model"], ""), (["model"], "prod"), ([], "stage"), (["node"], "stage"), (["model", "model"], "stage")])
def test_bad_request_changes_nothing(env, faults, confirm):
    with pytest.raises(chaos.Refused):
        env.engine.start(faults, 300, 30, confirm, 1)
    env.tick()
    assert not env.kube.deleted and not env.store.rows


@pytest.mark.parametrize("fault", [f for f in chaos.FAULTS if "selector" in chaos.FAULTS[f]])
def test_refuses_without_spare_pod(env, fault):
    spec = chaos.FAULTS[fault]
    pods = env.kube.items[spec["selector"]]
    for p in pods[spec["min_ready"] - 1:]:
        p["status"]["conditions"][0]["status"] = "False"
    with pytest.raises(chaos.Refused):
        env.start(fault)
    assert not env.kube.deleted


def test_db_deletes_primary_only(env):
    env.start("db")
    assert env.kube.deleted == ["zd-pg-0"]


def test_pod_recovery_needs_ready_replacement(env):
    env.start("rabbitmq")
    record, selector = env.engine.records[0], "app=rabbitmq"
    env.tick(5)
    assert record["phase"] == "injected"
    env.kube.items[selector].append(env.kube.pod(selector, 9, ready=False))
    env.tick(5)
    assert record["phase"] == "injected"
    env.kube.items[selector][-1]["status"]["conditions"][0]["status"] = "True"
    env.tick(5)
    assert (record["phase"], record["recovered_at"]) == ("recovered", 1015.0)
    assert not env.store.finished          # 기존 감시가 변화를 남길 시간
    env.store.seen = 1012.0
    env.tick(chaos.SETTLE_SECONDS)
    assert env.store.finished == ["rabbitmq"] and env.store.rows[1]["detected_at"] == 1012.0


@pytest.mark.parametrize("fault,seconds", [("surge", chaos.SURGE_SECONDS), ("defect", 300)])
def test_line_boost_ends_on_time(env, fault, seconds):
    env.start(fault, line="line-2", ratio=0.8)
    record = env.store.rows[1]              # 라인은 이 기록을 읽어 적용한다
    assert record["restore_at"] == 1000.0 + seconds
    assert (record["rate"], record["defect_ratio"], record["target"]) == ((chaos.SURGE_RATE, None, "모든 라인") if fault == "surge" else (None, 0.8, "line-2"))
    env.tick(seconds - 1)
    assert env.engine.records[0]["phase"] == "injected"
    env.tick(1)
    assert env.store.rows[1]["phase"] == "recovered" and env.store.rows[1]["restored_at"] == 1000.0 + seconds
    assert not env.kube.deleted


def test_line_boost_ends_after_restart_and_with_db_down(env):
    env.start("surge")
    env.make()                              # 서비스 재시작: DB 기록에서 이어 간다
    env.store.down = True
    env.tick(chaos.SURGE_SECONDS)
    env.store.down = False
    env.tick(2)
    env.tick(chaos.SETTLE_SECONDS)
    assert env.store.finished == ["surge"]


@pytest.mark.parametrize("line,ratio", [(None, 0.8), ("line-9", 0.8), ("line-1/../x", 0.8), ("line-1", 1.0), ("line-1", None)])
def test_defect_needs_a_running_line_and_listed_ratio(env, line, ratio):
    with pytest.raises(chaos.Refused):
        env.start("defect", line=line, ratio=ratio)
    assert not env.store.rows


@pytest.mark.parametrize("rate", [2, chaos.SURGE_MAX])
def test_surge_uses_the_chosen_rate(env, rate):
    env.start("surge", rate=rate)
    assert env.store.rows[1]["rate"] == rate


@pytest.mark.parametrize("rate", [0, 1, chaos.SURGE_MAX + 1, 2.5, None])
def test_surge_refuses_a_rate_out_of_range(env, rate):
    with pytest.raises(chaos.Refused):
        env.start("surge", rate=rate)
    assert not env.store.rows


def test_surge_requires_a_line(env):
    env.kube.lines = 0
    with pytest.raises(chaos.Refused):
        env.start("surge")


def node_ready(env, ready):
    for p in env.kube.items["app=model-server"]:
        p["status"]["conditions"][0]["status"] = str(ready)


def test_kubelet_waits_for_node_down_then_ready(env):
    env.start("kubelet")
    assert env.kube.stopped == [1000] and not env.kube.deleted
    env.tick(10)
    assert env.engine.records[0]["phase"] == "injected"     # 아직 끊기지 않았는데 복구로 보지 않는다
    node_ready(env, False)
    env.tick(30)
    env.tick(60)
    assert env.engine.records[0]["phase"] == "injected"
    node_ready(env, True)
    env.tick(10)
    assert (env.engine.records[0]["phase"], env.engine.records[0]["recovered_at"]) == ("recovered", 1110.0)


@pytest.mark.parametrize("change", [{"state": "running"}, {"until": "900"}, {"stop": ""}, None])
def test_kubelet_refused_when_not_safe(env, change):
    if change is None:
        node_ready(env, False)              # 이미 끊긴 노드
    else:
        env.kube.session["data"].update(change)
    with pytest.raises(chaos.Refused):
        env.start("kubelet")
    assert not env.kube.stopped


def test_kubelet_alone_and_stage_only(env):
    with pytest.raises(chaos.Refused):
        env.start("kubelet", "model")
    env.kube.namespace = "prod"
    with pytest.raises(chaos.Refused):
        env.start("kubelet", confirm="prod")
    assert "kubelet" not in env.engine.faults() and not env.kube.stopped


def test_kubelet_failure_is_not_shown_as_recovered(env):
    env.start("kubelet")
    env.kube.session["data"].update(action="stop", state="failed", at="1000", message="kubelet 중지 실패")
    env.tick(5)
    assert (env.store.rows[1]["phase"], env.store.rows[1]["note"]) == ("failed", "kubelet 중지 실패")
    env.kube.session["data"].update(state="armed")
    env.start("kubelet")
    env.tick(chaos.NODE_DOWN_SECONDS + 1)
    assert env.store.rows[2]["phase"] == "failed"


def test_bundle_order_interval_and_restore(env):
    env.start("consumer", "surge", "model")
    assert env.engine.records[0]["fault"] == "surge" and not env.kube.deleted
    with pytest.raises(chaos.Refused):      # 실행 중 중복 요청
        env.engine.start(["prometheus"], 300, 30, "stage", 1)
    env.tick(29)
    assert not env.kube.deleted
    env.tick(1)
    assert len(env.kube.deleted) == 1 and env.kube.deleted[0].startswith("model-server")
    assert env.engine.restore() == 1        # 남은 Consumer 는 취소
    env.tick(2)
    assert env.store.rows[1]["phase"] == "recovered" and len(env.kube.deleted) == 1


def test_not_injected_when_record_fails(env):
    env.store.down = True
    env.start("model")
    assert not env.kube.deleted and env.engine.snapshot()["errors"]


def test_rejected_request_is_recorded_as_not_injected(env):
    env.kube.fail = urllib.error.HTTPError("", 403, "", {}, None)
    env.start("model")
    assert env.store.rows[1]["phase"] == "failed" and not env.engine.records


def test_lost_response_keeps_watching(env):
    env.kube.fail = TimeoutError()
    env.start("kubelet")
    env.kube.fail = None
    assert env.engine.records[0]["phase"] == "injected" and "확인 못 함" in env.engine.records[0]["note"]
