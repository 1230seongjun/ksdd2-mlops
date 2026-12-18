-- TX29 · TX31 (기존 DB 전환용): 장애 이벤트 종류에 정책 복구 실행(recovery) · DMAIC 개선 기록(note) 추가.
-- 새 테이블 없음. 기존 행은 바뀌지 않는다 (허용 값만 넓힘). 여러 번 적용해도 결과가 같다.
-- 신규 구축은 schema.sql 이 이미 같은 제약을 만든다.
BEGIN;

ALTER TABLE incident_events
    DROP CONSTRAINT IF EXISTS incident_events_kind_check,
    ADD CONSTRAINT incident_events_kind_check CHECK (kind IN (
        'opened', 'repeated', 'escalated', 'acknowledged', 'resolved', 'reopened', 'change', 'recovery', 'note'));

COMMIT;
