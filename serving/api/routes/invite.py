"""[작업자 초대 탭] 관리자 초대 발급 · 초대받은 작업자 가입. 화면: session.js"""
from fastapi import APIRouter, Depends, HTTPException, Response
from psycopg.errors import UniqueViolation
from pydantic import BaseModel

import db
from auth import create_invitation, hash_password, register_worker
from deps import get_current_user, require_admin

router = APIRouter()


class InvitationRequest(BaseModel):
    email: str


@router.post("/auth/invitations", status_code=201)
def issue_invitation(
    payload: InvitationRequest,
    response: Response,
    user: tuple[int, str] = Depends(get_current_user),
):
    user_id, role = user
    if role != "admin":
        raise HTTPException(status_code=403, detail="관리자 권한이 필요합니다.")

    email = payload.email.strip()
    local_part, _, domain = email.partition("@")
    if (
        not local_part
        or not domain
        or "@" in domain
        or len(email) > 254
        or any(char.isspace() for char in email)
    ):
        raise HTTPException(status_code=422, detail="이메일 형식을 확인하세요.")

    with db.connect_db() as conn:
        token = create_invitation(conn, user_id, email)

    if token is None:
        raise HTTPException(status_code=403, detail="관리자 권한이 필요합니다.")

    response.headers["Cache-Control"] = "no-store"
    return {"invite_token": token}

class RegisterRequest(BaseModel):
    invite_token: str
    password: str


@router.post("/auth/register", status_code=201)
def register(payload: RegisterRequest):
    if not 15 <= len(payload.password) <= 128:
        raise HTTPException(
            status_code=422,
            detail="비밀번호는 15~128자로 입력하세요.",
        )

    password_hash = hash_password(payload.password)

    try:
        with db.connect_db() as conn:
            user_id = register_worker(conn, payload.invite_token, password_hash)
    except UniqueViolation as exc:
        raise HTTPException(
            status_code=409,
            detail="이미 등록된 계정입니다.",
        ) from exc

    if user_id is None:
        raise HTTPException(
            status_code=400,
            detail="유효하지 않거나 이미 사용된 초대입니다.",
        )

    return {"id": user_id}


# 관리자 초대 내역 관리
@router.get("/auth/invitations")
def list_invitations(
    user: tuple[int, str] = Depends(require_admin),
):
    with db.connect_db() as conn:
        rows = conn.execute(
            """
            SELECT i.id, i.email, u.email, i.expires_at,
                   i.used_at, i.revoked_at,
                   CASE
                       WHEN i.used_at IS NOT NULL THEN 'used'
                       WHEN i.revoked_at IS NOT NULL THEN 'revoked'
                       WHEN i.expires_at <= now() THEN 'expired'
                       ELSE 'pending'
                   END AS status
            FROM invitations i
            JOIN users u ON u.id = i.created_by
            ORDER BY i.expires_at DESC, i.id DESC
            """
        ).fetchall()

    return [
        {
            "id": row[0],
            "email": row[1],
            "created_by": row[2],
            "expires_at": row[3],
            "used_at": row[4],
            "revoked_at": row[5],
            "status": row[6],
        }
        for row in rows
    ]


@router.patch("/auth/invitations/{invitation_id}/revoke")
def revoke_invitation(
    invitation_id: int,
    user: tuple[int, str] = Depends(require_admin),
):
    with db.connect_db() as conn:
        with conn.transaction():
            row = conn.execute(
                """
                UPDATE invitations
                SET revoked_at = now()
                WHERE id = %s
                  AND used_at IS NULL
                  AND revoked_at IS NULL
                  AND expires_at > now()
                RETURNING id
                """,
                (invitation_id,),
            ).fetchone()

            if row is None:
                raise HTTPException(
                    status_code=409,
                    detail="취소할 수 있는 초대가 아닙니다.",
                )

    return {"ok": True, "id": invitation_id}
