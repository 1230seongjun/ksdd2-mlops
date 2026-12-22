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
        self.serial, self.line, self.running, self.deleted, self.scaled, self.fail = 0, 1, 1, [], [], None
        self.items = {s: [self.pod(s, i, "primary" if i == 0 else "replica") for i in range(n)] for s, n in APPS.items()}

    def pod(self, selector, index, role="replica", ready=True):
        self.serial += 1
        labels = {"cnpg.io/instanceRole": role} if "zd-pg" in selector else {}
        return {"metadata": {"name": f"{selector.split('=')[1]}-{index}", "uid": f"uid-{self.serial}", "labels": labels},
                "status": {"phase": "Running", "conditions": [{"type": "Ready", "status": str(ready)}]}}

    def pods(self, selector):
        return copy.deepcopy(self.items[selector])

    def delete_pod(self, name, uid):
        if self.fail:
            raise self.fail
        self.deleted.append(name)
        for selector, pods in self.items.items():
            self.items[selector] = [p for p in pods if p["metadata"]["uid"] != uid]

    def line_scale(self):
        return self.line, self.running

    def set_line(self, replicas):
        self.line = self.running = replicas
        self.scaled.append(replicas)
        if self.fail:
            raise self.fail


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

        def start(self, *faults, confirm="stage"):
            self.engine.start(list(faults), 300, 30, confirm, 1)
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


@pytest.mark.parametrize("fault", [f for f in chaos.FAULTS if f != "surge"])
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


def test_surge_restores_after_hold(env):
    env.start("surge")
    assert env.kube.scaled == [3]
    env.tick(299)
    assert env.kube.scaled == [3]
    env.tick(1)
    assert env.kube.scaled == [3, 1]


def test_surge_restores_after_restart_and_with_db_down(env):
    env.start("surge")
    env.make()                              # 서비스 재시작: DB 기록에서 이어 간다
    env.store.down = True
    env.tick(300)
    assert env.kube.scaled == [3, 1]
    env.store.down = False
    env.tick(2)
    env.tick(chaos.SETTLE_SECONDS)
    assert env.store.finished == ["surge"] and env.store.rows[1]["recovered_at"] == 1302.0


def test_surge_keeps_manual_change(env):
    env.start("surge")
    env.kube.line = env.kube.running = 5
    env.tick(300)
    assert env.kube.scaled == [3] and "5대" in env.engine.records[0]["note"]


def test_surge_requires_one_line(env):
    env.kube.line = env.kube.running = 0
    with pytest.raises(chaos.Refused):
        env.start("surge")


def test_bundle_order_interval_and_restore(env):
    env.start("consumer", "surge", "model")
    assert env.kube.scaled == [3] and not env.kube.deleted
    with pytest.raises(chaos.Refused):      # 실행 중 중복 요청
        env.engine.start(["prometheus"], 300, 30, "stage", 1)
    env.tick(29)
    assert not env.kube.deleted
    env.tick(1)
    assert len(env.kube.deleted) == 1 and env.kube.deleted[0].startswith("model-server")
    assert env.engine.restore() == 1        # 남은 Consumer 는 취소
    env.tick(60)
    assert env.kube.scaled == [3, 1] and len(env.kube.deleted) == 1


def test_not_injected_when_record_fails(env):
    env.store.down = True
    env.start("model")
    assert not env.kube.deleted and env.engine.snapshot()["errors"]


def test_rejected_request_is_recorded_as_not_injected(env):
    env.kube.fail = urllib.error.HTTPError("", 403, "", {}, None)
    env.start("model")
    assert env.store.rows[1]["phase"] == "failed" and not env.engine.records


def test_lost_response_still_restores(env):
    env.kube.fail = TimeoutError()
    env.start("surge")
    env.kube.fail = None
    env.tick(300)
    assert env.kube.scaled == [3, 1]
