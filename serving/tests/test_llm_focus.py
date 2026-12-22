"""LLM 도우미의 질문 → 볼 곳 규칙 (serving/api/llm_focus.py). 표준 라이브러리만 쓰는 모듈이라 바로 불러 시험한다."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "api"))

import llm_focus  # noqa: E402


def keys(result):
    return [p["key"] for p in result["panels"]]


def test_line_codes_are_normalized():
    for q in ("line-01 불량률 어때?", "라인 1 상태", "1번 라인 알려줘", "L-1 확인"):
        assert llm_focus.line_of(q) == "line-1", q
    assert llm_focus.line_of("line-12") == "line-12"
    assert llm_focus.line_of("메모리 사용량") is None


def test_line_question_selects_line_panels_and_topic():
    result = llm_focus.focus("line-01 불량률이 왜 높아?", admin=True)
    assert keys(result) == ["line-status", "quality-trend"]
    assert result["panels"][1]["selection"] == {"line": "line-1"}
    assert result["topics"] == ["lines"]
    assert result["line"] == "line-1"


def test_admin_infra_question_narrows_topics():
    result = llm_focus.focus("큐가 쌓이고 처리가 느려요", admin=True)
    assert keys(result) == ["pipeline"]
    assert result["topics"] == ["risk"]


def test_node_name_matches_real_inventory():
    nodes = ["zd-worker-01", "zd-worker-03"]
    result = llm_focus.focus("worker-03 메모리 괜찮아?", admin=True, nodes=nodes)
    assert result["panels"][0] == {"key": "node-resources", "selection": {"node": "zd-worker-03"}}
    assert llm_focus.wants_nodes("worker-03 메모리 괜찮아?")


NODES = ["zd-control-02.novalocal", "zd-control-03.novalocal", "zd-control.novalocal", "zd-gpu-01",
         "zd-worker-01.novalocal", "zd-worker-02.novalocal", "zd-worker-03.novalocal", "zd-worker-04.novalocal"]


def test_node_names_with_domain_and_numbers():
    assert llm_focus.node_of("worker-02 메모리", NODES) == "zd-worker-02.novalocal"
    assert llm_focus.node_of("워커 1 상태", NODES) == "zd-worker-01.novalocal"
    assert llm_focus.node_of("3번 워커 cpu", NODES) == "zd-worker-03.novalocal"
    assert llm_focus.node_of("gpu 노드 어때?", NODES) == "zd-gpu-01"
    assert llm_focus.node_of("컨트롤 1 괜찮아?", NODES) == "zd-control.novalocal"   # 번호 없는 이름 = 1번
    assert llm_focus.node_of("컨트롤 2", NODES) == "zd-control-02.novalocal"


def test_ambiguous_node_is_not_selected():
    assert llm_focus.node_of("노드 1번 어때?", NODES) is None        # control · gpu · worker 모두 1번
    assert llm_focus.node_of("노드 4번 어때?", NODES) == "zd-worker-04.novalocal"   # 4번은 worker 뿐
    assert llm_focus.node_of("워커 상태", NODES) is None              # worker 가 여러 대
    assert llm_focus.node_of("메모리 괜찮아?", NODES) is None


def test_worker_never_gets_admin_topics():
    result = llm_focus.focus("장애 있어? 메모리는?", admin=False)
    assert result["panels"] == []
    assert result["topics"] == ["lines"]


def test_no_match_keeps_previous_behavior():
    assert llm_focus.focus("오늘 어때?", admin=True)["topics"] == ["risk", "lines", "resources"]
    assert llm_focus.focus("오늘 어때?", admin=False)["topics"] == ["lines"]


def test_topic_button_uses_fixed_panels():
    result = llm_focus.focus("", admin=True, topic="resources")
    assert keys(result) == ["node-resources", "storage"]
    assert result["topics"] == ["resources"]
