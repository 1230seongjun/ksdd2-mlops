"""로컬 실행용 데이터셋을 GitHub Release 에 올릴 압축 파일로 만든다. (팀이 한 번만 실행)

이상 탐지와 결함 분류는 같은 이미지를 쓰므로 데이터셋을 한 벌만 둔다 (분류 모델 데이터셋 구조).
이상 탐지용 normal/ · anomaly/ 는 학습 직전에 containers/app/runtime/build_dataset.py 가 여기서 만든다.

입력
  <분류 데이터셋 폴더>/정상, 갈적색결함, 청색 결함, 표면 결함, 흑색 결함   (184×597 png)
  <coco.json>   WISE 에서 그린 바운딩 박스와 박스별 결함 유형
  결함마스크(_GT)는 학습에 쓰지 않아 넣지 않는다 (정답은 박스, 섞인 이미지의 유형도 박스의 유형으로 정함)

출력: ksdd2-dataset.tar.gz 와 sha256 → containers/app/runtime/assets.json 의 dataset 항목에 적는다.
  정상/ · 유형 폴더 4개 · coco.json(고른 이미지의 박스만) · LICENSE-DATASET.txt(출처 · 라이선스)

크기: 전체를 넣으면 Release 와 CPU 학습에 무거워, 정상은 --normal 장 수만큼 시드 42 로 고른다.
      결함은 기본으로 모두 넣는다 (유형별 장 수가 적어 줄이면 분류 학습이 안 됨). 줄이려면 --defect.

사용: python containers/app/assets/pack_dataset.py <분류 데이터셋 폴더> <coco.json> [--normal 300] [--defect N] [--out ksdd2-dataset.tar.gz]
"""
import argparse
import hashlib
import io
import json
import random
import tarfile
from pathlib import Path

from PIL import Image

WIDTH, HEIGHT = 184, 597   # 추론 API 와 학습 코드가 받는 이미지 크기
NORMAL = "정상"
CLASSES = ["갈적색결함", "청색 결함", "표면 결함", "흑색 결함"]   # model/classifier/config.yaml 의 LABEL_DIR_NAMES 와 같은 순서
NOTICE = """KolektorSDD2 기반 결함 데이터셋 (불량제로 로컬 실행용)

원본: KolektorSDD2, ViCoS Lab, University of Ljubljana
      https://www.vicos.si/resources/kolektorsdd2/
라이선스: CC BY-NC-SA 4.0 (https://creativecommons.org/licenses/by-nc-sa/4.0/)

변경 사항
- 원본 이미지의 가운데를 184×597 로 잘랐습니다.
- 불량제로 팀이 결함 이미지를 유형별 폴더(갈적색결함, 청색 결함, 표면 결함, 흑색 결함)로 나누고,
  결함 위치를 바운딩 박스로 표시했습니다(coco.json, WISE AIOps 로 라벨링).
  유형은 원저작자에게 문의해 받은 공식 분류(공개되지 않은 자료)를 바탕으로 4가지로 묶었습니다.
- 정상 이미지는 일부만 골라 넣었습니다.

이 묶음도 같은 라이선스(CC BY-NC-SA 4.0)로 배포하며, 비상업적 용도로만 사용할 수 있습니다.
"""

parser = argparse.ArgumentParser()
parser.add_argument("folder", type=Path, help="분류 모델 데이터셋 폴더 (정상 · 유형 폴더)")
parser.add_argument("coco", type=Path, help="WISE 에서 내보낸 coco.json")
parser.add_argument("--normal", type=int, default=300, help="넣을 정상 이미지 수 (시드 42 로 고름)")
parser.add_argument("--defect", type=int, help="넣을 결함 이미지 수 (기본: 전부)")
parser.add_argument("--out", type=Path, default=Path("ksdd2-dataset.tar.gz"))
args = parser.parse_args()
rng = random.Random(42)


def images(folder: Path) -> dict[str, Path]:
    if not folder.is_dir():
        raise SystemExit(f"폴더가 없습니다: {folder}")
    return {path.stem: path for path in sorted(folder.glob("*.png"))}


def check_size(path: Path) -> None:
    with Image.open(path) as image:
        if image.size != (WIDTH, HEIGHT):
            raise SystemExit(f"{path}: {image.size} — 추론 API 와 학습 코드는 {WIDTH}×{HEIGHT} 만 받습니다")


# 결함: 한 이미지가 두 유형 폴더에 함께 있을 수 있어, 이미지 번호 단위로 고르고 들어 있던 폴더에 모두 넣는다
by_class = {name: images(args.folder / name) for name in CLASSES}
defect_ids = sorted(set().union(*by_class.values()))
if args.defect is not None and args.defect < len(defect_ids):
    defect_ids = sorted(rng.sample(defect_ids, args.defect))
normal = images(args.folder / NORMAL)
normal_ids = sorted(rng.sample(sorted(normal), min(args.normal, len(normal))))

coco = json.loads(args.coco.read_text(encoding="utf-8"))
selected = set(defect_ids)
coco_images = [image for image in coco["images"] if Path(image["file_name"]).stem in selected]
image_ids = {image["id"] for image in coco_images}
boxed = {Path(image["file_name"]).stem for image in coco_images
         if any(a["image_id"] == image["id"] for a in coco["annotations"])}
missing = [name for name in defect_ids if name not in boxed]
if missing:   # 학습 코드(data.py)는 결함 이미지마다 박스가 있어야 한다
    raise SystemExit(f"coco.json 에 박스가 없는 결함 이미지 {len(missing)}장. 예: {missing[:5]}")
coco = {
    **{key: value for key, value in coco.items() if key not in ("images", "annotations")},
    "images": coco_images,
    "annotations": [a for a in coco["annotations"] if a["image_id"] in image_ids],
}

files = [(normal[name], f"{NORMAL}/{normal[name].name}") for name in normal_ids]
for class_name, class_images in by_class.items():
    files += [(path, f"{class_name}/{path.name}") for name, path in class_images.items() if name in selected]
for path, _ in files:
    check_size(path)

with tarfile.open(args.out, "w:gz") as tar:
    for name, text in (("LICENSE-DATASET.txt", NOTICE), ("coco.json", json.dumps(coco, ensure_ascii=False))):
        data = text.encode("utf-8")
        info = tarfile.TarInfo(name)
        info.size = len(data)
        tar.addfile(info, io.BytesIO(data))
    for path, name in files:
        tar.add(path, arcname=name)

print(f"정상 {len(normal_ids)}장 / 결함 {len(defect_ids)}장 (박스 {len(coco['annotations'])}개)")
for class_name, class_images in by_class.items():
    print(f"  {class_name}: {sum(1 for name in class_images if name in selected)}장")
sha256 = hashlib.sha256(args.out.read_bytes()).hexdigest()
print(f"\n만듦: {args.out} ({args.out.stat().st_size / 1e6:.1f}MB)")
print("containers/app/runtime/assets.json 의 dataset 항목:")
print(f'  "file": "{args.out.name}",\n  "sha256": "{sha256}"')
