"""여러 라우터가 같이 쓰는 로그인 · 권한 확인 (FastAPI Depends 로 쓴다)."""
from fastapi import Cookie, Depends, HTTPException

import db
from auth import get_session_account


def get_signed_in_account(
    defectcatch_session: str | None = Cookie(default=None),
) -> tuple[int, str, bool]:
    """로그인만 확인한다. 임시 비밀번호를 바꾸기 전에도 써야 하는 곳(내 정보 · 비밀번호 변경)만 직접 쓰고, 나머지는 get_current_user."""
    if defectcatch_session is None:
        raise HTTPException(status_code=401, detail="로그인이 필요합니다.")

    with db.connect_db() as conn:
        user = get_session_account(conn, defectcatch_session)

    if user is None:
        raise HTTPException(status_code=401, detail="로그인이 필요합니다.")

    return user


def get_current_user(account: tuple[int, str, bool] = Depends(get_signed_in_account)) -> tuple[int, str]:
    user_id, role, must_change = account
    if must_change:
        raise HTTPException(status_code=403, detail="임시 비밀번호를 먼저 변경해야 합니다.", headers={"X-Password-Change-Required": "true"})
    return user_id, role


def require_admin(user: tuple[int, str] = Depends(get_current_user)) -> tuple[int, str]:
    if user[1] != "admin":
        raise HTTPException(status_code=403, detail="관리자 권한이 필요합니다.")
    return user
