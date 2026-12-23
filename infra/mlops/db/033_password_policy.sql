-- 임시 비밀번호: 관리자가 발급하면 must_change_password = true, 본인이 바꾸면 false. 평문은 저장하지 않는다.
-- 기존 계정은 모두 기본값(false · NULL)이라 로그인에 영향이 없다. 자동화 계정 예외는 DB 가 아니라 서버 설정(SERVICE_ACCOUNT_EMAILS)이 정한다.
-- up.sh 와 Publisher 가 시작할 때마다 실행하므로, 이미 있으면 테이블을 잠그지 않는다.
-- 되돌리기: 이전 API 는 두 열을 읽지 않으므로 열을 남겨도 된다. 다만 이전 API 에서는 변경 강제와 만료가 적용되지 않는다.
DO $$
BEGIN
  IF (SELECT count(*) FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'users'
      AND column_name IN ('must_change_password', 'temp_password_expires_at')) < 2 THEN
    ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false,
                      ADD COLUMN IF NOT EXISTS temp_password_expires_at timestamptz;
  END IF;
END $$;
