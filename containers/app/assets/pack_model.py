"""운영에서 쓰던 MLflow 모델을 GitHub Release 에 올릴 압축 파일로 만든다. (팀이 한 번만 실행)

모델 폴더(MLmodel 파일이 있는 폴더)를 그대로 묶는다. 처음 실행할 때 containers/app/runtime/bootstrap.py 가
이 묶음을 로컬 MLflow 에 v1 로 등록한다 (로컬에는 모델마다 하나만 넣으므로). 운영 버전 번호는 태그 prod_version 으로 남긴다.

모델 폴더를 얻는 방법은 둘 중 하나:
  --from-mlflow models:/Zero-Defects/8   운영 MLflow 에 접속할 수 있을 때 (MLFLOW_TRACKING_URI 와 저장소 키 필요)
  --from-dir <폴더>                      Object Storage 에서 모델 폴더를 직접 내려받았을 때

사용 예:
  python containers/app/assets/pack_model.py --name Zero-Defects --prod-version 5 --from-dir ./zero-defects-v5 \
      --tag ui_selectable=true --tag classifier_version=1
  (classifier_version 은 로컬 번호. 짝이 되는 분류 모델도 로컬에서는 v1)
출력: <이름>-prod-v<운영 버전>.tar.gz 와 containers/app/runtime/assets.json 의 models 목록에 넣을 항목
"""
import argparse
import hashlib
import json
import tarfile
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--name", required=True, choices=["Zero-Defects", "Zero-Defects-Classifier"])
parser.add_argument("--prod-version", required=True, type=int, help="운영 MLflow 에서의 버전 번호 (태그 prod_version 으로 남김. 로컬에서는 v1)")
source = parser.add_mutually_exclusive_group(required=True)
source.add_argument("--from-mlflow", metavar="MODEL_URI")
source.add_argument("--from-dir", type=Path)
parser.add_argument("--tag", action="append", default=[], help="모델 버전 태그 (예: ui_selectable=true)")
args = parser.parse_args()

if args.from_mlflow:
    import mlflow
    folder = Path(mlflow.artifacts.download_artifacts(artifact_uri=args.from_mlflow))
else:
    folder = args.from_dir
if not (folder / "MLmodel").is_file():
    raise SystemExit(f"{folder} 에 MLmodel 파일이 없습니다 (MLflow 모델 폴더가 아님)")

out = Path(f"{args.name.lower()}-prod-v{args.prod_version}.tar.gz")
with tarfile.open(out, "w:gz") as tar:
    for path in sorted(p for p in folder.rglob("*") if p.is_file()):
        tar.add(path, arcname=path.relative_to(folder).as_posix())

entry = {
    "name": args.name,
    "file": out.name,
    "sha256": hashlib.sha256(out.read_bytes()).hexdigest(),
    "tags": {"prod_version": str(args.prod_version), **dict(tag.split("=", 1) for tag in args.tag)},
}
print(f"만듦: {out} ({out.stat().st_size / 1e6:.1f}MB)")
print("containers/app/runtime/assets.json 의 models 목록에 넣을 항목:")
print(json.dumps(entry, ensure_ascii=False, indent=2))
