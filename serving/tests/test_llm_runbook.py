"""runbook 고치기 규칙 (serving/api/llm_runbook.py): 합치기, 저장 값 확인, 로그 문구로 고르기."""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "serving/api"))

import llm_diagnose as d  # noqa: E402
import llm_runbook as r  # noqa: E402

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
    assert {m for item in r.DEFAULTS for m in item["match"]} == set(r.SIGNALS)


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


def test_bad_values_are_refused():
    assert fails({}) is None
    for bad in ({"name": " "}, {"steps": ["", " "]}, {"log": ""}, {"log": "error"}, {"log": "connect to [가림]"}, {"match": ["Nope"]}, {"match": ["CrashLoopBackOff"]}):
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
