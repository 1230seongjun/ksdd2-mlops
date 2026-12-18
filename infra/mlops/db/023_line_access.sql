-- TX03~06: 등록 생산라인 · 작업자 라인 배정 · 판정자 기록
-- production_lines 와 line_id 컬럼은 이미 DEV DB 에 있다(저장소 SQL 에는 없었음). 같은 구조로 없을 때만 만든다.
BEGIN;

CREATE TABLE IF NOT EXISTS production_lines (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    code       text NOT NULL UNIQUE CHECK (btrim(code) <> ''),
    name       text NOT NULL CHECK (btrim(name) <> ''),
    is_active  boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE inference_requests
    ADD COLUMN IF NOT EXISTS line_id bigint REFERENCES production_lines(id);
ALTER TABLE inference_review_queue
    ADD COLUMN IF NOT EXISTS line_id bigint REFERENCES production_lines(id);
CREATE INDEX IF NOT EXISTS idx_inference_line_created ON inference_requests (line_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_review_queue_line_created ON inference_review_queue (line_id, created_at DESC);

-- 작업자별 접근 가능한 라인. 관리자는 배정 없이 모든 라인에 접근한다.
CREATE TABLE IF NOT EXISTS user_line_assignments (
    user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    line_id     bigint NOT NULL REFERENCES production_lines(id) ON DELETE CASCADE,
    assigned_by bigint REFERENCES users(id),
    assigned_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, line_id)
);
CREATE INDEX IF NOT EXISTS idx_line_assignments_line ON user_line_assignments (line_id);

-- 최종 판정을 누가 내렸는지 (AI 원본 판정 prediction 은 그대로 둔다)
ALTER TABLE inference_requests
    ADD COLUMN IF NOT EXISTS reviewed_by bigint REFERENCES users(id);

COMMIT;
