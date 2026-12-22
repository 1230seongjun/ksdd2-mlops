-- runbook 항목: 분석 LLM 탭에서 고치거나 새로 만든 것만 둔다. 기본 항목은 serving/api/runbook.json 이고, id 가 같으면 이 표의 내용을 쓴다.
-- 행을 지우면 기본 항목은 처음 내용으로 돌아가고, 새로 만든 항목은 없어진다. llm 피처가 api 파드를 띄울 때마다 실행하므로, 이미 있으면 그대로 둔다.
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('032_runbook'));

CREATE TABLE IF NOT EXISTS runbook_items (
    id         text PRIMARY KEY,                                   -- runbook.json 의 id, 새 항목은 custom-…
    item       jsonb NOT NULL,                                     -- {name, match, log, cause, steps, checked}
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by bigint REFERENCES users(id) ON DELETE SET NULL
);

COMMIT;
