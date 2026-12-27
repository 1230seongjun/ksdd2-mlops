-- 라인 시뮬레이터 상태 보고 (heartbeat). 라인당 최신 1행만 둔다 (UPSERT).
-- 프로세스 실행 여부 · 입력 방식은 시뮬레이터만 알기 때문에 시뮬레이터가 보고하고 API 는 저장 · 전달만 한다.
-- 접수 일시정지(line_controls) · 마지막 접수(inspection_jobs)와는 별개 값이다.
-- 번호: 027 chaos_incidents · 028 llm_logs · 029 retrain (팀원 브랜치) 다음.
BEGIN;

CREATE TABLE IF NOT EXISTS line_heartbeats (
    line            text PRIMARY KEY,
    reported_at     timestamptz NOT NULL DEFAULT now(),
    configured_mode text CHECK (configured_mode IN ('auto', 'direct', 'hybrid')),
    effective_mode  text NOT NULL CHECK (effective_mode IN ('auto', 'direct', 'hybrid')),
    started_at      timestamptz,
    reporter_id     bigint REFERENCES users(id) ON DELETE SET NULL
);

COMMIT;
