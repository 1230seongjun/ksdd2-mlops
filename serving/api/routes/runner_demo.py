"""Local Podman only. No cluster inventory, SSH or service operations."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading

from fastapi import APIRouter, Depends, HTTPException, Request
from deps import require_admin

router = APIRouter()
_lock = threading.Lock()
_python = Path("/opt/zd-runner/bin/python")


@router.post("/automation/demo/recover")
def recover(request: Request, user=Depends(require_admin)):
    if (os.getenv("ZD_LOCAL_DEMO") != "1" or "KUBERNETES_SERVICE_HOST" in os.environ
            or request.headers.get("origin") not in {
                "http://localhost:8080", "http://127.0.0.1:8080", "http://[::1]:8080"}
            or request.headers.get("x-zd-demo") != "worker04"):
        raise HTTPException(403, "로컬 시연 전용입니다.")
    if not _python.is_file():
        raise HTTPException(503, "ZD_RUNNER_DEMO=1 옵션으로 로컬 이미지를 빌드하세요.")
    if not _lock.acquire(False):
        raise HTTPException(409, "이미 실행 중입니다.")
    try:
        with tempfile.TemporaryDirectory() as root:
            result = subprocess.run(
                [str(_python), str(Path(__file__).with_name("runner_job.py").resolve())],
                cwd=root, env={"HOME": root, "PATH": str(_python.parent)+":/usr/local/bin:/usr/bin:/bin",
                               "LANG": "C.UTF-8", "PYTHONUTF8": "1"},
                capture_output=True, text=True, check=True, timeout=40)
            return json.loads(result.stdout)
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        raise HTTPException(502, "Runner 실행 실패 · API 컨테이너 로그를 확인하세요.") from exc
    finally:
        _lock.release()
