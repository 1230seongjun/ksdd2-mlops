"""알림 관리 검사. 실제 DB · Alertmanager 없이 규칙 파일과 계산 로직만 본다 (fastapi · psycopg 가 없으면 로직 검사는 건너뛴다)."""
import ast
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
MONITORING = ROOT / "infra/service/monitoring"
RULES = (MONITORING / "alert-rules.yml").read_text(encoding="utf-8") + (MONITORING / "alert-rules-stage.yml").read_text(encoding="utf-8")
SOURCE = (ROOT / "serving/api/alerts.py").read_text(encoding="utf-8")
sys.path.insert(0, str(ROOT / "serving/api"))


def constant(name):
    """alerts.py 를 불러오지 않고 상수만 읽는다."""
    for node in ast.parse(SOURCE).body:
        if isinstance(node, ast.Assign) and getattr(node.targets[0], "id", None) == name:
            return ast.literal_eval(node.value)
    raise AssertionError(name)


# ---------------------------------------------------------------- 설정 파일끼리 맞는지
def test_default_limits_match_rules():
    in_rules = {n: float(v) for n, v in re.findall(r'zerodefect_alert_threshold\{rule="(\w+)"\}\) or vector\(([\d.]+)\)', RULES)}
    assert in_rules == {n: float(s["default"]) for n, s in constant("SYSTEM_LIMITS").items()}


def test_every_rule_has_labels_and_can_be_turned_off():
    blocks = re.split(r"\n      - alert: ", RULES)[1:]
    assert len(blocks) == 30
    for block in blocks:
        name = block.split("\n", 1)[0].strip()
        assert "team: infra" in block and "stage:" in block and "title:" in block, name
        if name != "Watchdog":
            assert f'zerodefect_alert_enabled{{rule="{name}"}}' in block and "action:" in block, name


def test_rule_lists_match_files():
    names = set(re.findall(r"- alert: (\w+)", RULES))
    assert set(constant("SOURCES")) < names
    stage = (MONITORING / "alert-rules-stage.yml").read_text(encoding="utf-8")
    assert constant("STAGE_ONLY") == dict(re.findall(r'- alert: (\w+)[\s\S]*?title: "([^"]+)"', stage))


def test_hold_sources_match_alertmanager():
    config = (MONITORING / "alertmanager.yml").read_text(encoding="utf-8")
    source = re.search(r"source_matchers: \['alertname=~\"([\w|]+)\"'\]\n    target_matchers: \['team=\"factory\"', 'sys_dep=\"true\"'\]", config)
    assert set(source[1].split("|")) == constant("CAUSES")


def test_schema_registered_everywhere():
    for path in ("deploy/base/kustomization.yaml", "deploy/features/async/publisher.yaml"):
        assert "031_alarms.sql" in (ROOT / path).read_text(encoding="utf-8"), path
    assert "CREATE TABLE alarm_rules" in (ROOT / "infra/mlops/db/schema.sql").read_text(encoding="utf-8")


# ---------------------------------------------------------------- 계산 로직
@pytest.fixture
def alerts():
    pytest.importorskip("fastapi")
    pytest.importorskip("psycopg")
    import alerts as module
    return module


class Conn:
    """measure() 가 부르는 순서대로 정해 둔 행을 돌려준다."""
    def __init__(self, *rows):
        self.rows = list(rows)

    def execute(self, *_):
        return self

    def fetchone(self):
        return self.rows.pop(0)


def config(**changes):
    return {"metric": "defect", "line": "all", "op": ">=", "value": 30, "window": 60, "hold": 0, "min_count": 20, "severity": "warning", "action": "확인", **changes}


def test_too_few_inspections_are_not_judged(alerts):
    few, enough = alerts.measure(Conn((19, 19, 1.0)), config()), alerts.measure(Conn((20, 6, 1.0)), config())
    assert few["value"] is None and "19건" in few["reason"] and not alerts.breached(config(), few["value"])
    assert enough["value"] == 30 and alerts.breached(config(), enough["value"])


def test_paused_or_unknown_line_does_not_raise_low_volume(alerts):
    low = config(metric="volume", line="line-2", op="<=", value=0, min_count=0)
    assert alerts.measure(Conn((0, 1)), low)["value"] is None
    assert alerts.measure(Conn((0, 0)), low)["value"] is None
    running = alerts.measure(Conn((1, 1), (0, 0, None)), low)
    assert running["value"] == 0 and alerts.breached(low, running["value"])


def test_shift_boundaries_in_korean_time(alerts):
    at = lambda hour, minute=0: alerts.shift(datetime(2026, 12, 22, hour, minute, tzinfo=alerts.KST).astimezone(timezone.utc))
    assert (at(8)["name"], at(19, 59)["name"], at(20)["name"], at(7, 59)["name"]) == ("주간조", "주간조", "야간조", "야간조")
    assert at(3)["start"].day == 21 and at(3)["end"].hour == 8


NOW = datetime.now(timezone.utc)
iso = lambda **delta: (NOW + timedelta(**delta)).strftime("%Y-%m-%dT%H:%M:%S.123Z")


def silence(team, state="active", start=-1, end=1, **labels):
    return {"id": f"{team}-1", "status": {"state": state}, "startsAt": iso(hours=start), "endsAt": iso(hours=end), "createdBy": "kim", "comment": "점검",
            "matchers": [{"name": k, "value": v, "isRegex": False, "isEqual": True} for k, v in {"team": team, **labels}.items()]}


def manager(status=None, silences=()):
    mine = {"fingerprint": "a", "labels": {"alertname": "LineVolumeLow", "team": "factory", "rule_id": "3"}, "status": {"inhibitedBy": [], **(status or {})}}
    cause = {"fingerprint": "b", "labels": {"alertname": "ConsumerAbsent", "team": "infra"}, "status": {"inhibitedBy": []}}
    return {"up": 1, "total": 1, "alerts": [mine, cause], "silences": list(silences)}


def test_alarm_states(alerts):
    labels, started = {"team": "factory", "rule_id": "3"}, NOW - timedelta(hours=5)
    state = lambda am: alerts.alarm_state("factory", labels, started, am)
    assert state(manager())["state"] == "active"
    held = state(manager({"inhibitedBy": ["b"]}))
    assert held["state"] == "held" and held["because"] == []   # 공장 쪽에는 원인 경보 이름을 보내지 않는다
    assert state(manager(silences=[silence("factory", rule_id="3")]))["state"] == "silenced"
    assert state(manager(silences=[silence("infra", rule_id="3")]))["state"] == "active"   # 다른 팀 무음은 무시
    assert state(manager(silences=[silence("factory", "expired", -2, -1, rule_id="3")]))["unmuted_at"]
    assert state({"up": 0, "total": 1, "alerts": None, "silences": None})["state"] == "unknown"


def test_silence_cannot_pass_four_hours_or_touch_other_team(alerts, monkeypatch):
    sent = []
    monkeypatch.setattr(alerts, "alertmanager", lambda: manager(silences=[silence("infra", start=-3.5, end=0.4, alertname="QueueBacklog")]))
    monkeypatch.setattr(alerts, "_am", lambda *a, **k: sent.append(a))
    with pytest.raises(ValueError, match="4시간"):
        alerts.extend_silence(1, "infra", "infra-1")
    with pytest.raises(LookupError):
        alerts.end_silence(1, "factory", "infra-1")
    with pytest.raises(ValueError):
        alerts.create_silence(1, "infra", "QueueBacklog", 300, "점검")
    assert sent == []


def test_factory_gets_no_system_alert_names(alerts):
    system = [{"name": "ConsumerAbsent", "state": "active", "started_at": "2026-12-22T01:00:00+00:00"}]
    assert alerts._system_status(system) == {"status": "down", "since": "2026-12-22T01:00:00+00:00"}
    assert alerts._system_status([])["status"] == "ok" and alerts._system_status(None)["status"] == "unknown"


def test_silence_history_shows_alarm_name_not_reason(alerts, monkeypatch):
    monkeypatch.setattr(alerts, "_system_titles", lambda: {"QueueBacklog": "검사 대기열 적체"})
    assert alerts._silence_title(Conn(("2라인 불량률",)), silence("factory", rule_id="3")) == "2라인 불량률"
    assert alerts._silence_title(Conn(None), silence("factory", rule_id="3")) == "삭제된 경보"
    assert alerts._silence_title(None, silence("infra", alertname="QueueBacklog")) == "검사 대기열 적체"
    assert alerts._silence_title(None, silence("infra", alertname="Other")) == "Other"


def inventory(**changes):
    pod = lambda name, ready=True, phase="Running", restarts=0, health="running", **labels: {"name": name, "phase": phase, "restarts": restarts, "all_ready": ready, "health": health, "labels": labels}
    db = {"cnpg.io/cluster": "zd-pg"}
    return {"status": "ok", "errors": {"nodes": "HTTP 403"}, "nodes": [], "pvcs": [{"name": "zd-pg-1"}, {"name": "zd-pg-2"}, {"name": "mlflow"}],
            "hpa": [{"name": "api", "current": 3, "min": 2, "max": 3}, {"name": "fixed", "current": 1, "min": 1, "max": 1}],
            "pods": [pod("api-1", restarts=4), pod("job-1", ready=False, phase="Succeeded", health="succeeded"),
                     pod("zd-pg-1", **db, **{"cnpg.io/instanceRole": "primary"}), pod("zd-pg-2", ready=False, health="crashloop", **db, **{"cnpg.io/instanceRole": "replica"})], **changes}


def test_kubernetes_state_is_not_invented(alerts):
    found = alerts.read_k8s(inventory())
    assert "nodes" not in found                                  # 권한이 없으면 정상도 이상도 아니다
    assert found["db"] == {"total": 2, "ready": 1, "replicas": 0}
    assert [p["pod"] for p in found["pods"]] == ["api-1", "zd-pg-1", "zd-pg-2"] and found["pods"][2]["crashloop"]
    assert [h["hpa"] for h in found["hpa"]] == ["api"]           # 늘어날 수 없는 HPA 는 한도 도달로 보지 않는다
    assert alerts.read_k8s({"status": "disconnected"}) == {}
    assert "db" not in alerts.read_k8s(inventory(errors={"pvcs": "HTTP 403"}, pvcs=[]))


def test_infra_metric_reads_prometheus(alerts, monkeypatch):
    prom = {"source": {"status": "ok"}, "values": {"rabbitmq_ready": 600, "predict_per_min": 0}}
    monkeypatch.setattr(alerts.observability, "overview", lambda: {"prometheus": prom})
    queue = config(metric="queue", value=500)
    assert alerts.breached(queue, alerts.measure(None, queue)["value"])
    assert alerts.measure(None, config(metric="predict_error"))["value"] is None
    assert alerts._labels(7, queue) == {"alertname": "CustomQueueHigh", "team": "infra", "severity": "warning", "rule_id": "7", "stage": "queue"}
    prom["source"]["status"] = "unavailable"
    assert alerts.measure(None, queue)["unknown"]


def test_open_incidents_are_not_shown_twice(alerts):
    row = lambda id_, source, rules: {"id": id_, "title": str(id_), "severity": "warning", "source": source, "rules": rules, "facts": ["근거"], "started_at": "2026-12-22T04:45:00+00:00"}
    rows = [row(1, "prometheus", ["QueueBacklog"]), row(2, "kubernetes", ["Unhealthy"]), row(3, "storage", ["StorageUsageHigh"])]
    alarms = [{"name": "QueueBacklog", "state": "silenced"}]
    assert [i["id"] for i in alerts.other_incidents(alarms, rows)] == [2, 3]
    assert len(alerts.other_incidents(None, rows)) == 3   # Prometheus 를 못 읽어도 장애는 보인다


def test_silence_targets_match_rules():
    """여러 대상에서 따로 울리는 규칙(by (라벨))은 대상 하나만 무음할 수 있어야 한다."""
    found = {}
    for block in re.split(r"\n      - alert: ", RULES)[1:]:
        by = re.search(r"max by \((\w+)\)", block)
        if by:
            found[block.split("\n", 1)[0].strip()] = by[1]
    assert {**found, "ScrapeTargetDown": "job"} == constant("TARGETS")


def test_steps_only_read_the_cluster():
    blocks = re.split(r"\n      - alert: ", RULES)[1:]
    assert all("          steps: |\n" in b for b in blocks if not b.startswith("Watchdog"))
    commands = re.findall(r"^            \$ (.+)$", RULES, re.M)
    allowed = r"kubectl (-n NAMESPACE )?(get|describe|logs|top|rollout history|exec rabbitmq-0 -- rabbitmqctl (list_queues|cluster_status))\b"
    assert len(commands) > 50 and [c for c in commands if not re.match(allowed, c)] == []


def test_steps_are_filled_for_the_alarm(alerts, monkeypatch):
    rule = {"annotations": {"steps": "이유 확인\n$ kubectl -n NAMESPACE describe pod {{ $labels.pod }}\n설정 확인\n"}}
    monkeypatch.setattr(alerts, "_k8s", {"ns": "stage"})
    assert alerts._steps(rule, {"pod": "api-1"}) == [{"text": "이유 확인", "command": "kubectl -n stage describe pod api-1"}, {"text": "설정 확인", "command": None}]
    monkeypatch.setattr(alerts, "_k8s", {})   # 로컬: 쓸 수 없는 명령은 보이지 않는다
    assert [s["command"] for s in alerts._steps(rule, {"pod": "api-1"})] == [None, None]
    assert alerts._steps(None, {}) == []


def test_ack_does_not_carry_over_to_next_time(alerts):
    alarm = {"id": "x", "started_at": NOW.isoformat()}
    ack = lambda minutes, who=7: ("x", NOW + timedelta(minutes=minutes), "kim", who)
    assert alerts.with_acks([alarm], [ack(-5)])[0]["ack"] is None           # 풀렸다가 다시 울린 경보
    assert alerts.with_acks([alarm], [ack(5), ack(1, 8)], 7)[0]["ack"] == {"by": "kim", "at": (NOW + timedelta(minutes=5)).isoformat(), "mine": True}
    assert not alerts.with_acks([alarm], [ack(5, 8)], 7)[0]["ack"]["mine"]


def test_silence_one_target_only(alerts, monkeypatch):
    rule = {"name": "ScrapeTargetDown", "severity": "warning", "annotations": {"title": "수집 대상 1대 응답 없음"}, "active": [{"labels": {"job": "loki"}}, {"labels": {"job": "alloy"}}]}
    class Db(Conn):
        __enter__ = lambda self: self
        __exit__ = lambda self, *_: None
    sent = []
    monkeypatch.setattr(alerts.db, "connect_db", lambda: Db(("kim@example.com",), (1,)))
    monkeypatch.setattr(alerts.observability, "alert_rules", lambda: {"rules": [rule]})
    monkeypatch.setattr(alerts, "alertmanager", lambda: manager())
    monkeypatch.setattr(alerts, "_am", lambda *a, **k: sent.append(a[2]))
    alerts.create_silence(1, "infra", "ScrapeTargetDown", 60, "점검", "loki")
    muted = {"status": {"state": "active"}, "startsAt": iso(hours=-1), "endsAt": iso(hours=1), "id": "1", "createdBy": "kim", "comment": "점검", **{"matchers": sent[0]["matchers"]}}
    state = lambda job: alerts.alarm_state("infra", {"team": "infra", "alertname": "ScrapeTargetDown", "job": job}, NOW, manager(silences=[muted]))["state"]
    assert (state("loki"), state("alloy")) == ("silenced", "active")
    monkeypatch.setattr(alerts, "_system_titles", lambda: {"ScrapeTargetDown": "수집 대상 1대 응답 없음"})
    assert alerts._silence_title(None, muted) == "수집 대상 1대 응답 없음 (loki)"
    with pytest.raises(LookupError):
        alerts.create_silence(1, "infra", "ScrapeTargetDown", 60, "점검", "없는 대상")


def test_history_uses_screen_words(alerts):
    plain = lambda title, fact: tuple(alerts._plain(title, fact, {"ScrapeTargetDown": "수집 대상 1대 응답 없음"}).values())
    assert plain("ScrapeTargetDown (loki)", "경보 ScrapeTargetDown: loki 수집 실패 (127.0.0.1:3100) (값 0e+00)") == ("수집 대상 1대 응답 없음 (loki)", "loki 수집 실패 (127.0.0.1:3100)")
    assert plain("Pod/api-1 Unhealthy", "K8s 이벤트 Unhealthy ×2") == ("Pod/api-1 Unhealthy", "K8s 이벤트 Unhealthy ×2")
