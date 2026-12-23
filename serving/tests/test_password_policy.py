"""임시 비밀번호 정책 검사. DB 없이 연결 누락만 본다 (실제 동작은 격리 스택 통합 검사로 확인)."""
import ast
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
API = ROOT / "serving/api"


def test_schema_registered_everywhere():
    for path in ("deploy/base/kustomization.yaml", "deploy/features/async/publisher.yaml"):
        assert "033_password_policy.sql" in (ROOT / path).read_text(encoding="utf-8"), path
    schema = (ROOT / "infra/mlops/db/schema.sql").read_text(encoding="utf-8")
    migration = (ROOT / "infra/mlops/db/033_password_policy.sql").read_text(encoding="utf-8")
    for column in ("must_change_password", "temp_password_expires_at"):
        assert column in schema and column in migration


def test_only_own_account_routes_skip_the_password_gate():
    """변경 전에도 열리는 곳은 내 정보 · 비밀번호 변경뿐. 다른 API 가 get_signed_in_account 를 직접 쓰면 제한을 우회하게 된다."""
    used = {}
    for path in API.rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.FunctionDef) and any(isinstance(n, ast.Name) and n.id in ("get_signed_in_account", "get_session_account") for d in node.args.defaults for n in ast.walk(d)):
                used.setdefault(path.name, set()).add(node.name)
    assert used == {"auth.py": {"read_current_user", "update_password"}, "deps.py": {"get_current_user"}}


def test_service_accounts_come_from_server_settings():
    assert "SERVICE_ACCOUNT_EMAILS" in (ROOT / "deploy/base/api.yaml").read_text(encoding="utf-8")
    for path in (API / "routes").glob("*.py"):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.ClassDef):
                assert not any(isinstance(n, ast.AnnAssign) and getattr(n.target, "id", "") in ("is_service", "must_change_password") for n in node.body), (path.name, node.name)


def test_direct_issue_is_admin_only_and_keeps_password_out_of_logs():
    """직접 발급은 관리자만. 임시 비밀번호는 응답 한 번뿐이고 로그 호출에 넘기지 않는다."""
    tree = ast.parse((API / "routes/auth.py").read_text(encoding="utf-8"))
    issue = [node for node in ast.walk(tree) if isinstance(node, ast.FunctionDef) for d in node.decorator_list
             if isinstance(d, ast.Call) and getattr(d.func, "attr", "") == "post" and d.args and ast.literal_eval(d.args[0]) == "/auth/users"]
    assert len(issue) == 1
    assert "require_admin" in {n.id for d in issue[0].args.defaults for n in ast.walk(d) if isinstance(n, ast.Name)}
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and getattr(getattr(node.func, "value", None), "id", "") in ("log", "logger"):
            assert not any("password" in n.id for a in node.args[1:] for n in ast.walk(a) if isinstance(n, ast.Name)), node.lineno
