import logging
import os
import re
from datetime import datetime, timedelta, timezone

import psycopg
from prometheus_client import Counter
from psycopg.types.json import Jsonb
from psycopg.rows import dict_row

logger = logging.getLogger(__name__)

DB_HOST = os.getenv("INFERENCE_DB_HOST", "").strip()
DB_PORT = os.getenv("INFERENCE_DB_PORT", "").strip() or "5432"
DB_NAME = os.getenv("INFERENCE_DB_NAME", "").strip()
DB_USER = os.getenv("INFERENCE_DB_USER", "").strip()
DB_PASSWORD = os.getenv("INFERENCE_DB_PASSWORD", "")

# 접속 정보가 없으면 저장하지 않는다. DB가 준비되기 전에도 배포할 수 있다.
ENABLED = bool(DB_HOST and DB_NAME and DB_USER)

save_total = Counter(
    "defectcatch_inference_save_total",
    "Number of inference result saves",
    ["result"],
)


def model_version(model_uri):
    match = re.fullmatch(r"models:/[^/]+/(\d+)", model_uri)

    if match is None:
        raise ValueError(f"숫자 버전이 없는 모델 URI입니다: {model_uri}")

    return int(match.group(1))

def connect_db():
    return psycopg.connect(
        host=DB_HOST,
        port=DB_PORT,
        dbname=DB_NAME,
        user=DB_USER,
        password=DB_PASSWORD,
        connect_timeout=3,
    )

def insert_inference(conn, record, created_at=None):
    detector = record["detector"]
    classifier = record["classifier"]
    conn.execute(
        """
        INSERT INTO inference_requests
            (id, user_id, filename, model_choice, prediction, total_latency_ms, created_at)
        VALUES (%s, %s, %s, %s, %s, %s, COALESCE(%s::timestamptz, CURRENT_TIMESTAMP))
        """,
        (
            record["id"],
            record["user_id"],
            record["filename"],
            record["model_choice"],
            record["prediction"],
            record["total_latency_ms"],
            created_at,
        ),
    )
    conn.execute(
        "INSERT INTO detector_results "
        "(request_id, model_name, model_version, anomaly_score, "
        "is_defect, latency_ms, threshold) VALUES (%s, %s, %s, %s, %s, %s, %s)",
        (
            record["id"],
            detector["model_name"],
            model_version(detector["model_name"]),
            detector["anomaly_score"],
            detector["is_defect"],
            detector["latency_ms"],
            detector.get("threshold"),
        ),
    )
    if classifier is not None:
        conn.execute(
            "INSERT INTO classifier_results "
            "(request_id, model_name, model_version, defect_type, "
            "confidence, regions, latency_ms) VALUES (%s, %s, %s, %s, %s, %s, %s)",
            (
                record["id"],
                classifier["model_name"],
                model_version(classifier["model_name"]),
                classifier["defect_type"],
                classifier["confidence"],
                Jsonb(classifier["regions"]),
                classifier["latency_ms"],
            ),
        )


def save_inference(record):
    try:
        with connect_db() as conn:
            insert_inference(conn, record)
        save_total.labels("ok").inc()
    except Exception:
        save_total.labels("error").inc()
        logger.exception("Inference save failed: %s", record["id"])


def stage_inference_review(record):
    try:
        with connect_db() as conn:
            conn.execute(
                "INSERT INTO inference_review_queue (request_id, user_id, payload) VALUES (%s, %s, %s)",
                (record["id"], record["user_id"], Jsonb(record)),
            )
        return True
    except Exception:
        logger.exception("Review staging failed: %s", record["id"])
        return False


def finalize_inference_review(request_id, user_id, label, defect_type, boxes):
    with connect_db() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT created_at, payload, cancelled_at
              FROM inference_review_queue
             WHERE request_id = %s AND user_id = %s
               FOR UPDATE
            """,
            (request_id, user_id),
        )
        pending = cur.fetchone()
        if pending is None:
            # A retry can arrive after the final row has already been committed.
            cur.execute(
                """
                SELECT review_status, reviewed_label, reviewed_at, reviewed_defect_type, reviewed_boxes
                  FROM inference_requests
                 WHERE id = %s AND user_id = %s
                """,
                (request_id, user_id),
            )
            return cur.fetchone()

        if pending["cancelled_at"] is not None or label == "cancelled":
            cancelled_at = pending["cancelled_at"]
            if cancelled_at is None:
                cur.execute(
                    """
                    UPDATE inference_review_queue
                       SET cancelled_at = CURRENT_TIMESTAMP, payload = NULL
                     WHERE request_id = %s AND user_id = %s
                     RETURNING cancelled_at
                    """,
                    (request_id, user_id),
                )
                cancelled_at = cur.fetchone()["cancelled_at"]
            return {
                "review_status": "cancelled", "reviewed_label": None, "reviewed_at": cancelled_at,
                "reviewed_defect_type": None, "reviewed_boxes": [],
            }

        insert_inference(conn, pending["payload"], pending["created_at"])
        cur.execute(
            """
            UPDATE inference_requests
               SET review_status = 'finalized', reviewed_label = %s,
                   reviewed_at = CURRENT_TIMESTAMP, reviewed_defect_type = %s, reviewed_boxes = %s
             WHERE id = %s AND user_id = %s
             RETURNING review_status, reviewed_label, reviewed_at, reviewed_defect_type, reviewed_boxes
            """,
            (label, defect_type, Jsonb(boxes), request_id, user_id),
        )
        result = cur.fetchone()
        cur.execute(
            "DELETE FROM inference_review_queue WHERE request_id = %s AND user_id = %s",
            (request_id, user_id),
        )
    save_total.labels("ok").inc()
    return result


def list_history_workers(conn):
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT id AS worker_id, split_part(email, '@', 1) AS worker_account
            FROM users
            WHERE role IN ('worker', 'admin')
            ORDER BY lower(split_part(email, '@', 1)), id
            """
        )
        return cur.fetchall()

# 통합 검사 이력 (TX07): 확정 기록 + 판정 대기 기록, 생산라인 + 수동 검사.
# prediction = 최종 판정(기존 계약), model_prediction = AI 원본, final_status = normal|defect|untyped|review
HISTORY_RECORDS = """
    SELECT r.id, r.filename, r.model_choice, r.prediction AS model_prediction,
           COALESCE(r.reviewed_label, r.prediction) AS prediction,
           COALESCE(r.reviewed_label, r.prediction) AS final_status,
           r.created_at, r.user_id, r.total_latency_ms, r.reviewed_label, r.reviewed_at, r.review_status,
           r.reviewed_defect_type, r.reviewed_boxes, r.reviewed_by,
           d.model_name AS detector_name, d.model_version AS detector_version, d.anomaly_score,
           d.threshold AS detector_threshold, d.is_defect, d.latency_ms AS detector_latency_ms,
           c.model_name AS classifier_name, c.model_version AS classifier_version,
           CASE WHEN r.reviewed_label = 'normal' THEN NULL ELSE COALESCE(r.reviewed_defect_type, c.defect_type) END AS defect_type,
           c.defect_type AS model_defect_type, c.confidence, c.regions, c.latency_ms AS classifier_latency_ms
      FROM inference_requests AS r
      LEFT JOIN detector_results AS d ON d.request_id = r.id
      LEFT JOIN classifier_results AS c ON c.request_id = r.id
     WHERE r.review_status IN ('not_required', 'finalized')
    UNION ALL
    SELECT q.request_id, q.payload->>'filename', q.payload->>'model_choice', q.payload->>'prediction',
           q.payload->>'prediction',
           CASE WHEN q.payload->'classifier'->>'defect_type' IS NULL THEN 'untyped' ELSE 'review' END,
           q.created_at, q.user_id, (q.payload->>'total_latency_ms')::int, NULL, NULL, 'pending',
           NULL, '[]'::jsonb, NULL,
           q.payload->'detector'->>'model_name', NULL, (q.payload->'detector'->>'anomaly_score')::double precision,
           (q.payload->'detector'->>'threshold')::double precision, (q.payload->'detector'->>'is_defect')::boolean,
           (q.payload->'detector'->>'latency_ms')::int,
           q.payload->'classifier'->>'model_name', NULL, q.payload->'classifier'->>'defect_type',
           q.payload->'classifier'->>'defect_type', (q.payload->'classifier'->>'confidence')::double precision,
           q.payload->'classifier'->'regions', (q.payload->'classifier'->>'latency_ms')::int
      FROM inference_review_queue AS q
     WHERE q.payload IS NOT NULL
"""


def list_inference_requests(conn, user_id, role, *, filename=None, prediction=None,
                            start=None, end=None, offset=0, limit=50, worker_id=None,
                            reviewed=None, anomaly_min=None, anomaly_max=None,
                            confidence_min=None, confidence_max=None,
                            lines=None, line=None, status=None, source=None):
    """status: None(전체) | 'pending'(미분류 · 재검토) | 'done'(판정 완료). source: None | 'line' | 'manual'."""
    source_sql = "FROM (" + HISTORY_RECORDS + ") AS h "
    conditions = """
            WHERE (%(role)s = 'admin'
                   OR (h.filename ~ '^line-[0-9]+/' AND split_part(h.filename, '/', 1) = ANY(COALESCE(%(lines)s::text[], '{}')))
                   OR (h.filename !~ '^line-[0-9]+/' AND h.user_id = %(user_id)s))
              AND (%(line)s::text IS NULL OR split_part(h.filename, '/', 1) = %(line)s)
              AND (%(source)s::text IS NULL OR (h.filename ~ '^line-[0-9]+/') = (%(source)s = 'line'))
              AND (%(status)s::text IS NULL OR (h.review_status = 'pending') = (%(status)s = 'pending'))
              AND (%(worker_id)s::bigint IS NULL OR h.user_id = %(worker_id)s::bigint)
              AND (%(filename)s::text IS NULL OR strpos(lower(h.filename), lower(%(filename)s::text)) > 0)
              AND (%(prediction)s::text IS NULL OR h.final_status = %(prediction)s)
              AND (%(reviewed)s::text IS NULL OR CASE
                   WHEN %(reviewed)s = 'unreviewed' THEN h.reviewed_label IS NULL
                   ELSE h.reviewed_label = %(reviewed)s END)
              AND (%(anomaly_min)s::double precision IS NULL OR h.anomaly_score >= %(anomaly_min)s)
              AND (%(anomaly_max)s::double precision IS NULL OR h.anomaly_score <= %(anomaly_max)s)
              AND (%(confidence_min)s::double precision IS NULL OR h.confidence >= %(confidence_min)s)
              AND (%(confidence_max)s::double precision IS NULL OR h.confidence <= %(confidence_max)s)
              AND (%(start)s::timestamptz IS NULL OR h.created_at >= %(start)s)
              AND (%(end)s::timestamptz IS NULL OR h.created_at < %(end)s)
    """
    params = dict(
        role=role, user_id=user_id, worker_id=worker_id, filename=filename,
        prediction=prediction, start=start, end=end, offset=offset, limit=limit,
        reviewed=reviewed, anomaly_min=anomaly_min, anomaly_max=anomaly_max,
        confidence_min=confidence_min, confidence_max=confidence_max,
        lines=lines, line=line, status=status, source=source,
    )
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT h.*, h.user_id AS worker_id, split_part(u.email, '@', 1) AS worker_account,
                   split_part(rv.email, '@', 1) AS reviewer_account,
                   CASE WHEN h.filename ~ '^line-[0-9]+/' THEN split_part(h.filename, '/', 1) END AS line
            """ + source_sql + """
              LEFT JOIN users AS u ON u.id = h.user_id
              LEFT JOIN users AS rv ON rv.id = h.reviewed_by
            """ + conditions + """
            ORDER BY h.created_at DESC, h.id DESC
            LIMIT %(limit)s OFFSET %(offset)s
            """,
            params,
        )
        records = cur.fetchall()
        cur.execute(
            "SELECT count(*) AS total, count(*) FILTER (WHERE h.final_status = 'normal') AS normal, "
            "count(*) FILTER (WHERE h.final_status = 'defect') AS defect, "
            "count(*) FILTER (WHERE h.review_status = 'pending') AS pending " + source_sql + conditions, params)
        summary = cur.fetchone()
        return records, summary


LINE_FILENAME = r"^line-[0-9]+/"

LINE_EVENTS = """
    SELECT r.id, split_part(r.filename, '/', 1) AS line, r.filename, r.prediction, r.created_at,
           d.anomaly_score, c.defect_type, false AS review_required
      FROM inference_requests AS r
      LEFT JOIN detector_results AS d ON d.request_id = r.id
      LEFT JOIN classifier_results AS c ON c.request_id = r.id
     WHERE r.filename ~ %(pattern)s AND r.created_at > %(after)s
    UNION ALL
    SELECT q.request_id, split_part(q.payload->>'filename', '/', 1), q.payload->>'filename',
           q.payload->>'prediction', q.created_at,
           (q.payload->'detector'->>'anomaly_score')::double precision,
           q.payload->'classifier'->>'defect_type', true
      FROM inference_review_queue AS q
     WHERE q.payload IS NOT NULL AND q.payload->>'filename' ~ %(pattern)s AND q.created_at > %(after)s
"""


def list_line_summary(conn, minutes):
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            WITH events AS (""" + LINE_EVENTS + """),
                 lines AS (SELECT line FROM events UNION SELECT line FROM line_controls)
            SELECT l.line,
                   COALESCE(lc.stopped, false) AS stopped,
                   max(e.created_at) AS last_seen,
                   count(e.created_at) FILTER (WHERE e.created_at >= %(window)s) AS processed,
                   count(e.created_at) FILTER (WHERE e.created_at >= %(window)s AND e.prediction = 'defect') AS defects,
                   count(e.created_at) FILTER (WHERE e.created_at >= %(window)s AND e.review_required) AS reviews
              FROM lines AS l
              LEFT JOIN events AS e ON e.line = l.line
              LEFT JOIN line_controls AS lc ON lc.line = l.line
             GROUP BY l.line, lc.stopped
             ORDER BY length(l.line), l.line
            """,
            {
                "pattern": LINE_FILENAME,
                "after": datetime.now(timezone.utc) - timedelta(days=1),
                "window": datetime.now(timezone.utc) - timedelta(minutes=minutes),
            },
        )
        return cur.fetchall()


def list_line_feed(conn, after, limit):
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "SELECT * FROM (" + LINE_EVENTS + ") AS feed ORDER BY created_at DESC LIMIT %(limit)s",
            {"pattern": LINE_FILENAME, "after": after, "limit": limit},
        )
        return cur.fetchall()


def list_line_reviews(conn, limit):
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT q.request_id AS id, split_part(q.payload->>'filename', '/', 1) AS line,
                   q.payload->>'filename' AS filename, q.created_at,
                   (q.payload->'detector'->>'anomaly_score')::double precision AS anomaly_score
              FROM inference_review_queue AS q
             WHERE q.payload IS NOT NULL AND q.payload->>'filename' ~ %(pattern)s
             ORDER BY q.created_at DESC
             LIMIT %(limit)s
            """,
            {"pattern": LINE_FILENAME, "limit": limit},
        )
        return cur.fetchall()


def read_line_stopped(conn, line):
    row = conn.execute("SELECT stopped FROM line_controls WHERE line = %s", (line,)).fetchone()
    return bool(row and row[0])


def set_line_stopped(conn, line, stopped, user_id):
    conn.execute(
        """
        INSERT INTO line_controls (line, stopped, updated_by) VALUES (%s, %s, %s)
        ON CONFLICT (line) DO UPDATE
           SET stopped = EXCLUDED.stopped, updated_by = EXCLUDED.updated_by, updated_at = CURRENT_TIMESTAMP
        """,
        (line, stopped, user_id),
    )
