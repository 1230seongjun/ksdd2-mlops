"""재학습 모델 통과 기준(Quality Gate), @champion 1:1 비교, @challenger 부여 및 오래된 버전 정리."""

from pathlib import Path
import re
import shutil
import sys
import tempfile
from urllib.parse import urlparse

import mlflow
import mlflow.pyfunc
import numpy as np
import yaml
from mlflow import MlflowClient
from mlflow.artifacts import download_artifacts
from PIL import Image
from sklearn.metrics import average_precision_score, precision_score, recall_score

PROTECTED_ALIASES = ("baseline", "champion", "challenger", "previous")
KEEP_EXTRA_VERSIONS = 3
SHARED_MODULES = ("config", "data", "model", "storage", "evaluation")

ANOMALY_GATE = {
    "min_recall": 0.98,
    "min_ap": 0.95,
    "min_precision": 0.55,
    "max_ap_drop": 0.005,
}

CLASSIFIER_GATE = {
    "min_all_acc": 0.80,
    "min_color_acc": 0.75,
    "min_dice": 0.65,
    "max_acc_drop": 0.01,
}


def _load_pyfunc_isolated(tracking_uri: str, model_uri: str):
    """학습 스크립트의 config/data/model 모듈과 섞이지 않게 격리해 MLflow pyfunc 모델을 불러온다."""
    mlflow.set_tracking_uri(tracking_uri)
    local = Path(download_artifacts(artifact_uri=model_uri, dst_path=tempfile.mkdtemp(prefix="gate-model-")))
    mlmodel = local / "MLmodel"
    info = yaml.safe_load(mlmodel.read_text(encoding="utf-8"))
    flavor = info.get("flavors", {}).get("python_function", {})
    changed = False

    code_path = flavor.get("model_code_path")
    if code_path:
        flavor["model_code_path"] = re.split(r"[\\/]", code_path)[-1]
        changed = True
    for artifact in (flavor.get("artifacts") or {}).values():
        if "path" in artifact:
            artifact["path"] = artifact["path"].replace("\\", "/")
            changed = True
    if changed:
        mlmodel.write_text(yaml.safe_dump(info, allow_unicode=True, sort_keys=False), encoding="utf-8")

    saved_modules = {name: sys.modules.pop(name, None) for name in SHARED_MODULES}
    try:
        return mlflow.pyfunc.load_model(str(local)), local
    finally:
        for name in SHARED_MODULES:
            sys.modules.pop(name, None)
            if saved_modules[name] is not None:
                sys.modules[name] = saved_modules[name]


def _get_champion_version(client: MlflowClient, model_name: str) -> int | None:
    try:
        mv = client.get_model_version_by_alias(model_name, "champion")
        return int(mv.version) if mv.status == "READY" else None
    except Exception:
        return None


def _read_rgb_batch(paths: list[Path], image_size: tuple[int, int]) -> np.ndarray:
    height, width = image_size
    arrays = []
    for path in paths:
        with Image.open(path) as image:
            rgb = image.convert("RGB")
            if rgb.size != (width, height):
                rgb = rgb.resize((width, height))
            arrays.append(np.asarray(rgb, dtype=np.uint8))
    return np.stack(arrays, axis=0)


def evaluate_champion_anomaly(
    tracking_uri: str,
    model_name: str,
    val_paths: list[Path],
    val_labels: np.ndarray,
    image_size: tuple[int, int],
    batch_size: int = 8,
) -> dict | None:
    """현재 @champion 이상 탐지 모델을 이번 val 셋에 그대로 돌려 1:1 비교 지표를 잰다."""
    client = MlflowClient(tracking_uri=tracking_uri, registry_uri=tracking_uri)
    version = _get_champion_version(client, model_name)
    if version is None:
        return None

    local_dir = None
    try:
        model, local_dir = _load_pyfunc_isolated(tracking_uri, f"models:/{model_name}/{version}")
        scores, preds = [], []
        for start in range(0, len(val_paths), batch_size):
            batch = _read_rgb_batch(val_paths[start : start + batch_size], image_size)
            out = model.predict(batch)
            scores.extend(out["anomaly_score"].astype(float).tolist())
            preds.extend(out["is_defect"].astype(int).tolist())

        scores_arr = np.asarray(scores, dtype=float)
        preds_arr = np.asarray(preds, dtype=int)
        result = {
            "version": version,
            "val_average_precision": float(average_precision_score(val_labels, scores_arr)),
            "val_recall": float(recall_score(val_labels, preds_arr, zero_division=0)),
            "val_precision": float(precision_score(val_labels, preds_arr, zero_division=0)),
            "val_false_negatives": int(((preds_arr == 0) & (val_labels == 1)).sum()),
            "val_false_positives": int(((preds_arr == 1) & (val_labels == 0)).sum()),
        }
        print(
            f"[champion 비교] v{version}: AP={result['val_average_precision']:.3f} "
            f"recall={result['val_recall']:.3f} precision={result['val_precision']:.3f}"
        )
        return result
    except Exception as exc:
        print(f"[champion 비교] @champion v{version} 평가 실패 (절대 기준만 적용): {exc}")
        return None
    finally:
        if local_dir is not None:
            shutil.rmtree(local_dir, ignore_errors=True)


def evaluate_champion_classifier(
    tracking_uri: str,
    model_name: str,
    val_df,
    config,
    batch_size: int = 8,
) -> dict | None:
    """현재 @champion 분류 모델을 이번 val 셋에 그대로 돌려 all_acc · color_acc 를 잰다."""
    client = MlflowClient(tracking_uri=tracking_uri, registry_uri=tracking_uri)
    version = _get_champion_version(client, model_name)
    if version is None:
        return None

    local_dir = None
    try:
        model, local_dir = _load_pyfunc_isolated(tracking_uri, f"models:/{model_name}/{version}")
        paths = [Path(p) for p in val_df["image"]]
        predicted_labels = []
        for start in range(0, len(paths), batch_size):
            batch = _read_rgb_batch(paths[start : start + batch_size], config.image_size)
            out = model.predict(batch)
            predicted_labels.extend(out["color"].astype(str).tolist())

        label_set = set(config.label_dir_names)
        true_ids, pred_ids = [], []
        for row_label, row_also, pred_color in zip(val_df["label"], val_df["also"], predicted_labels):
            pred_id = config.classes.index(pred_color) if pred_color in label_set else 0
            true_id = config.classes.index(row_label) if row_label in label_set else 0
            if pred_color in str(row_also).split("+"):
                true_id = pred_id
            true_ids.append(true_id)
            pred_ids.append(pred_id)

        truth = np.asarray(true_ids)
        pred = np.asarray(pred_ids)
        is_defect = truth > 0
        result = {
            "version": version,
            "all_acc": float((truth == pred).mean()),
            "color_acc": float((truth == pred)[is_defect].mean()) if is_defect.any() else 1.0,
        }
        print(
            f"[champion 비교] v{version}: all_acc={result['all_acc']:.3f} "
            f"color_acc={result['color_acc']:.3f}"
        )
        return result
    except Exception as exc:
        print(f"[champion 비교] @champion v{version} 평가 실패 (절대 기준만 적용): {exc}")
        return None
    finally:
        if local_dir is not None:
            shutil.rmtree(local_dir, ignore_errors=True)


def check_anomaly_gate(val_metrics: dict, champion_metrics: dict | None = None) -> tuple[bool, list[str]]:
    reasons = []
    if val_metrics["val_recall"] < ANOMALY_GATE["min_recall"]:
        reasons.append(f"val_recall {val_metrics['val_recall']:.3f} < {ANOMALY_GATE['min_recall']}")
    if val_metrics["val_average_precision"] < ANOMALY_GATE["min_ap"]:
        reasons.append(f"val_ap {val_metrics['val_average_precision']:.3f} < {ANOMALY_GATE['min_ap']}")
    if val_metrics["val_precision"] < ANOMALY_GATE["min_precision"]:
        reasons.append(f"val_precision {val_metrics['val_precision']:.3f} < {ANOMALY_GATE['min_precision']}")
    if champion_metrics is not None:
        floor = champion_metrics["val_average_precision"] - ANOMALY_GATE["max_ap_drop"]
        if val_metrics["val_average_precision"] < floor:
            reasons.append(
                f"val_ap {val_metrics['val_average_precision']:.3f} < "
                f"champion v{champion_metrics['version']} ({champion_metrics['val_average_precision']:.3f})"
            )
    return not reasons, reasons


def check_classifier_gate(metrics: dict, champion_metrics: dict | None = None) -> tuple[bool, list[str]]:
    reasons = []
    if metrics["all_acc"] < CLASSIFIER_GATE["min_all_acc"]:
        reasons.append(f"all_acc {metrics['all_acc']:.3f} < {CLASSIFIER_GATE['min_all_acc']}")
    if metrics["color_acc"] < CLASSIFIER_GATE["min_color_acc"]:
        reasons.append(f"color_acc {metrics['color_acc']:.3f} < {CLASSIFIER_GATE['min_color_acc']}")
    if metrics["dice"] < CLASSIFIER_GATE["min_dice"]:
        reasons.append(f"dice {metrics['dice']:.3f} < {CLASSIFIER_GATE['min_dice']}")
    if champion_metrics is not None:
        floor = champion_metrics["all_acc"] - CLASSIFIER_GATE["max_acc_drop"]
        if metrics["all_acc"] < floor:
            reasons.append(
                f"all_acc {metrics['all_acc']:.3f} < "
                f"champion v{champion_metrics['version']} ({champion_metrics['all_acc']:.3f})"
            )
    return not reasons, reasons


def _remove_local_artifact_dir(source: str | None) -> None:
    if not source:
        return
    parsed = urlparse(source)
    if parsed.scheme in ("", "file"):
        path = Path(parsed.path if parsed.scheme == "file" else source)
        if path.is_dir() and "/mlartifacts/" in str(path):
            shutil.rmtree(path, ignore_errors=True)


def on_model_registered(
    tracking_uri: str,
    model_name: str,
    new_version: str | int,
    keep_extra: int = KEEP_EXTRA_VERSIONS,
) -> list[str]:
    """통과 등록된 새 버전에 @challenger 부여 후 보호 대상 외 오래된 버전을 정리한다."""
    client = MlflowClient(tracking_uri=tracking_uri, registry_uri=tracking_uri)
    client.set_registered_model_alias(model_name, "challenger", str(new_version))
    print(f"[Quality Gate 통과] {model_name} v{new_version} 에 @challenger 별칭 부여")

    reg = client.get_registered_model(model_name)
    protected = {"1", str(new_version)} | {
        str(ver) for alias, ver in (reg.aliases or {}).items() if alias in PROTECTED_ALIASES
    }
    versions = sorted(
        client.search_model_versions(f"name = '{model_name}'"),
        key=lambda v: int(v.version),
        reverse=True,
    )
    removable = [v for v in versions if str(v.version) not in protected]
    deleted = []
    for old in removable[keep_extra:]:
        ver = str(old.version)
        client.delete_model_version(model_name, ver)
        _remove_local_artifact_dir(getattr(old, "source", None))
        deleted.append(ver)
    if deleted:
        print(f"[모델 정리] {model_name} 오래된 버전 삭제: {', '.join(f'v{v}' for v in deleted)}")
    return deleted
