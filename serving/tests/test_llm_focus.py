"""LLM 도우미의 질문 → 볼 곳 규칙 (serving/api/llm_focus.py). 표준 라이브러리만 쓰는 모듈이라 바로 불러 시험한다."""
import sys
from datetime import datetime, time as clock, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "api"))

import k8s_inventory  # noqa: E402
import llm_focus  # noqa: E402


def keys(result):
    return [p["key"] for p in result["panels"]]


def test_line_codes_are_normalized():
    for q in ("line-01 불량률 어때?", "라인 1 상태", "1번 라인 알려줘", "L-1 확인", "L1 상태", "1라인 어때", "라인1번 어때"):
        assert llm_focus.line_of(q) == "line-1", q
    assert llm_focus.line_of("line-12") == "line-12"
    for q in ("메모리 사용량", "라인 5개 다 괜찮아?", "line-01, line-02 비교해줘", "zd-l1 상태"):
        assert llm_focus.line_of(q) is None, q
    assert llm_focus.line_of("line-01 불량률, 1번 라인 맞지?") == "line-1"


def test_line_words_and_counts_open_production_panels():
    for q in ("line 상태 어때?", "line-01, line-02 비교해줘", "라인 5개 다 괜찮아?"):
        result = llm_focus.focus(q, admin=True)
        assert (keys(result), result["topics"], result["panels"][0]["parts"]) == (["production-process"], ["lines"], ["lines"]), q
    result = llm_focus.focus("최종 정상개수 보여줘", admin=True)
    assert (keys(result), result["topics"]) == (["production-kpi"], ["lines"])
    assert "production-process" not in keys(llm_focus.focus("line 파드 어때?", admin=True))
    assert "production-process" not in keys(llm_focus.focus("pipeline 지연 있어?", admin=True))


def test_line_question_selects_line_panels_and_topic():
    result = llm_focus.focus("line-01 불량률이 왜 높아?", admin=True)
    assert keys(result) == ["production-process", "production-quality-trend"]
    assert result["panels"][1]["selection"] == {"line": "line-1"}
    assert result["topics"] == ["lines"]
    assert result["line"] == "line-1"


def test_admin_infra_question_narrows_topics():
    result = llm_focus.focus("큐가 쌓이고 처리가 느려요", admin=True)
    assert result["panels"] == [{"key": "infra-pipeline", "selection": {}, "parts": ["stage"]}]
    assert result["topics"] == ["risk"]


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


def test_target_selects_panel_and_topic():
    result = llm_focus.focus("node-a 메모리 괜찮아?", admin=True, inventory=CLUSTER)
    assert result["panels"] == [{"key": "infra-overview", "selection": {"area": "node", "node": "node-a.example"}, "parts": ["values"]}]
    result = llm_focus.focus("대화 서버 어때?", admin=True, inventory=CLUSTER)
    assert result["panels"] == [{"key": "infra-overview", "selection": {"area": "node", "workload": "chat"}, "parts": ["values", "pods"]}]
    assert result["topics"] == ["resources"]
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
    result = llm_focus.focus("지금 서버 상태를 수치로 알려줘", admin=True, inventory=CLUSTER)
    assert (keys(result), result["topics"]) == (["infra-overview"], ["resources"])
    both = llm_focus.focus("디스크랑 메모리 어때?", admin=True)
    assert [p["selection"]["area"] for p in both["panels"]] == ["node", "store"]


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
    assert result["panels"] == []
    assert result["topics"] == ["lines"]


def test_no_match_keeps_previous_behavior():
    assert llm_focus.focus("오늘 어때?", admin=True)["topics"] == ["risk", "lines", "resources"]
    assert llm_focus.focus("오늘 어때?", admin=False)["topics"] == ["lines"]


def test_topic_button_uses_fixed_panels():
    result = llm_focus.focus("", admin=True, topic="resources")
    assert result["panels"] == [{"key": "infra-overview", "selection": {"area": "node"}, "parts": ["values"]}]
    assert result["topics"] == ["resources"]


def test_panel_keys_are_registered_by_the_web():
    """서버가 보내는 키와 영역이 화면에 실제로 등록돼 있는지. 한쪽만 이름을 바꾸면 여기서 걸린다."""
    web = Path(__file__).resolve().parents[1] / "web/assets/zerodefect-ui"
    panels = (web / "monitor-panels.js").read_text(encoding="utf-8")
    drawings = "".join((web / f).read_text(encoding="utf-8") for f in ("noc.js", "retrain-pipeline.js", "model-deploy.js"))
    sent = [(key, fixed) for key, fixed, _, _ in llm_focus.RULES] + [x for xs in llm_focus.TOPIC_PANELS.values() for x in xs]
    for key, fixed in sent:
        assert f"'{key}': {{topics:" in panels or f"key: '{key}'" in drawings, key
        if "area" in fixed:
            assert f"['{fixed['area']}', '" in panels, fixed


def test_pasted_pod_is_selected_in_the_panel():
    result = llm_focus.focus("chat-7d9f-x2x 상태", admin=True, inventory=CLUSTER)
    assert result["panels"][0]["selection"] == {"area": "node", "workload": "chat", "pod": "chat-7d9f-x2x", "instance": "chat-7d9f-x2x"}


def test_training_questions():
    assert keys(llm_focus.focus("재학습 어디까지 됐어?", admin=True)) == ["retrain-flow"]
    result = llm_focus.focus("새 모델 반영해도 돼?", admin=True)
    assert (keys(result), result["topics"]) == (["model-deploy"], ["training"])
    assert llm_focus.focus("재학습 어디까지 됐어?", admin=False)["topics"] == ["lines"]


def test_pipeline_is_not_a_production_line():
    assert keys(llm_focus.focus("파이프라인 지연 있어?", admin=True)) == ["infra-pipeline"]
    assert keys(llm_focus.focus("생산라인 상태 어때?", admin=True)) == ["production-process"]


def test_target_anchors_point_at_live_pods():
    inventory = {"pods": [pod("chat-7d9f-aaa", "chat-7d9f"), pod("chat-7d9f-old", "chat-7d9f", "failed"), pod("chat-api-5c5c-ccc", "chat-api-5c5c")]}
    anchors = lambda label, **t: llm_focus.target_anchors(label, t, inventory)   # noqa: E731
    assert anchors("chat 파드", workload="chat") == ["instance.chat-7d9f-aaa", "area.node"]
    assert anchors("node-a CPU", node="node-a.example", workload="chat") == ["area.node"]
    assert anchors("photo-data 볼륨", pvc="photo-data") == ["area.store"]


NOW = datetime(2026, 12, 22, 15, 0, tzinfo=llm_focus.KST)   # 화요일
SCHEDULES = [{"kind": "daily", "enabled": True, "run_time": clock(2, 0), "weekday": None}, {"kind": "weekly", "enabled": False, "run_time": clock(3, 0), "weekday": 5}]


def step(key, status="succeeded", detail=None):
    return {"key": key, "status": status, "detail": detail}


def run(kind="weekly", status="succeeded", register="이상 탐지: v8 후보 등록 · 결함 분류: v5 후보 등록"):
    return {"id": 31, "kind": kind, "status": status, "message": None, "created_at": NOW, "started_at": NOW, "finished_at": NOW, "steps": [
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
    assert title == "주별 학습 #31 완료"
    assert values["학습 데이터"] == "작업자 확정 86장 추가"
    assert values["품질 검사"] == "통과"
    assert values["모델 배포"] == "기록 없음"
    values = {f[0]: f[1:3] for f in llm_focus.training_facts([run(register="이상 탐지: 기준 미달 (점수 하락)")], [], None, [], NOW)[0]}
    assert values["품질 검사"] == ("기준 미달", "warn")
    assert values["다음 자동 학습"][0] == "꺼짐"


def test_training_facts_during_a_trial():
    rollout = {"status": "canary", "detector_from": 7, "detector_to": 8, "classifier_from": 4, "classifier_to": 5,
               "started_at": NOW, "decide_at": NOW + timedelta(minutes=9), "finished_at": None, "result": {}, "reason": None}
    rules = {"min_samples": 200, "max_defect_rise": .15, "max_defect_drop": .05, "max_latency_ratio": 1.5}
    side = lambda n, rate, ms: {"samples": n, "defect_rate": rate, "latency_ms": ms}   # noqa: E731
    live = ({"rules": rules, "compared_by": "detector", "models": {"detector": {"canary": side(142, .065, 156), "stable": side(400, .05, 148)}}}, ["검사 수 부족"])
    facts, notes, title = llm_focus.training_facts([], [rollout], live, [], NOW)
    values = {f[0]: f[1:3] for f in facts}
    assert title == "새 모델 시험 중"
    assert values["운영 모델"][0] == "이상 탐지 v7 · 결함 분류 v4"   # 시험 중에는 운영 모델이 그대로다
    assert values["시험 비교"][0] == "판단까지 약 9분"
    assert values["시험 서버 검사 수"] == ("142건 (운영 서버 400건)", "warn")
    assert values["불량 판정 비율 차이"] == ("+1.5%p (시험 6.5% · 운영 5.0%)", "ok")
    assert "아직 기준에 못 미친 점: 검사 수 부족" in notes
    done = {**rollout, "status": "promoted", "finished_at": NOW}
    assert dict(f[:2] for f in llm_focus.training_facts([], [done], None, [], NOW)[0])["운영 모델"] == "이상 탐지 v8 · 결함 분류 v5"


def test_only_needed_parts_are_shown():
    panel = lambda q, **kw: llm_focus.focus(q, admin=True, **kw)["panels"][0]   # noqa: E731
    one = llm_focus.focus("1번 라인 어때?", admin=True)
    assert keys(one) == ["production-process", "production-quality-trend"]   # 라인 하나면 추세도 같이
    assert (one["panels"][0]["parts"], one["panels"][0]["selection"]["lines"]) == (["lines"], ["line-1"])
    assert panel("line-00, line-01 비교해줘")["selection"] == {"lines": ["line-0", "line-1"]}
    assert panel("검사 흐름 보여줘")["parts"] == ["flow"]
    assert panel("노드 메모리 어때?")["parts"] == ["values"]
    assert panel("죽은 파드 있어?")["parts"] == ["values", "pods"]
    assert panel("대화 서버 어때?", inventory=CLUSTER)["parts"] == ["values", "pods"]
    assert panel("장애 있어?")["parts"] == ["facts"]


def test_target_usage_needs_a_denominator():
    node = {"name": "node-a.example", "ready": True, "allocatable_cpu_cores": 4, "allocatable_memory_bytes": 100}
    inventory = {"nodes": [node], "workloads": [{"name": "chat", "limits": {"cpu": 2, "memory": 50}}, {"name": "free"}], "pods": [pod("chat-7d9f-aaa", "chat-7d9f")]}
    usage = {"nodes": {"node-a.example": {"cpu_cores": 1, "memory_bytes": 90}}, "pods": {"chat-7d9f-aaa": {"cpu_cores": 1, "memory_bytes": 10}}}
    rows = lambda **t: (llm_focus.target_usage(t, inventory, usage) or {}).get("rows")   # noqa: E731
    assert rows(node="node-a.example") == [{"name": "node-a", "state": "up", "note": "켜짐", "cpu": 25, "memory": 90}]
    assert rows(workload="chat") == [{"name": "chat", "cpu": 50, "memory": 20}]
    assert rows(workload="free") is None   # 제한이 없으면 비율을 만들지 않는다
    assert llm_focus.target_usage({"node": "node-a.example"}, inventory, {}) is None


def test_training_visuals():
    states = lambda r: [(x["label"], x["state"]) for x in llm_focus.training_visuals([r], [], None, NOW)["steps"]["rows"]]   # noqa: E731
    assert states(run()) == [("데이터", "done"), ("학습", "done"), ("품질 검사", "done"), ("새 후보", "done"), ("운영 반영", "wait")]
    missed = states(run(register="이상 탐지: 기준 미달 (점수 하락)"))
    assert missed[2:4] == [("품질 검사", "hit"), ("새 후보", "wait")]
    assert llm_focus.training_visuals([], [], None, NOW) == {"trial": {"kind": "trial", "state": "none"}}   # 시험 중이 아니면 판단할 비교가 없다


def test_every_panel_has_a_registered_part():
    """서버가 보내는 조각 이름을 화면이 아는지."""
    web = Path(__file__).resolve().parents[1] / "web/assets/zerodefect-ui"
    noc, panels = ((web / f).read_text(encoding="utf-8") for f in ("noc.js", "monitor-panels.js"))
    assert "const PARTS = {line: {lines: " in noc and "flow: [procMode, stage]" in noc and "infra: {stage: " in noc
    assert "o.parts?.includes('facts')" in panels and "part.includes('pods')" in panels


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
        assert title.startswith(f"{name} 학습 #") and facts[0][1].startswith(f"{name} 학습 #")
        assert llm_focus.training_visuals(runs, [], None, now)["steps"]["title"] == f"{name} 학습 완료"
