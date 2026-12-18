-- TX27 Incident Manager: Prometheus 경보 · K8s Warning 이벤트 · 저장 공간 임계를 하나의 장애 기록으로 묶는다.
-- 같은 원인(fingerprint)이 열려 있는 동안에는 새로 만들지 않고 occurrences · last_seen_at 만 올린다 (부분 유일 인덱스).
-- 사실(facts) · 추정 원인(suspected) · 미확인(unverified)을 나눠 저장한다. TX28(LLM) · TX29(정책 복구)가 이 구조를 입력으로 쓴다.
BEGIN;

CREATE TABLE IF NOT EXISTS incidents (
    id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    fingerprint     text NOT NULL,
    source          text NOT NULL CHECK (source IN ('prometheus', 'kubernetes', 'storage')),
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_incidents_open ON incidents (fingerprint) WHERE status <> 'resolved';
CREATE INDEX IF NOT EXISTS idx_incidents_recent ON incidents (detected_at DESC);

CREATE TABLE IF NOT EXISTS incident_events (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    incident_id bigint NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
    at          timestamptz NOT NULL DEFAULT now(),
    kind        text NOT NULL CHECK (kind IN ('opened', 'repeated', 'escalated', 'acknowledged', 'resolved', 'reopened', 'change')),
    actor       bigint REFERENCES users(id),
    detail      jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_incident_events ON incident_events (incident_id, at);

COMMIT;
