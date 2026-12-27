"""[재학습] 승격 · 되돌리기: MLflow 별칭(@canary · @champion · @previous)을 바꾸고 model_rollouts 에 기록한다. 전체 설명은 retrain_engine.py."""
import os

from fastapi import HTTPException
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

import db
from retrain_common import log, MODELS, now, locked, mlflow_client, aliases, require_enabled
from retrain_canary import check_holdout, compare, passed, read_holdout

CANARY_MINUTES = float(os.getenv("CANARY_MINUTES", "30"))
FORCE_ENABLED = os.getenv("RETRAIN_FORCE", "off") == "on"   # 강제 시험(시연용): 검증셋에서 운영보다 나빴던 후보도 시험한다


def apply_aliases(client, changes):
    """changes: [(모델 이름, 별칭, 버전 또는 None=삭제)]. 중간에 실패하면 이미 바꾼 것을 원래대로 돌리고 오류를 낸다
    (DB 기록은 같은 트랜잭션이 롤백되므로 MLflow 와 DB 가 어긋나지 않게)."""
    done = []
    try:
        for name, alias, version in changes:
            try:
                before = str(client.get_model_version_by_alias(name, alias).version)
            except Exception:
                before = None
            if version is None:
                if before is not None:
                    client.delete_registered_model_alias(name, alias)
            else:
                client.set_registered_model_alias(name, alias, str(version))
            done.append((name, alias, before))
    except Exception:
        for name, alias, before in reversed(done):
            try:
                if before is None:
                    client.delete_registered_model_alias(name, alias)
                else:
                    client.set_registered_model_alias(name, alias, before)
            except Exception:
                log.exception("별칭 원복 실패: %s @%s", name, alias)
        raise


def clear_canary(client):
    for name in MODELS.values():
        try:
            client.delete_registered_model_alias(name, "canary")
        except Exception:
            pass


def finish_rollout(conn, rollout, promote, reason, result, user_id=None):
    client = mlflow_client()
    if promote:
        current = aliases(client)
        changes = []
        for key, name in MODELS.items():
            old, new = rollout[f"{key}_from"], rollout[f"{key}_to"]
            if new and new != old:
                if old:
                    changes.append((name, "previous", old))
                changes.append((name, "champion", new))
                if current[key].get("challenger") == new:
                    changes.append((name, "challenger", None))
        apply_aliases(client, changes)
    clear_canary(client)
    result = {**(result or {}), "decided_by": user_id}
    conn.execute(
        "UPDATE model_rollouts SET status = %s, finished_at = now(), reason = %s, result = %s WHERE id = %s",
        ("promoted" if promote else "aborted", reason, Jsonb(result or {}), rollout["id"]),
    )
    log.info("카나리 %s: %s", "확정" if promote else "취소", reason)


def active_rollout(conn):
    with conn.cursor(row_factory=dict_row) as cur:
        return cur.execute("SELECT * FROM model_rollouts WHERE status = 'canary'").fetchone()


def decide_rollout(conn):
    """판단 시각이 되면 카나리를 끝낸다. 기준 미달은 취소, 통과는 '반영 대기'(상태는 canary 그대로)로 두고
    운영 모델(@champion) 변경은 사람이 '운영 반영' 버튼으로만 한다."""
    rollout = active_rollout(conn)
    if rollout is None or passed(rollout) or now() < rollout["decide_at"]:
        return
    result, reasons = compare(conn, rollout)
    if reasons:
        finish_rollout(conn, rollout, False, " · ".join(reasons), result)
        return
    clear_canary(mlflow_client())
    forced = result.get("forced")
    result.update(verdict="passed", decided_at=now().isoformat())
    conn.execute("UPDATE model_rollouts SET result = %s, reason = %s WHERE id = %s",
                 (Jsonb(result), "강제 시험 끝 · 운영 반영 대기 (검증셋 기준 미달)" if forced else "기준 통과 · 운영 반영 대기 (사람이 확인 후 반영)", rollout["id"]))
    log.info("카나리 %s: 운영 반영 대기", "강제 시험 끝" if forced else "기준 통과")


def candidate_holdout(client, plan, force=False):
    """후보 모델을 학습할 때 남긴 검증셋 점수와 운영보다 나쁜지. 비교할 수 없거나 운영 모델보다 나쁘면 시험을 시작하지 않는다 (나쁜 줄 아는 모델을 라인에 넣지 않게).
    force 면 나쁜 후보만 통과시킨다. 비교 기록이 없는 후보는 그대로 막는다."""
    found, worse = {}, False
    for key, name in MODELS.items():
        old, new = plan[key]
        if not new or new == old:
            continue
        label = "이상 탐지" if key == "detector" else "결함 분류"
        try:
            metrics = client.get_run(client.get_model_version(name, str(new)).run_id).data.metrics
        except Exception as exc:
            raise HTTPException(502, "후보 모델의 학습 점수를 읽지 못했습니다. 잠시 뒤 다시 시도하세요.") from exc
        found[key] = read_holdout(key, metrics)
        if not found[key]:
            raise HTTPException(409, f"{label} v{new} 은 검증셋으로 비교한 기록이 없습니다. 다시 학습하면 비교합니다.")
        if found[key]["champion_version"] != old:
            raise HTTPException(409, f"{label} v{new} 은 지금 운영 모델 v{old} 이 아니라 v{found[key]['champion_version']} 과 비교한 후보입니다. 다시 학습하세요.")
        if reasons := check_holdout(label, key, found[key]):
            worse = True
            if force:
                continue
            raise HTTPException(409, f"{label} v{new} 은 운영 모델보다 나빠 시험하지 않습니다: {' · '.join(reasons)}")
    return found, worse


def start_rollout(user_id, force=False):
    require_enabled()
    if force and not FORCE_ENABLED:
        raise HTTPException(403, "이 환경에서는 강제 시험을 쓸 수 없습니다.")
    client = mlflow_client()
    current = aliases(client)
    plan = {}
    for key in MODELS:
        champion, challenger = current[key].get("champion"), current[key].get("challenger")
        plan[key] = (champion, challenger if challenger and challenger != champion else champion)
    if not plan["detector"][0]:
        raise HTTPException(409, "운영 모델(@champion)이 없습니다.")
    if all(old == new for old, new in plan.values()):
        raise HTTPException(409, "승격할 후보 모델(@challenger)이 없습니다.")
    holdout, worse = candidate_holdout(client, plan, force)
    with db.connect_db() as conn, conn.transaction():
        locked(conn, wait=True)
        if active_rollout(conn):
            raise HTTPException(409, "이미 카나리가 진행 중이거나 반영 대기 중입니다.")
        if conn.execute("SELECT 1 FROM retrain_runs WHERE kind = 'weekly' AND status IN ('queued', 'running')").fetchone():
            raise HTTPException(409, "새 후보를 만드는 학습이 진행 중입니다. 끝난 뒤 후보를 올리세요.")
        row = conn.execute(
            "INSERT INTO model_rollouts (status, detector_from, detector_to, classifier_from, classifier_to, decide_at, requested_by, result) "
            "VALUES ('canary', %s, %s, %s, %s, now() + make_interval(secs => %s), %s, %s) RETURNING id",
            (*plan["detector"], *plan["classifier"], CANARY_MINUTES * 60, user_id, Jsonb({"holdout": holdout, **({"forced": True} if worse else {})})),
        ).fetchone()
        # 카나리 서버가 볼 별칭. 바뀌지 않는 모델은 운영 버전을 그대로 단다 (분류만 바뀌어도 한 쌍으로 올라가게)
        apply_aliases(client, [(name, "canary", plan[key][1]) for key, name in MODELS.items() if plan[key][1]])
    return {"id": row[0], "status": "canary"}


def settle_rollout(promote, user_id):
    """운영 반영 / 취소 버튼. 운영 반영은 카나리 판단에서 기준을 통과한 뒤에만 된다 (비교를 건너뛰는 즉시 확정은 없음)."""
    require_enabled()
    with db.connect_db() as conn, conn.transaction():
        locked(conn, wait=True)
        rollout = active_rollout(conn)
        if rollout is None:
            raise HTTPException(409, "진행 중인 카나리가 없습니다.")
        if promote and not passed(rollout):
            raise HTTPException(409, "카나리 판단에서 기준을 통과한 뒤에만 운영에 반영할 수 있습니다.")
        result = rollout["result"] if passed(rollout) else compare(conn, rollout)[0]
        finish_rollout(conn, rollout, promote, ("관리자가 강제로 운영 반영" if (rollout["result"] or {}).get("forced") else "관리자가 확인 후 운영 반영") if promote else "관리자가 취소", result, user_id)


def rollback(user_id):
    """운영 모델을 @previous 로 되돌린다 (되돌린 모델은 @previous 로 남겨 다시 바꿀 수 있게)."""
    require_enabled()
    client = mlflow_client()
    with db.connect_db() as conn, conn.transaction():
        locked(conn, wait=True)
        if active_rollout(conn):
            raise HTTPException(409, "카나리가 진행 중이거나 반영 대기 중입니다. 먼저 끝내세요.")
        current = aliases(client)
        plan = {key: (current[key].get("champion"), current[key].get("previous")) for key in MODELS}
        if not any(prev and prev != champ for champ, prev in plan.values()):
            raise HTTPException(409, "되돌릴 이전 모델(@previous)이 없습니다.")
        changes = []
        for key, name in MODELS.items():
            champ, prev = plan[key]
            if prev and prev != champ:
                changes.append((name, "champion", prev))
                if champ:
                    changes.append((name, "previous", champ))
        apply_aliases(client, changes)   # 중간에 실패하면 원래대로 돌리고 기록도 남기지 않음 → 다시 눌러도 같은 결과
        conn.execute(
            "INSERT INTO model_rollouts (status, detector_from, detector_to, classifier_from, classifier_to, finished_at, reason, requested_by) "
            "VALUES ('rolled_back', %s, %s, %s, %s, now(), '관리자가 이전 모델로 되돌림', %s)",
            (plan["detector"][0], plan["detector"][1] or plan["detector"][0],
             plan["classifier"][0], plan["classifier"][1] or plan["classifier"][0], user_id),
        )
