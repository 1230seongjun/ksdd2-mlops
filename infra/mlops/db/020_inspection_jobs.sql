-- 비동기 검사 작업 (준환님 006 + 008 을 합침). 이미 있는 DB 에도 여러 번 적용할 수 있다.
-- job_id 는 검사 요청 ID(inference_requests.id)와 같은 값을 쓴다. 작업을 등록할 때는 검사 결과가 아직 없어서 FK 는 걸지 않는다.
-- 검사 결과는 여기에 두지 않는다. 완료할 때 기존 검사 결과 테이블(재검토가 필요하면 inference_review_queue)에 저장한다.
BEGIN;

CREATE TABLE IF NOT EXISTS inspection_jobs (
    job_id         uuid PRIMARY KEY,
    user_id        bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    filename       text NOT NULL,
    content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
    status         text NOT NULL CHECK (status IN ('PENDING', 'QUEUED', 'RUNNING', 'COMPLETED', 'RETRY_WAIT', 'FAILED')),
    attempt_count  integer NOT NULL DEFAULT 0,
    max_attempts   integer NOT NULL DEFAULT 3,
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now(),
    started_at     timestamptz,
    completed_at   timestamptz,
    next_retry_at  timestamptz,
    last_error     text,
    lease_until    timestamptz,
    claim_token    uuid,
    CHECK (max_attempts >= 1 AND attempt_count BETWEEN 0 AND max_attempts),
    CHECK ((status = 'COMPLETED') = (completed_at IS NOT NULL)),
    CHECK ((status = 'RUNNING') = (lease_until IS NOT NULL)),
    CHECK ((status = 'RUNNING') = (claim_token IS NOT NULL)),
    CHECK ((status = 'RETRY_WAIT') = (next_retry_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS inspection_jobs_status_idx ON inspection_jobs (status, created_at);
CREATE INDEX IF NOT EXISTS inspection_jobs_lease_idx ON inspection_jobs (lease_until) WHERE status = 'RUNNING';

COMMIT;
