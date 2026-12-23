"""라인 가동 계획 · 공급 상태 판정 (routes/lines.py). DB 없이 순수 함수만 본다."""
import sys
from pathlib import Path

import pytest

pytest.importorskip("fastapi")
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "api"))
lines = pytest.importorskip("routes.lines")
LIMIT = lines.LINE_SILENT_SECONDS


def test_plan_setting_ignores_bad_entries():
    assert lines.read_line_plan(" line-0:run, line-2:stop ,line-3:maybe,oops,x:run") == {"line-0": "run", "line-2": "stop"}
    assert lines.read_line_plan("") == {}


@pytest.mark.parametrize("args, want", [
    ((True, "run", True), ("stop", "control")),       # 관리자 정지가 설정보다 먼저
    ((False, "stop", True), ("stop", "config")),
    ((False, "run", None), ("run", "config")),
    ((False, None, True), ("run", "report")),
    ((False, None, False), (None, None)),              # 보고가 끊긴 라인의 계획은 추측하지 않는다
    ((False, None, None), (None, None)),               # 등록만 된 라인을 계획 정지로 두지 않는다
])
def test_plan_source(args, want):
    assert lines.line_plan(*args) == want


@pytest.mark.parametrize("name, args, want", [
    ("최근 수신", ("run", 5, "hybrid", True), "receiving"),
    ("기준 시간 경계", ("run", LIMIT, "auto", True), "receiving"),
    ("기준 초과", ("run", LIMIT + 1, "auto", True), "lost"),
    ("상태 보고는 정상, 이미지는 없음", ("run", None, "hybrid", True, 9999), "lost"),
    ("상태 보고도 끊김", ("run", 900, "hybrid", False), "lost"),
    ("한 번도 보고 없음", ("run", None, None, None), "lost"),
    ("직접 투입 대기", ("run", None, "direct", True), "waiting_input"),
    ("직접 투입인데 보고 끊김", ("run", 900, "direct", False), "unknown"),
    ("시작 직후", ("run", None, "auto", True, 10), "starting"),
    ("시작 유예 지남", ("run", None, "auto", True, LIMIT + 1), "lost"),
    ("계획 정지", ("stop", 5, "auto", True), "planned_stop"),
    ("계획 미확인", (None, None, None, None), "unknown"),
])
def test_supply_state(name, args, want):
    assert lines.supply_state(*args) == want, name
