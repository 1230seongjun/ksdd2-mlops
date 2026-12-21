"""[재학습] 카나리 판단: 운영 서버와 카나리 서버의 라인 검사 기록을 같은 기준으로 비교한다 (DB 읽기만). 전체 설명은 retrain_engine.py."""
import os
from datetime import timedelta

from psycopg.rows import dict_row

CANARY_WARMUP_SECONDS = int(os.getenv("CANARY_WARMUP_SECONDS", "60"))
CANARY_MIN_SAMPLES = int(os.getenv("CANARY_MIN_SAMPLES", "20"))
CANARY_MAX_DEFECT_RISE = float(os.getenv("CANARY_MAX_DEFECT_RISE", "0.15"))
CANARY_MAX_LATENCY_RATIO = float(os.getenv("CANARY_MAX_LATENCY_RATIO", "1.5"))   # 평균 · P95 검사 시간 둘 다
CANARY_MAX_DEFECT_DROP = float(os.getenv("CANARY_MAX_DEFECT_DROP", "0.05"))       # 불량 판정이 크게 줄어도 막는다 (미검출 의심)
CANARY_MAX_REVIEW_RISE = float(os.getenv("CANARY_MAX_REVIEW_RISE", "0.15"))       # 재검토 요청 비율 상승 한도
CANARY_MIN_REVIEWED = int(os.getenv("CANARY_MIN_REVIEWED", "5"))                  # 작업자 확정 미검출 비교에 필요한 건수 (모자라면 표시만)


# ---------------------------------------------------------------- 카나리 판단
def group_stats(cur, table, since, versions, detector):
    """라인 검사(line_id 있음) · 운영 슬롯(model_choice = champion) 기록만 버전별로 센다. 수동 검사 · 후보 모델 검사는 뺀다."""
    defect = "avg(t.is_defect::int)::float" if detector else "NULL::float"
    missed = ("count(*) FILTER (WHERE r.review_status = 'finalized' AND NOT t.is_defect AND r.reviewed_label = 'defect')"
              if detector else "NULL::bigint")
    rows = cur.execute(
        f"SELECT t.model_version AS version, count(*) AS samples, {defect} AS defect_rate, "
        f"avg(r.total_latency_ms)::float AS latency_ms, "
        f"percentile_cont(0.95) WITHIN GROUP (ORDER BY r.total_latency_ms)::float AS p95_ms, "
        f"avg((r.review_status <> 'not_required')::int)::float AS review_rate, "
        f"count(*) FILTER (WHERE r.review_status = 'finalized') AS reviewed, {missed} AS missed "
        f"FROM inference_requests r JOIN {table} t ON t.request_id = r.id "
        f"WHERE r.created_at >= %s AND t.model_version = ANY(%s) AND r.line_id IS NOT NULL AND r.model_choice = 'champion' "
        f"GROUP BY t.model_version",
        (since, list(versions)),
    ).fetchall()
    return {row["version"]: row for row in rows}


EMPTY = {"samples": 0, "defect_rate": None, "latency_ms": None, "p95_ms": None, "review_rate": None, "reviewed": 0, "missed": None}


def check_pair(name, stable, canary, detector):
    """카나리가 운영 모델보다 나빠졌는지. 막을 이유 목록과 참고 메모를 돌려준다."""
    reasons, notes = [], []
    for side, label in ((stable, "운영"), (canary, "카나리")):
        if side["samples"] < CANARY_MIN_SAMPLES:
            reasons.append(f"{name} {label} 검사 수 부족 ({side['samples']}건, 필요 {CANARY_MIN_SAMPLES}건)")
    if reasons:
        return reasons, notes
    if detector:
        change = canary["defect_rate"] - stable["defect_rate"]
        if change > CANARY_MAX_DEFECT_RISE:
            reasons.append(f"불량 판정 비율이 {stable['defect_rate']:.0%} → {canary['defect_rate']:.0%} 로 올라감")
        if -change > CANARY_MAX_DEFECT_DROP:
            reasons.append(f"불량 판정 비율이 {stable['defect_rate']:.0%} → {canary['defect_rate']:.0%} 로 줄어듦 (미검출 의심)")
        if canary["review_rate"] - stable["review_rate"] > CANARY_MAX_REVIEW_RISE:
            reasons.append(f"재검토 요청 비율이 {stable['review_rate']:.0%} → {canary['review_rate']:.0%} 로 올라감")
        if min(stable["reviewed"], canary["reviewed"]) >= CANARY_MIN_REVIEWED:
            if canary["missed"] / canary["reviewed"] > stable["missed"] / stable["reviewed"]:
                reasons.append(f"작업자 확정 기준 미검출이 늘어남 (운영 {stable['missed']}/{stable['reviewed']} → 카나리 {canary['missed']}/{canary['reviewed']})")
        else:
            notes.append(f"작업자 확정 기록 부족으로 미검출 비교 못 함 (운영 {stable['reviewed']}건 · 카나리 {canary['reviewed']}건, 필요 {CANARY_MIN_REVIEWED}건)")
    for key, label in (("latency_ms", "평균"), ("p95_ms", "P95")):
        if stable[key] and canary[key] and canary[key] > stable[key] * CANARY_MAX_LATENCY_RATIO:
            reasons.append(f"{name} {label} 검사 시간이 {stable[key]:.0f}ms → {canary[key]:.0f}ms 로 느려짐")
    return reasons, notes


def compare(conn, rollout):
    """카나리(새 모델)와 운영 모델의 라인 검사 결과를 같은 시간대로 비교한다. 바뀐 모델마다 따로 본다."""
    since = rollout["started_at"] + timedelta(seconds=CANARY_WARMUP_SECONDS)
    result = {"since": since.isoformat(), "models": {},
              "rules": {"min_samples": CANARY_MIN_SAMPLES, "max_defect_rise": CANARY_MAX_DEFECT_RISE,
                        "max_defect_drop": CANARY_MAX_DEFECT_DROP, "max_review_rise": CANARY_MAX_REVIEW_RISE,
                        "max_latency_ratio": CANARY_MAX_LATENCY_RATIO, "min_reviewed": CANARY_MIN_REVIEWED}}
    reasons, notes = [], []
    with conn.cursor(row_factory=dict_row) as cur:
        for key, table, name in (("detector", "detector_results", "이상 탐지"), ("classifier", "classifier_results", "결함 분류")):
            old, new = rollout[f"{key}_from"], rollout[f"{key}_to"]
            if not new or new == old:
                continue
            groups = group_stats(cur, table, since, (old, new), key == "detector")
            stable, canary = groups.get(old, EMPTY), groups.get(new, EMPTY)
            more, extra = check_pair(name, stable, canary, key == "detector")
            reasons += more; notes += extra
            result["models"][key] = {"stable": {"version": old, **{k: stable[k] for k in EMPTY}},
                                     "canary": {"version": new, **{k: canary[k] for k in EMPTY}}}
    # 화면 호환: 예전 키(compared_by · stable · canary)는 이상 탐지(없으면 분류) 기준으로 남긴다
    first = result["models"].get("detector") or result["models"].get("classifier") or {"stable": {}, "canary": {}}
    result.update(compared_by="detector" if "detector" in result["models"] else "classifier",
                  stable=first["stable"], canary=first["canary"], notes=notes)
    return result, reasons


def passed(rollout):
    return bool(rollout and (rollout.get("result") or {}).get("verdict") == "passed")
