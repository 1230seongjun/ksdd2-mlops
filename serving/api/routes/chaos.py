"""[모니터링 탭 · 장애 주입] 별도 서비스 chaos-console 로 전달만 한다 (관리자). api 는 쿠버네티스 쓰기 권한이 없다.

CHAOS_CONSOLE_URL 은 deploy/features/chaos 가 넣는다. 없으면(로컬 · prod) enabled = false 라 화면에 버튼도 생기지 않는다.
"""
import json
import os
import urllib.error
import urllib.request

from fastapi import APIRouter, Cookie, Depends, HTTPException, Request
from starlette.concurrency import run_in_threadpool

from deps import require_admin

router = APIRouter(prefix="/monitoring/chaos")
URL = os.getenv("CHAOS_CONSOLE_URL", "").rstrip("/")


def _call(method, path, session, body=None):
    request = urllib.request.Request(URL + path, method=method, data=body,
                                     headers={"Content-Type": "application/json", "Cookie": f"defectcatch_session={session}"})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as exc:
        try:
            detail = json.loads(exc.read())["detail"]
        except (ValueError, KeyError, TypeError):
            detail = "장애 주입 서비스 오류"
        raise HTTPException(exc.code, detail) from None
    except OSError:
        raise HTTPException(503, "장애 주입 서비스에 연결할 수 없습니다.") from None


@router.get("")
async def chaos_status(user: tuple[int, str] = Depends(require_admin), defectcatch_session: str | None = Cookie(default=None)):
    if not URL:
        return {"enabled": False}
    return await run_in_threadpool(_call, "GET", "/status", defectcatch_session)


@router.post("/{action}", status_code=202)
async def chaos_action(action: str, request: Request, user: tuple[int, str] = Depends(require_admin), defectcatch_session: str | None = Cookie(default=None)):
    if not URL or action not in ("runs", "restore"):
        raise HTTPException(404, "장애 주입을 쓰지 않는 환경입니다.")
    if request.headers.get("content-type", "").split(";")[0] != "application/json":
        raise HTTPException(415, "JSON 요청만 받습니다.")
    return await run_in_threadpool(_call, "POST", f"/{action}", defectcatch_session, await request.body())
