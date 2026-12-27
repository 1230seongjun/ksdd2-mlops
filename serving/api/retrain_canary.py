"""[재학습] 카나리 판단 (DB 읽기만). 전체 설명은 retrain_engine.py.

더 나은 모델인지는 검증셋으로 정한다: 라벨이 있고 학습에 쓰지 않은 사진으로 두 모델을 잰 점수 (학습 때 MLflow 에 남긴 holdout_* 값).
라인 검사에는 정답이 없어 누가 맞았는지 알 수 없다. 그래서 새 모델이 실제 라인에서 충분히 검사했는지만 보고, 불량 판정 비율은 참고로 남긴다."""
import os
from datetime import timedelta

from psycopg.rows import dict_row

CANARY_WARMUP_SECONDS = int(os.getenv("CANARY_WARMUP_SECONDS", "60"))
CANARY_MIN_SAMPLES = int(os.getenv("CANARY_MIN_SAMPLES", "200"))
CANARY_MAX_DEFECT_RISE = float(os.getenv("CANARY_MAX_DEFECT_RISE", "0.15"))   # 참고 표시용. 정답이 없는 라인 검사라 판단에 쓰지 않는다
CANARY_MAX_LATENCY_RATIO = float(os.getenv("CANARY_MAX_LATENCY_RATIO", "1.5"))   # 판단에 쓰지 않는다 (배포 · CPU 등 모델 밖의 영향을 받음). 분석 LLM 이 이 값을 읽어서 남겨 둔다
CANARY_MAX_DEFECT_DROP = float(os.getenv("CANARY_MAX_DEFECT_DROP", "0.05"))       # 참고 표시용 (위와 같음)
HOLDOUT_MAX_MISSED_RISE = int(os.getenv("HOLDOUT_MAX_MISSED_RISE", "0"))         # 놓친 불량이 운영 모델보다 이 장수 넘게 많으면 막는다
HOLDOUT_MAX_FALSE_RISE = float(os.getenv("HOLDOUT_MAX_FALSE_RISE", "0.02"))      # 정상을 불량으로 본 비율이 이만큼(비율 차이) 넘게 오르면 막는다
HOLDOUT_MAX_TYPE_DROP = float(os.getenv("HOLDOUT_MAX_TYPE_DROP", "0.05"))        # 결함 유형을 맞힌 비율이 이만큼 넘게 내리면 막는다


# ---------------------------------------------------------------- 카나리 판단
def group_stats(cur, table, since, versions, detector):
    """라인 검사 · 운영 슬롯(model_choice = champion) 기록만 버전별로 센다. 수동 검사 · 후보 모델 검사는 뺀다.
    작업자 확정을 기다리는 건(inference_review_queue)도 AI 판정 그대로 센다. 빼면 작업자가 처리한 속도에 따라 비율이 달라진다."""
    defect, part = ("t.is_defect", "detector") if detector else ("NULL::boolean", "classifier")
    rows = cur.execute(
        f"WITH checks AS ("
        f"SELECT t.model_version AS version, {defect} AS is_defect, r.total_latency_ms::float AS ms "
        f"FROM inference_requests r JOIN {table} t ON t.request_id = r.id "
        f"WHERE r.created_at >= %(since)s AND r.line_id IS NOT NULL AND r.model_choice = 'champion' "
        f"UNION ALL "
        f"SELECT substring(q.payload->'{part}'->>'model_name' FROM '[0-9]+$')::int, "
        f"(q.payload->'detector'->>'is_defect')::boolean, (q.payload->>'total_latency_ms')::float "
        f"FROM inference_review_queue q JOIN production_lines p ON p.code = split_part(q.payload->>'filename', '/', 1) "
        f"WHERE q.created_at >= %(since)s AND q.payload->>'model_choice' = 'champion') "
        f"SELECT version, count(*) AS samples, avg(is_defect::int)::float AS defect_rate, avg(ms)::float AS latency_ms, "
        f"percentile_cont(0.95) WITHIN GROUP (ORDER BY ms)::float AS p95_ms "
        f"FROM checks WHERE version = ANY(%(versions)s) GROUP BY version",
        {"since": since, "versions": list(versions)},
    ).fetchall()
    return {row["version"]: row for row in rows}


EMPTY = {"samples": 0, "defect_rate": None, "latency_ms": None, "p95_ms": None}


def read_holdout(key, metrics):
    """학습 때 남긴 점수(MLflow metrics) → 검증셋 비교. 운영 모델과 비교한 기록이 없으면 None."""
    normal, defect, version = (metrics.get(k) for k in ("holdout_normal", "holdout_defect", "champion_holdout_version"))
    if not normal or not defect or version is None:
        return None
    found = {"champion_version": int(version), "normal": int(normal), "defect": int(defect)}
    for side, prefix in (("stable", "champion_holdout_"), ("canary", "holdout_")):
        if key == "detector":
            found[side] = {"missed": int(metrics[prefix + "false_negatives"]), "false_alarms": int(metrics[prefix + "false_positives"])}
        else:
            found[side] = {"wrong_type": round((1 - metrics[prefix + "color_acc"]) * defect)}
    return found


def check_holdout(name, key, holdout):
    """검증셋에서 새 모델이 운영 모델보다 나빠졌는지. 막을 이유 목록."""
    if not holdout:
        return [f"{name} 검증셋 비교 기록 없음"]
    stable, canary, reasons = holdout["stable"], holdout["canary"], []
    if key == "classifier":
        if (canary["wrong_type"] - stable["wrong_type"]) / holdout["defect"] > HOLDOUT_MAX_TYPE_DROP:
            reasons.append(f"검증셋에서 유형을 틀린 불량이 {stable['wrong_type']}장 → {canary['wrong_type']}장으로 늘어남")
        return reasons
    if canary["missed"] - stable["missed"] > HOLDOUT_MAX_MISSED_RISE:
        reasons.append(f"검증셋에서 놓친 불량이 {stable['missed']}장 → {canary['missed']}장으로 늘어남")
    if (canary["false_alarms"] - stable["false_alarms"]) / holdout["normal"] > HOLDOUT_MAX_FALSE_RISE:
        reasons.append(f"검증셋에서 불량으로 잘못 본 정상이 {stable['false_alarms']}장 → {canary['false_alarms']}장으로 늘어남")
    return reasons


def check_pair(name, stable, canary, detector):
    """라인 검사 확인. 막을 이유 목록(검사 수 부족)과 참고 메모(불량 판정 비율 차이)를 돌려준다."""
    reasons, notes = [], []
    for side, label in ((stable, "운영"), (canary, "카나리")):
        if side["samples"] < CANARY_MIN_SAMPLES:
            reasons.append(f"{name} {label} 검사 수 부족 ({side['samples']}건, 필요 {CANARY_MIN_SAMPLES}건)")
    if reasons:
        return reasons, notes
    if detector:
        change = canary["defect_rate"] - stable["defect_rate"]
        if change > CANARY_MAX_DEFECT_RISE:
            notes.append(f"불량 판정 비율이 {stable['defect_rate']:.0%} → {canary['defect_rate']:.0%} 로 올라감")
        if -change > CANARY_MAX_DEFECT_DROP:
            notes.append(f"불량 판정 비율이 {stable['defect_rate']:.0%} → {canary['defect_rate']:.0%} 로 줄어듦")
    return reasons, notes


def compare(conn, rollout):
    """검증셋 점수(시작할 때 rollout.result.holdout 에 저장)와 같은 시간대의 라인 검사를 비교한다. 바뀐 모델마다 따로 본다.
    강제 시험(result.forced)은 검증셋에서 나빴던 점을 막을 이유 대신 참고로 남긴다. 라인 검사 수는 똑같이 확인한다."""
    saved = rollout.get("result") or {}
    holdout, forced = saved.get("holdout") or {}, bool(saved.get("forced"))
    since = rollout["started_at"] + timedelta(seconds=CANARY_WARMUP_SECONDS)
    result = {"since": since.isoformat(), "models": {}, "holdout": holdout,
              "rules": {"min_samples": CANARY_MIN_SAMPLES, "max_defect_rise": CANARY_MAX_DEFECT_RISE,
                        "max_defect_drop": CANARY_MAX_DEFECT_DROP, "max_latency_ratio": CANARY_MAX_LATENCY_RATIO,
                        "max_missed_rise": HOLDOUT_MAX_MISSED_RISE, "max_false_rise": HOLDOUT_MAX_FALSE_RISE, "max_type_drop": HOLDOUT_MAX_TYPE_DROP}}
    if forced:
        result["forced"] = True
    reasons, notes = [], []
    with conn.cursor(row_factory=dict_row) as cur:
        for key, table, name in (("detector", "detector_results", "이상 탐지"), ("classifier", "classifier_results", "결함 분류")):
            old, new = rollout[f"{key}_from"], rollout[f"{key}_to"]
            if not new or new == old:
                continue
            groups = group_stats(cur, table, since, (old, new), key == "detector")
            stable, canary = groups.get(old, EMPTY), groups.get(new, EMPTY)
            more, extra = check_pair(name, stable, canary, key == "detector")
            worse = check_holdout(name, key, holdout.get(key))
            reasons += more if forced else worse + more
            notes += worse + extra if forced else extra
            result["models"][key] = {"stable": {"version": old, **{k: stable[k] for k in EMPTY}},
                                     "canary": {"version": new, **{k: canary[k] for k in EMPTY}}}
    # 화면 호환: 예전 키(compared_by · stable · canary)는 이상 탐지(없으면 분류) 기준으로 남긴다
    first = result["models"].get("detector") or result["models"].get("classifier") or {"stable": {}, "canary": {}}
    result.update(compared_by="detector" if "detector" in result["models"] else "classifier",
                  stable=first["stable"], canary=first["canary"], notes=notes)
    return result, reasons


def passed(rollout):
    return bool(rollout and (rollout.get("result") or {}).get("verdict") == "passed")
