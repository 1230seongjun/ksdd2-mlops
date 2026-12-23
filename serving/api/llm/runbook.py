"""[LLM 도우미] runbook 규칙: 기본 항목(runbook.json) + 화면에서 고친 항목(runbook_items 표)을 합치고, 오류에 맞는 항목을 고른다.

DB 는 routes/runbook.py 가 읽고 쓴다. 표를 못 읽으면 기본 항목만 쓴다.
"""
import json
import re
from pathlib import Path

DEFAULTS = json.loads((Path(__file__).parent / "runbook.json").read_text(encoding="utf-8"))
SYMPTOMS = {m for r in DEFAULTS if r.get("symptom_only") for m in r["match"]}   # 원인을 알려 주지 않는 신호. 원인 항목의 조건으로 쓰면 모든 재시작이 그 이름이 된다
FIELDS = ("name", "match", "log", "cause", "steps", "checked")
# 화면에서 고를 수 있는 신호 (llm_diagnose.find 가 만드는 값). 기본 항목이 없는 신호도 둔다: 새 항목을 만들 때 고를 수 있게
# app:이름 = 그 워크로드의 파드가 부족한데 종료 이유가 없음 (파드 삭제 등). 목록에 없는 워크로드도 쓸 수 있다
SIGNALS = {
    "app:model-server": "모델 서버 파드 부족", "app:inspection-consumer": "Consumer 파드 부족", "app:inspection-publisher": "Publisher 파드 부족",
    "app:rabbitmq": "RabbitMQ 파드 부족", "app:zd-pg": "DB 파드 부족", "app:prometheus": "Prometheus 파드 부족", "app:api": "API 파드 부족",
    "OOMKilled": "메모리 부족으로 종료", "OOMKilling": "메모리 부족 이벤트", "CrashLoopBackOff": "반복 재시작", "PodCrashLooping": "반복 재시작 경보",
    "ImagePullBackOff": "이미지 받기 반복 실패", "ErrImagePull": "이미지 받기 실패", "FailedScheduling": "놓을 노드 없음", "NodeNotReady": "노드 연결 끊김",
    "FailedMount": "볼륨 마운트 실패", "FailedAttachVolume": "볼륨 붙이기 실패", "PVCPending": "볼륨 준비 안 됨",
    "ModelServerAbsent": "모델 서버 없음 경보", "ConsumerWaitingModel": "모델 대기 경보", "stage:model": "모델 서버 단계 이상",
    "QueueBacklog": "대기열 밀림 경보", "ConsumerAbsent": "검사 처리기 없음 경보", "PipelineWaitTooLong": "검사 대기 시간 경보", "stage:queue": "대기열 단계 이상",
    "PipelineLatencyHigh": "검사 전체 지연 경보", "OutboxBacklog": "작업 전달 밀림 경보", "HPAMaxedOut": "자동 확장 최대 경보", "RabbitMQQuorumAtRisk": "RabbitMQ 2대 미만 경보",
    "PublisherAbsent": "Publisher 없음 경보", "ApiAbsent": "API 없음 경보", "PipelineFailureRateHigh": "검사 실패율 경보", "PredictErrorRateHigh": "화면 검사 오류 경보",
    "PredictLatencyHigh": "화면 검사 지연 경보", "NodeMemoryHigh": "노드 메모리 사용량 경보",
    "DBInstanceDown": "DB 멈춤 경보", "DBReplicaMissing": "DB 복제본 없음 경보", "PipelineSnapshotDown": "DB 상태 수집 실패 경보", "DBDiskUsageHigh": "DB 디스크 사용량 경보",
    "StorageUsageHigh": "저장 공간 사용량 높음", "DiskPressure": "노드 디스크 압박", "NodeDiskUsageHigh": "노드 디스크 사용량 경보", "Evicted": "자원 부족으로 쫓겨남",
}
APP = re.compile(r"app:[a-z0-9][a-z0-9.-]{0,62}")
LOG_MIN = 8   # 이보다 짧은 문구('error')는 거의 모든 로그에 맞는다


def selectable(signal: str) -> bool:
    return signal in SIGNALS or bool(APP.fullmatch(signal))


def squash(text: str) -> str:
    return " ".join(text.split()).lower()


def merge(rows: list[dict]) -> list[dict]:
    """rows: [{"id", "item", "updated_at", "updated_by"}]. 새로 만든 항목(최근 것부터)이 기본 항목보다 앞이다."""
    saved, known = {r["id"]: r for r in rows}, {d["id"] for d in DEFAULTS}
    base = [{**d, "log": "", "custom": False} for d in DEFAULTS]
    made = [{"id": r["id"], "custom": True} for r in sorted(rows, key=lambda r: r["updated_at"], reverse=True) if r["id"] not in known]
    out = []
    for item in made + base:
        row = saved.get(item["id"])
        out.append({**item, **({k: row["item"].get(k) for k in FIELDS} if row else {}), "symptom_only": bool(item.get("symptom_only")),
                    "updated_at": row and row["updated_at"], "updated_by": row and row["updated_by"]})
    return out


def clean(values: dict, before: dict | None, today: str) -> dict:
    """화면이 보낸 값을 확인해 저장할 모양으로 바꾼다. 잘못된 값이면 ValueError(사용자에게 보일 이유)."""
    name, cause, log = (" ".join((values.get(k) or "").split()) for k in ("name", "cause", "log"))
    steps = [s for s in (" ".join(x.split()) for x in values.get("steps") or []) if s]
    match, symptom = list(dict.fromkeys(values.get("match") or [])), bool(before and before["symptom_only"])
    if not name:
        raise ValueError("오류 이름을 입력하세요.")
    if not steps:
        raise ValueError("조치 순서를 한 줄 이상 입력하세요.")
    if not all(map(selectable, match)):
        raise ValueError("고를 수 없는 신호가 들어 있습니다.")
    if not symptom and set(match) & SYMPTOMS:
        raise ValueError("'반복 재시작'은 원인이 아니라 증상이라 조건으로 쓸 수 없습니다. 로그 문구를 쓰세요.")
    if symptom and log:
        raise ValueError("증상 항목에는 로그 문구를 쓸 수 없습니다. 새 항목을 만드세요.")
    if not match and not log:
        raise ValueError("신호를 고르거나 로그 문구를 입력하세요.")
    if log and (len(log) < LOG_MIN or "[가림]" in log):
        raise ValueError(f"로그 문구는 {LOG_MIN}자 이상이고 [가림]이 없어야 합니다.")
    kept = before and before["checked"] and before["steps"] == steps   # 확인한 뒤 조치를 바꿨으면 새 날짜로 적는다
    return {"name": name, "match": match, "log": log, "cause": cause, "steps": steps,
            "checked": (before["checked"] if kept else today) if values.get("checked") else None}


def pick(items: list[dict], signals: set, logs: str = "") -> tuple[dict | None, bool]:
    """(항목, 원인까지 아는지). 로그 문구가 맞는 항목 → 신호가 맞는 원인 항목 순서. 증상 항목만 맞으면 기본 조치로만 쓴다."""
    by_log = next((r for r in items if r.get("log") and not r.get("symptom_only") and squash(r["log"]) in logs), None)
    if by_log:
        return by_log, True
    hits = [r for r in items if signals & set(r["match"])]
    known = next((r for r in hits if not r.get("symptom_only")), None)
    return (known, True) if known else (hits[0] if hits else None, False)
