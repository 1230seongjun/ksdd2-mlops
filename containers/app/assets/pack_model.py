"""MLflow 모델 폴더(MLmodel 이 있는 폴더)를 Release 용 tar.gz 로 묶는다 (팀이 한 번 실행, 이미지에 안 들어감).

사용: python containers/app/assets/pack_model.py --name Zero-Defects --prod-version 5 --from-dir ./zero-defects-v5 \
          --tag ui_selectable=true --tag classifier_version=1
      (--from-dir 대신 --from-mlflow models:/Zero-Defects/8)
출력된 항목을 assets.json 의 models 목록에 넣는다.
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
print("containers/app/assets/assets.json 의 models 목록에 넣을 항목:")
print(json.dumps(entry, ensure_ascii=False, indent=2))
