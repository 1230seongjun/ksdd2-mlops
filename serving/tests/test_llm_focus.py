"""LLM 도우미의 질문 → 근거 주제 · 대상 규칙 (serving/api/llm/focus.py). 표준 라이브러리만 쓰는 모듈이라 바로 불러 시험한다."""
import re
import sys
from datetime import datetime, time as clock, timedelta, timezone
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from types import ModuleType

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "api"))

import k8s_inventory  # noqa: E402
from llm import focus as llm_focus  # noqa: E402


def topics(question, **kw):
    return llm_focus.focus(question, **{"admin": True, **kw})["topics"]


def test_line_codes_are_normalized():
    for q in ("line-01 불량률 어때?", "라인 1 상태", "1번 라인 알려줘", "L-1 확인", "L1 상태", "1라인 어때", "라인1번 어때"):
        assert llm_focus.line_of(q) == "line-1", q
    assert llm_focus.line_of("line-12") == "line-12"
    for q in ("메모리 사용량", "라인 5개 다 괜찮아?", "line-01, line-02 비교해줘", "zd-l1 상태"):
        assert llm_focus.line_of(q) is None, q
    assert llm_focus.line_of("line-01 불량률, 1번 라인 맞지?") == "line-1"


def test_line_words_and_counts_are_production_questions():
    for q in ("line 상태 어때?", "line-01, line-02 비교해줘", "라인 5개 다 괜찮아?", "최종 정상개수 보여줘", "line-01 불량률이 왜 높아?", "생산라인 상태 어때?"):
        assert topics(q) == ["lines"], q
    assert topics("line 파드 어때?") == ["resources"]
    assert topics("pipeline 지연 있어?") == topics("파이프라인 지연 있어?") == ["risk"]
    result = llm_focus.focus("line-00, line-01 비교해줘", admin=True)
    assert (result["line"], result["lines"]) == (None, ["line-0", "line-1"])


def cluster(nodes=(), workloads=(), pods=(), pvcs=()):
    return {"nodes": [{"name": n} for n in nodes], "pvcs": [{"name": n} for n in pvcs],
            "workloads": [{"name": n, "aliases": a} for n, a in dict(workloads).items()],
            "pods": [{"name": n, "app": app} for n, app in dict(pods).items()]}


# 이름 규칙에 기대지 않는지 보려고 일부러 제각각인 이름을 쓴다
CLUSTER = cluster(
    nodes=["node-a.example", "node-b.example", "gpu-box"],
    workloads={"chat": ["대화 서버"], "chat-api": ["대화 API"], "store": [], "line": []},
    pods={"chat-7d9f-x2x": "chat", "store-0": "store"}, pvcs=["store", "photo-data"])


def targets(question, inventory=CLUSTER):
    return llm_focus.targets_of(question, inventory)[0]


def test_targets_use_real_names():
    assert targets("node-a 메모리 괜찮아?") == {"node": "node-a.example"}
    assert targets("NODE-B.example 어때?") == {"node": "node-b.example"}
    assert targets("gpu-box는 정상이야?") == {"node": "gpu-box"}
    assert targets("photo-data 용량") == {"pvc": "photo-data"}
    assert targets("메모리 괜찮아?") == {}


def test_shared_prefix_can_be_omitted():
    nodes = cluster(nodes=["zd-worker-03.novalocal", "zd-worker-04.novalocal", "zd-control.novalocal"])
    assert targets("worker-03 메모리", nodes) == {"node": "zd-worker-03.novalocal"}
    assert targets("control 어때?", nodes) == {}


def test_longest_name_and_alias_win():
    assert targets("chat이 느려") == {"workload": "chat"}
    assert targets("chat-api가 느려") == {"workload": "chat-api"}
    assert targets("대화 api 상태") == {"workload": "chat-api"}
    assert targets("대화서버 상태") == {"workload": "chat"}


def test_ambiguous_target_is_not_selected():
    assert targets("chat이랑 store 비교", cluster(workloads={"chat": [], "store": []})) == {}
    assert targets("공용 상태", cluster(workloads={"a1": ["공용"], "b1": ["공용"]})) == {}


def test_pasted_pod_name_finds_its_workload():
    assert targets("chat-7d9f-x2x 왜 재시작해?") == {"pod": "chat-7d9f-x2x", "workload": "chat"}
    assert targets("chat-0000-zzz 어때?") == {}


def test_production_line_is_not_a_workload():
    assert targets("line 1 상태") == {}
    assert targets("line 상태 어때?") == {}
    assert targets("line 파드 상태") == {"workload": "line"}


def test_table_is_rebuilt_only_when_names_change():
    llm_focus._table.cache_clear()
    targets("chat 상태")
    targets("store 상태")
    assert llm_focus._table.cache_info().misses == 1
    targets("chat 상태", cluster(workloads={"chat": []}))
    assert llm_focus._table.cache_info().misses == 2


def test_target_selects_topic():
    result = llm_focus.focus("node-a 메모리 괜찮아?", admin=True, inventory=CLUSTER)
    assert (result["targets"], result["topics"]) == ({"node": "node-a.example"}, ["resources"])
    result = llm_focus.focus("대화 서버 어때?", admin=True, inventory=CLUSTER)
    assert (result["targets"], result["topics"]) == ({"workload": "chat"}, ["resources"])
    assert llm_focus.focus("대화 서버 어때?", admin=False, inventory=CLUSTER)["targets"] == {}


def pod(name, owner, health="running", restarts=0, kind="ReplicaSet", reason=None):
    return {"name": name, "app": None, "owner": {"kind": kind, "name": owner}, "health": health, "restarts": restarts, "reason": reason, "node": "node-a.example"}


def test_workload_facts_count_only_its_live_pods():
    inventory = {"workloads": [{"name": "chat", "ready": 1, "desired": 2}], "pods": [
        pod("chat-7d9f-aaa", "chat-7d9f", restarts=3), pod("chat-7d9f-bbb", "chat-7d9f", "crashloop", 4, reason="OOMKilled"),
        pod("chat-7d9f-old", "chat-7d9f", "failed", 9), pod("chat-api-5c5c-ccc", "chat-api-5c5c", restarts=50)]}
    usage = {"pods": {"chat-7d9f-aaa": {"cpu_cores": 0.5, "memory_bytes": 2**30}}}
    facts, notes = llm_focus.target_facts({"workload": "chat"}, inventory, usage)
    assert facts == [("chat 파드", "1 / 2 준비됨", "warn"), ("chat 재시작", "누적 7회", "ok"), ("chat 사용량", "CPU 0.50코어 · 메모리 1.0GiB", "ok")]
    assert notes == ["chat-7d9f-bbb: 반복 재시작 · 시작 실패 (OOMKilled)", "chat 실행 노드: node-a"]
    facts, _ = llm_focus.target_facts({"workload": "chat"}, {**inventory, "errors": {"pods": "HTTP 403"}, "pods": []}, {})
    assert [f[1] for f in facts] == ["1 / 2 준비됨", None, None]   # 못 읽은 값은 0 이 아니라 수집 불가


def test_room_is_calculated_from_limits():
    inventory = {"workloads": [{"name": "chat", "ready": 2, "desired": 2, "limits": {"cpu": 6, "memory": 4 * 2**30}}],
                 "pods": [pod("chat-7d9f-aaa", "chat-7d9f"), pod("chat-7d9f-bbb", "chat-7d9f")]}
    usage = {"pods": {f"chat-7d9f-{x}": {"cpu_cores": 0.6, "memory_bytes": 2**30} for x in ("aaa", "bbb")}}
    facts = dict(f[:2] for f in llm_focus.target_facts({"workload": "chat"}, inventory, usage)[0])
    assert facts["chat 여유"] == "CPU 10.80코어 남음 (제한 12코어의 10% 사용) · 메모리 6.0GiB 남음 (제한 8.0GiB의 25% 사용)"


def test_server_question_uses_resources_only():
    assert topics("지금 서버 상태를 수치로 알려줘", inventory=CLUSTER) == topics("디스크랑 메모리 어때?") == ["resources"]


def test_node_pod_and_volume_facts():
    inventory = {
        "nodes": [{"name": "node-a.example", "ready": True, "pressure": [], "allocatable_cpu_cores": 4, "allocatable_memory_bytes": 10 * 2**30}],
        "pods": [pod("store-0", "store", "pending", kind="StatefulSet")],
        "pvcs": [{"name": "photo-data", "phase": "Bound", "capacity": "10Gi", "requested": "10Gi"}]}
    usage = {"nodes": {"node-a.example": {"cpu_cores": 1, "memory_bytes": 9 * 2**30}}}
    facts = lambda **t: llm_focus.target_facts(t, inventory, usage)[0]   # noqa: E731
    assert facts(node="node-a.example") == [("node-a 상태", "켜짐", "ok"), ("node-a CPU", "25% 사용 · 3.0코어 남음", "ok"), ("node-a 메모리", "90% 사용 · 1.0GiB 남음", "warn")]
    assert facts(pod="store-0")[0] == ("store-0 상태", "시작 대기", "warn")
    assert facts(pvc="photo-data") == [("photo-data 볼륨", "연결됨 · 크기 10Gi", "ok")]
    assert facts() == []


def hide(text):
    return k8s_inventory.NOTE_HIDDEN.sub("[가림]", text)


def test_event_clues_belong_to_the_target():
    event = lambda obj, seen="2026-12-22T01:50:00Z", type_="Warning": {   # noqa: E731
        "object": obj, "type": type_, "reason": "BackOff", "message": f"{obj} http://10.1.2.3:80/ready failed", "count": 2, "last_seen": seen}
    now = 1797904800.0   # 2026-12-22T02:00:00Z
    inventory = {"events": [event("Pod/chat-7d9f6c5b4d-abcde"), event("Pod/chat-api-7d9f6c5b4d-abcde"), event("Deployment/chat-api"),
                            event("Pod/chat-7d9f6c5b4d-fghij", "2026-12-21T01:00:00Z"), event("Deployment/chat", type_="Normal")]}
    clues = llm_focus.event_clues({"workload": "chat"}, inventory, hide, now)
    assert clues == ["이벤트 10분 전 BackOff ×2: Pod/chat-7d9f6c5b4d-abcde [가림] failed"]
    assert len(llm_focus.event_clues({"workload": "chat-api"}, inventory, hide, now)) == 2


def test_log_clues_merge_repeats_and_hide_private_values():
    lines = ["2026-12-22 01:59:01,123 ERROR db: timeout after 5s", "2026-12-22 01:58:01,123 ERROR db: timeout after 7s",
             "ERROR login kim@example.com password=abc Bearer abc.def " + "x" * 40]
    clues = llm_focus.log_clues({"status": "ok", "entries": [{"line": x} for x in lines]}, hide)
    assert clues[0] == "에러 로그 ×2: ERROR db: timeout after 5s"
    assert not any(secret in clues[1] for secret in ("kim@", "abc", "xxx"))
    assert "없음" in llm_focus.log_clues({"status": "ok", "entries": []}, hide)[0]
    assert "조회 불가" in llm_focus.log_clues({"status": "unavailable"}, hide)[0]


def test_cause_questions():
    assert llm_focus.wants_cause("chat 왜 재시작했어?")
    assert not llm_focus.wants_cause("chat 어때?")


def test_last_exit_reason_is_noted():
    crashed = {**pod("chat-7d9f-aaa", "chat-7d9f", restarts=2), "containers": [{"restarts": 2, "last_terminated_reason": "OOMKilled"}]}
    _, notes = llm_focus.target_facts({"workload": "chat"}, {"workloads": [{"name": "chat", "ready": 1, "desired": 1}], "pods": [crashed]}, {})
    assert notes[0] == "chat-7d9f-aaa 직전 종료 이유: OOMKilled (재시작 2회)"


def test_workload_note_reads_only_our_keys_and_hides_addresses():
    note = k8s_inventory.workload_note("chat", {
        "zerodefect.io/description": "대화 서버.\n10.1.2.3에서 받고 http://inner/x 로 보냄. token=abc " + "가" * 300,
        "zerodefect.io/aliases": "대화 서버, 10.1.2.3, 챗",
        "kubectl.kubernetes.io/last-applied-configuration": "password"})
    assert note["description"].startswith("대화 서버. [가림]에서 받고 [가림] 로 보냄. [가림] 가")
    assert len(note["description"]) == 200
    assert note["aliases"] == ["대화 서버"]
    assert k8s_inventory.workload_note("chat", {}) == {"description": None, "aliases": []}


def test_worker_never_gets_admin_topics():
    result = llm_focus.focus("장애 있어? 메모리는?", admin=False)
    assert result["topics"] == ["lines"]


def test_no_match_keeps_previous_behavior():
    assert llm_focus.focus("오늘 어때?", admin=True)["topics"] == ["risk", "lines", "resources"]
    assert llm_focus.focus("오늘 어때?", admin=False)["topics"] == ["lines"]


def test_topic_button_uses_its_topic():
    assert topics("", topic="resources") == ["resources"]


def test_training_questions():
    assert topics("재학습 어디까지 됐어?") == topics("새 모델 반영해도 돼?") == ["training"]
    trial = lambda q, admin=True: llm_focus.focus(q, admin=admin)["trial"]   # noqa: E731
    assert trial("새 모델 반영해도 돼?") and not trial("재학습 어디까지 됐어?") and not trial("새 모델 반영해도 돼?", admin=False)
    assert topics("재학습 어디까지 됐어?", admin=False) == ["lines"]


def test_target_anchors_point_at_live_pods():
    inventory = {"pods": [pod("chat-7d9f-aaa", "chat-7d9f"), pod("chat-7d9f-old", "chat-7d9f", "failed"), pod("chat-api-5c5c-ccc", "chat-api-5c5c")]}
    anchors = lambda label, **t: llm_focus.target_anchors(label, t, inventory)   # noqa: E731
    assert anchors("chat 파드", workload="chat") == ["instance.chat-7d9f-aaa", "area.node"]
    assert anchors("node-a CPU", node="node-a.example", workload="chat") == ["node.node-a.example", "area.node"]
    assert anchors("photo-data 볼륨", pvc="photo-data") == ["pvc.photo-data", "area.store"]


NOW = datetime(2026, 12, 22, 15, 0, tzinfo=llm_focus.KST)   # 화요일
SCHEDULES = [{"kind": "daily", "enabled": True, "run_time": clock(2, 0), "weekday": None}, {"kind": "weekly", "enabled": False, "run_time": clock(3, 0), "weekday": 5}]


def step(key, status="succeeded", detail=None):
    return {"key": key, "status": status, "detail": detail}


def run(kind="weekly", status="succeeded", register="이상 탐지: v8 후보 등록 · 결함 분류: v5 후보 등록"):
    return {"id": 31, "kind": kind, "trigger": "schedule", "status": status, "message": None, "created_at": NOW, "started_at": NOW, "finished_at": NOW, "steps": [
        step("data", detail={"anomaly": ["기본 2000장", "작업자 확정 86장 추가"]}), step("anomaly"), step("classifier"), step("register", detail=register)]}


def test_next_schedule():
    assert llm_focus.next_schedule(SCHEDULES, NOW) == (datetime(2026, 12, 23, 2, 0, tzinfo=llm_focus.KST), "일별")
    weekly = [{**SCHEDULES[1], "enabled": True}]
    assert llm_focus.next_schedule(weekly, NOW)[0].day == 26   # 다음 토요일
    assert llm_focus.next_schedule([{**weekly[0], "weekday": 1}], NOW)[0].day == 29   # 오늘 시각이 지났으면 다음 주
    assert llm_focus.next_schedule([SCHEDULES[1]], NOW) is None


def test_training_facts_after_a_weekly_run():
    facts, _, title = llm_focus.training_facts([run()], [], None, SCHEDULES, NOW)
    values = {f[0]: f[1] for f in facts}
    assert title == "주별 학습 완료"
    assert values["학습 데이터"] == "작업자 확정 86장 추가"
    assert values["품질 검사"] == "통과"
    assert values["모델 배포"] == "기록 없음"
    values = {f[0]: f[1:3] for f in llm_focus.training_facts([run(register="이상 탐지: 기준 미달 (점수 하락)")], [], None, [], NOW)[0]}
    assert values["품질 검사"] == ("기준 미달", "warn")
    assert values["다음 자동 학습"][0] == "꺼짐"


def test_training_facts_during_a_trial():
    rollout = {"status": "canary", "detector_from": 7, "detector_to": 8, "classifier_from": 4, "classifier_to": 5,
               "started_at": NOW, "decide_at": NOW + timedelta(minutes=9), "finished_at": None, "result": {}, "reason": None}
    rules = {"min_samples": 200, "max_defect_rise": .15, "max_defect_drop": .05}   # 검사 시간은 판단 기준이 아니다
    side = lambda n, rate, ms: {"samples": n, "defect_rate": rate, "latency_ms": ms}   # noqa: E731
    live = ({"rules": rules, "compared_by": "detector", "models": {"detector": {"canary": side(142, .065, 156), "stable": side(400, .05, 148)}},
             "holdout": {"detector": {"champion_version": 7, "normal": 614, "defect": 44, "stable": {"missed": 2, "false_alarms": 9}, "canary": {"missed": 1, "false_alarms": 7}}}}, ["검사 수 부족"])
    facts, notes, title = llm_focus.training_facts([], [rollout], live, [], NOW)
    values = {f[0]: f[1:3] for f in facts}
    assert title == "새 모델 시험 중"
    assert values["운영 모델"][0] == "이상 탐지 v7 · 결함 분류 v4"   # 시험 중에는 운영 모델이 그대로다
    assert values["시험 비교"][0] == "판단까지 약 9분"
    assert values["시험 서버 검사 수"] == ("142건 (운영 서버 400건)", "warn")
    assert values["불량 판정 비율 차이"] == ("+1.5%p (시험 6.5% · 운영 5.0%)", "ok")
    assert values["검증셋에서 놓친 불량"] == ("새 모델 1장 · 운영 모델 2장 (불량 44장 중)", "ok")
    assert [(r["label"], r["test"], r["stable"], r["unit"]) for r in llm_focus.trial_visual([rollout], live, NOW)["rows"]][:1] == [("놓친 불량", 1, 2, "장")]
    assert "아직 기준에 못 미친 점: 검사 수 부족" in notes
    forced = {**rollout, "result": {"verdict": "passed", "forced": True}}   # 강제 시험은 끝나도 '기준 통과' 라고 답하지 않는다
    facts, notes, _ = llm_focus.training_facts([], [forced], live, [], NOW)
    assert "기준 미달" in {f[0]: f[1] for f in facts}["시험 비교"] and "기준 통과." not in str(facts) and any("강제로 시험" in n for n in notes)
    assert llm_focus.trial_visual([forced], live, NOW)["forced"]
    done = {**rollout, "status": "promoted", "finished_at": NOW}
    assert dict(f[:2] for f in llm_focus.training_facts([], [done], None, [], NOW)[0])["운영 모델"] == "이상 탐지 v8 · 결함 분류 v5"


def test_new_model_must_not_miss_more_defects_than_the_current_one(monkeypatch):
    """모델 시험은 정답이 있는 검증셋으로 정한다 (retrain_canary). 라인의 불량 판정 비율은 참고만 한다."""
    # CI 에는 psycopg 가 없다. 규칙만 시험하므로 빈 모듈로 바꿔 부른다 (test_retention.py 와 같은 방식)
    rows = ModuleType("psycopg.rows")
    rows.dict_row = None
    monkeypatch.setitem(sys.modules, "psycopg", ModuleType("psycopg"))
    monkeypatch.setitem(sys.modules, "psycopg.rows", rows)
    spec = spec_from_file_location("retrain_canary_rules", Path(__file__).resolve().parents[1] / "api" / "retrain_canary.py")
    canary = module_from_spec(spec)
    spec.loader.exec_module(canary)
    scores = lambda missed, wrong: canary.read_holdout("detector", {   # noqa: E731
        "holdout_normal": 614, "holdout_defect": 44, "holdout_false_negatives": missed, "holdout_false_positives": wrong,
        "champion_holdout_version": 7, "champion_holdout_false_negatives": 2, "champion_holdout_false_positives": 9})
    blocked = lambda missed, wrong: len(canary.check_holdout("이상 탐지", "detector", scores(missed, wrong)))   # noqa: E731
    assert [blocked(2, 9), blocked(1, 21), blocked(3, 0), blocked(2, 22)] == [0, 0, 1, 1]
    assert canary.read_holdout("detector", {"val_recall": 1.0}) is None and canary.check_holdout("이상 탐지", "detector", None)
    side = lambda rate: {"samples": 200, "defect_rate": rate}   # noqa: E731
    reasons, notes = canary.check_pair("이상 탐지", side(.01), side(.30), True)
    assert not reasons and notes

    # 강제 시험: 검증셋에서 나빴던 점은 참고로 남기고, 라인 검사 수는 똑같이 확인한다
    class Conn:
        def cursor(self, **_): return self
        def __enter__(self): return self
        def __exit__(self, *_): pass
    count = [200]
    monkeypatch.setattr(canary, "group_stats", lambda *_: {v: canary.EMPTY | {"samples": count[0], "defect_rate": .05} for v in (7, 8)})
    trial = lambda **kw: canary.compare(Conn(), {"started_at": datetime.now(timezone.utc), "detector_from": 7, "detector_to": 8,   # noqa: E731
                                                 "classifier_from": 4, "classifier_to": 4, "result": {"holdout": {"detector": scores(2, 40)}, **kw}})
    result, reasons = trial()
    assert reasons and "forced" not in result
    result, reasons = trial(forced=True)
    assert not reasons and result["forced"] and any("잘못 본 정상" in n for n in result["notes"])
    count[0] = 10
    assert "검사 수 부족" in trial(forced=True)[1][0]


def test_one_model_passed_and_the_other_failed():
    """실제 stage 기록: 이상 탐지 v4 는 등록, 결함 분류는 기준 미달. 합쳐서 '기준 미달' 이라고 하지 않는다."""
    mixed = run(register="이상 탐지: v4 후보 등록 · 결함 분류: 기준 미달 (all_acc 0.919 < champion 0.984)")
    mixed["jobs"] = {"batch_id": "b", "anomaly": {"metrics": {"x": 1}}}
    read, check = lambda key, metrics: {"n": 1} if metrics else None, lambda *_: ["불량으로 잘못 본 정상이 18장 → 69장으로 늘어남"]
    steps = lambda rollouts, check: [(s["label"], s["state"], s["note"]) for s in llm_focus.training_map([mixed], [], NOW, rollouts, read, check)["steps"]][2:]   # noqa: E731
    assert steps([], check) == [("품질 검사", "hit", "탐지 통과 · 분류 미달"), ("새 후보", "done", "탐지 v4"), ("운영 반영", "hit", "검증에서 막힘")]
    assert steps([], lambda *_: [])[2] == ("운영 반영", "wait", "사람이 결정")
    rollout = {"status": "promoted", "detector_from": 1, "detector_to": 4, "classifier_from": 1, "classifier_to": 1}
    assert steps([rollout], check)[2] == ("운영 반영", "done", "반영함")
    assert steps([{**rollout, "status": "rolled_back", "detector_from": 4, "detector_to": 1}], check)[2][2] == "되돌림"
    facts, notes, _ = llm_focus.training_facts([mixed], [], None, [], NOW, read, check)
    values = {f[0]: f[1] for f in facts}
    assert (values["품질 검사"], values["새 후보"]) == ("이상 탐지 통과 · 결함 분류 기준 미달", "이상 탐지 v4")
    assert "막힘" in values["새 후보 검증 비교"] and llm_focus.BLOCKED in notes and any("69장" in n for n in notes) and any("0.919" in n for n in notes)


def test_training_map():
    picture = lambda *runs: llm_focus.training_map(list(runs), SCHEDULES, NOW)   # noqa: E731
    states = lambda r: [(x["label"], x["state"], x["note"]) for x in picture(r)["steps"]]   # noqa: E731
    assert states(run()) == [("데이터", "done", "86장 추가"), ("학습", "done", ""), ("품질 검사", "done", "통과"), ("새 후보", "done", "v8 · v5"), ("운영 반영", "wait", "사람이 결정")]
    assert states(run(register="이상 탐지: 기준 미달 (점수 하락)"))[2:4] == [("품질 검사", "hit", "기준 미달"), ("새 후보", "wait", "")]
    both = picture(run("daily", status="failed"), {**run("weekly"), "trigger": "manual"})
    assert [(r["name"], r["level"]) for r in both["runs"]] == [("일별", "warn"), ("주별", "none"), ("직접 실행", "ok")]
    assert (both["level"], both["next"]) == ("warn", "12/23 02:00 (일별)")
    assert picture()["steps"] == [] and picture()["level"] == "none"
    assert llm_focus.trial_visual([], None, NOW) is None   # 시험 중이 아니면 판단할 비교가 없다


def test_short_follow_up_uses_the_previous_question():
    follows = lambda q: llm_focus.follows(q, llm_focus.focus(q, admin=True, inventory=CLUSTER))   # noqa: E731
    for q in ("어디?", "왜?", "그럼 몇 개야?", "원인이 뭐야?", "더 자세히"):
        assert follows(q), q
    for q in ("뭐가 문제야?", "에러 있어?", "라인상태", "어느 노드야?", "왜 1번 라인이 멈췄어?", "안녕", "더워?"):
        assert not follows(q), q


def test_manual_run_is_named_like_the_training_tab():
    now = datetime(2026, 12, 23, 9, 0, tzinfo=llm_focus.KST)
    for trigger, name in (("manual", "직접 실행 (일별)"), ("schedule", "일별")):
        runs = [{**run("daily"), "trigger": trigger}]
        facts, _, title = llm_focus.training_facts(runs, [], None, [], now)
        assert title.startswith(f"{name} 학습 ") and facts[0][1].startswith(f"{name} 학습 ")
        assert llm_focus.training_map(runs, [], now)["title"] == f"{name} 학습 완료"


def test_nothing_uses_the_old_llm_paths():
    """LLM 파일을 폴더로 옮기고 패널 등록부를 없앴다. 다른 브랜치가 합쳐지며 옛 경로 · 이름이 되살아나면 여기서 걸린다."""
    api, web = (Path(__file__).resolve().parents[1] / d for d in ("api", "web"))
    assert not [f.name for f in (*api.glob("llm_*.py"), *(web / "assets/zerodefect-ui").glob("llm-*.js"), *(web / "assets/zerodefect-ui").glob("panel-registry.js")) if f.name != "llm_main.py"]
    for f in api.rglob("*.py"):
        assert not re.search(r"^\s*(?:import|from) llm_(?:focus|diagnose|runbook)\b", f.read_text(encoding="utf-8"), re.M), f
    for f in (*web.glob("*.html"), *web.rglob("*.js")):
        text = f.read_text(encoding="utf-8")
        assert not re.search(r"zerodefect-ui/(?:llm-|panel-registry)", text), f
        assert not re.search(r"ZeroDefectPanels\??\.(?!register\b)", text), f   # 남은 등록 코드(?.register)는 등록부가 없으면 아무 일도 하지 않는다


def test_scripts_loaded_by_the_llm_tab_exist():
    ui = Path(__file__).resolve().parents[1] / "web/assets/zerodefect-ui"
    files = re.search(r"LAZY\.llm = \[(.*?)\];", (ui / "session.js").read_text(encoding="utf-8")).group(1)
    assert re.findall(r'"([^"]+)"', files) == ["llm/llm-visual.js", "llm/llm-tab.js"]
    assert all((ui / f).is_file() for f in re.findall(r'"([^"]+)"', files))


def test_node_is_found_by_role_and_number():
    inventory = {"nodes": [{"name": f"{n}.local"} for n in ("zd-worker-01", "zd-worker-02", "zd-gpu-01", "zd-control")]}
    for q in ("노드 1번 어때", "노드1번 파드 상황보여줘", "워커1번 왜저래?", "워커 1번 어때", "1번 워커 왜 이래", "worker 1 상태", "worker-01 어때"):
        assert targets(q, inventory) == {"node": "zd-worker-01.local"}, q
    for q in ("워커 3개 있어?", "워커 2대 어때", "1번 라인 어때", "워커 12번"):   # 여럿이거나 번호가 아니면 고르지 않는다
        assert targets(q, inventory) == {}, q
    twins = {"nodes": [{"name": n} for n in ("zd-worker-01", "zd-gpu-01")]}
    assert targets("노드 1번 어때", twins) == {}   # 대수가 같으면 고르지 않는다


def test_question_opens_the_matching_window():
    inventory = {"nodes": [{"name": f"zd-{n}"} for n in ("worker-01", "worker-02", "gpu-01")], "workloads": [{"name": "api", "aliases": []}], "pods": [], "pvcs": []}
    view = lambda q: llm_focus.view_of(q, llm_focus.focus(q, admin=True, inventory=inventory))   # noqa: E731
    # 화면의 '자주 하는 질문' 버튼이 보내는 글 그대로
    ui = (Path(__file__).resolve().parents[1] / "web/assets/zerodefect-ui/llm/llm-tab.js").read_text(encoding="utf-8")
    asked = re.findall(r"\['[^']+', '([^']+)'\]", re.search(r"const FAQ = \[(.*?)\];", ui).group(1))
    assert [(view(q) or {}).get("kind") for q in asked] == [None, "deploy", "pods", "pvcs", None]
    assert view("노드1번 파드 상황보여줘") == {"kind": "node", "node": "zd-worker-01"}
    for q in ("1번 라인 어때?", "api 파드 어때", "worker-01 메모리", "안녕", "메모리 사용량"):
        assert view(q) is None, q


def test_each_pod_and_volume_becomes_a_fact():
    pod = lambda app, state="ok": {"app": app, "name": f"{app}-x", "state": state, "note": "정상", "restarts": 0, "cpu_text": None, "memory_text": "1GiB / 2GiB"}   # noqa: E731
    nodes = [{"name": "zd-worker-01.local", "pods_known": True, "pods": [pod("api"), pod("api"), pod("web", "bad")]}]
    assert [f[0::2] for f in llm_focus.pod_facts(nodes, "zd-worker-01.local")] == [("api", "ok"), ("api", "ok"), ("web", "bad")]
    assert llm_focus.pod_notes(nodes) == ["zd-worker-01: 파드 3개 (문제 1개) api 2개, web"]
    pvc = lambda label, ratio, bound=True: {"name": label, "label": label, "what": None, "ratio": ratio, "used": "1 / 2", "bound": bound, "phase": "Bound" if bound else "Pending"}   # noqa: E731
    facts, notes = llm_focus.pvc_facts([pvc("사진", 40), pvc("모델", 85), pvc("DB", None), pvc("로그", None, False)], 80)
    assert [(f[0], f[2]) for f in facts] == [("모델 저장소", "warn"), ("사진 저장소", "ok"), ("로그 저장소", "bad")] and "DB" in notes[0]


def test_deploy_window_before_a_trial():
    read = lambda key, m: m or None   # noqa: E731
    check = lambda name, key, h: ["나쁨"] if h["canary"].get("missed", 0) > h["stable"].get("missed", 0) else []   # noqa: E731
    side = lambda missed: {"normal": 600, "defect": 44, "stable": {"missed": 2, "false_alarms": 9}, "canary": {"missed": missed, "false_alarms": 12}}   # noqa: E731
    run = lambda version, missed: {"kind": "weekly", "jobs": {"batch_id": "20261224", "anomaly": {"registration_status": "registered", "registered_model_version": str(version), "metrics": side(missed)}}}   # noqa: E731
    last = {"status": "promoted", "detector_from": 6, "detector_to": 7, "classifier_from": 4, "classifier_to": 4, "started_at": NOW, "finished_at": NOW}
    good = llm_focus.deploy_view([run(8, 1)], [last], read, check)
    assert good["models"][0] == {"name": "이상 탐지", "now": "v7", "next": "v8"} and [r["ok"] for r in good["rows"]] == [True, True]
    bad = llm_focus.deploy_view([run(8, 4)], [last], read, check)
    assert bad["tone"] == "warn" and [r["ok"] for r in bad["rows"]] == [False, True]
    assert llm_focus.deploy_view([run(7, 1)], [last], read, check)["title"] == llm_focus.deploy_view([], [], read, check)["title"] == "새 후보 없음"


def test_question_limit_is_per_account():
    pytest.importorskip("fastapi")
    pytest.importorskip("psycopg")
    from fastapi import HTTPException
    from routes import llm
    llm._asked_at.clear()
    for _ in range(llm.ASK_LIMIT):
        llm._limit_questions(1)
    with pytest.raises(HTTPException) as error:
        llm._limit_questions(1)
    assert error.value.status_code == 429
    llm._limit_questions(2)
    llm._asked_at[1] = [t - llm.ASK_SECONDS for t in llm._asked_at[1]]
    llm._limit_questions(1)


def test_worker_gets_worker_guide(monkeypatch):
    """작업자에게는 화면 사용법을, 관리자에게는 서버 기준을 준다. 센서 값은 어디에도 없다."""
    pytest.importorskip("fastapi")
    pytest.importorskip("psycopg")
    from routes import llm
    row = {"line": "line-1", "name": "1호", "state": "running", "processing_state": "ok", "processed": 100, "defects": 2, "reviews": 3,
           "oldest_wait_seconds": 0, "waiting": 0, "failed": 0}
    seen = []
    monkeypatch.setattr(llm, "LLM_BASE_URL", "http://llm")
    monkeypatch.setattr(llm, "_lines_of", lambda user, line: [row])
    monkeypatch.setattr(llm, "_limit_questions", lambda user: None)
    monkeypatch.setattr(llm, "_stream_answer", lambda messages, *_: seen.append(messages) or iter(()))
    ask = lambda **kw: llm.analyze_status(llm.AnalyzeRequest(**kw), (2, "worker")) and [m["content"] for m in seen.pop()]   # noqa: E731
    system, text = ask(topic="risk")
    assert "판정 저장" in system and "모델 서버" not in system and "먼저 할 일의 순서" in text and "판정 대기 3건" in text
    system, text = ask(question="판정은 어떻게 하나요?")
    assert "화면 사용법" in text and "센서" not in system + text
    assert "모델 서버 3대" in llm._system_prompt(True) and "판정 저장" not in llm._system_prompt(True) and "센서" not in llm._system_prompt(True)
    # 안내에 적은 버튼 이름이 실제 화면에 있는지: 화면 문구를 바꾸면 여기서 걸린다
    web = Path(__file__).resolve().parents[1] / "web"
    screen = "".join(p.read_text(encoding="utf-8") for p in [web / "zerodefect-ui.html", *(web / "assets/zerodefect-ui").glob("*.js")])
    guide = llm.WORKER_PROMPT.split("[화면 사용법]")[1].split("[말의 뜻]")[0]
    assert [name for name in re.findall(r"'([^']+)'", guide) if name not in screen] == []
