"""[AI 어시스턴트 탭] 현장 센서 · 검사 결과 · 큐 상태를 모아 로컬 LLM 분석 및 대응 방안을 제공한다."""
import json
import os
import re
import threading
import time
import urllib.error
import urllib.request
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field

import db
import line_access
from deps import get_current_user
from routes.lines import LINE_WINDOW_MINUTES, count_line_jobs

router = APIRouter()

LLM_BASE_URL = os.environ.get("LLM_BASE_URL", "").rstrip("/")
LLM_MODEL = os.environ.get("LLM_MODEL", "qwen")
LLM_TIMEOUT = int(os.environ.get("LLM_TIMEOUT", "60"))
LLM_API_KEY = os.environ.get("LLM_API_KEY", "").strip()
TELEMETRY_STALE_SECONDS = 30

# 생성 단계에서 한자(U+4E00~U+9FFF) · 일본어 가나(U+3040~U+30FF) 확률을 -inf로 원천 차단
KOREAN_GRAMMAR = (
    'root ::= [\\uAC00-\\uD7A3\\u3131-\\u31630-9a-zA-Z '
    '\\t\\n\\r.,:;%()/\\-+*\\u2103\\u00B0\\u00B7~!?\'\\"\\[\\]]+'
)
LEAKED_SCRIPT = re.compile(r"[\u3040-\u30ff\u4e00-\u9fff]")

SYSTEM_PROMPT = """너는 ZeroDefect 제조 표면 결함 검사 현장 운영 어시스턴트다.
반드시 자연스러운 한국어로만 답하라. 한자·일본어·불필요한 영어를 섞지 마라.
제공된 수치에 없는 원인을 추측해 지어내지 마라.

[설비 · 센서 기준]
- 공정 온도: 경고 35℃ / 정지 45℃
- 습도: 경고 70%
- 모터 진동: 경고 2.8 mm/s / 정지 7.1 mm/s
- 사진 자가 점검: 밝기 75% 미만(조명 점검), 선명도 60% 미만(렌즈·진동 점검)
- 장비 보관함: 3건 이상 경고 / 60건 정지

[시스템 처리 용량 실측 기준]
- 라인 최대 5개(초당 약 5.0건 접수) 기준:
  - 모델 서버 3대: 초당 4.4건 처리로 대기열 누적 및 지연 발생
  - 모델 서버 4대: 초당 5.0~5.9건 처리로 대기 10건 미만 · 지연 2초 이내 안정
- 대기열 누적 및 지연 급증 시: 모델 서버 증설 요청 또는 일부 라인 감속·일시 정지 권고

[답변 형식]
1. 판정: 정상 가동 / 주의 관찰 / 감속·점검 권고 / 즉시 라인 정지 권고 중 하나
2. 상황 분석: 제공된 수치를 근거로 1~2문장
3. 권장 조치: 작업자·운영자가 바로 실행할 행동 2~3가지"""

_telemetry_lock = threading.Lock()
_telemetry: dict[str, dict[str, Any]] = {}


class TelemetryPayload(BaseModel):
    line: str
    state: str = "RUN"
    temp: float | None = None
    hum: float | None = None
    vib: float | None = None
    bright: float | None = None
    sharp: float | None = None
    outbox: int = 0
    outbox_max: int = 60
    warnings: list[str] = Field(default_factory=list)
    faults: dict[str, bool] = Field(default_factory=dict)
    latch: str = ""
    remote_stop: bool = False


class AnalyzeRequest(BaseModel):
    line: str | None = None
    question: str = Field(default="", max_length=300)
    system_queue: dict[str, Any] | None = None


def _llm_headers() -> dict[str, str]:
    headers = {"Content-Type": "application/json"}
    if LLM_API_KEY:
        headers["Authorization"] = f"Bearer {LLM_API_KEY}"
    return headers


def _clean_sensor(line: str, raw: dict[str, Any]) -> dict[str, Any]:
    age = round(time.time() - raw["updated_at"], 1)
    entry = {
        "line": line,
        "state": raw["state"],
        "temp_c": raw["temp_c"],
        "hum_pct": raw["hum_pct"],
        "vib_mm_s": raw["vib_mm_s"],
        "brightness_pct": raw["brightness_pct"],
        "sharpness_pct": raw["sharpness_pct"],
        "outbox": raw["outbox"],
        "warnings": raw["warnings"],
        "active_faults": raw["active_faults"],
        "stale": age > TELEMETRY_STALE_SECONDS,
    }
    if raw["latch"]:
        entry["stop_reason"] = raw["latch"]
    return entry


def _build_context(target_line: str | None, system_queue: dict[str, Any] | None = None) -> dict[str, Any]:
    if target_line and not line_access.LINE_CODE.fullmatch(target_line):
        raise HTTPException(400, "유효하지 않은 라인 이름입니다.")

    with db.connect_db() as conn:
        summaries = line_access.list_line_summary(conn, LINE_WINDOW_MINUTES, None)
        jobs_by_line = count_line_jobs(conn)

    lines_info = []
    for item in summaries:
        name = item["line"]
        if target_line and name != target_line:
            continue
        processed = item.get("processed") or 0
        defects = item.get("defects") or 0
        waiting, failed, oldest = jobs_by_line.get(name, (0, 0, None))
        lines_info.append({
            "line": name,
            "stopped": bool(item.get("stopped")),
            "processed_10m": processed,
            "defects_10m": defects,
            "defect_rate_pct": round(defects / processed * 100, 1) if processed else 0.0,
            "reviews_10m": item.get("reviews") or 0,
            "queued_jobs": waiting,
            "oldest_wait_sec": round(oldest, 1) if oldest is not None else 0.0,
            "failed_24h": failed,
        })

    with _telemetry_lock:
        sensors = [
            _clean_sensor(name, data)
            for name, data in sorted(_telemetry.items())
            if not target_line or name == target_line
        ]

    context: dict[str, Any] = {
        "window_minutes": LINE_WINDOW_MINUTES,
        "target_line": target_line or "전체",
        "lines": lines_info,
        "sensors": sensors,
    }
    if system_queue:
        context["system_queue"] = system_queue
    return context


def _call_llm(messages: list[dict[str, str]], use_grammar: bool = True) -> str:
    body: dict[str, Any] = {
        "model": LLM_MODEL,
        "temperature": 0.2,
        "repeat_penalty": 1.0,
        "max_tokens": 350,
        "messages": messages,
    }
    if use_grammar:
        body["grammar"] = KOREAN_GRAMMAR

    req = urllib.request.Request(
        f"{LLM_BASE_URL}/v1/chat/completions",
        data=json.dumps(body).encode("utf-8"),
        headers=_llm_headers(),
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=LLM_TIMEOUT) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return (data["choices"][0]["message"]["content"] or "").strip()


@router.get("/llm/health")
def llm_health(response: Response, user: tuple[int, str] = Depends(get_current_user)):
    response.headers["Cache-Control"] = "no-store"
    if not LLM_BASE_URL:
        return {"configured": False, "ok": False, "detail": "LLM_BASE_URL이 설정되지 않았습니다."}
    try:
        req = urllib.request.Request(f"{LLM_BASE_URL}/health", headers=_llm_headers(), method="GET")
        with urllib.request.urlopen(req, timeout=3) as resp:
            ok = resp.status == 200
            return {"configured": True, "ok": ok, "detail": "연결됨" if ok else f"HTTP {resp.status}"}
    except Exception as e:
        return {"configured": True, "ok": False, "detail": f"연결 실패: {e}"}


@router.post("/llm/telemetry")
def receive_telemetry(payload: TelemetryPayload, user: tuple[int, str] = Depends(get_current_user)):
    if not line_access.LINE_CODE.fullmatch(payload.line):
        raise HTTPException(400, "유효하지 않은 라인 이름입니다.")
    active_faults = [k for k, v in payload.faults.items() if v]
    with _telemetry_lock:
        _telemetry[payload.line] = {
            "state": payload.state,
            "temp_c": round(payload.temp, 1) if payload.temp is not None else None,
            "hum_pct": round(payload.hum, 1) if payload.hum is not None else None,
            "vib_mm_s": round(payload.vib, 1) if payload.vib is not None else None,
            "brightness_pct": round(payload.bright * 100, 1) if payload.bright is not None else None,
            "sharpness_pct": round(payload.sharp * 100, 1) if payload.sharp is not None else None,
            "outbox": payload.outbox,
            "warnings": payload.warnings[:10],
            "active_faults": active_faults,
            "latch": payload.latch,
            "updated_at": time.time(),
        }
    return {"ok": True}


@router.get("/llm/context")
def read_llm_context(
    response: Response,
    line: str | None = None,
    user: tuple[int, str] = Depends(get_current_user),
):
    response.headers["Cache-Control"] = "no-store"
    return _build_context(line or None)


@router.post("/llm/analyze")
def analyze_status(
    req: AnalyzeRequest,
    response: Response,
    user: tuple[int, str] = Depends(get_current_user),
):
    response.headers["Cache-Control"] = "no-store"
    if not LLM_BASE_URL:
        raise HTTPException(503, "LLM 서버 주소(LLM_BASE_URL)가 설정되지 않았습니다.")

    context = _build_context(req.line or None, req.system_queue)
    user_prompt = f"현재 현장 데이터:\n{json.dumps(context, ensure_ascii=False)}\n"
    if req.question.strip():
        user_prompt += f"\n작업자 질문: {req.question.strip()}"
    else:
        user_prompt += "\n위 데이터를 바탕으로 현재 상황을 분석하고 권장 조치를 안내해줘."

    messages = [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": user_prompt},
    ]

    try:
        try:
            answer = _call_llm(messages, use_grammar=True)
        except urllib.error.HTTPError as e:
            if e.code == 400:
                answer = _call_llm(messages, use_grammar=False)
            else:
                raise
        if LEAKED_SCRIPT.search(answer):
            retry_messages = messages + [
                {"role": "assistant", "content": answer},
                {"role": "user", "content": "한자와 일본어를 모두 제거하고 순수 한국어로만 다시 작성해줘."},
            ]
            answer = _call_llm(retry_messages, use_grammar=True)
    except urllib.error.HTTPError as e:
        raise HTTPException(502, f"LLM 서버 오류 (HTTP {e.code})")
    except Exception as e:
        raise HTTPException(503, f"LLM 서버에 연결할 수 없습니다 ({e})")

    return {"answer": answer, "context": context}
