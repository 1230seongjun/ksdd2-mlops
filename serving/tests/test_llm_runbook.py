"""runbook 고치기 규칙 (serving/api/llm/runbook.py): 합치기, 저장 값 확인, 로그 문구로 고르기, 장애 주입마다 맞는 항목이 나오는지."""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "serving/api"), str(ROOT / "serving/tests")]

from llm import diagnose as d  # noqa: E402
from llm import runbook as r  # noqa: E402
from chaos_engine import FAULTS  # noqa: E402
from observability import build_pipeline  # noqa: E402
from test_llm_diagnose import NOW, cluster, firing, load, pod  # noqa: E402

TODAY = "2026-12-22"
GOOD = {"name": "모델 크기 오류", "match": [], "log": "size mismatch for head.weight", "cause": "모델과 코드가 다름", "steps": ["이전 모델로 되돌린다."], "checked": False}
row = lambda id_, item, at="2026-12-22T01:00:00+00:00": {"id": id_, "item": item, "updated_at": at, "updated_by": "admin"}  # noqa: E731
hide = lambda text: text  # noqa: E731


def fails(values, before=None):
    try:
        r.clean({**GOOD, **values}, before, TODAY)
    except ValueError as e:
        return str(e)
    return None


def test_every_default_signal_can_be_picked():
    assert {m for item in r.DEFAULTS for m in item["match"]} <= set(r.SIGNALS)


def test_defaults_survive_without_the_table():
    items = r.merge([])
    assert [i["id"] for i in items] == [i["id"] for i in r.DEFAULTS]
    assert r.pick(items, {"OOMKilled"})[0]["name"] == "메모리 부족 오류"


def test_edit_replaces_and_new_items_come_first():
    items = r.merge([row("oom", {**GOOD, "name": "고친 이름", "match": ["OOMKilled"], "log": ""}), row("custom-1", GOOD), row("custom-2", GOOD, "2026-12-22T02:00:00+00:00")])
    assert [i["id"] for i in items[:3]] == ["custom-2", "custom-1", "oom"] and items[2]["name"] == "고친 이름"
    assert not items[2]["custom"] and items[0]["custom"] and len(items) == len(r.DEFAULTS) + 2


def test_log_phrase_turns_a_restart_into_a_known_error():
    logs = d.log_text([{"line": "RuntimeError: Size  mismatch for head.weight: copying"}], hide)
    items = r.merge([row("custom-1", GOOD)])
    assert r.pick(items, {"CrashLoopBackOff"}, logs) == (items[0], True)
    assert r.pick(items, {"CrashLoopBackOff"}, "other")[1] is False   # 문구가 없으면 그대로 신규 오류


def test_hint_is_found_again():
    errors = [{"line": "2026-12-22 05:00:01 ERROR model load failed"}, {"line": "RuntimeError: connect to 10.0.0.7 failed after 30000 ms"}]
    mask = lambda t: t.replace("10.0.0.7", "[가림]")  # noqa: E731
    hint = d.log_hint(errors, mask)
    assert hint == "RuntimeError: connect to" and r.squash(hint) in d.log_text(errors, mask)
    assert d.log_hint(errors[:1], mask) == "model load failed" and d.log_hint([], mask) == ""


def test_unknown_error_without_logs_can_still_be_added():
    assert d.draft({"app:mlflow", "ContainerCreating"}, [], hide) == {"log": "", "match": ["app:mlflow"]}
    assert d.draft({"CrashLoopBackOff"}, [{"line": "RuntimeError: bad config"}], hide) == {"log": "RuntimeError: bad config", "match": []}
    assert fails({"match": ["app:mlflow"], "log": ""}) is None


def test_bad_values_are_refused():
    assert fails({}) is None
    for bad in ({"name": " "}, {"steps": ["", " "]}, {"log": ""}, {"log": "error"}, {"log": "connect to [가림]"}, {"match": ["Nope"]}, {"match": ["app:a b"]}, {"match": ["CrashLoopBackOff"]}):
        assert fails(bad), bad
    symptom = next(i for i in r.merge([]) if i["symptom_only"])
    assert fails({"match": symptom["match"], "log": ""}, symptom) is None and fails({"match": symptom["match"]}, symptom)


def test_checked_date_is_written_by_the_server():
    before = {**r.merge([])[0], "steps": GOOD["steps"], "checked": "2026-12-01"}
    assert r.clean({**GOOD, "checked": True}, before, TODAY)["checked"] == "2026-12-01"
    assert r.clean({**GOOD, "checked": True, "steps": ["다른 조치"]}, before, TODAY)["checked"] == TODAY
    assert r.clean(GOOD, before, TODAY)["checked"] is None


def test_table_is_created_everywhere():
    for path in ("deploy/base/kustomization.yaml", "deploy/features/llm/kustomization.yaml"):
        assert "032_runbook.sql" in (ROOT / path).read_text(encoding="utf-8"), path
    assert "CREATE TABLE runbook_items" in (ROOT / "infra/mlops/db/schema.sql").read_text(encoding="utf-8")


# ---------------------------------------------------------------- 장애 주입 (chaos_engine.FAULTS). 단계 상태는 실제 build_pipeline 으로 만든다
LOADS = {"model-server": 2, "inspection-consumer": 3, "inspection-publisher": 2, "rabbitmq": 3, "api": 2, "prometheus": 2}
JOBS = {"defectcatch-api": "api", "inspection-publisher": "inspection-publisher", "rabbitmq": "rabbitmq", "inspection-consumer": "inspection-consumer", "model-server": "model-server"}
CALM = {k: 1 for k in ("intake_per_min", "outbox_unpublished", "published_per_min", "rabbitmq_ready", "throughput_per_min", "infer_per_min", "model_ready", "db_snapshot_up", "window_completed")}


def diagnose(lost=None, values=None, alerts=(), waiting=False, age=150, **broken):
    """lost: 한 대가 지워지고 새 파드가 준비 중인 워크로드."""
    names = [f"{w}-7d9f-aaaa{i}" for w, n in {**LOADS, "zd-pg": 2}.items() for i in range(n)]
    pods = [pod(x, x.split("-7d9f")[0], **({"health": "not_ready", "age": age, **broken} if x == f"{lost}-7d9f-aaaa0" else {})) for x in names]
    prom = {"source": {"status": "ok"}, "values": {**CALM, **(values or {})}, "alerts": [firing(a, **labels) for a, labels in alerts],
            "targets": [{"job": j, "instance": x, "health": "up", "last_error": ""} for j, w in JOBS.items() for x in names if x.startswith(w + "-7d9f")],
            "vectors": {"consumer_states": [{"key": "waiting_model", "value": 1}] if waiting else []}}
    inventory = cluster(pods, [load(w, n - (w == lost), n) for w, n in LOADS.items()])
    grouped = d.group(d.find(inventory, prom, build_pipeline(prom), .5, .8, NOW.timestamp()), inventory)
    if grouped is None:
        return None
    item, known = r.pick(r.DEFAULTS, grouped[0]["signals"])
    return item["id"] if known else "신규"


CASES = {
    "model": ("model-server", [{"lost": "model-server"}, {"values": {"infer_call_fail_per_min": 3}}, {"waiting": True}, {"alerts": [("ScrapeTargetDown", {"job": "model-server"})]}]),
    "consumer": ("consumer", [{"lost": "inspection-consumer"}, {"lost": "inspection-consumer", "values": {"rabbitmq_ready": 150}, "alerts": [("QueueBacklog", {})]}, {"alerts": [("ConsumerAbsent", {})]}]),
    "surge": ("backlog", [{"values": {"rabbitmq_ready": 150}}, {"values": {"oldest_wait_seconds": 90}}, {"alerts": [("PipelineLatencyHigh", {})]}, {"alerts": [("HPAMaxedOut", {"hpa": "inspection-consumer"})]}]),
    "rabbitmq": ("rabbitmq", [{"lost": "rabbitmq"}, {"alerts": [("RabbitMQQuorumAtRisk", {})]}, {"alerts": [("ScrapeTargetDown", {"job": "rabbitmq"})]}]),
    "db": ("db", [{"lost": "zd-pg"}, {"values": {"db_snapshot_up": 0}}, {"lost": "zd-pg", "values": {"outbox_oldest_seconds": 50}, "alerts": [("DBReplicaMissing", {})]}, {"alerts": [("DBInstanceDown", {})]}]),
    "prometheus": ("prometheus", [{"lost": "prometheus"}, {"alerts": [("ScrapeTargetDown", {"job": "prometheus"})]}]),
}


def test_every_injected_fault_has_a_runbook_item():
    # defect(불량 증가)는 시스템 장애가 아니라 라인 품질, kubelet 은 노드 항목(아래 검사)이다
    assert set(CASES) | {"defect", "kubelet"} == set(FAULTS), "장애 주입 종류가 바뀌면 runbook 도 맞춘다"
    found = d.group(d.find(cluster(down=("node-a",)), {}, {}, .5, .8, NOW.timestamp()), cluster(down=("node-a",)))
    assert r.pick(r.DEFAULTS, found[0]["signals"])[0]["id"] == "node"
    for fault, (want, scenes) in CASES.items():
        for scene in scenes:
            assert diagnose(**scene) == want, (fault, scene, diagnose(**scene))


def test_real_crash_is_still_a_new_error():
    assert diagnose("model-server", health="crashloop", reason="CrashLoopBackOff", ended=("Error", 1), restarts=4) == "신규"
    assert diagnose(values={"consumer_errors_per_min": 2}) == "신규"      # 처리 오류는 원인을 알 수 없다
    assert diagnose("model-server", age=40) is None                       # 뜨는 중 2분은 문제로 보지 않는다
