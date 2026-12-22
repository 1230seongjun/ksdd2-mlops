-- 알림 관리: 업무 경보 규칙 · 시스템 기준값(alarm_rules)만 새로 만들고, 나머지는 기존 장애 테이블을 쓴다.
--   업무 경보가 울린 기록 = incidents (source = 'business')
--   규칙 변경 · 무음 · 교대 인수인계 기록 = incident_events (kind = 'alarm_*', 장애 번호 없이 저장. 고치거나 지울 수 없음)
-- up.sh 와 Publisher 가 시작할 때마다 실행하므로, 이미 바뀌어 있으면 테이블을 건드리지 않는다.
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('031_alarms'));

CREATE TABLE IF NOT EXISTS alarm_rules (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_alarm_rules_infra ON alarm_rules (name) WHERE team = 'infra' AND NOT config ? 'metric';   -- 기준값은 규칙마다 하나

-- 처음 한 번만. 첫 규칙은 지금까지 종 알림이 쓰던 불량률 기준이다. 지운 뒤에는 다시 만들지 않는다.
-- 정지 의심은 라인이 쉬는 동안에도 울리므로, 실제로 돌리는 라인에 맞춘 뒤 켠다
INSERT INTO alarm_rules (team, name, enabled, config)
SELECT 'factory', name, enabled, config::jsonb FROM (VALUES
    ('불량률 높음 (전체)', true, '{"metric": "defect", "line": "all", "op": ">=", "value": 30, "window": 60, "hold": 0, "min_count": 20, "severity": "warning", "action": "라인별 불량률을 확인하고 해당 라인에 알림"}'),
    ('2라인 불량률 높음', true, '{"metric": "defect", "line": "line-2", "op": ">=", "value": 25, "window": 30, "hold": 5, "min_count": 20, "severity": "warning", "action": "2라인 설비와 조명 상태를 확인하고 반장에게 보고"}'),
    ('2라인 정지 의심', false, '{"metric": "volume", "line": "line-2", "op": "<=", "value": 0, "window": 10, "hold": 0, "min_count": 0, "severity": "critical", "action": "2라인 컨베이어와 카메라 상태를 현장에서 확인"}'),
    ('판정 대기 많음', false, '{"metric": "review", "line": "all", "op": ">=", "value": 80, "window": 60, "hold": 10, "min_count": 0, "severity": "warning", "action": "판정 담당자 추가 배정"}')
) AS first_rules (name, enabled, config)
 WHERE NOT EXISTS (SELECT 1 FROM alarm_rules WHERE team = 'factory');

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'incidents'::regclass
                 AND conname = 'incidents_source_check' AND pg_get_constraintdef(oid) LIKE '%business%') THEN
    ALTER TABLE incidents DROP CONSTRAINT IF EXISTS incidents_source_check;
    ALTER TABLE incidents ADD CONSTRAINT incidents_source_check
      CHECK (source IN ('prometheus', 'kubernetes', 'storage', 'chaos', 'business'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'incident_events'::regclass
                 AND conname = 'incident_events_kind_check' AND pg_get_constraintdef(oid) LIKE '%alarm_rule%') THEN
    ALTER TABLE incident_events ALTER COLUMN incident_id DROP NOT NULL;
    ALTER TABLE incident_events DROP CONSTRAINT IF EXISTS incident_events_kind_check;
    ALTER TABLE incident_events ADD CONSTRAINT incident_events_kind_check CHECK (kind IN (
        'opened', 'repeated', 'escalated', 'acknowledged', 'resolved', 'reopened', 'change',
        'alarm_rule', 'alarm_silence', 'alarm_handover'));
    ALTER TABLE incident_events ADD CONSTRAINT incident_events_alarm_check
      CHECK ((incident_id IS NULL) = (kind IN ('alarm_rule', 'alarm_silence', 'alarm_handover')));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_incident_events_alarm ON incident_events (at DESC) WHERE incident_id IS NULL;

CREATE OR REPLACE FUNCTION keep_alarm_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '알림 변경 이력은 고치거나 지울 수 없습니다';
END $$;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'incident_events'::regclass AND tgname = 'keep_alarm_events') THEN
    CREATE TRIGGER keep_alarm_events BEFORE UPDATE OR DELETE ON incident_events
      FOR EACH ROW WHEN (OLD.incident_id IS NULL) EXECUTE FUNCTION keep_alarm_events();
  END IF;
END $$;

COMMIT;
