-- LLM 도우미 기록: 누가 언제 무엇을 물었고 LLM 이 무엇이라 답했는지 남긴다 (질문 한 번 = 한 행).
-- llm 피처가 api 파드를 띄울 때마다 실행하므로, 이미 있으면 그대로 둔다. 계정을 지워도 기록은 남는다 (user_id → NULL).
BEGIN;
-- api 파드 여러 개가 동시에 떠도 한 번에 하나만 만든다 (CREATE ... IF NOT EXISTS 도 동시에 돌면 충돌할 수 있다)
SELECT pg_advisory_xact_lock(hashtext('028_llm_logs'));

CREATE TABLE IF NOT EXISTS llm_logs (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    user_id    bigint REFERENCES users(id) ON DELETE SET NULL,
    kind       text NOT NULL CHECK (kind IN ('analyze', 'check')),   -- 대화창 질문 · '달라진 점 확인'
    line       text,                                                 -- 대상 라인 (전체면 NULL)
    question   text NOT NULL,                                        -- 입력한 질문, 버튼이면 버튼 이름
    answer     text NOT NULL DEFAULT '',                             -- 끊기면 거기까지 나온 답
    status     text NOT NULL CHECK (status IN ('ok', 'error', 'aborted')),
    error      text
);
CREATE INDEX IF NOT EXISTS idx_llm_logs_recent ON llm_logs (created_at DESC);

COMMIT;
