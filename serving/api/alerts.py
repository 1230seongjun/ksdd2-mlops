"""화면 위 알림 배너용 API. main.py 끝에서 register(...) 한 줄로 붙인다.

GET  /alerts       로그인한 사용자. 지금 띄울 알림 목록 (화면이 30초마다 묻는다)

알림은 따로 저장하지 않고 물을 때마다 지금 상태로 만든다 (트리거 = 조건을 넘으면 뜨고, 내려가면 사라짐).
  defect_rate  최근 DEFECT_WINDOW_MINUTES 분 검사 중 불량 판정 비율이 DEFECT_RATE 이상 (검사 DEFECT_MIN_COUNT 건 이상일 때만)
  training     재학습 완료·실패 (최근 TRAINING_HOURS 시간, 관리자만. 학습 이력은 관리자 화면이라서)
  model        기본 검사 모델을 불러오지 못함
서버 자체가 응답하지 않는 경우와 테스트 알림은 화면(alert-banner.js)이 직접 띄운다.
테스트 알림을 서버에 두지 않는 이유: api Pod가 여러 개(HPA 2~3)라 메모리에 두면 Pod마다 보였다 안 보였다 한다.
can_send_test 는 관리자 화면에만 "알림 테스트" 버튼을 보이게 하는 표시다.
조절 포인트: 아래 환경변수 4개
"""
import os
from datetime import datetime, timedelta, timezone

from fastapi import Depends, FastAPI, HTTPException

import db

DEFECT_WINDOW_MINUTES = int(os.getenv("ALERT_DEFECT_WINDOW_MINUTES", "60"))
DEFECT_RATE = float(os.getenv("ALERT_DEFECT_RATE", "0.3"))
DEFECT_MIN_COUNT = int(os.getenv("ALERT_DEFECT_MIN_COUNT", "20"))
TRAINING_HOURS = int(os.getenv("ALERT_TRAINING_HOURS", "24"))


def _now() -> datetime:
    return datetime.now(timezone.utc)


def defect_rate_alert() -> dict | None:
    # 라인 모니터(db.LINE_EVENTS)와 같은 기준: 확정된 검사 + 재검토 대기 중인 검사(취소된 것은 payload 가 비어 빠짐).
    # 재검토가 확정되면 대기열에서 지워지고 inference_requests 로 옮겨지므로 두 번 세지 않는다.
    since = _now() - timedelta(minutes=DEFECT_WINDOW_MINUTES)
    with db.connect_db() as conn:
        total, defects = conn.execute(
            "SELECT count(*), count(*) FILTER (WHERE prediction = 'defect') FROM ("
            " SELECT prediction FROM inference_requests WHERE created_at >= %(since)s"
            " UNION ALL"
            " SELECT payload->>'prediction' FROM inference_review_queue"
            " WHERE payload IS NOT NULL AND created_at >= %(since)s"
            ") AS recent",
            {"since": since},
        ).fetchone()
    if total < DEFECT_MIN_COUNT or defects / total < DEFECT_RATE:
        return None
    now = _now()
    return {
        # 같은 시간대(1시간)에는 같은 id → 닫으면 그 시간 동안은 다시 안 뜨고, 계속 높으면 다음 시간에 다시 뜬다
        "id": "defect-rate-" + now.strftime("%Y%m%d%H"),
        "level": "warning",
        "kind": "defect_rate",
        "data": {"rate": round(defects / total, 3), "defects": defects, "total": total,
                 "minutes": DEFECT_WINDOW_MINUTES, "limit": DEFECT_RATE},
        "at": now.isoformat(),
    }


def training_alerts(call_training_gpu) -> list[dict]:
    try:
        jobs = call_training_gpu("GET", "/jobs")
    except HTTPException:
        return []  # 학습 서비스가 없거나 응답이 없으면 알림을 만들지 않는다 (재학습 화면이 따로 알려 준다)
    since = _now() - timedelta(hours=TRAINING_HOURS)
    alerts = []
    for job in jobs:
        if job.get("status") not in ("succeeded", "failed") or not job.get("finished_at"):
            continue
        if datetime.fromisoformat(job["finished_at"]) < since:
            continue
        alerts.append({
            "id": "training-" + job["job_id"],
            "level": "info" if job["status"] == "succeeded" else "warning",
            "kind": "training",
            "data": {"status": job["status"], "model": job.get("model"),
                     "version": job.get("registered_model_version")},
            "at": job["finished_at"],
        })
    return alerts


def register(app: FastAPI, get_current_user, call_training_gpu) -> None:
    @app.get("/alerts")
    def list_alerts(user: tuple[int, str] = Depends(get_current_user)):
        is_admin = user[1] == "admin"
        alerts = []
        champion = app.state.sets.get("champion", {})
        if champion.get("failed") and champion.get("detector") is None:
            alerts.append({"id": "model-failed", "level": "error", "kind": "model", "data": {},
                           "at": _now().isoformat()})
        try:
            rate = defect_rate_alert()
        except Exception:
            rate = None  # DB 문제는 검사·이력 화면이 따로 알려 준다
        if rate:
            alerts.append(rate)
        if is_admin:
            try:
                alerts.extend(training_alerts(call_training_gpu))
            except Exception:
                pass  # 학습 서버 응답 모양이 예상과 다르면 학습 알림만 뺀다 (재학습 화면이 따로 알려 준다)
        return {"alerts": alerts, "can_send_test": is_admin}
