"""TX09 후속 재학습 화면 데이터: 운영/후보 모델, 학습 데이터 구성(실제 build_dataset.py 정책), 진행률·평가 비교.

학습 파이프라인과 승격 정책은 바꾸지 않는다. 읽기만 한다.
- 모델 버전: MLflow 별칭 (@champion 운영, @challenger 등록 직후 후보, @previous, @baseline). 승격(@champion)은 수동.
- 운영 반영: 모델 서버가 실제로 올린 버전(/models) 과 MLflow @champion 을 비교 (모델 서버는 30초마다 별칭을 확인).
- 학습 데이터: containers/app/runtime/build_dataset.py 와 같은 조건으로 센다 (확정 판정 reviewed_* 만, AI 원본 판정은 쓰지 않음).
- 진행률·남은 시간: 학습 코드가 MLflow 에 남기는 epoch 별 지표의 기록 시각으로 계산한다. 두 epoch 이상 기록된 뒤에만 남은 시간을 낸다.
"""
import json
import os
import re
import urllib.request
from pathlib import Path

import db

MODELS = {   # model/*/config.yaml 의 REGISTERED_MODEL_NAME · epoch 키 · MLflow epoch 지표
    "anomaly": {"name": "Zero-Defects", "label": "이상치 탐지", "epochs_key": "FINE_TUNE_EPOCHS",
                "epoch_metric": "finetune_val_average_precision", "first_step": 0},
    "classifier": {"name": "Zero-Defects-Classifier", "label": "결함 분류", "epochs_key": "EPOCHS",
                   "epoch_metric": "train_loss", "first_step": 1},
}
ALIASES = ("champion", "challenger", "previous", "baseline")
MODEL_ROOT = Path(os.getenv("TRAINING_MODEL_ROOT", "/app/model"))
BASE_DATASET_DIR = Path(os.getenv("BASE_DATASET_DIR", "/opt/ksdd2/dataset"))
IMAGE_DIR = Path(os.getenv("INFERENCE_IMAGE_DIR", "/data/inference")) / "requests"
TYPE_FOLDERS = {"brown": "갈적색결함", "blue": "청색 결함", "surface": "표면 결함", "black": "흑색 결함"}
BASE_FOLDERS = ("정상", "갈적색결함", "청색 결함", "표면 결함", "흑색 결함")
POLICY = [
    "작업자가 최종 확정한 판정(review_status = finalized, reviewed_label/defect_type/boxes)만 학습에 쓴다. AI 원본 판정은 쓰지 않는다.",
    "정상 확정 → 정상, 결함 확정 → 이상치 탐지의 결함 · 결함 분류는 확정 유형 폴더 + 작업자가 그린 박스(COCO)로 추가한다.",
    "결함인데 유형이나 박스가 없으면 결함 분류 학습에서만 빠진다 (이상치 탐지에는 들어감).",
    "원본 이미지가 보존 기간 정리로 없으면 두 모델 모두에서 빠진다. 판정 대기 · 자동 판정(검토 불필요) 기록은 쓰지 않는다.",
    "모델이 정상으로 넘겼는데 라인 원본 라벨이 불량인 사진(놓친 불량)도 원본 라벨로 더한다.",
    "같은 사진은 한 장으로 합치고, 확정 데이터는 최근 것부터 정상 300장 · 결함 유형마다 30장까지 더한다 (아래 표는 합치기 전 건수).",
    "모은 사진의 20% 는 검증셋으로 떼어 학습에 쓰지 않고, 운영 모델과 새 모델을 비교할 때만 쓴다.",
    "학습 폴더는 학습 시작 때마다 기본 데이터셋 + 위 데이터로 다시 만든다 (build_dataset.py).",
]


def config_value(model, key):
    try:
        match = re.search(rf"(?m)^{key}\s*:\s*([^\s#]+)", (MODEL_ROOT / model / "config.yaml").read_text(encoding="utf-8"))
    except OSError:
        return None
    if not match or match[1] in ("null", "~"):
        return None
    try:
        return int(match[1])
    except ValueError:
        return match[1]


def _client():
    from mlflow import MlflowClient
    return MlflowClient(tracking_uri=os.environ["MLFLOW_TRACKING_URI"])


def _version_info(client, name, version):
    mv = client.get_model_version(name, str(version))
    metrics = {}
    if mv.run_id:
        try:
            metrics = client.get_run(mv.run_id).data.metrics
        except Exception:
            metrics = {}
    return {"version": int(mv.version), "run_id": mv.run_id, "created_at": mv.creation_timestamp,
            "metrics": {k: v for k, v in metrics.items() if not k.startswith("champion_")}}


def serving_versions():
    """모델 서버가 지금 메모리에 올린 @champion 버전. 연결 실패면 None (반영 상태 확인 불가)."""
    base = os.getenv("MODEL_SERVER_URL", "").rstrip("/") or "http://127.0.0.1:8000"
    try:
        with urllib.request.urlopen(base + "/models", timeout=3) as response:
            models = json.loads(response.read())
    except Exception:
        return None
    items = models.get("models", models) if isinstance(models, dict) else models
    champion = next((m for m in items if m.get("id") == "champion"), None)
    if champion is None:
        return None
    version = lambda value: int(m[1]) if value and (m := re.search(r"(\d+)$", str(value))) else None
    return {"anomaly": version(champion.get("model_name")), "classifier": version(champion.get("classifier_name"))}


def model_versions():
    try:
        client = _client()
    except Exception as exc:
        return {"status": "unavailable", "reason": f"MLflow 연결 실패 ({type(exc).__name__})"}
    serving = serving_versions()
    out = {"status": "ok", "serving_checked": serving is not None, "models": []}
    for key, meta in MODELS.items():
        entry = {"key": key, "label": meta["label"], "name": meta["name"], "aliases": {}, "latest_version": None}
        try:
            registered = client.get_registered_model(meta["name"])
            for alias, version in (registered.aliases or {}).items():
                if alias in ALIASES:
                    entry["aliases"][alias] = _version_info(client, meta["name"], version)
            versions = client.search_model_versions(f"name = '{meta['name']}'")
            entry["latest_version"] = max((int(v.version) for v in versions), default=None)
        except Exception as exc:
            entry["error"] = f"조회 실패 ({type(exc).__name__})"
        champion = entry["aliases"].get("champion", {}).get("version")
        entry["serving_version"] = serving.get(key) if serving else None
        entry["serving_in_sync"] = None if serving is None or champion is None else serving.get(key) == champion
        out["models"].append(entry)
    return out


def _image_exists(request_id):
    return (IMAGE_DIR / f"{request_id}.png").exists() or (IMAGE_DIR / f"{request_id}.jpg").exists()


def dataset_summary(last_training_started=None):
    """build_dataset.py 와 같은 조건으로 학습 데이터를 센다. 기본 데이터셋은 이미지에 들어 있는 폴더를 직접 센다."""
    base = {}
    for folder in BASE_FOLDERS:
        path = BASE_DATASET_DIR / folder
        base[folder] = len(list(path.glob("*.png"))) if path.is_dir() else None
    with db.connect_db() as conn:
        rows = conn.execute(
            "SELECT id::text, reviewed_label, reviewed_defect_type, jsonb_array_length(COALESCE(reviewed_boxes, '[]'::jsonb)), "
            "reviewed_at, filename LIKE 'line-%%/%%' FROM inference_requests "
            "WHERE review_status = 'finalized' AND reviewed_label IN ('normal', 'defect')").fetchall()
        pending = conn.execute("SELECT count(*) FROM inference_review_queue").fetchone()[0]
        auto = conn.execute("SELECT count(*) FROM inference_requests WHERE review_status = 'not_required'").fetchone()[0]
    anomaly = {"normal": 0, "anomaly": 0}
    classifier = {folder: 0 for folder in BASE_FOLDERS}
    excluded = {"no_image": 0, "classifier_no_type_or_box": 0}
    sources = {"line": 0, "manual": 0}
    by_type = {}
    new_count, dates = 0, []
    for request_id, label, defect_type, boxes, reviewed_at, is_line in rows:
        if reviewed_at:
            dates.append(reviewed_at)
        if not _image_exists(request_id):
            excluded["no_image"] += 1
            continue
        sources["line" if is_line else "manual"] += 1
        if last_training_started and reviewed_at and reviewed_at.isoformat() > last_training_started:
            new_count += 1
        if label == "normal":
            anomaly["normal"] += 1
            classifier["정상"] += 1
            continue
        anomaly["anomaly"] += 1
        by_type[defect_type or "none"] = by_type.get(defect_type or "none", 0) + 1
        folder = TYPE_FOLDERS.get(defect_type or "")
        if folder is None or not boxes:
            excluded["classifier_no_type_or_box"] += 1
        else:
            classifier[folder] += 1
    return {
        "policy": POLICY,
        "base": base,
        "finalized_total": len(rows),
        "period": {"from": min(dates).isoformat() if dates else None, "to": max(dates).isoformat() if dates else None},
        "sources": sources,
        "defect_types": by_type,
        "usable": {"anomaly": anomaly, "classifier": classifier},
        "excluded": [
            {"reason": "원본 이미지 없음 (보존 기간 정리)", "count": excluded["no_image"], "scope": "두 모델"},
            {"reason": "결함 유형 또는 박스 없음", "count": excluded["classifier_no_type_or_box"], "scope": "결함 분류만"},
            {"reason": "판정 대기 (미확정)", "count": pending, "scope": "두 모델"},
            {"reason": "자동 판정 (작업자 확정 아님)", "count": auto, "scope": "두 모델"},
        ],
        "new_since_last_training": {"since": last_training_started, "count": new_count if last_training_started else None},
    }


def job_progress(job):
    """trainer 의 작업 상태 + MLflow epoch 기록 → epoch/전체, 진행률, 남은 시간(계산 가능할 때만), 평가 비교."""
    meta = MODELS.get(job.get("model"))
    out = {"job_id": job.get("job_id"), "status": job.get("status"), "run_id": job.get("run_id"),
           "total_epochs": config_value(job.get("model"), meta["epochs_key"]) if meta else None,
           "patience": config_value("classifier", "PATIENCE") if job.get("model") == "classifier" else None,
           "epoch": None, "percent": None, "eta_seconds": None, "epoch_seconds": None, "comparison": None, "evaluation": None}
    if not meta or not job.get("run_id"):
        return out
    try:
        client = _client()
        history = sorted(client.get_metric_history(job["run_id"], meta["epoch_metric"]), key=lambda m: m.step)
        run = client.get_run(job["run_id"])
    except Exception as exc:
        out["mlflow_error"] = type(exc).__name__
        return out
    epochs = [m for m in history if m.step >= meta["first_step"] and (meta["first_step"] == 1 or m.step > 0)]
    total = out["total_epochs"]
    if epochs:
        out["epoch"] = epochs[-1].step
        if isinstance(total, int) and total > 0:
            out["percent"] = min(100, int(100 * out["epoch"] / total))
        if len(epochs) >= 2:
            span = (epochs[-1].timestamp - epochs[0].timestamp) / 1000
            per_epoch = span / (epochs[-1].step - epochs[0].step)
            out["epoch_seconds"] = round(per_epoch, 1)
            if job.get("status") == "running" and isinstance(total, int) and total > out["epoch"]:
                out["eta_seconds"] = int(per_epoch * (total - out["epoch"]))
    metrics, tags = run.data.metrics, run.data.tags
    pairs = []
    for key, champion_value in metrics.items():
        if not key.startswith("champion_val_"):
            continue
        name = key[len("champion_val_"):]
        new_value = metrics.get(f"best_{name}", metrics.get(f"val_{name}"))
        pairs.append({"metric": name, "new": new_value, "champion": champion_value})
    # 신규 모델 자체 검증 결과 (운영 모델 비교 기록이 없는 실행에서도 실제 값을 보여 준다)
    evaluation = {k[4:]: v for k, v in metrics.items() if k.startswith("val_")}
    evaluation.update({k[5:]: v for k, v in metrics.items() if k.startswith("best_")})
    out["evaluation"] = dict(sorted(evaluation.items())) or None
    if pairs or tags.get("gate_status"):
        out["comparison"] = {"metrics": sorted(pairs, key=lambda p: p["metric"]),
                             "gate_status": tags.get("gate_status"), "gate_reason": tags.get("gate_reason")}
    return out
