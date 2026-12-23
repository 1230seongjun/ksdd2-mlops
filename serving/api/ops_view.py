"""OPS 통합 관제 전용 읽기 모음 (GET /api/monitoring/ops · /api/monitoring/trend). 저장된 값만 읽고 아무것도 쓰지 않는다.

- 라인의 가동 상태는 /api/lines 가 정한다 (routes/lines.py supply_state). 여기서는 최근 검사 · 판정 대기 · 처리 실패 · 수신 공백만 센다.
- 추세는 Prometheus 에 이미 쌓인 이력이다. 값이 없는 시각은 None 으로 두고 0 으로 채우지 않는다.
"""
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

from psycopg.rows import dict_row

import line_access
import observability

RECENT_PER_LINE, DEFECT_IMAGES, HOURS, GAP_ROWS = 20, 5, 24, 5
TREND_MINUTES, TREND_STEP = 60, 60
TREND = {   # 접수 · 완료는 Publisher 가 DB 에서 센 최근 5분 건수를 분당으로 나눈 값
    "intake": f"{observability.QUERIES['window_submitted']} / 5",
    "done": f"{observability.QUERIES['window_completed']} / 5",
    "queue": observability.QUERIES["rabbitmq_ready"],
    "e2e": observability.QUERIES["e2e_p95_seconds"],
}


def snapshot(conn, silent_seconds: int) -> dict:
    now = datetime.now(timezone.utc)
    args = {"pattern": line_access.LINE_PREFIX, "after": now - timedelta(hours=HOURS)}
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "SELECT line, id, status, review_required, created_at FROM ("
            "  SELECT e.*, row_number() OVER (PARTITION BY e.line ORDER BY e.created_at DESC, e.id) AS n FROM (" + line_access.LINE_EVENTS + ") AS e) AS r "
            " WHERE n <= %(rows)s ORDER BY line, created_at DESC, id", {**args, "rows": RECENT_PER_LINE})
        recent = {}
        for row in cur.fetchall():
            recent.setdefault(row.pop("line"), []).append(row)
        cur.execute(
            "SELECT id, line, created_at, reviewed_at, defect_type, regions, reviewed_boxes, review_status FROM (" + line_access.LINE_EVENTS + ") AS e "
            " WHERE status = 'defect' ORDER BY created_at DESC LIMIT %(rows)s", {**args, "rows": DEFECT_IMAGES})
        defects = cur.fetchall()
        # 사람의 판정을 기다리는 검사 전체 (기간 제한 없음). untyped = 2차 모델이 유형을 정하지 못함, review = 유형은 있으나 위치 없음
        cur.execute(
            "SELECT count(*) AS total, count(*) FILTER (WHERE created_at > %(after)s) AS last_24h, min(created_at) AS oldest_at, "
            "       count(*) FILTER (WHERE payload->>'filename' ~ %(pattern)s) AS from_lines, "
            "       count(*) FILTER (WHERE payload->'classifier'->>'defect_type' IS NULL) AS untyped "
            "  FROM inference_review_queue WHERE payload IS NOT NULL", args)
        pending = cur.fetchone()
        failures = gaps = None   # 비동기 검사를 쓰지 않는 환경이면 None = 미수집
        if cur.execute("SELECT to_regclass('inspection_jobs') AS t").fetchone()["t"] is not None:
            # 재검사 = 실패한 뒤 새로 접수된 같은 파일이 검사 완료됨. 그 기록이 없으면 후속 조치가 없는 실패로 센다
            cur.execute(
                "SELECT f.job_id AS id, f.filename, f.updated_at AS failed_at, f.last_error AS error, EXISTS (SELECT 1 FROM inspection_jobs AS c "
                "         WHERE c.filename = f.filename AND c.status = 'COMPLETED' AND c.created_at > f.updated_at) AS reinspected "
                "  FROM inspection_jobs AS f WHERE f.status = 'FAILED' AND f.updated_at > %(after)s ORDER BY f.updated_at DESC", args)
            rows = cur.fetchall()
            failures = {"hours": HOURS, "total": len(rows), "open": sum(not r["reinspected"] for r in rows), "rows": rows[:5]}
            # 라인별 접수 사이의 빈 시간. 정지 · 배포로 비운 시간도 들어 있으므로 원인은 말하지 않는다
            cur.execute(
                "SELECT line, since, until, extract(epoch FROM until - since)::int AS seconds FROM ("
                "  SELECT split_part(filename, '/', 1) AS line, created_at AS until, "
                "         lag(created_at) OVER (PARTITION BY split_part(filename, '/', 1) ORDER BY created_at) AS since "
                "    FROM inspection_jobs WHERE filename ~ %(pattern)s AND created_at > %(after)s) AS g "
                " WHERE until - since > %(silent)s * interval '1 second' ORDER BY until DESC LIMIT %(rows)s",
                {**args, "silent": silent_seconds, "rows": GAP_ROWS})
            gaps = cur.fetchall()
    return {"generated_at": now, "hours": HOURS, "per_line": RECENT_PER_LINE, "recent": recent, "defects": defects,
            "pending": pending, "failures": failures, "gaps": gaps}


def _series(query: str, start: float, end: float) -> dict:
    result = observability._prom("/api/v1/query_range", query=query, start=f"{start:.0f}", end=f"{end:.0f}", step=TREND_STEP)["result"]
    out = {}
    for at, raw in (result[0]["values"] if result else []):
        value = float(raw)
        out[int(at)] = None if value != value else value
    return out


def trend(now: float | None = None) -> dict:
    """최근 1시간, 1분 간격. 목표 시간은 어디에도 정의돼 있지 않아 goal_seconds 는 None 이다 (화면은 '목표 미설정')."""
    end = int((time.time() if now is None else now) // TREND_STEP * TREND_STEP)
    start = end - TREND_MINUTES * 60
    base = {"minutes": TREND_MINUTES, "step_seconds": TREND_STEP, "goal_seconds": None}
    try:
        with ThreadPoolExecutor(max_workers=len(TREND)) as pool:
            series = dict(zip(TREND, pool.map(lambda q: _series(q, start, end), TREND.values())))
    except Exception as exc:
        return {**base, "status": "unavailable", "reason": f"Prometheus 연결 실패 ({type(exc).__name__})", "points": None}
    return {**base, "status": "ok", "points": [{"at": t, **{k: s.get(t) for k, s in series.items()}} for t in range(start, end + 1, TREND_STEP)]}
