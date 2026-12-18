-- TX07~09: 최종 판정 변경 추적 (최초 확정 · 재수정 · 취소). AI 원본(prediction, classifier_results)은 바꾸지 않는다.
BEGIN;

CREATE TABLE IF NOT EXISTS inference_review_changes (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id    uuid NOT NULL,
    changed_by    bigint REFERENCES users(id),
    changed_at    timestamptz NOT NULL DEFAULT now(),
    action        text NOT NULL CHECK (action IN ('finalize', 'revise', 'cancel')),
    before_label  text CHECK (before_label IN ('normal', 'defect')),
    before_defect_type text,
    before_boxes  jsonb,
    after_label   text CHECK (after_label IN ('normal', 'defect')),
    after_defect_type text,
    after_boxes   jsonb,
    reason        text CHECK (reason IS NULL OR length(reason) <= 500)
);
CREATE INDEX IF NOT EXISTS idx_review_changes_request ON inference_review_changes (request_id, changed_at DESC);

COMMIT;
