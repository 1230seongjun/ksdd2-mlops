"""추론 API 시작 전 준비 (start.sh api 가 호출): DB · MLflow 대기 → 운영 모델 v1 등록 → 데모 관리자 생성 → 기본 모델 선택.

표준 출력 마지막 줄은 셸에서 eval 할 export 문이고, 진행 로그는 표준 오류로 낸다.
"""
import contextlib
import json
import os
import sys
import tarfile
import tempfile
import time
from pathlib import Path

from mlflow import MlflowClient

ASSETS = Path(os.environ.get("ASSETS_DIR", "/opt/ksdd2"))
DETECTOR, CLASSIFIER = "Zero-Defects", "Zero-Defects-Classifier"


def log(message: str) -> None:
    print(f"[bootstrap] {message}", file=sys.stderr, flush=True)


def wait(name: str, check, seconds: int = 180) -> None:
    deadline = time.monotonic() + seconds
    while True:
        try:
            check()
            log(f"{name} 준비됨")
            return
        except Exception as error:
            if time.monotonic() > deadline:
                raise RuntimeError(f"{name} 에 연결하지 못했습니다: {error}") from error
            time.sleep(2)


def register(client: MlflowClient, name: str, folder: Path, experiment_id: str, expected: int, tags=None):
    run = client.create_run(experiment_id, run_name=f"{name} v{expected}", tags={"source": "github-release"})
    client.log_artifacts(run.info.run_id, str(folder), "model")
    client.set_terminated(run.info.run_id)
    version = client.create_model_version(
        name, f"{run.info.artifact_uri}/model", run_id=run.info.run_id, tags=tags or {}
    )
    if int(version.version) != expected:
        raise RuntimeError(
            f"{name}: v{expected} 로 등록하려 했지만 v{version.version} 이 됐습니다. "
            "지워진 버전이 남아 있으면 infra/local/down.sh --volumes 로 비운 뒤 다시 실행하세요."
        )


def import_models(client: MlflowClient) -> None:
    manifest_path = ASSETS / "assets.json"
    models = json.loads(manifest_path.read_text(encoding="utf-8")).get("models", []) if manifest_path.exists() else []
    models = [m for m in models if (ASSETS / "models" / m["file"]).exists()]
    if not models:
        log("이미지에 운영 모델이 없어 건너뜀 (재학습하면 v1 부터 등록)")
        return
    experiment = client.get_experiment_by_name("운영 모델 (GitHub Release)")
    experiment_id = experiment.experiment_id if experiment else client.create_experiment("운영 모델 (GitHub Release)")
    for model in models:
        name = model["name"]
        if client.search_model_versions(f"name = '{name}'"):
            log(f"{name}: 이미 등록된 버전이 있어 건너뜀")
            continue
        try:
            client.create_registered_model(name)
        except Exception:
            pass   # 버전은 모두 지워졌지만 이름은 남아 있는 경우
        with tempfile.TemporaryDirectory() as folder:
            model_dir = Path(folder, "model")
            with tarfile.open(ASSETS / "models" / model["file"]) as tar:
                tar.extractall(model_dir, filter="data")
            register(client, name, model_dir, experiment_id, 1, model.get("tags"))
        log(f"{name} v1: 등록 (운영 v{model.get('tags', {}).get('prod_version', '?')})")


def seed_admin() -> None:
    email = os.environ.get("ADMIN_EMAIL") or "admin@example.com"
    password = os.environ.get("ADMIN_PASSWORD")
    if not password:
        return
    import db
    from auth import hash_password
    with db.connect_db() as conn:
        conn.execute(
            "INSERT INTO users (email, password_hash, role) VALUES (%s, %s, 'admin') "
            "ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = 'admin'",
            (email, hash_password(password)),
        )
    log(f"데모 관리자 계정: {email}")


def default_models(client: MlflowClient) -> tuple[str, str]:
    def ready(name):
        return {int(v.version): v for v in client.search_model_versions(f"name = '{name}'") if v.status == "READY"}

    detectors, classifiers = ready(DETECTOR), ready(CLASSIFIER)
    detector = max(detectors, default=1)
    tagged = detectors[detector].tags.get("classifier_version") if detectors else None
    classifier = int(tagged) if tagged and tagged.isdigit() and int(tagged) in classifiers else max(classifiers, default=1)
    return f"models:/{DETECTOR}/{detector}", f"models:/{CLASSIFIER}/{classifier}"


def main() -> None:
    # MLflow 가 표준 출력에 찍는 로그가 eval 을 깨뜨리지 않게, export 줄 외에는 표준 오류로 돌린다
    with contextlib.redirect_stdout(sys.stderr):
        import db
        client = MlflowClient(os.environ["MLFLOW_TRACKING_URI"])
        wait("DB", lambda: db.connect_db().close())
        wait("MLflow", lambda: client.search_experiments(max_results=1))
        try:
            import_models(client)
        except Exception as error:   # 모델이 없어도 화면 · 로그인 · 재학습은 동작하므로 API 는 띄운다
            log(f"운영 모델 등록 실패: {error}")
        seed_admin()
        detector, classifier = default_models(client)
        log(f"기본 모델: {detector} + {classifier}")
    print(f"export MODEL_URI={detector} CLASSIFIER_MODEL_URI={classifier}", flush=True)


if __name__ == "__main__":
    main()
