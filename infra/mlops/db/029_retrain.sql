-- 재학습 일정 · 실행 기록 · 모델 승격(카나리) 기록. 화면은 재학습 탭, 코드는 serving/api/retrain_engine.py.
-- retrain 피처가 api 파드를 띄울 때마다 실행하므로, 이미 있으면 그대로 둔다.
BEGIN;
-- api 파드 여러 개가 동시에 떠도 한 번에 하나만 만든다
SELECT pg_advisory_xact_lock(hashtext('029_retrain'));

-- 일정: 일별(가벼운 학습) · 주별(정식 후보) 두 줄. 처음에는 꺼진 채로 만든다
CREATE TABLE IF NOT EXISTS retrain_schedules (
    kind       text PRIMARY KEY CHECK (kind IN ('daily', 'weekly')),
    enabled    boolean NOT NULL DEFAULT false,
    run_time   time NOT NULL,                                     -- 서울 시각
    weekday    smallint CHECK (weekday BETWEEN 0 AND 6),          -- 주별만 (0 = 월요일)
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by bigint REFERENCES users(id) ON DELETE SET NULL
);
INSERT INTO retrain_schedules (kind, run_time, weekday) VALUES
    ('daily', '02:00', NULL),
    ('weekly', '03:00', 5)
ON CONFLICT (kind) DO NOTHING;

-- 실행 기록: 일정이나 버튼으로 학습을 한 번 시킬 때마다 한 줄. trainer 가 다시 시작돼도 기록은 남는다
CREATE TABLE IF NOT EXISTS retrain_runs (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind         text NOT NULL CHECK (kind IN ('daily', 'weekly')),
    trigger      text NOT NULL CHECK (trigger IN ('schedule', 'manual')),
    due_at       timestamptz,                                     -- 일정 실행의 예정 시각 (같은 일정이 두 번 돌지 않게)
    status       text NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'skipped')),
    steps        jsonb NOT NULL DEFAULT '[]',                     -- 단계별 상태 (화면의 흐름)
    jobs         jsonb NOT NULL DEFAULT '{}',                     -- 모델별 trainer 작업 · 점수 · 등록 결과
    message      text,
    requested_by bigint REFERENCES users(id) ON DELETE SET NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    started_at   timestamptz,
    finished_at  timestamptz,
    UNIQUE (kind, due_at)
);
CREATE INDEX IF NOT EXISTS idx_retrain_runs_recent ON retrain_runs (created_at DESC);

-- 모델 승격: 카나리(모델 서버 1대만 새 모델) → 비교 → 확정 또는 취소, 되돌리기
CREATE TABLE IF NOT EXISTS model_rollouts (
    id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    status           text NOT NULL CHECK (status IN ('canary', 'promoted', 'aborted', 'rolled_back')),
    detector_from    integer,
    detector_to      integer,
    classifier_from  integer,
    classifier_to    integer,
    started_at       timestamptz NOT NULL DEFAULT now(),
    decide_at        timestamptz,                                 -- 카나리를 판단할 시각
    finished_at      timestamptz,
    result           jsonb NOT NULL DEFAULT '{}',                 -- 카나리 · 기존 모델 비교 지표
    reason           text,
    requested_by     bigint REFERENCES users(id) ON DELETE SET NULL
);
-- 카나리는 한 번에 하나만
CREATE UNIQUE INDEX IF NOT EXISTS uq_model_rollouts_canary ON model_rollouts ((true)) WHERE status = 'canary';
CREATE INDEX IF NOT EXISTS idx_model_rollouts_recent ON model_rollouts (started_at DESC);

COMMIT;
