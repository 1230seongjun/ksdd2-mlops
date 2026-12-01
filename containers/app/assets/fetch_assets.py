"""빌드할 때 GitHub Release 에서 데이터셋 · 모델을 받아 sha256 을 확인하고 푼다 (sha256 이 빈 항목은 건너뜀).

사용: python fetch_assets.py <assets.json> <저장 폴더>
"""
import hashlib
import json
import shutil
import sys
import tarfile
import urllib.request
from pathlib import Path


def download(url: str, target: Path, sha256: str) -> None:
    print(f"받는 중: {url}")
    digest = hashlib.sha256()
    with urllib.request.urlopen(url, timeout=120) as response, open(target, "wb") as file:
        while chunk := response.read(1 << 20):
            file.write(chunk)
            digest.update(chunk)
    if digest.hexdigest() != sha256:
        target.unlink()
        sys.exit(f"sha256 이 다릅니다: {target.name} (기대 {sha256}, 실제 {digest.hexdigest()})")


def main() -> None:
    manifest_path, root = Path(sys.argv[1]), Path(sys.argv[2])
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    base = manifest["release_url"].rstrip("/")

    dataset_dir = root / "dataset"
    dataset_dir.mkdir(parents=True, exist_ok=True)
    dataset = manifest.get("dataset") or {}
    if dataset.get("sha256"):
        archive = root / dataset["file"]
        download(f"{base}/{dataset['file']}", archive, dataset["sha256"])
        with tarfile.open(archive) as tar:
            tar.extractall(dataset_dir, filter="data")   # 압축 안의 경로가 폴더 밖으로 나가지 못하게
        archive.unlink()
        for folder in sorted(p for p in dataset_dir.iterdir() if p.is_dir()):
            print(f"데이터셋 {folder.name}: {len(list(folder.glob('*.png')))}장")
    else:
        print("데이터셋: assets.json 에 sha256 이 없어 건너뜀 (재학습하려면 데이터가 필요)")

    models_dir = root / "models"
    models_dir.mkdir(parents=True, exist_ok=True)
    for model in manifest.get("models", []):
        if not model.get("sha256"):
            print(f"모델 {model.get('file')}: sha256 이 없어 건너뜀")
            continue
        download(f"{base}/{model['file']}", models_dir / model["file"], model["sha256"])

    shutil.copy(manifest_path, root / "assets.json")   # 실행할 때 bootstrap.py 가 같은 목록을 읽는다


if __name__ == "__main__":
    main()
