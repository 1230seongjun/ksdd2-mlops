"""여러 라우터가 같이 쓰는 로그인 · 권한 확인 (FastAPI Depends 로 쓴다)."""
from fastapi import Cookie, Depends, HTTPException

import db
from auth import get_session_user


def get_current_user(
    defectcatch_session: str | None = Cookie(default=None),
) -> tuple[int, str]:
    if defectcatch_session is None:
        raise HTTPException(status_code=401, detail="로그인이 필요합니다.")

    with db.connect_db() as conn:
        user = get_session_user(conn, defectcatch_session)

    if user is None:
        raise HTTPException(status_code=401, detail="로그인이 필요합니다.")

    return user


def require_admin(user: tuple[int, str] = Depends(get_current_user)) -> tuple[int, str]:
    if user[1] != "admin":
        raise HTTPException(status_code=403, detail="관리자 권한이 필요합니다.")
    return user
