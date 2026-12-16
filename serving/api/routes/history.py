"""[검사 이력 탭] 이력 조회 · 작업자 목록 · 재검토 확정(검사 탭에서도 씀) · 검사 이미지(라인 모니터에서도 씀). 화면: session.js · inspection.js · line-monitor.js"""
import csv
import io
import math
from datetime import date, datetime, time as midnight, timedelta
from typing import Literal
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, StrictInt

import db
import image_store
from deps import get_current_user, require_admin

router = APIRouter()


@router.get("/inference/history/workers")
def read_history_workers(
    response: Response,
    user: tuple[int, str] = Depends(get_current_user),
):
    _, role = user
    if role != "admin":
        raise HTTPException(status_code=403, detail="관리자 권한이 필요합니다.")

    with db.connect_db() as conn:
        workers = db.list_history_workers(conn)

    response.headers["Cache-Control"] = "no-store"
    return {"workers": workers}

@router.get("/inference/history")
def read_inference_history(
    response: Response,
    user: tuple[int, str] = Depends(get_current_user),
    filename: str | None = Query(default=None, max_length=255),
    prediction: Literal["normal", "defect"] | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
    time_from: midnight | None = None,
    time_to: midnight | None = None,
    page: int = Query(default=1, ge=1, le=1_000_000),
    worker_id: int | None = Query(default=None, ge=1, le=2**63 - 1),
    reviewed: Literal["normal", "defect", "unreviewed"] | None = None,
    anomaly_min: float | None = None,
    anomaly_max: float | None = None,
    confidence_min: float | None = Query(default=None, ge=0, le=1),
    confidence_max: float | None = Query(default=None, ge=0, le=1),
    export_csv: bool = False,
):
    if date_from and date_to and date_from > date_to:
        raise HTTPException(422, "시작일은 종료일보다 늦을 수 없습니다.")
    if date_to == date.max:
        raise HTTPException(422, "종료일 범위를 확인해 주세요.")
    for lower, upper in ((anomaly_min, anomaly_max), (confidence_min, confidence_max)):
        if any(value is not None and not math.isfinite(value) for value in (lower, upper)):
            raise HTTPException(422, "점수 범위에는 유한한 숫자를 입력해 주세요.")
        if lower is not None and upper is not None and lower > upper:
            raise HTTPException(422, "최솟값은 최댓값보다 클 수 없습니다.")

    timezone = ZoneInfo("Asia/Seoul")
    if (time_from and not date_from) or (time_to and not date_to):
        raise HTTPException(422, "시간을 지정하려면 날짜도 선택해 주세요.")

    start = datetime.combine(date_from, time_from or midnight.min, timezone) if date_from else None
    end = datetime.combine(date_to, time_to or midnight(23, 59), timezone) + timedelta(minutes=1) if date_to else None

    if start and end and start >= end:
        raise HTTPException(422, "시작 일시는 종료 일시보다 늦을 수 없습니다.")
    user_id, role = user
    if worker_id is not None and role != "admin":
        raise HTTPException(
            status_code=403,
            detail="관리자만 작업자를 지정할 수 있습니다.",
        )
    page_size = 50
    export_limit = 10000
    limit = export_limit + 1 if export_csv else page_size
    offset = 0 if export_csv else (page - 1) * page_size
    with db.connect_db() as conn:
        records, total = db.list_inference_requests(
            conn, user_id, role, filename=filename, prediction=prediction,
            start=start, end=end, offset=offset, limit=limit,
            worker_id=worker_id,
            reviewed=reviewed, anomaly_min=anomaly_min, anomaly_max=anomaly_max,
            confidence_min=confidence_min, confidence_max=confidence_max,
        )

    response.headers["Cache-Control"] = "no-store"
    if export_csv:
        if total > export_limit or len(records) > export_limit:
            raise HTTPException(422, "CSV는 최대 10,000건까지 가능합니다. 검색 기간을 줄여 주세요.")

        output = io.StringIO()
        writer = csv.writer(output)
        writer.writerow([
            "요청 ID", "파일명", "작업자", "검사 시각(KST)",
            "이상치 탐지 버전", "분류 버전", "판정", "결함 종류",
            "이상 점수", "분류 점수", "처리 시간(ms)", "최종 판정"
        ])

        verdicts = {"normal": "정상", "defect": "불량"}
        defects = {
            "brown": "갈적색", "blue": "청색",
            "black": "흑색", "surface": "표면"
        }

        def safe_cell(value):
            if isinstance(value, str) and (
                value.lstrip().startswith(("=", "+", "-", "@"))
                or value.startswith(("\t", "\r", "\n"))
            ):
                return "'" + value
            return value

        for record in records:
            writer.writerow([
                record["id"],
                safe_cell(record["filename"]),
                safe_cell(record["worker_account"]),
                record["created_at"].astimezone(timezone).strftime("%Y-%m-%d %H:%M:%S"),
                safe_cell(record["detector_version"]),
                safe_cell(record["classifier_version"]),
                verdicts.get(record["prediction"], ""),
                defects.get(record["defect_type"], ""),
                record["anomaly_score"],
                record["confidence"],
                record["total_latency_ms"],
                verdicts.get(record["reviewed_label"], ""),
            ])

        stamp = datetime.now(timezone).strftime("%Y%m%d_%H%M%S")
        return Response(
            content=output.getvalue().encode("utf-8-sig"),
            media_type="text/csv; charset=utf-8",
            headers={
                "Content-Disposition": f'attachment; filename="inspection_history_{stamp}.csv"',
                "Cache-Control": "no-store",
            },
        )

    total_pages = (total + page_size - 1) // page_size
    return {"records": records, "page": page, "has_next": page < total_pages,
            "total": total, "total_pages": total_pages}


DefectType = Literal["brown", "black", "blue", "surface"]


REVIEW_IMAGE_WIDTH = 184
REVIEW_IMAGE_HEIGHT = 597


class ReviewBox(BaseModel):
    x: StrictInt = Field(ge=0)
    y: StrictInt = Field(ge=0)
    w: StrictInt = Field(gt=0)
    h: StrictInt = Field(gt=0)


class FinalReview(BaseModel):
    label: Literal["normal", "defect", "cancelled"]
    defect_type: DefectType | None = None
    boxes: list[ReviewBox] = Field(default_factory=list)


@router.put("/inference/{request_id}/review")
def save_final_review(
    request_id: UUID,
    review: FinalReview,
    user: tuple[int, str] = Depends(get_current_user),
):
    if review.label == "defect":
        if not review.defect_type:
            raise HTTPException(422, "최종 불량에는 결함 유형이 필요합니다.")
        if any(box.x + box.w > REVIEW_IMAGE_WIDTH or box.y + box.h > REVIEW_IMAGE_HEIGHT
               for box in review.boxes):
            raise HTTPException(422, "박스는 184×597 이미지 범위 안에 있어야 합니다.")
    elif review.defect_type or review.boxes:
        raise HTTPException(422, "결함 유형과 박스는 최종 불량에만 입력할 수 있습니다.")

    user_id, _ = user
    boxes = [box.model_dump() for box in review.boxes]
    record = db.finalize_inference_review(request_id, user_id, review.label, review.defect_type, boxes)
    if record is None:
        raise HTTPException(404, "검사 기록을 찾을 수 없습니다.")
    cancelled = review.label == "cancelled" and record["review_status"] == "cancelled"
    finalized = record["review_status"] == "finalized" and (
        record["reviewed_label"], record["reviewed_defect_type"], record["reviewed_boxes"]
    ) == (review.label, review.defect_type, boxes)
    if not (cancelled or finalized):
        raise HTTPException(409, "이미 처리된 판정이거나 재검토 대상이 아닙니다.")
    return {"id": request_id, **record}


@router.get("/inference/{request_id}/image", dependencies=[Depends(require_admin)])
def read_inference_image(request_id: UUID):
    path = image_store.find_image(str(request_id))
    if path is None:
        raise HTTPException(404, "이미지가 없습니다. 보관 기간이 지나 삭제됐을 수 있습니다.")
    return FileResponse(path, headers={"Cache-Control": "private, max-age=300"})
