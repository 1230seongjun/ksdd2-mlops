-- 라인 정지 상태 (라인 모니터의 정지/재개 버튼)
CREATE TABLE IF NOT EXISTS line_controls (
    line       text PRIMARY KEY,
    stopped    boolean NOT NULL DEFAULT false,
    updated_by bigint REFERENCES users(id),
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
