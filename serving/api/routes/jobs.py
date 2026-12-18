"""[비동기 검사 접수] 이미지 저장 + 작업 · outbox 기록까지만 한다 (추론과 RabbitMQ 는 여기서 부르지 않음).

환경변수 INSPECTION_STORAGE_DIR: 대기 중인 이미지 폴더. 없으면 이 기능은 꺼져 있다(404).
  보관 Job 이 10분 뒤 지우는 <INFERENCE_IMAGE_DIR>/requests 밖이어야 한다.
"""

import hashlib
import logging
import os
from uuid import UUID

from fastapi import APIRouter, Depends, File, HTTPException, Response, UploadFile
from starlette.concurrency import run_in_threadpool

import db
import line_access
import pipeline_metrics
from deps import get_current_user
from run_inference import ImageInputError, validate_content_type, validate_image
from job_images import ImageIntegrityError, save_image

logger = logging.getLogger(__name__)
router = APIRouter()

MAX_FILE_SIZE = 5 * 1024 * 1024
JOB_COLUMNS = (
    "user_id, filename, content_sha256, status, attempt_count, max_attempts, "
    "created_at, updated_at, completed_at, next_retry_at"
)
# 결과는 작업 테이블에 두지 않고 기존 결과 테이블(재검토 대기면 inference_review_queue)에서 읽는다
RESULT = """
    SELECT r.prediction, d.anomaly_score, c.defect_type, false
      FROM inference_requests AS r
      LEFT JOIN detector_results AS d ON d.request_id = r.id
      LEFT JOIN classifier_results AS c ON c.request_id = r.id
     WHERE r.id = %(id)s
    UNION ALL
    SELECT payload->>'prediction', (payload->'detector'->>'anomaly_score')::double precision,
           payload->'classifier'->>'defect_type', true
      FROM inference_review_queue WHERE request_id = %(id)s AND payload IS NOT NULL
"""


def storage_dir() -> str:
    root = os.getenv("INSPECTION_STORAGE_DIR", "").strip()
    if not root:
        raise HTTPException(404, "비동기 검사가 꺼져 있습니다.")
    return root


def job_response(conn, job_id, row):
    result = conn.execute(RESULT, {"id": job_id}).fetchone()
    return {
        "job_id": str(job_id),
        "status": row[3],
        "attempt_count": row[4],
        "max_attempts": row[5],
        "created_at": row[6],
        "updated_at": row[7],
        "completed_at": row[8],
        "next_retry_at": row[9],
        "result": result and dict(zip(("prediction", "anomaly_score", "defect_type", "review_required"), result)),
    }


def register_job(root, job_id, user_id, filename, data):
    digest = hashlib.sha256(data).hexdigest()
    # with 블록이 끝나야 커밋된다. DB 가 실패해도 이미지는 지우지 않는다 (커밋됐는지 확실하지 않을 수 있음)
    with db.connect_db() as conn:
        # 같은 작업 ID 가 동시에 두 번 접수되는 것을 막는다 (트랜잭션이 끝나면 풀림)
        if not conn.execute(
            "SELECT pg_try_advisory_xact_lock(hashtextextended(%s, 0))", (f"inspection-job:{job_id}",)
        ).fetchone()[0]:
            raise HTTPException(409, "동일 작업이 처리 중입니다.", headers={"Retry-After": "2"})
        row = conn.execute(
            f"SELECT {JOB_COLUMNS} FROM inspection_jobs WHERE job_id = %s", (job_id,)
        ).fetchone()
        if row is not None:
            if tuple(row[:3]) != (user_id, filename, digest):
                raise HTTPException(409, "작업 ID가 다른 입력에 이미 사용됐습니다.")
            return job_response(conn, job_id, row)   # 다시 보낸 요청: 새로 만들지 않고 지금 상태를 돌려준다
        try:
            os.makedirs(root, exist_ok=True)
            save_image(root, job_id, data)
        except (OSError, ValueError, ImageIntegrityError):
            logger.exception("Inspection image storage failed for job %s", job_id)
            raise HTTPException(503, "검사 이미지 저장 실패") from None
        row = conn.execute(
            "INSERT INTO inspection_jobs (job_id, user_id, filename, content_sha256, status) "
            f"VALUES (%s, %s, %s, %s, 'PENDING') RETURNING {JOB_COLUMNS}",
            (job_id, user_id, filename, digest),
        ).fetchone()
        conn.execute("INSERT INTO inspection_outbox (job_id, attempt_no) VALUES (%s, 1)", (job_id,))
        return job_response(conn, job_id, row)


def get_job(job_id, user_id):
    with db.connect_db() as conn:
        row = conn.execute(
            f"SELECT {JOB_COLUMNS} FROM inspection_jobs WHERE job_id = %s AND user_id = %s", (job_id, user_id)
        ).fetchone()
        if row is None:
            raise HTTPException(404, "검사 작업을 찾을 수 없습니다.")
        return job_response(conn, job_id, row)


@router.post("/automation/jobs/{job_id}/submit", status_code=202)
async def submit_job(
    job_id: UUID,
    response: Response,
    file: UploadFile = File(...),
    root: str = Depends(storage_dir),
    user: tuple[int, str] = Depends(get_current_user),
):
    try:
        try:
            validate_content_type(file.content_type)
            data = await file.read(MAX_FILE_SIZE + 1)
            await run_in_threadpool(validate_image, data, MAX_FILE_SIZE)
        except ImageInputError as exc:
            raise HTTPException(exc.status_code, str(exc)) from None
        filename = file.filename or ""
        line = line_access.line_of(filename)
        if line is not None and user[1] != "admin":
            with db.connect_db() as conn:
                if line not in line_access.allowed_lines(conn, *user):
                    raise HTTPException(403, "배정되지 않은 라인으로 접수할 수 없습니다.")
        result = await run_in_threadpool(register_job, root, job_id, user[0], filename, data)
    except HTTPException:
        pipeline_metrics.jobs_submitted.labels("rejected").inc()   # TX15 접수 지표
        raise
    finished = result["status"] in ("COMPLETED", "FAILED")
    if finished:
        response.status_code = 200
    pipeline_metrics.jobs_submitted.labels("duplicate" if finished else "accepted").inc()
    return result


@router.get("/automation/jobs/{job_id}", dependencies=[Depends(storage_dir)])
def read_job(job_id: UUID, user: tuple[int, str] = Depends(get_current_user)):
    return get_job(job_id, user[0])
