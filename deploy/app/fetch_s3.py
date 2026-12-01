"""Pod 가 시작할 때(init 컨테이너) SeaweedFS(S3)에서 데이터셋 · 모델을 받아 볼륨(/opt/ksdd2)에 넣는다.

빌드할 때 GitHub Release 에서 받아 이미지에 굽던 방식(fetch_assets.py)을 대신한다 → app 이미지에서 데이터 · 모델이 빠진다.
읽는 쪽은 그대로다: bootstrap.py(<폴더>/models, <폴더>/assets.json), build_dataset.py(<폴더>/dataset).

조절 포인트
  assets.json "s3"   bucket · dataset_prefix(데이터셋 버전 폴더, 바꾸면 그 버전을 받음) · dataset_files(받아야 할 파일 수)
  assets.json 모델   s3_key(버킷 안 위치) · sha256(받은 뒤 확인)
  환경변수           S3_ENDPOINT_URL(예: http://seaweedfs:8333), AWS_ACCESS_KEY_ID · AWS_SECRET_ACCESS_KEY(Secret 에서, boto3 가 직접 읽음)

이미 받은 것은 다시 받지 않는다 (모델: sha256 일치, 데이터셋: 같은 버전 폴더를 받았다는 표시 파일).

사용: python fetch_s3.py <assets.json> <저장 폴더>
"""
import hashlib
import json
import os
import shutil
import sys
from pathlib import Path

import boto3


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as file:
        while chunk := file.read(1 << 20):
            digest.update(chunk)
    return digest.hexdigest()


def fetch_dataset(s3, bucket: str, prefix: str, expected: int, dataset_dir: Path) -> None:
    marker = dataset_dir / ".source"   # 어느 버전 폴더를 받았는지 적어 둔다
    if marker.exists() and marker.read_text(encoding="utf-8") == prefix:
        print(f"데이터셋: 이미 받음 ({prefix})")
        return
    shutil.rmtree(dataset_dir, ignore_errors=True)   # 다른 버전이 남아 있으면 섞이지 않게 비운다
    count = 0
    for page in s3.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=prefix):
        for obj in page.get("Contents", []):
            relative = obj["Key"][len(prefix):]
            if not relative or relative.endswith("/"):   # 폴더 표시는 건너뜀
                continue
            target = dataset_dir / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            s3.download_file(bucket, obj["Key"], str(target))
            count += 1
    if count != expected:
        sys.exit(f"데이터셋 파일 수가 다릅니다: {prefix} (기대 {expected}, 받음 {count})")
    marker.write_text(prefix, encoding="utf-8")
    for folder in sorted(p for p in dataset_dir.iterdir() if p.is_dir()):
        print(f"데이터셋 {folder.name}: {len(list(folder.glob('*.png')))}장")


def fetch_model(s3, bucket: str, model: dict, models_dir: Path) -> None:
    target = models_dir / model["file"]
    if target.exists() and sha256_of(target) == model["sha256"]:
        print(f"모델 {model['file']}: 이미 받음")
        return
    print(f"받는 중: s3://{bucket}/{model['s3_key']}")
    s3.download_file(bucket, model["s3_key"], str(target))
    actual = sha256_of(target)
    if actual != model["sha256"]:
        target.unlink()
        sys.exit(f"sha256 이 다릅니다: {model['file']} (기대 {model['sha256']}, 실제 {actual})")


def main() -> None:
    manifest_path, root = Path(sys.argv[1]), Path(sys.argv[2])
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    conf = manifest["s3"]
    s3 = boto3.client("s3", endpoint_url=os.environ["S3_ENDPOINT_URL"],
                      region_name=os.environ.get("S3_REGION", "us-east-1"))   # SeaweedFS 는 region 을 쓰지 않음

    fetch_dataset(s3, conf["bucket"], conf["dataset_prefix"], conf["dataset_files"], root / "dataset")

    models_dir = root / "models"
    models_dir.mkdir(parents=True, exist_ok=True)
    for model in manifest.get("models", []):
        if model.get("s3_key") and model.get("sha256"):
            fetch_model(s3, conf["bucket"], model, models_dir)

    shutil.copy(manifest_path, root / "assets.json")   # bootstrap.py 가 같은 목록을 읽는다


if __name__ == "__main__":
    main()
