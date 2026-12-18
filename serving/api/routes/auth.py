"""[공통 · 헤더] 로그인 · 로그아웃 · 내 정보. 화면: session.js"""
from fastapi import APIRouter, Cookie, Depends, HTTPException, Response
from pydantic import BaseModel

import db
from auth import authenticate_user, create_session, revoke_session, change_password
from deps import get_current_user, require_admin

router = APIRouter()


class LoginRequest(BaseModel):
    email: str
    password: str


@router.post("/auth/login")
def login(payload: LoginRequest, response: Response):
    with db.connect_db() as conn:
        with conn.transaction():
            user_id = authenticate_user(conn, payload.email, payload.password)
            if user_id is None:
                raise HTTPException(
                    status_code=401,
                    detail="이메일 또는 비밀번호가 올바르지 않습니다.",
                )

            session_token = create_session(conn, user_id)
            conn.execute("UPDATE users SET last_login_at = now() WHERE id = %s", (user_id,))   # 계정 관리 화면 (025)

    response.set_cookie(
        key="defectcatch_session",
        value=session_token,
        max_age=8 * 60 * 60,
        httponly=True,
        secure=True,
        samesite="lax",
        path="/",
    )
    return {"ok": True}


@router.get("/auth/me")
def read_current_user(
    user: tuple[int, str] = Depends(get_current_user),
):
    user_id, role = user

    with db.connect_db() as conn:
        row = conn.execute(
            "SELECT email FROM users WHERE id = %s",
            (user_id,),
        ).fetchone()
        # 프로필: 배정 생산라인 (관리자는 전체 라인 접근이라 null)
        lines = None if role == "admin" else [
            {"code": code, "name": name} for code, name in conn.execute(
                "SELECT p.code, p.name FROM user_line_assignments a JOIN production_lines p ON p.id = a.line_id "
                "WHERE a.user_id = %s AND p.is_active ORDER BY p.code", (user_id,)).fetchall()]

    if row is None:
        raise HTTPException(401, "로그인이 필요합니다.")

    return {
        "id": user_id,
        "role": role,
        "account_name": row[0].split("@", 1)[0],
        "lines": lines,
    }

@router.post("/auth/logout")
def logout(
    response: Response,
    defectcatch_session: str | None = Cookie(default=None),
):
    if defectcatch_session is not None:
        with db.connect_db() as conn:
            revoke_session(conn, defectcatch_session)

    response.delete_cookie(
        key="defectcatch_session",
        path="/",
        secure=True,
        httponly=True,
        samesite="lax",
    )
    return {"ok": True}


# 관리자 작업자 계정 관리
@router.get("/auth/users")
def list_users(
    user: tuple[int, str] = Depends(require_admin),
):
    with db.connect_db() as conn:
        rows = conn.execute(
            """
            SELECT u.id, u.email, u.role, u.is_active, u.created_at, u.last_login_at,
                   COALESCE((SELECT json_agg(json_build_object('code', p.code, 'name', p.name) ORDER BY p.code)
                               FROM user_line_assignments a JOIN production_lines p ON p.id = a.line_id
                              WHERE a.user_id = u.id), '[]'::json),
                   (SELECT count(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > now()),
                   (SELECT CASE WHEN i.used_at IS NOT NULL THEN 'used' WHEN i.revoked_at IS NOT NULL THEN 'revoked'
                                WHEN i.expires_at <= now() THEN 'expired' ELSE 'pending' END
                      FROM invitations i WHERE lower(i.email) = lower(u.email) ORDER BY i.id DESC LIMIT 1)
            FROM users u
            ORDER BY (u.role = 'admin') DESC, u.created_at DESC, u.id DESC
            """
        ).fetchall()

    # TX04 후속: 관리자 계정도 목록에 보이지만 상태 변경 API 는 작업자만 허용한다 (PATCH 그대로)
    return [
        {
            "id": row[0],
            "email": row[1],
            "role": row[2],
            "is_active": row[3],
            "created_at": row[4],
            "last_login_at": row[5],
            "lines": row[6],
            "active_sessions": row[7],
            "invitation_status": row[8],   # None = 초대 없이 만든 계정 (예: 초기 관리자)
        }
        for row in rows
    ]


class AccountStatusRequest(BaseModel):
    is_active: bool


@router.patch("/auth/users/{user_id}/status")
def update_user_status(
    user_id: int,
    payload: AccountStatusRequest,
    user: tuple[int, str] = Depends(require_admin),
):
    with db.connect_db() as conn:
        with conn.transaction():
            row = conn.execute(
                """
                UPDATE users
                SET is_active = %s
                WHERE id = %s AND role = 'worker'
                RETURNING id
                """,
                (payload.is_active, user_id),
            ).fetchone()

            if row is None:
                raise HTTPException(
                    status_code=404,
                    detail="작업자 계정을 찾을 수 없습니다.",
                )

            if not payload.is_active:
                conn.execute(
                    "DELETE FROM sessions WHERE user_id = %s",
                    (user_id,),
                )

    return {
        "ok": True,
        "id": user_id,
        "is_active": payload.is_active,
    }


class PasswordChangeRequest(BaseModel):
    current_password: str
    new_password: str


@router.post("/auth/password")
def update_password(
    payload: PasswordChangeRequest,
    response: Response,
    user: tuple[int, str] = Depends(get_current_user),
):
    if not 15 <= len(payload.new_password) <= 128:
        raise HTTPException(
            status_code=422,
            detail="새 비밀번호는 15~128자로 입력하세요.",
        )

    if payload.current_password == payload.new_password:
        raise HTTPException(
            status_code=422,
            detail="기존 비밀번호와 다른 비밀번호를 입력하세요.",
        )

    with db.connect_db() as conn:
        changed = change_password(
            conn,
            user[0],
            payload.current_password,
            payload.new_password,
        )

    if not changed:
        raise HTTPException(
            status_code=400,
            detail="현재 비밀번호를 확인해 주세요.",
        )

    response.delete_cookie(
        key="defectcatch_session",
        path="/",
        secure=True,
        httponly=True,
        samesite="lax",
    )

    return {"ok": True}
