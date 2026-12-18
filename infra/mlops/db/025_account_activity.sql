-- TX04 후속: 계정 관리 화면의 마지막 로그인. 로그인 성공 시 routes/auth.py 가 기록한다.
-- 적용 전 기록: 남아 있는 세션(만료 = 생성 + 8시간)에서만 역산한다. 세션이 없던 계정은 NULL (= 기록 없음).
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at timestamptz;

UPDATE users u
   SET last_login_at = s.created
  FROM (SELECT user_id, max(expires_at) - interval '8 hours' AS created FROM sessions GROUP BY user_id) s
 WHERE s.user_id = u.id AND u.last_login_at IS NULL;
