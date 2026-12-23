"""[공통 · 헤더] 로그인 · 로그아웃 · 내 정보. 화면: session.js"""
import json
import logging
import os
from functools import lru_cache
from pathlib import Path

from fastapi import APIRouter, Cookie, Depends, HTTPException, Response
from fastapi.responses import FileResponse
from psycopg.errors import UndefinedColumn, UniqueViolation
from pydantic import BaseModel, Field

import db
import line_access
from auth import (TemporaryPasswordExpired, authenticate_user, change_password, clean_email, create_session,
                  create_temporary_password, create_worker_with_temporary_password, issue_temporary_password, revoke_session, service_emails)
from deps import get_signed_in_account, require_admin

log = logging.getLogger("accounts")
router = APIRouter()


# 로그인 화면 배경: 데이터셋 볼륨(/opt/ksdd2)에 있는 KolektorSDD2 사진 중 정해 둔 것만 로그인 전에 보여 준다.
# 화면이 위아래 끝을 겹쳐 이으므로 결함이 끝 84px 밖에 있는 사진만 고른다. 저장소에는 사진을 넣지 않는다 (CC BY-NC-SA 4.0). 검사 이미지 저장소와는 무관하다
LOGIN_PHOTO_DIR = Path(os.getenv("ASSETS_DIR", "/opt/ksdd2")) / "dataset"
LOGIN_PHOTOS = (
    ("갈적색결함", "11299.png"), ("정상", "10237.png"), ("청색 결함", "11430.png"), ("정상", "10251.png"), ("흑색 결함", "10281.png"),
    ("정상", "10279.png"), ("표면 결함", "10905.png"), ("정상", "11953.png"), ("갈적색결함", "12080.png"), ("정상", "11968.png"),
    ("청색 결함", "20295.png"), ("정상", "11982.png"), ("갈적색결함", "12287.png"), ("정상", "11941.png"), ("청색 결함", "20660.png"),
)


@lru_cache(maxsize=1)
def _login_photos():
    """화면에 쓸 사진 번호 · 결함 유형 · 라벨 상자. 볼륨에 없는 사진은 뺀다."""
    coco = json.loads((LOGIN_PHOTO_DIR / "coco.json").read_text(encoding="utf-8"))
    ids = {image["file_name"]: image["id"] for image in coco["images"]}
    boxes = {note["image_id"]: note["bbox"] for note in coco["annotations"]}
    return [
        {"id": index, "label": None if folder == "정상" else folder.removesuffix("결함").strip(),
         "box": None if folder == "정상" else boxes.get(ids.get(name))}
        for index, (folder, name) in enumerate(LOGIN_PHOTOS) if (LOGIN_PHOTO_DIR / folder / name).is_file()
    ]


@router.get("/auth/login-photos")
def login_photos():
    """로그인 전 공개: 로그인 화면 배경 사진 목록."""
    try:
        return _login_photos()
    except (OSError, ValueError, KeyError):   # 볼륨이 없어도 로그인은 되어야 한다
        log.warning("로그인 배경 사진을 읽을 수 없습니다: %s", LOGIN_PHOTO_DIR)
        return []


@router.get("/auth/login-photos/{index}")
def login_photo(index: int):
    path = LOGIN_PHOTO_DIR.joinpath(*LOGIN_PHOTOS[index]) if 0 <= index < len(LOGIN_PHOTOS) else None
    if path is None or not path.is_file():
        raise HTTPException(404, "사진이 없습니다.")
    return FileResponse(path, headers={"Cache-Control": "public, max-age=86400"})


class LoginRequest(BaseModel):
    email: str
    password: str


@router.post("/auth/login")
def login(payload: LoginRequest, response: Response):
    with db.connect_db() as conn:
        with conn.transaction():
            try:
                user_id = authenticate_user(conn, payload.email, payload.password)
            except TemporaryPasswordExpired as exc:
                raise HTTPException(status_code=403, detail="임시 비밀번호가 만료되었습니다. 관리자에게 재발급을 요청하세요.") from exc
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
    user: tuple[int, str, bool] = Depends(get_signed_in_account),
):
    user_id, role, must_change = user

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
        "must_change_password": must_change,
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
                      FROM invitations i WHERE lower(i.email) = lower(u.email) ORDER BY i.id DESC LIMIT 1),
                   COALESCE((to_jsonb(u)->>'must_change_password')::boolean, false),
                   (to_jsonb(u)->>'temp_password_expires_at')::timestamptz
            FROM users u
            ORDER BY (u.role = 'admin') DESC, u.created_at DESC, u.id DESC
            """
        ).fetchall()

    services = service_emails()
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
            "must_change_password": row[9],
            "temp_password_expires_at": row[10],
            "is_service": row[1].lower() in services,   # 서버 설정 SERVICE_ACCOUNT_EMAILS (읽기 전용)
        }
        for row in rows
    ]


class NewAccount(BaseModel):
    email: str
    lines: list[str] = Field(default_factory=list, max_length=200)


@router.post("/auth/users", status_code=201)
def create_user(payload: NewAccount, response: Response, admin: tuple[int, str] = Depends(require_admin)):
    """신규 작업자 직접 발급: 계정 · 임시 비밀번호 · 라인 배정을 한 트랜잭션으로 만든다 (하나라도 실패하면 아무것도 남지 않음).
    역할은 항상 작업자. 평문 비밀번호는 이 응답에 한 번만 담고 저장 · 기록하지 않는다."""
    try:
        email = clean_email(payload.email)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None
    password = create_temporary_password()
    try:
        with db.connect_db() as conn, conn.transaction():
            created = create_worker_with_temporary_password(conn, email, password)
            if created == "service":
                raise HTTPException(409, "자동화 서비스 계정으로 예약된 이메일입니다.")
            if created == "exists":
                raise HTTPException(409, "이미 있는 계정입니다. 계정 목록에서 임시 비밀번호를 다시 발급하세요.")
            user_id, expires_at = created
            lines = line_access.replace_assignments(conn, user_id, sorted(set(payload.lines)), admin[0])
    except ValueError as exc:
        raise HTTPException(422, f"등록되지 않은 라인입니다: {exc}") from None
    except UniqueViolation as exc:   # 같은 순간 초대 링크로 먼저 가입한 경우
        raise HTTPException(409, "이미 있는 계정입니다. 계정 목록에서 임시 비밀번호를 다시 발급하세요.") from exc
    except UndefinedColumn as exc:
        raise HTTPException(503, "DB 전환(033_password_policy.sql)이 아직 적용되지 않았습니다.") from exc
    log.warning("작업자 계정 발급: 관리자 %s → 사용자 %s", admin[0], user_id)
    response.headers["Cache-Control"] = "no-store"
    return {"id": user_id, "email": email, "lines": lines, "temporary_password": password, "expires_at": expires_at}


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


@router.post("/auth/users/{user_id}/temporary-password")
def reset_to_temporary_password(user_id: int, response: Response, user: tuple[int, str] = Depends(require_admin)):
    """임시 비밀번호 발급. 평문은 이 응답에 한 번만 담고 저장 · 기록하지 않는다 (DB 에는 해시만)."""
    password = create_temporary_password()
    try:
        with db.connect_db() as conn:
            result = issue_temporary_password(conn, user_id, password)
    except UndefinedColumn as exc:
        raise HTTPException(503, "DB 전환(033_password_policy.sql)이 아직 적용되지 않았습니다.") from exc
    if result == "missing":
        raise HTTPException(404, "활성 작업자 계정을 찾을 수 없습니다.")
    if result == "service":
        raise HTTPException(409, "자동화 서비스 계정의 비밀번호는 배포 설정(Secret)과 함께 바꿔야 합니다.")
    log.warning("임시 비밀번호 발급: 관리자 %s → 사용자 %s", user[0], user_id)
    response.headers["Cache-Control"] = "no-store"
    return {"id": user_id, "temporary_password": password, "expires_at": result}


class PasswordChangeRequest(BaseModel):
    current_password: str
    new_password: str


@router.post("/auth/password")
def update_password(
    payload: PasswordChangeRequest,
    response: Response,
    user: tuple[int, str, bool] = Depends(get_signed_in_account),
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
