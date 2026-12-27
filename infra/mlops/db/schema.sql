-- 불량제로 inference DB 최종 스키마 (신규 구축 전용, DEV · STAGE 공통).
-- 빈 DB 에 이 파일 하나로 최종 테이블 · 제약 · 인덱스를 만든다. ALTER 를 쌓아 올리지 않는다.
-- 적용 순서: schema.sql → 003_grafana_reader.sql (→ STAGE 는 deploy/base/db/900_owner.sql)
--   DEV: containers/db/10-inference.sh (db 이미지 최초 기동) · STAGE: deploy/base/postgres.yaml postInitApplicationSQLRefs
-- 기존 DB 전환은 번호 마이그레이션(004~026, 모두 IF NOT EXISTS · 멱등)이 맡는다. 두 경로의 결과가 같아야 한다:
--   컬럼 순서 · 제약 이름 · 인덱스 이름을 마이그레이션 체인 결과와 맞췄다 (pg_dump -s 비교로 확인).
--   DEV: infra/local/up.sh upgrade_inference_db · STAGE: deploy/features/async/publisher.yaml initContainer
-- 권한(003 grafana_reader)과 소유자(900_owner)는 환경별 설정이라 여기 넣지 않는다.
-- 초기 데이터 없음: 관리자 계정은 앱 bootstrap, 생산라인은 관리자 화면(라인 관리)에서 등록한다.
-- 마지막 반영 마이그레이션: 026. 새 컬럼 · 테이블은 이 파일과 번호 마이그레이션에 함께 넣는다.
BEGIN;

-- 계정 · 초대 · 세션 (002, 022, 025)
CREATE TABLE users (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    email         text NOT NULL UNIQUE,
    password_hash text NOT NULL,
    role          text NOT NULL CHECK (role IN ('admin', 'worker')),
    created_at    timestamptz NOT NULL DEFAULT now(),
    is_active     boolean NOT NULL DEFAULT true,
    last_login_at timestamptz,
    must_change_password     boolean NOT NULL DEFAULT false,   -- 관리자 발급 임시 비밀번호 (033)
    temp_password_expires_at timestamptz
);

CREATE TABLE invitations (
    token_hash text PRIMARY KEY,
    email      text NOT NULL,
    created_by bigint NOT NULL REFERENCES users(id),
    expires_at timestamptz NOT NULL,
    used_at    timestamptz,
    revoked_at timestamptz,
    id         bigint GENERATED ALWAYS AS IDENTITY
);
CREATE UNIQUE INDEX idx_invitations_id ON invitations (id);

CREATE TABLE sessions (
    token_hash text PRIMARY KEY,
    user_id    bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);

-- 생산라인 · 작업자 배정 (023)
CREATE TABLE production_lines (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    code       text NOT NULL UNIQUE CHECK (btrim(code) <> ''),
    name       text NOT NULL CHECK (btrim(name) <> ''),
    is_active  boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_line_assignments (
    user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    line_id     bigint NOT NULL REFERENCES production_lines(id) ON DELETE CASCADE,
    assigned_by bigint REFERENCES users(id),
    assigned_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, line_id)
);
CREATE INDEX idx_line_assignments_line ON user_line_assignments (line_id);

CREATE TABLE line_controls (
    line       text PRIMARY KEY,
    stopped    boolean NOT NULL DEFAULT false,
    updated_by bigint REFERENCES users(id),
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 검사 이력 · 모델 결과 (001, 002, 004, 005, 023)
CREATE TABLE inference_requests (
    id                   uuid PRIMARY KEY,
    created_at           timestamptz NOT NULL DEFAULT now(),
    filename             text NOT NULL,
    model_choice         text NOT NULL CHECK (model_choice IN ('champion', 'challenger')),
    prediction           text NOT NULL CHECK (prediction IN ('normal', 'defect')),
    total_latency_ms     integer,
    reviewed_label       text,
    reviewed_at          timestamptz,
    user_id              bigint REFERENCES users(id),
    review_status        text NOT NULL DEFAULT 'not_required'
        CHECK (review_status IN ('not_required', 'pending', 'finalized', 'cancelled')),
    reviewed_defect_type text CHECK (reviewed_defect_type IN ('brown', 'black', 'blue', 'surface')),
    reviewed_boxes       jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(reviewed_boxes) = 'array'),
    line_id              bigint REFERENCES production_lines(id),
    reviewed_by          bigint REFERENCES users(id),
    CONSTRAINT inference_final_review_required_fields CHECK (
        review_status <> 'finalized' OR (
            reviewed_label IS NOT NULL AND reviewed_at IS NOT NULL AND (
                (reviewed_label = 'normal' AND reviewed_defect_type IS NULL
                    AND jsonb_array_length(reviewed_boxes) = 0)
                OR (reviewed_label = 'defect' AND reviewed_defect_type IS NOT NULL)
            )
        )
    )
);
CREATE INDEX idx_inference_created_at ON inference_requests (created_at);
CREATE INDEX idx_inference_prediction ON inference_requests (prediction);
CREATE INDEX idx_inference_requests_user_created ON inference_requests (user_id, created_at DESC);
CREATE INDEX idx_inference_line_created ON inference_requests (line_id, created_at DESC);

CREATE TABLE detector_results (
    request_id    uuid PRIMARY KEY REFERENCES inference_requests(id) ON DELETE CASCADE,
    model_name    text NOT NULL,
    model_version integer NOT NULL,
    anomaly_score double precision NOT NULL,
    is_defect     boolean NOT NULL,
    latency_ms    integer,
    threshold     double precision
);
CREATE INDEX idx_detector_model_version ON detector_results (model_version);

CREATE TABLE classifier_results (
    request_id    uuid PRIMARY KEY REFERENCES inference_requests(id) ON DELETE CASCADE,
    model_name    text NOT NULL,
    model_version integer NOT NULL,
    defect_type   text CHECK (defect_type IN ('brown', 'black', 'blue', 'surface')),
    confidence    double precision CHECK (confidence BETWEEN 0 AND 1),
    regions       jsonb NOT NULL DEFAULT '[]'::jsonb,
    latency_ms    integer
);
CREATE INDEX idx_classifier_defect_type ON classifier_results (defect_type);
CREATE INDEX idx_classifier_model_version ON classifier_results (model_version);

-- 재검토 대기 · 최종 판정 변경 이력 (004, 023, 024)
CREATE TABLE inference_review_queue (
    request_id   uuid PRIMARY KEY,
    user_id      bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at   timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    payload      jsonb,
    cancelled_at timestamptz,
    line_id      bigint REFERENCES production_lines(id),
    CHECK (
        (cancelled_at IS NULL AND payload IS NOT NULL AND jsonb_typeof(payload) = 'object')
        OR (cancelled_at IS NOT NULL AND payload IS NULL)
    )
);
CREATE INDEX idx_review_queue_line_created ON inference_review_queue (line_id, created_at DESC);

CREATE TABLE inference_review_changes (
    id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id         uuid NOT NULL,
    changed_by         bigint REFERENCES users(id),
    changed_at         timestamptz NOT NULL DEFAULT now(),
    action             text NOT NULL CHECK (action IN ('finalize', 'revise', 'cancel')),
    before_label       text CHECK (before_label IN ('normal', 'defect')),
    before_defect_type text,
    before_boxes       jsonb,
    after_label        text CHECK (after_label IN ('normal', 'defect')),
    after_defect_type  text,
    after_boxes        jsonb,
    reason             text CHECK (reason IS NULL OR length(reason) <= 500)
);
CREATE INDEX idx_review_changes_request ON inference_review_changes (request_id, changed_at DESC);

-- 비동기 검사 작업 · Outbox (020, 021)
CREATE TABLE inspection_jobs (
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
CREATE INDEX inspection_jobs_status_idx ON inspection_jobs (status, created_at);
CREATE INDEX inspection_jobs_lease_idx ON inspection_jobs (lease_until) WHERE status = 'RUNNING';

CREATE TABLE inspection_outbox (
    id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    job_id           uuid NOT NULL REFERENCES inspection_jobs(job_id) ON DELETE CASCADE,
    attempt_no       integer NOT NULL CHECK (attempt_no >= 1),
    created_at       timestamptz NOT NULL DEFAULT now(),
    available_at     timestamptz NOT NULL DEFAULT now(),
    published_at     timestamptz,
    publish_attempts integer NOT NULL DEFAULT 0 CHECK (publish_attempts >= 0),
    last_error       text,
    UNIQUE (job_id, attempt_no)
);
CREATE INDEX inspection_outbox_pending_idx ON inspection_outbox (available_at, id) WHERE published_at IS NULL;

-- 장애 기록 (026 · 027). 업무 경보와 알림 변경 이력도 여기에 남긴다 (031)
CREATE TABLE incidents (
    id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    fingerprint     text NOT NULL,
    source          text NOT NULL CHECK (source IN ('prometheus', 'kubernetes', 'storage', 'chaos', 'business')),
    rules           text[] NOT NULL DEFAULT '{}',
    severity        text NOT NULL CHECK (severity IN ('critical', 'warning')),
    status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
    title           text NOT NULL,
    target          jsonb NOT NULL,
    stage           text,
    impact          jsonb NOT NULL DEFAULT '{}',
    started_at      timestamptz NOT NULL,
    detected_at     timestamptz NOT NULL DEFAULT now(),
    acknowledged_at timestamptz,
    acknowledged_by bigint REFERENCES users(id),
    resolved_at     timestamptz,
    last_seen_at    timestamptz NOT NULL DEFAULT now(),
    occurrences     integer NOT NULL DEFAULT 1,
    facts           jsonb NOT NULL DEFAULT '[]',
    suspected       jsonb NOT NULL DEFAULT '[]',
    unverified      jsonb NOT NULL DEFAULT '[]'
);
CREATE UNIQUE INDEX uq_incidents_open ON incidents (fingerprint) WHERE status <> 'resolved';
CREATE INDEX idx_incidents_recent ON incidents (detected_at DESC);

CREATE TABLE incident_events (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    incident_id bigint REFERENCES incidents(id) ON DELETE CASCADE,
    at          timestamptz NOT NULL DEFAULT now(),
    kind        text NOT NULL,
    actor       bigint REFERENCES users(id),
    detail      jsonb NOT NULL DEFAULT '{}',
    CONSTRAINT incident_events_kind_check CHECK (kind IN (
        'opened', 'repeated', 'escalated', 'acknowledged', 'resolved', 'reopened', 'change',
        'alarm_rule', 'alarm_silence', 'alarm_handover')),
    CONSTRAINT incident_events_alarm_check
        CHECK ((incident_id IS NULL) = (kind IN ('alarm_rule', 'alarm_silence', 'alarm_handover')))
);
CREATE INDEX idx_incident_events ON incident_events (incident_id, at);
CREATE INDEX idx_incident_events_alarm ON incident_events (at DESC) WHERE incident_id IS NULL;

-- LLM 도우미 기록 (028_llm_logs.sql)
CREATE TABLE llm_logs (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    user_id    bigint REFERENCES users(id) ON DELETE SET NULL,
    kind       text NOT NULL CHECK (kind IN ('analyze', 'check')),
    line       text,
    question   text NOT NULL,
    answer     text NOT NULL DEFAULT '',
    status     text NOT NULL CHECK (status IN ('ok', 'error', 'aborted')),
    error      text
);
CREATE INDEX idx_llm_logs_recent ON llm_logs (created_at DESC);

-- 분석 LLM 탭에서 고친 runbook 항목 (032_runbook.sql)
CREATE TABLE runbook_items (
    id         text PRIMARY KEY,
    item       jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by bigint REFERENCES users(id) ON DELETE SET NULL
);

-- 재학습 일정 · 실행 기록 · 모델 승격 (029_retrain.sql)
-- 일정: 일별(가벼운 학습) · 주별(정식 후보) 두 줄. 처음에는 꺼진 채로 만든다
CREATE TABLE retrain_schedules (
    kind       text PRIMARY KEY CHECK (kind IN ('daily', 'weekly')),
    enabled    boolean NOT NULL DEFAULT false,
    run_time   time NOT NULL,                                     -- 서울 시각
    weekday    smallint CHECK (weekday BETWEEN 0 AND 6),          -- 주별만 (0 = 월요일)
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by bigint REFERENCES users(id) ON DELETE SET NULL
);
INSERT INTO retrain_schedules (kind, run_time, weekday) VALUES
    ('daily', '02:00', NULL),
    ('weekly', '03:00', 5);

-- 실행 기록: 일정이나 버튼으로 학습을 한 번 시킬 때마다 한 줄. trainer 가 다시 시작돼도 기록은 남는다
CREATE TABLE retrain_runs (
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
CREATE INDEX idx_retrain_runs_recent ON retrain_runs (created_at DESC);

-- 모델 승격: 카나리(모델 서버 1대만 새 모델) → 비교 → 확정 또는 취소, 되돌리기
CREATE TABLE model_rollouts (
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
CREATE UNIQUE INDEX uq_model_rollouts_canary ON model_rollouts ((true)) WHERE status = 'canary';
CREATE INDEX idx_model_rollouts_recent ON model_rollouts (started_at DESC);

-- 라인 시뮬레이터 상태 보고 (030_line_heartbeats.sql). 라인당 최신 1행 (UPSERT)
-- 프로세스 실행 여부 · 입력 방식은 시뮬레이터만 알기 때문에 시뮬레이터가 보고하고 API 는 저장 · 전달만 한다
CREATE TABLE line_heartbeats (
    line            text PRIMARY KEY,
    reported_at     timestamptz NOT NULL DEFAULT now(),
    configured_mode text CHECK (configured_mode IN ('auto', 'direct', 'hybrid')),
    effective_mode  text NOT NULL CHECK (effective_mode IN ('auto', 'direct', 'hybrid')),
    started_at      timestamptz,
    reporter_id     bigint REFERENCES users(id) ON DELETE SET NULL
);

-- 알림 관리: 업무 경보 규칙 · 시스템 기준값 (031_alarms.sql)
CREATE TABLE alarm_rules (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    team          text NOT NULL CHECK (team IN ('factory', 'infra')),
    name          text NOT NULL CHECK (btrim(name) <> ''),          -- 기준값 행은 Prometheus 규칙 이름
    enabled       boolean NOT NULL DEFAULT true,
    config        jsonb NOT NULL DEFAULT '{}',                      -- 화면에서 만든 규칙: metric · 기준 · 할 일, 기준값 행: threshold
    pending_since timestamptz,                                      -- 조건을 넘기 시작한 시각 (지속 시간 계산)
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    updated_by    bigint REFERENCES users(id) ON DELETE SET NULL,
    deleted_at    timestamptz
);
CREATE UNIQUE INDEX uq_alarm_rules_infra ON alarm_rules (name) WHERE team = 'infra' AND NOT config ? 'metric';   -- 기준값은 규칙마다 하나
INSERT INTO alarm_rules (team, name, enabled, config)
SELECT 'factory', name, enabled, config::jsonb FROM (VALUES
    ('불량률 높음 (전체)', true, '{"metric": "defect", "line": "all", "op": ">=", "value": 30, "window": 60, "hold": 0, "min_count": 20, "severity": "warning", "action": "라인별 불량률을 확인하고 해당 라인에 알림"}'),
    ('2라인 불량률 높음', true, '{"metric": "defect", "line": "line-2", "op": ">=", "value": 25, "window": 30, "hold": 5, "min_count": 20, "severity": "warning", "action": "2라인 설비와 조명 상태를 확인하고 반장에게 보고"}'),
    ('2라인 정지 의심', false, '{"metric": "volume", "line": "line-2", "op": "<=", "value": 0, "window": 10, "hold": 0, "min_count": 0, "severity": "critical", "action": "2라인 컨베이어와 카메라 상태를 현장에서 확인"}'),
    ('판정 대기 많음', false, '{"metric": "review", "line": "all", "op": ">=", "value": 80, "window": 60, "hold": 10, "min_count": 0, "severity": "warning", "action": "판정 담당자 추가 배정"}')
) AS first_rules (name, enabled, config);

-- 규칙 변경 · 무음 · 인수인계 기록(incident_events 의 alarm_*)은 고치거나 지울 수 없다
CREATE FUNCTION keep_alarm_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '알림 변경 이력은 고치거나 지울 수 없습니다';
END $$;
CREATE TRIGGER keep_alarm_events BEFORE UPDATE OR DELETE ON incident_events
  FOR EACH ROW WHEN (OLD.incident_id IS NULL) EXECUTE FUNCTION keep_alarm_events();

COMMIT;
