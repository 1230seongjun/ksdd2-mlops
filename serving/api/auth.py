import os
from hashlib import sha256
from secrets import choice, token_urlsafe
from pwdlib import PasswordHash


_password_hasher = PasswordHash.recommended()
_dummy_password_hash = _password_hasher.hash(token_urlsafe(32))

# 관리자 발급 임시 비밀번호 (032). 헷갈리는 글자(0 O 1 l I)를 뺀 난수 20자 ≈ 116비트
TEMP_PASSWORD_HOURS = 24
_TEMP_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
# 032 적용 전 DB 에서도 로그인이 되도록 열 이름 대신 행 전체에서 읽는다 (열이 없으면 NULL → 변경 필요 아님)
_MUST_CHANGE = "COALESCE((to_jsonb(users)->>'must_change_password')::boolean, false)"
_TEMP_EXPIRED = "COALESCE((to_jsonb(users)->>'temp_password_expires_at')::timestamptz <= now(), false)"


class TemporaryPasswordExpired(Exception):
    """비밀번호는 맞지만 임시 비밀번호의 유효 시간이 지났다."""


def service_emails() -> set[str]:
    """사람이 로그인하지 않는 자동화 계정 (라인 시뮬레이터 등). 서버 배포 설정으로만 정하고 바꾸는 API 는 없다."""
    return {email.strip().lower() for email in os.getenv("SERVICE_ACCOUNT_EMAILS", "").split(",") if email.strip()}


def clean_email(value: str) -> str:
    """초대 · 직접 발급이 같이 쓰는 이메일 확인. 잘못된 형식이면 ValueError."""
    email = value.strip()
    local_part, _, domain = email.partition("@")
    if not local_part or not domain or "@" in domain or len(email) > 254 or any(char.isspace() for char in email):
        raise ValueError("이메일 형식을 확인하세요.")
    return email


def create_temporary_password() -> str:
    return "".join(choice(_TEMP_ALPHABET) for _ in range(20))


def issue_temporary_password(conn, user_id: int, password: str):
    """활성 작업자 계정의 비밀번호를 임시 비밀번호로 바꾸고 기존 세션을 모두 끊는다. 돌려주는 값: 만료 시각, 'missing', 'service'."""
    password_hash = hash_password(password)
    with conn.transaction():
        row = conn.execute("SELECT email FROM users WHERE id = %s AND role = 'worker' AND is_active = true FOR UPDATE", (user_id,)).fetchone()
        if row is None:
            return "missing"
        if row[0].lower() in service_emails():
            return "service"
        expires_at = conn.execute(
            """
            UPDATE users
            SET password_hash = %s, must_change_password = true,
                temp_password_expires_at = now() + %s * interval '1 hour'
            WHERE id = %s
            RETURNING temp_password_expires_at
            """,
            (password_hash, TEMP_PASSWORD_HOURS, user_id),
        ).fetchone()[0]
        conn.execute("DELETE FROM sessions WHERE user_id = %s", (user_id,))
    return expires_at


def create_worker_with_temporary_password(conn, email: str, password: str):
    """신규 작업자를 임시 비밀번호로 만든다. 첫 로그인 때 변경이 강제되고(must_change_password) 평문은 저장하지 않는다.
    돌려주는 값: (사용자 번호, 만료 시각). 'exists' = 이미 있는 계정, 'service' = 자동화 서비스 계정으로 예약된 이메일.
    호출하는 쪽이 라인 배정까지 한 트랜잭션으로 묶는다."""
    if email.lower() in service_emails():
        return "service"
    # 대소문자만 다른 중복 계정을 막는다. 같은 이메일을 동시에 발급해도 하나만 만들어지게 이메일별로 줄을 세운다
    conn.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (f"account:{email.lower()}",))
    if conn.execute("SELECT 1 FROM users WHERE lower(email) = lower(%s)", (email,)).fetchone():
        return "exists"
    return conn.execute(
        """
        INSERT INTO users (email, password_hash, role, must_change_password, temp_password_expires_at)
        VALUES (%s, %s, 'worker', true, now() + %s * interval '1 hour')
        RETURNING id, temp_password_expires_at
        """,
        (email, hash_password(password), TEMP_PASSWORD_HOURS),
    ).fetchone()


def register_worker(conn, invite_token: str, password_hash: str) -> int | None:
    token_hash = sha256(invite_token.encode("utf-8")).hexdigest()

    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE invitations
                SET used_at = now()
                WHERE token_hash = %s
                  AND used_at IS NULL
                  AND revoked_at IS NULL
                  AND expires_at > now()
                RETURNING email
                """,
                (token_hash,),
            )
            invitation = cur.fetchone()
            if invitation is None:
                return None

            email = invitation[0]
            cur.execute(
                """
                INSERT INTO users (email, password_hash, role)
                VALUES (%s, %s, 'worker')
                RETURNING id
                """,
                (email, password_hash),
            )
            user_id = cur.fetchone()[0]

    return user_id

def create_invitation(conn, admin_id: int, email: str) -> str | None:
    token = token_urlsafe(32)
    token_hash = sha256(token.encode("utf-8")).hexdigest()

    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO invitations (token_hash, email, created_by, expires_at)
                SELECT %s, %s, id, now() + interval '24 hours'
                FROM users
                WHERE id = %s AND role = 'admin' AND is_active = true
                RETURNING token_hash
                """,
                (token_hash, email, admin_id),
            )
            if cur.fetchone() is None:
                return None

    return token

def create_session(conn, user_id: int) -> str:
    token = token_urlsafe(32)
    token_hash = sha256(token.encode("utf-8")).hexdigest()

    with conn.transaction():
        conn.execute(
            """
            INSERT INTO sessions (token_hash, user_id, expires_at)
            VALUES (%s, %s, now() + interval '8 hours')
            """,
            (token_hash, user_id),
        )

    return token


def get_session_account(conn, session_token: str) -> tuple[int, str, bool] | None:
    """(번호, 역할, 비밀번호 변경 필요). 세 번째 값의 차단은 deps.py 가 한다."""
    token_hash = sha256(session_token.encode("utf-8")).hexdigest()

    with conn.transaction():
        return conn.execute(
            f"""
            SELECT users.id, users.role, {_MUST_CHANGE}
            FROM sessions
            JOIN users ON users.id = sessions.user_id
            WHERE sessions.token_hash = %s
              AND sessions.expires_at > now()
              AND users.is_active = true
            """,
            (token_hash,),
        ).fetchone()

def revoke_session(conn, session_token: str) -> None:
    token_hash = sha256(session_token.encode("utf-8")).hexdigest()

    with conn.transaction():
        conn.execute(
            "DELETE FROM sessions WHERE token_hash = %s",
            (token_hash,),
        )

def hash_password(password: str) -> str:
    return _password_hasher.hash(password)


def authenticate_user(conn, email: str, password: str) -> int | None:
    with conn.transaction():
        account = conn.execute(
            f"SELECT id, password_hash, {_TEMP_EXPIRED} FROM users WHERE email = %s AND is_active = true FOR UPDATE",
            (email,),
        ).fetchone()

    if account is None:
        _password_hasher.verify(password, _dummy_password_hash)
        return None

    user_id, stored_hash, expired = account
    if not _password_hasher.verify(password, stored_hash):
        return None
    if expired:   # 비밀번호가 맞을 때만 알린다 (계정 존재 여부를 드러내지 않게)
        raise TemporaryPasswordExpired

    return user_id


def change_password(
    conn,
    user_id: int,
    current_password: str,
    new_password: str,
) -> bool:
    with conn.transaction():
        row = conn.execute(
            """
            SELECT password_hash, to_jsonb(users) ? 'must_change_password'
            FROM users
            WHERE id = %s AND is_active = true
            FOR UPDATE
            """,
            (user_id,),
        ).fetchone()

        if row is None:
            return False

        if not _password_hasher.verify(current_password, row[0]):
            return False

        conn.execute(
            "UPDATE users SET password_hash = %s WHERE id = %s",
            (hash_password(new_password), user_id),
        )
        if row[1]:
            conn.execute("UPDATE users SET must_change_password = false, temp_password_expires_at = NULL WHERE id = %s", (user_id,))

        conn.execute(
            "DELETE FROM sessions WHERE user_id = %s",
            (user_id,),
        )

    return True
