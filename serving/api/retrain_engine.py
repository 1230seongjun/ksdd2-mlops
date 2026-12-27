"""재학습 일정 · 실행 기록 · 모델 승격(카나리). 화면 경로는 routes/retrain.py, 표는 infra/mlops/db/029_retrain.sql.

흐름
  일정(retrain_schedules) → 실행 기록(retrain_runs) 한 줄 → trainer 에 학습 요청 → 끝날 때까지 단계 상태를 옮겨 적는다
  승격 버튼 → MLflow @canary → 카나리 모델 서버 1대만 새 모델로 검사 → CANARY_MINUTES 뒤 판단 → @champion 확정 또는 취소
  (모델 서버는 30초마다 별칭을 확인해 바뀌면 새 모델을 다 올린 뒤 갈아 끼운다: model_state.py)
파일
  retrain_engine.py    이 파일: 화면 요약(overview) · 백그라운드 실행기(tick). routes/retrain.py · main.py 는 이 파일만 부른다
  retrain_common.py    같이 쓰는 설정 · 도구 (실행기 켜짐, 시각, DB 잠금, MLflow 별칭 읽기)
  retrain_schedule.py  일정 · 실행 기록 · 학습 단계 상태
  retrain_canary.py    카나리 판단 (검증셋 점수 비교 + 라인 검사 수 확인)
  retrain_rollout.py   승격 · 되돌리기 (MLflow 별칭 변경 + model_rollouts 기록)
백그라운드는 api 파드마다 돌지만 DB 잠금으로 한 번에 한 파드만 일한다. RETRAIN_SCHEDULER=on 일 때만 돈다 (retrain 피처).

학습 종류 (KINDS)
  일별: 다음 날 작업 준비. 최근 24시간 검사만 더해 이상 탐지만, 미세조정 없이 기억 창고(메모리 뱅크)만 새로 만든다. 등록하지 않는다
  주별: 정식 후보. 두 모델 전체 학습, 품질 기준(model/model_gate.py)을 통과하면 @challenger 로 등록한다

조절값 (환경변수)
  RETRAIN_TICK_SECONDS     30    몇 초마다 일정 · 진행 · 카나리를 확인할지
  RETRAIN_GRACE_MINUTES    10    예정 시각보다 이만큼 늦게 알면 실행하지 않고 '건너뜀'으로 남긴다 (API 가 꺼져 있던 경우)
  RETRAIN_QUEUE_MINUTES    120   다른 학습이 끝나길 기다리는 최대 시간
  CANARY_MINUTES           30    카나리로 지켜보는 시간 (발표 때는 10 정도)
  RETRAIN_FORCE            off   on 이면 검증셋에서 나빴던 후보도 [강제로 시험] 할 수 있다 (시연용)
  CANARY_WARMUP_SECONDS    60    카나리 서버가 새 모델을 올리는 시간. 이 뒤의 검사만 비교한다
  CANARY_MIN_SAMPLES       200   판단에 필요한 카나리 검사 수
  CANARY_MAX_DEFECT_RISE   0.15  불량 판정 비율 차이 참고값. 라인 검사에는 정답이 없어 판단에 쓰지 않는다 (CANARY_MAX_DEFECT_DROP 도 같음)
  HOLDOUT_MAX_MISSED_RISE  0     검증셋에서 놓친 불량이 운영 모델보다 이 장수 넘게 많으면 시험하지 않는다
  HOLDOUT_MAX_FALSE_RISE   0.02  검증셋에서 정상을 불량으로 본 비율이 이만큼 넘게 오르면 시험하지 않는다
  HOLDOUT_MAX_TYPE_DROP    0.05  검증셋에서 결함 유형을 맞힌 비율이 이만큼 넘게 내리면 시험하지 않는다
  CANARY_MAX_LATENCY_RATIO 1.5   검사 시간 참고값. 판단에는 쓰지 않는다 (배포 · CPU 등 모델 밖의 영향을 받음)
"""
import os
import threading
import time

from psycopg.rows import dict_row

import db
from retrain_common import log, ENABLED, now, locked, aliases
from retrain_schedule import KINDS, next_due, plan_schedules, advance_runs, queue_manual_run, update_schedule, delete_run, usable_count
from retrain_canary import CANARY_WARMUP_SECONDS, CANARY_MIN_SAMPLES, CANARY_MAX_DEFECT_RISE, CANARY_MAX_LATENCY_RATIO, CANARY_MAX_DEFECT_DROP, HOLDOUT_MAX_MISSED_RISE, HOLDOUT_MAX_FALSE_RISE, HOLDOUT_MAX_TYPE_DROP, compare, passed
from retrain_rollout import CANARY_MINUTES, FORCE_ENABLED, decide_rollout, start_rollout, settle_rollout, rollback
# queue_manual_run · update_schedule · delete_run · usable_count · start_rollout · settle_rollout · rollback 은 routes/retrain.py 가 retrain_engine.이름 으로 부른다 (나누기 전과 같은 경로)

TICK_SECONDS = int(os.getenv("RETRAIN_TICK_SECONDS", "30"))

_state = {"thread": None, "last_tick": None, "last_error": None}


# ---------------------------------------------------------------- 화면 조회
def overview():
    moment = now()
    with db.connect_db() as conn, conn.cursor(row_factory=dict_row) as cur:
        schedules = cur.execute("SELECT kind, enabled, run_time, weekday, updated_at FROM retrain_schedules ORDER BY kind").fetchall()
        runs = cur.execute("SELECT * FROM retrain_runs ORDER BY created_at DESC LIMIT 20").fetchall()
        rollouts = cur.execute("SELECT * FROM model_rollouts ORDER BY started_at DESC LIMIT 8").fetchall()
        live = None
        if rollouts and rollouts[0]["status"] == "canary":
            live = rollouts[0]["result"] if passed(rollouts[0]) else compare(conn, rollouts[0])[0]
        # 그림의 '라인 검사 요청' 흐름: 최근 1분 검사 수 (기존 검사 기록을 읽기만, created_at 인덱스)
        traffic = cur.execute("SELECT count(*) AS n FROM inference_requests WHERE created_at > now() - interval '1 minute'").fetchone()["n"]
    for schedule in schedules:
        schedule["next_at"] = next_due(schedule, moment).isoformat() if schedule["enabled"] else None
        schedule["run_time"] = schedule["run_time"].strftime("%H:%M")
        schedule.update(label=KINDS[schedule["kind"]]["label"], summary=KINDS[schedule["kind"]]["summary"])
    try:
        current = aliases()
    except Exception:
        current = None
    return {
        "enabled": True, "scheduler": ENABLED, "now": moment.isoformat(), "schedules": schedules, "runs": runs,
        "rollouts": rollouts, "canary_live": live, "aliases": current, "traffic_1m": traffic,
        "settings": {"canary_minutes": CANARY_MINUTES, "force": FORCE_ENABLED, "warmup_seconds": CANARY_WARMUP_SECONDS,
                     "min_samples": CANARY_MIN_SAMPLES, "max_defect_rise": CANARY_MAX_DEFECT_RISE,
                     "max_defect_drop": CANARY_MAX_DEFECT_DROP,
                     "max_latency_ratio": CANARY_MAX_LATENCY_RATIO,
                     "max_missed_rise": HOLDOUT_MAX_MISSED_RISE, "max_false_rise": HOLDOUT_MAX_FALSE_RISE, "max_type_drop": HOLDOUT_MAX_TYPE_DROP},
        "last_tick": _state["last_tick"], "last_error": _state["last_error"],
    }


# ---------------------------------------------------------------- 백그라운드
def tick():
    with db.connect_db() as conn, conn.transaction():
        if not locked(conn, wait=False):
            return
        plan_schedules(conn)
        advance_runs(conn)
        decide_rollout(conn)
    _state["last_tick"] = now().isoformat()


def start_background():
    if not ENABLED or TICK_SECONDS <= 0 or _state["thread"]:
        return

    def loop():
        failing = False
        while True:
            try:
                tick()
                _state["last_error"], failing = None, False
            except Exception as exc:   # 표가 아직 없거나 DB · MLflow 장애: 한 번만 경고하고 계속 시도
                _state["last_error"] = type(exc).__name__
                if not failing:
                    log.warning("재학습 확인 실패 (계속 재시도): %s", exc)
                failing = True
            time.sleep(TICK_SECONDS)

    _state["thread"] = threading.Thread(target=loop, name="retrain-scheduler", daemon=True)
    _state["thread"].start()
