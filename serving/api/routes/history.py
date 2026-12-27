"""[검사 이력 탭] 이력 조회 · 작업자 목록 · 재검토 확정(검사 탭에서도 씀) · 검사 이미지(실시간 검사 화면에서도 씀). 화면: session.js · inspection.js · integrated-inspection.js"""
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
import line_access
from deps import get_current_user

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
    line: str | None = Query(default=None, pattern=r"^line-[0-9]{1,3}$"),
    status: Literal["pending", "done"] | None = None,
    source: Literal["line", "manual"] | None = None,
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
        codes = line_access.allowed_lines(conn, user_id, role)
        if line is not None and not line_access.can_access_line(codes, line):
            raise HTTPException(403, "배정되지 않은 라인입니다.")
        records, summary = db.list_inference_requests(
            conn, user_id, role, filename=filename, prediction=prediction,
            start=start, end=end, offset=offset, limit=limit,
            worker_id=worker_id,
            reviewed=reviewed, anomaly_min=anomaly_min, anomaly_max=anomaly_max,
            confidence_min=confidence_min, confidence_max=confidence_max,
            lines=codes, line=line, status=status, source=source,
        )
    total = summary["total"]

    response.headers["Cache-Control"] = "no-store"
    if export_csv:
        if total > export_limit or len(records) > export_limit:
            raise HTTPException(422, "CSV는 최대 10,000건까지 가능합니다. 검색 기간을 줄여 주세요.")

        output = io.StringIO()
        writer = csv.writer(output)
        writer.writerow([
            "요청 ID", "파일명", "작업자", "검사 시각(KST)",
            "이상치 탐지 버전", "분류 버전", "판정", "결함 종류",
            "이상 점수", "분류 점수", "처리 시간(ms)", "최종 판정",
            "라인", "AI 판정", "AI 결함 종류", "최종 상태", "판정자", "판정 시각(KST)"
        ])
        statuses = {"normal": "정상", "defect": "불량", "untyped": "미분류", "review": "재검토"}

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
                record["line"] or "수동 검사",
                verdicts.get(record["model_prediction"], ""),
                defects.get(record["model_defect_type"], ""),
                statuses.get(record["final_status"], ""),
                safe_cell(record["reviewer_account"] or ""),
                record["reviewed_at"].astimezone(timezone).strftime("%Y-%m-%d %H:%M:%S") if record["reviewed_at"] else "",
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

    for record in records:   # 원본 이미지 보존 여부 (Retention 으로 지워졌으면 False)
        record["has_image"] = image_store.find_image(str(record["id"])) is not None
    total_pages = (total + page_size - 1) // page_size
    return {"records": records, "page": page, "has_next": page < total_pages,
            "total": total, "total_pages": total_pages, "summary": summary}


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

    user_id, role = user
    boxes = [box.model_dump() for box in review.boxes]
    with db.connect_db() as conn:
        owner = line_access.record_owner(
            conn, request_id, user_id, role, line_access.allowed_lines(conn, user_id, role))
    if owner is None:
        raise HTTPException(404, "검사 기록을 찾을 수 없습니다.")
    # 기록은 접수한 계정(라인 시뮬레이터 등) 소유로 두고, 판정자는 reviewed_by 에 따로 남긴다
    record = db.finalize_inference_review(request_id, owner, review.label, review.defect_type, boxes)
    if record is not None and record["review_status"] in ("finalized", "cancelled"):
        with db.connect_db() as conn:
            if record["review_status"] == "finalized":
                line_access.set_reviewer(conn, request_id, user_id)
            line_access.record_change(conn, request_id, user_id, record, None)
    if record is None:
        raise HTTPException(404, "검사 기록을 찾을 수 없습니다.")
    cancelled = review.label == "cancelled" and record["review_status"] == "cancelled"
    finalized = record["review_status"] == "finalized" and (
        record["reviewed_label"], record["reviewed_defect_type"], record["reviewed_boxes"]
    ) == (review.label, review.defect_type, boxes)
    if not (cancelled or finalized):
        raise HTTPException(409, "이미 처리된 판정이거나 재검토 대상이 아닙니다.")
    return {"id": request_id, **record}


@router.get("/inference/{request_id}/trace")
def read_inspection_trace(request_id: UUID, response: Response, user: tuple[int, str] = Depends(get_current_user)):
    """생산라인 모니터링: 같은 검사 ID 의 저장된 단계 기록 (조회 전용)."""
    with db.connect_db() as conn:
        trace = line_access.inspection_trace(conn, request_id, user[0], user[1], line_access.allowed_lines(conn, *user))
    if trace is None:
        raise HTTPException(404, "검사 기록을 찾을 수 없습니다.")
    response.headers["Cache-Control"] = "no-store"
    return trace


@router.get("/inference/{request_id}/image")
def read_inference_image(request_id: UUID, user: tuple[int, str] = Depends(get_current_user)):
    with db.connect_db() as conn:
        allowed = line_access.record_owner(
            conn, request_id, user[0], user[1], line_access.allowed_lines(conn, *user)) is not None
    if not allowed:
        raise HTTPException(404, "이미지가 없습니다.")
    path = image_store.find_image(str(request_id))
    if path is None:
        raise HTTPException(404, "이미지가 없습니다. 보관 기간이 지나 삭제됐을 수 있습니다.")
    return FileResponse(path, headers={"Cache-Control": "private, max-age=300"})


# ---------------------------------------------------------------- 판정 완료 기록 재수정 · 변경 이력 (TX07~09)

class RevisedVerdict(BaseModel):
    label: Literal["normal", "defect"]
    defect_type: DefectType | None = None
    boxes: list[ReviewBox] = Field(default_factory=list)
    reason: str = Field(min_length=1, max_length=500)


@router.put("/inference/{request_id}/verdict")
def revise_verdict(request_id: UUID, body: RevisedVerdict, user: tuple[int, str] = Depends(get_current_user)):
    """자동 판정 또는 확정된 최종 판정을 다시 고친다. AI 원본은 유지, 변경은 inference_review_changes 에 남는다.
    status 가 finalized 로 바뀌므로 Retention 이 원본을 보존하고 재학습 데이터(build_dataset.py)에 들어간다."""
    if body.label == "defect":
        if not body.defect_type:
            raise HTTPException(422, "최종 불량에는 결함 유형이 필요합니다.")
        if any(b.x + b.w > REVIEW_IMAGE_WIDTH or b.y + b.h > REVIEW_IMAGE_HEIGHT for b in body.boxes):
            raise HTTPException(422, "박스는 184×597 이미지 범위 안에 있어야 합니다.")
    elif body.defect_type or body.boxes:
        raise HTTPException(422, "결함 유형과 박스는 최종 불량에만 입력할 수 있습니다.")
    user_id, role = user
    with db.connect_db() as conn:
        if line_access.record_owner(conn, request_id, user_id, role,
                                    line_access.allowed_lines(conn, user_id, role)) is None:
            raise HTTPException(404, "검사 기록을 찾을 수 없습니다.")
        if image_store.find_image(str(request_id)) is None:
            raise HTTPException(409, "원본 이미지가 없어 수정할 수 없습니다.")
        result = line_access.revise_verdict(conn, request_id, user_id, body.label, body.defect_type,
                                            [b.model_dump() for b in body.boxes], body.reason.strip())
    if result is None:
        raise HTTPException(409, "판정 대기 기록은 실시간 검사에서 확정해 주세요.")
    return {"id": request_id, **result}


@router.get("/inference/{request_id}/changes")
def read_verdict_changes(request_id: UUID, response: Response, user: tuple[int, str] = Depends(get_current_user)):
    with db.connect_db() as conn:
        if line_access.record_owner(conn, request_id, user[0], user[1],
                                    line_access.allowed_lines(conn, *user)) is None:
            raise HTTPException(404, "검사 기록을 찾을 수 없습니다.")
        changes = line_access.list_changes(conn, request_id)
    response.headers["Cache-Control"] = "no-store"
    return {"changes": changes}
