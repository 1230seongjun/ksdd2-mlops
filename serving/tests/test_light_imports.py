"""모델을 돌리지 않는 프로세스가 켤 때 mlflow · pandas 를 불러오지 않는지 본다.

LLM API 와 Consumer(모델 서버 사용)는 모델이 필요 없다. 파일 위쪽 import 한 줄로 파드마다 100MB 넘게 늘어난 적이 있다.
함수 안의 import 는 쓸 때만 올라오므로 세지 않는다. 표준 라이브러리만 쓴다 (CI 에 fastapi 가 없어도 돈다).
"""
import ast
from pathlib import Path

import pytest

API = Path(__file__).resolve().parents[1] / "api"
HEAVY = {"mlflow", "pandas", "numpy", "scipy", "sklearn", "torch", "pyarrow"}


def loaded_at_start(node):
    """켤 때 실행되는 import 이름. 함수 본문은 건너뛴다."""
    for child in ast.iter_child_nodes(node):
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            continue
        if isinstance(child, ast.Import):
            yield from (alias.name for alias in child.names)
        elif isinstance(child, ast.ImportFrom):
            yield child.module
            yield from (f"{child.module}.{alias.name}" for alias in child.names)
        else:
            yield from loaded_at_start(child)


def heavy_imports(module):
    """module 에서 시작해 serving/api 파일을 따라가며 무거운 라이브러리를 부르는 자리를 모은다."""
    found, seen, queue = [], set(), [(module, module)]
    while queue:
        name, route = queue.pop()
        path = API / (name.replace(".", "/") + ".py")
        if name in seen or not path.is_file():
            continue
        seen.add(name)
        for target in loaded_at_start(ast.parse(path.read_text(encoding="utf-8"))):
            if target.split(".")[0] in HEAVY:
                found.append(f"{route} -> {target}")
            queue.append((target, f"{route} -> {target}"))
    return found


@pytest.mark.parametrize("module", ["llm_main", "inspection_consumer", "outbox_publisher", "chaos_console"])
def test_processes_without_model_stay_light(module):
    assert heavy_imports(module) == []


def test_check_follows_imports():
    """추론 API 는 모델 코드를 쓴다. 여기서 못 찾으면 위 시험이 아무것도 확인하지 못하는 것이다."""
    assert any("mlflow" in route for route in heavy_imports("main"))
