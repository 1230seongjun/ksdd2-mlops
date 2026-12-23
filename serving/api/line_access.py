"""생산라인 등록 · 작업자 라인 배정 · 라인별 접근 확인 (TX03~06).

라인 식별: 라인 시뮬레이터가 올리는 파일명 앞부분 `line-N/` 이 production_lines.code 와 같다.
관리자는 모든 라인, 작업자는 배정된 활성 라인만 접근한다. 라인이 아닌 수동 검사 기록은 본인(또는 관리자)만 접근한다.
"""
import re
from datetime import datetime, timedelta, timezone

from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

LINE_CODE = re.compile(r"line-[0-9]{1,3}")
LINE_PREFIX = r"^line-[0-9]+/"


def manual_filename(filename: str | None) -> str:
    """수동 검사 파일명에서 경로를 뗀다. 'line-N/' 접두사로 라인 기록을 흉내 낼 수 없게 한다."""
    return (filename or "").replace("\\", "/").rsplit("/", 1)[-1]


def line_of(filename: str | None) -> str | None:
    if not filename or "/" not in filename:
        return None
    code = filename.split("/", 1)[0]
    return code if LINE_CODE.fullmatch(code) else None


def allowed_lines(conn, user_id: int, role: str) -> list[str] | None:
    """접근 가능한 라인 코드 목록. 관리자는 None(제한 없음)."""
    if role == "admin":
        return None
    rows = conn.execute(
        "SELECT pl.code FROM user_line_assignments AS a JOIN production_lines AS pl ON pl.id = a.line_id "
        " WHERE a.user_id = %s AND pl.is_active ORDER BY pl.code", (user_id,)).fetchall()
    return [code for (code,) in rows]


def can_access_line(codes: list[str] | None, line: str) -> bool:
    return codes is None or line in codes


def record_owner(conn, request_id, user_id: int, role: str, codes: list[str] | None) -> int | None:
    """검사 기록에 접근할 수 있으면 기록을 만든 사용자 ID, 아니면 None."""
    row = conn.execute(
        "SELECT user_id, filename FROM inference_requests WHERE id = %(id)s "
        "UNION ALL SELECT user_id, payload->>'filename' FROM inference_review_queue WHERE request_id = %(id)s "
        "LIMIT 1", {"id": request_id}).fetchone()
    if row is None:
        return None
    owner, filename = row
    line = line_of(filename)
    # 라인 기록은 소유자와 관계없이 라인 배정으로만, 라인이 아닌 수동 검사 기록은 본인만 (관리자는 전체)
    if role == "admin" or (line is not None and line in (codes or [])) or (line is None and owner == user_id):
        return owner
    return None


# 검사 한 건의 저장된 단계 기록. 확정 기록과 판정 대기 기록은 저장 위치가 달라 같은 모양으로 합친다
TRACE_RESULT = """
    SELECT r.filename, r.created_at, r.prediction, r.total_latency_ms, r.model_choice, r.review_status,
           r.reviewed_label, r.reviewed_defect_type, r.reviewed_at,
           json_build_object('model_name', d.model_name, 'anomaly_score', d.anomaly_score, 'threshold', d.threshold,
                             'is_defect', d.is_defect, 'latency_ms', d.latency_ms) AS detector,
           CASE WHEN c.request_id IS NOT NULL THEN json_build_object('model_name', c.model_name, 'defect_type', c.defect_type,
                             'confidence', c.confidence, 'regions', c.regions, 'latency_ms', c.latency_ms) END AS classifier
      FROM inference_requests AS r
      LEFT JOIN detector_results AS d ON d.request_id = r.id
      LEFT JOIN classifier_results AS c ON c.request_id = r.id
     WHERE r.id = %(id)s
    UNION ALL
    SELECT payload->>'filename', created_at, payload->>'prediction', (payload->>'total_latency_ms')::int, payload->>'model_choice',
           'pending', NULL, NULL, NULL, (payload->'detector')::json, NULLIF(payload->'classifier', 'null'::jsonb)::json
      FROM inference_review_queue WHERE request_id = %(id)s AND payload IS NOT NULL
"""


def inspection_trace(conn, request_id, user_id: int, role: str, codes: list[str] | None) -> dict | None:
    """검사 ID 하나의 접수 → 큐 전달 → 처리 → 결과를 저장된 값만으로 돌려준다. 저장되지 않은 단계 시각은 만들지 않는다.
    작업 기록(inspection_jobs)은 완료 1일 뒤 정리되므로 job 이 None 일 수 있다. 권한은 검사 기록과 같다 (record_owner)."""
    job = None
    with conn.cursor(row_factory=dict_row) as cur:
        if cur.execute("SELECT to_regclass('inspection_jobs') AS t").fetchone()["t"] is not None:
            job = cur.execute(
                "SELECT j.user_id, j.filename, j.status, j.attempt_count, j.max_attempts, j.created_at, j.started_at, j.completed_at, "
                "       j.next_retry_at, (SELECT o.published_at FROM inspection_outbox AS o WHERE o.job_id = j.job_id "
                "                          ORDER BY o.attempt_no DESC LIMIT 1) AS published_at "
                "  FROM inspection_jobs AS j WHERE j.job_id = %s", (request_id,)).fetchone()
        result = cur.execute(TRACE_RESULT, {"id": request_id}).fetchone()
    if record_owner(conn, request_id, user_id, role, codes) is None:
        # 아직 결과가 없는 작업: 같은 규칙을 작업 기록의 라인 · 접수 계정에 적용한다
        if result is not None or job is None:
            return None
        line = line_of(job["filename"])
        if not (role == "admin" or (line in (codes or []) if line else job["user_id"] == user_id)):
            return None
    filename = (result or job or {}).get("filename")
    if filename is None:
        return None
    if job:
        job = {k: v for k, v in job.items() if k not in ("user_id", "filename")}
    if result:
        result.pop("filename")
    return {"id": str(request_id), "line": line_of(filename), "filename": filename, "job": job, "result": result}


def set_reviewer(conn, request_id, reviewer_id: int) -> None:
    conn.execute(
        "UPDATE inference_requests SET reviewed_by = %s WHERE id = %s AND review_status = 'finalized'",
        (reviewer_id, request_id))


# ---------------------------------------------------------------- 라인 현황 · 피드

# 확정된 기록(inference_requests)과 판정 대기(inference_review_queue)를 같은 모양으로 합친다.
# status: normal | defect | untyped(유형 없음) | review(유형은 있으나 위치 없음)
# anomaly_threshold: 1차 탐지 임계값 (V5 추가 열, 맨 끝에 붙여 기존 열 순서를 바꾸지 않는다)
LINE_EVENTS = """
    SELECT r.id, split_part(r.filename, '/', 1) AS line, r.filename, r.created_at,
           r.prediction AS ai_prediction, COALESCE(r.reviewed_label, r.prediction) AS status,
           d.anomaly_score, c.defect_type AS ai_defect_type,
           CASE WHEN r.reviewed_label = 'normal' THEN NULL ELSE COALESCE(r.reviewed_defect_type, c.defect_type) END AS defect_type,
           c.regions, r.reviewed_boxes, r.review_status, r.reviewed_at, r.model_choice,
           split_part(u.email, '@', 1) AS reviewer, false AS review_required,
           d.threshold AS anomaly_threshold
      FROM inference_requests AS r
      LEFT JOIN detector_results AS d ON d.request_id = r.id
      LEFT JOIN classifier_results AS c ON c.request_id = r.id
      LEFT JOIN users AS u ON u.id = r.reviewed_by
     WHERE r.filename ~ %(pattern)s AND r.created_at > %(after)s
       AND r.review_status IN ('not_required', 'finalized')
    UNION ALL
    SELECT q.request_id, split_part(q.payload->>'filename', '/', 1), q.payload->>'filename', q.created_at,
           q.payload->>'prediction',
           CASE WHEN q.payload->'classifier'->>'defect_type' IS NULL THEN 'untyped' ELSE 'review' END,
           (q.payload->'detector'->>'anomaly_score')::double precision,
           q.payload->'classifier'->>'defect_type', q.payload->'classifier'->>'defect_type',
           q.payload->'classifier'->'regions', '[]'::jsonb, 'pending', NULL, q.payload->>'model_choice',
           NULL, true, (q.payload->'detector'->>'threshold')::double precision
      FROM inference_review_queue AS q
     WHERE q.payload IS NOT NULL AND q.payload->>'filename' ~ %(pattern)s AND q.created_at > %(after)s
"""


RECENT_MINUTES = 5   # 분석 LLM 의 불량률 기간. 10분 평균은 갑자기 오른 불량이 앞선 정상 사진에 묻힌다


def list_line_summary(conn, minutes: int, codes: list[str] | None):
    """라인별 건수. 조건은 LINE_EVENTS 와 같지만 세는 데 필요한 열만 읽는다 (하루치에 점수 · 결함 위치까지 붙이면 10초 넘게 걸린다)."""
    now = datetime.now(timezone.utc)
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            WITH events AS (
                     SELECT split_part(filename, '/', 1) AS line, created_at,
                            COALESCE(reviewed_label, prediction) = 'defect' AS defect, false AS review_required
                       FROM inference_requests
                      WHERE filename ~ %(pattern)s AND created_at > %(after)s
                        AND review_status IN ('not_required', 'finalized')
                     UNION ALL
                     SELECT split_part(payload->>'filename', '/', 1), created_at, false, true
                       FROM inference_review_queue
                      WHERE payload IS NOT NULL AND payload->>'filename' ~ %(pattern)s AND created_at > %(after)s),
                 seen AS (SELECT line, max(created_at) AS last_seen,
                                 count(*) FILTER (WHERE created_at >= %(window)s) AS processed,
                                 count(*) FILTER (WHERE created_at >= %(window)s AND defect) AS defects,
                                 count(*) FILTER (WHERE created_at >= %(recent)s) AS recent_processed,
                                 count(*) FILTER (WHERE created_at >= %(recent)s AND defect) AS recent_defects,
                                 count(*) FILTER (WHERE review_required) AS reviews
                            FROM events GROUP BY line),
                 lines AS (SELECT code AS line FROM production_lines WHERE is_active
                           UNION SELECT line FROM seen UNION SELECT line FROM line_controls)
            SELECT l.line, COALESCE(pl.name, l.line) AS name, pl.id IS NOT NULL AS registered,
                   COALESCE(lc.stopped, false) AS stopped, s.last_seen,
                   COALESCE(s.processed, 0) AS processed, COALESCE(s.defects, 0) AS defects,
                   COALESCE(s.recent_processed, 0) AS recent_processed, COALESCE(s.recent_defects, 0) AS recent_defects,
                   COALESCE(s.reviews, 0) AS reviews
              FROM lines AS l
              LEFT JOIN production_lines AS pl ON pl.code = l.line
              LEFT JOIN seen AS s ON s.line = l.line
              LEFT JOIN line_controls AS lc ON lc.line = l.line
             WHERE (%(codes)s::text[] IS NULL OR l.line = ANY(%(codes)s))
               AND (pl.id IS NULL OR pl.is_active)
             ORDER BY length(l.line), l.line
            """,
            {"pattern": LINE_PREFIX, "after": now - timedelta(days=1),
             "window": now - timedelta(minutes=minutes), "recent": now - timedelta(minutes=RECENT_MINUTES), "codes": codes},
        )
        return cur.fetchall()


def list_line_records(conn, after, limit: int, codes: list[str] | None, line: str | None = None,
                      pending_only: bool = False):
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "SELECT * FROM (" + LINE_EVENTS + ") AS e "
            " WHERE (%(codes)s::text[] IS NULL OR e.line = ANY(%(codes)s)) "
            "   AND (%(line)s::text IS NULL OR e.line = %(line)s) "
            "   AND (NOT %(pending)s OR e.review_required) "
            " ORDER BY e.created_at DESC LIMIT %(limit)s",
            {"pattern": LINE_PREFIX, "after": after, "limit": limit, "codes": codes,
             "line": line, "pending": pending_only},
        )
        return cur.fetchall()


# ---------------------------------------------------------------- 등록 · 배정 (관리자)

def list_registered_lines(conn):
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT pl.code, pl.name, pl.is_active, pl.created_at, COALESCE(lc.stopped, false) AS stopped,
                   COALESCE(array_agg(split_part(u.email, '@', 1) ORDER BY u.email)
                            FILTER (WHERE u.id IS NOT NULL), '{}') AS workers
              FROM production_lines AS pl
              LEFT JOIN line_controls AS lc ON lc.line = pl.code
              LEFT JOIN user_line_assignments AS a ON a.line_id = pl.id
              LEFT JOIN users AS u ON u.id = a.user_id AND u.is_active
             GROUP BY pl.id, lc.stopped
             ORDER BY length(pl.code), pl.code
            """)
        return cur.fetchall()


def upsert_line(conn, code: str, name: str, is_active: bool):
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "INSERT INTO production_lines (code, name, is_active) VALUES (%s, %s, %s) "
            "ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, is_active = EXCLUDED.is_active "
            "RETURNING code, name, is_active, created_at", (code, name, is_active))
        return cur.fetchone()


def list_assignments(conn):
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT u.id, split_part(u.email, '@', 1) AS account, u.role, u.is_active,
                   COALESCE(array_agg(pl.code ORDER BY length(pl.code), pl.code)
                            FILTER (WHERE pl.id IS NOT NULL), '{}') AS lines
              FROM users AS u
              LEFT JOIN user_line_assignments AS a ON a.user_id = u.id
              LEFT JOIN production_lines AS pl ON pl.id = a.line_id
             GROUP BY u.id
             ORDER BY u.role, lower(u.email)
            """)
        return cur.fetchall()


def replace_assignments(conn, user_id: int, codes: list[str], admin_id: int) -> list[str] | None:
    """작업자의 배정 라인을 통째로 바꾼다. 작업자가 아니면 None. 등록되지 않은 코드는 ValueError."""
    row = conn.execute("SELECT role FROM users WHERE id = %s FOR UPDATE", (user_id,)).fetchone()
    if row is None or row[0] != "worker":
        return None
    ids = conn.execute("SELECT id, code FROM production_lines WHERE code = ANY(%s)", (codes,)).fetchall()
    missing = set(codes) - {code for _, code in ids}
    if missing:
        raise ValueError(", ".join(sorted(missing)))
    conn.execute("DELETE FROM user_line_assignments WHERE user_id = %s", (user_id,))
    for line_id, _ in ids:
        conn.execute(
            "INSERT INTO user_line_assignments (user_id, line_id, assigned_by) VALUES (%s, %s, %s)",
            (user_id, line_id, admin_id))
    return sorted(code for _, code in ids)


# ---------------------------------------------------------------- 최종 판정 변경 추적 (TX07~09)

def record_change(conn, request_id, user_id: int, after: dict, before: dict | None, action: str | None = None,
                  reason: str | None = None) -> None:
    action = action or ("cancel" if after["review_status"] == "cancelled" else "finalize")
    b = before or {}
    conn.execute(
        "INSERT INTO inference_review_changes (request_id, changed_by, action, before_label, before_defect_type, "
        " before_boxes, after_label, after_defect_type, after_boxes, reason) "
        "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
        (request_id, user_id, action, b.get("label"), b.get("defect_type"), Jsonb(b["boxes"]) if "boxes" in b else None,
         after.get("reviewed_label"), after.get("reviewed_defect_type"),
         Jsonb(after.get("reviewed_boxes") or []) if action != "cancel" else None, reason))


def revise_verdict(conn, request_id, user_id: int, label: str, defect_type, boxes: list, reason: str):
    """판정 완료(not_required · finalized) 기록의 최종 판정을 바꾼다. 판정 대기면 None."""
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "SELECT r.review_status, COALESCE(r.reviewed_label, r.prediction) AS label, "
            "       CASE WHEN r.review_status = 'finalized' THEN r.reviewed_defect_type ELSE c.defect_type END AS defect_type, "
            "       CASE WHEN r.review_status = 'finalized' THEN r.reviewed_boxes END AS boxes "
            "  FROM inference_requests AS r LEFT JOIN classifier_results AS c ON c.request_id = r.id "
            " WHERE r.id = %s FOR UPDATE OF r", (request_id,))
        before = cur.fetchone()
        if before is None or before["review_status"] not in ("not_required", "finalized"):
            return None
        cur.execute(
            "UPDATE inference_requests SET review_status = 'finalized', reviewed_label = %s, reviewed_defect_type = %s, "
            "       reviewed_boxes = %s, reviewed_at = CURRENT_TIMESTAMP, reviewed_by = %s WHERE id = %s "
            "RETURNING review_status, reviewed_label, reviewed_at, reviewed_defect_type, reviewed_boxes",
            (label, defect_type, Jsonb(boxes), user_id, request_id))
        after = cur.fetchone()
    previous = {"label": before["label"], "defect_type": before["defect_type"]}
    if before["boxes"] is not None:
        previous["boxes"] = before["boxes"]
    record_change(conn, request_id, user_id, after, previous, "revise", reason)
    return after


def list_changes(conn, request_id):
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "SELECT ch.changed_at, ch.action, split_part(u.email, '@', 1) AS changed_by, ch.before_label, "
            "       ch.before_defect_type, ch.before_boxes, ch.after_label, ch.after_defect_type, ch.after_boxes, ch.reason "
            "  FROM inference_review_changes AS ch LEFT JOIN users AS u ON u.id = ch.changed_by "
            " WHERE ch.request_id = %s ORDER BY ch.changed_at DESC, ch.id DESC", (request_id,))
        return cur.fetchall()


# ---------------------------------------------------------------- 생산라인 모니터링 지표 (GET /api/lines/metrics, 조회 전용)
# 단계 지연은 저장된 값만 쓴다: 1차 = detector_results.latency_ms, 2차 = classifier_results.latency_ms (이상 후보만 호출됨),
# 판정 대기 건은 결과 테이블에 아직 없고 inference_review_queue.payload 에 같은 값이 있다 → 둘을 합친다.
# 접수 대기 · E2E 는 inspection_jobs(비동기 접수) 시각. 동기 검사만 쓰는 환경이면 비어 있다.
STAGE_METRICS = """
    WITH done AS (
        SELECT split_part(r.filename, '/', 1) AS line, d.latency_ms AS det_ms, c.latency_ms AS cls_ms, c.request_id IS NOT NULL AS cls_called
          FROM inference_requests r
          LEFT JOIN detector_results d ON d.request_id = r.id
          LEFT JOIN classifier_results c ON c.request_id = r.id
         WHERE r.filename ~ %(pattern)s AND r.created_at > %(after)s
           AND r.review_status IN ('not_required', 'finalized')
        UNION ALL
        SELECT split_part(q.payload->>'filename', '/', 1), (q.payload->'detector'->>'latency_ms')::double precision,
               (q.payload->'classifier'->>'latency_ms')::double precision, q.payload->'classifier' IS NOT NULL
               AND jsonb_typeof(q.payload->'classifier') = 'object'
          FROM inference_review_queue q
         WHERE q.payload IS NOT NULL AND q.payload->>'filename' ~ %(pattern)s AND q.created_at > %(after)s
    )
    SELECT count(det_ms), percentile_cont(0.95) WITHIN GROUP (ORDER BY det_ms),
           count(*) FILTER (WHERE cls_called), percentile_cont(0.95) WITHIN GROUP (ORDER BY cls_ms)
      FROM done
     WHERE (%(codes)s::text[] IS NULL OR line = ANY(%(codes)s)) AND (%(line)s::text IS NULL OR line = %(line)s)
"""
JOB_METRICS = """
    SELECT count(started_at), percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM started_at - created_at)),
           count(completed_at), percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM completed_at - created_at))
      FROM inspection_jobs
     WHERE filename ~ %(pattern)s AND created_at > %(after)s
       AND (%(codes)s::text[] IS NULL OR split_part(filename, '/', 1) = ANY(%(codes)s))
       AND (%(line)s::text IS NULL OR split_part(filename, '/', 1) = %(line)s)
"""


def line_metrics(conn, minutes: int, trend_minutes: int, bucket_minutes: int, codes: list[str] | None, line: str | None):
    now = datetime.now(timezone.utc)
    args = {"pattern": LINE_PREFIX, "after": now - timedelta(minutes=minutes), "codes": codes, "line": line}
    det_n, det_p95, cls_n, cls_p95 = conn.execute(STAGE_METRICS, args).fetchone()
    jobs = None
    if conn.execute("SELECT to_regclass('inspection_jobs')").fetchone()[0] is not None:
        wait_n, wait_p95, e2e_n, e2e_p95 = conn.execute(JOB_METRICS, args).fetchone()
        jobs = {"queue_wait": {"count": wait_n, "p95_seconds": wait_p95}, "e2e": {"count": e2e_n, "p95_seconds": e2e_p95}}
    targs = dict(args, after=now - timedelta(minutes=trend_minutes), bucket=bucket_minutes * 60)
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "SELECT e.line, to_timestamp(floor(extract(epoch FROM e.created_at) / %(bucket)s) * %(bucket)s) AS at, "
            "       count(*) AS total, count(*) FILTER (WHERE e.status = 'normal') AS normal, "
            "       count(*) FILTER (WHERE e.status = 'defect') AS defect, count(*) FILTER (WHERE e.review_required) AS pending "
            "  FROM (" + LINE_EVENTS + ") AS e "
            " WHERE (%(codes)s::text[] IS NULL OR e.line = ANY(%(codes)s)) AND (%(line)s::text IS NULL OR e.line = %(line)s) "
            " GROUP BY 1, 2 ORDER BY 2, 1", targs)
        trend = cur.fetchall()
        cur.execute(
            "SELECT split_part(payload->>'filename', '/', 1) AS line, "
            "       count(*) FILTER (WHERE payload->'classifier'->>'defect_type' IS NULL) AS untyped, "
            "       count(*) FILTER (WHERE payload->'classifier'->>'defect_type' IS NOT NULL) AS review, "
            "       count(*) FILTER (WHERE created_at > %(day)s) AS last_24h, min(created_at) AS oldest_at "
            "  FROM inference_review_queue "
            " WHERE payload IS NOT NULL AND payload->>'filename' ~ %(pattern)s "
            "   AND (%(codes)s::text[] IS NULL OR split_part(payload->>'filename', '/', 1) = ANY(%(codes)s)) "
            "   AND (%(line)s::text IS NULL OR split_part(payload->>'filename', '/', 1) = %(line)s) "
            " GROUP BY 1 ORDER BY 1", dict(args, day=now - timedelta(days=1)))
        pending = cur.fetchall()
    return {
        "generated_at": now, "window_minutes": minutes, "line": line,
        "stages": {
            "detector": {"count": det_n, "p95_ms": det_p95},
            "classifier": {"count": cls_n, "p95_ms": cls_p95},
            **(jobs or {}),
        },
        "jobs_source": "inspection_jobs" if jobs else None,
        "trend": {"minutes": trend_minutes, "bucket_minutes": bucket_minutes, "points": trend},
        "pending": pending,
    }
