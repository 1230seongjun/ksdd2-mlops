"""재학습 직전에 학습 폴더를 새로 만든다: 기본 데이터셋 + 작업자가 확정한 검사 이미지.

model/run_training.sh 가 PREPARE_DATASET_CMD 로 호출한다 (로컬 실행에서만 설정됨).

기본 데이터셋은 한 벌(분류 모델 구조: 정상 · 유형 폴더 · coco.json)이고, 모델마다 필요한 모양을 여기서 만든다.
  anomaly     → $DATASET_ROOT/anomaly/normal   = 정상
                $DATASET_ROOT/anomaly/anomaly  = 유형 폴더 4개를 합친 것 (같은 이미지는 한 장)
  classifier  → $DATASET_ROOT/classifier/      = 기본 데이터셋 그대로 (+ coco.json)

왜 작업자가 확정한 이미지만 쓰는가
  모델이 혼자 판정한 이미지까지 학습에 넣으면, 모델이 자신의 오판을 정답으로 다시 배운다.
  그래서 재검토에서 작업자가 확정한(review_status = 'finalized') 이미지만 쓴다.
    - 정상으로 확정 → 정상 (모델이 불량으로 잘못 본 정상: 학습에 가장 도움이 되는 이미지)
    - 결함으로 확정 → 결함. 분류 학습에는 작업자가 고른 유형 폴더에 넣고, 작업자가 그린 박스를 그 유형으로 coco.json 에 더한다
      (박스가 없으면 분류 학습에는 넣지 않는다: 학습 코드가 결함 이미지마다 박스를 요구함)

학습 폴더는 매번 지우고 다시 만들어, 어떤 데이터로 학습했는지가 이 실행의 학습 로그 한 곳에 남게 한다.

사용: python build_dataset.py <anomaly|classifier>
환경변수
  DATASET_ROOT         학습 폴더 (학습 코드 config.py 도 같은 값을 읽는다)
  BASE_DATASET_DIR     이미지에 들어 있는 기본 데이터셋
  INFERENCE_IMAGE_DIR  추론 API 가 저장한 검사 이미지 (requests/<요청 ID>.png)
  INFERENCE_DB_*       검사 이력 DB (추론 API 와 같은 값)
  TRAINING_DATA_SINCE · TRAINING_DATA_UNTIL   더할 검사 기록의 기간 (검사한 시각, 시작 이상 끝 미만). 둘 다 없으면 전체.
                       기본 데이터셋은 기간과 상관없이 항상 들어간다. 학습 서버(gpu_training_api.py)가 넘긴다
"""
import json
import os
import shutil
import sys
from pathlib import Path

import psycopg
from PIL import Image

NORMAL = "정상"
CLASSES = ["갈적색결함", "청색 결함", "표면 결함", "흑색 결함"]   # model/classifier/config.yaml 의 LABEL_DIR_NAMES
# 검사 이력 DB 의 결함 유형 코드(serving/api/model_service.py DEFECT_TYPES 의 반대 방향) → 유형 폴더
TYPE_FOLDERS = {"brown": "갈적색결함", "blue": "청색 결함", "surface": "표면 결함", "black": "흑색 결함"}


def png_files(folder: Path) -> list[Path]:
    return sorted(folder.glob("*.png")) if folder.is_dir() else []


def reviewed_requests() -> list[dict]:
    """작업자가 확정한 검사: 요청 ID, 판정, 유형, 박스, 저장된 이미지 경로"""
    image_dir = Path(os.environ["INFERENCE_IMAGE_DIR"]) / "requests"
    since, until = os.environ.get("TRAINING_DATA_SINCE"), os.environ.get("TRAINING_DATA_UNTIL")
    period, values = (" AND created_at >= %s::timestamptz AND created_at < %s::timestamptz", (since, until)) if since and until else ("", ())
    with psycopg.connect(
        host=os.environ["INFERENCE_DB_HOST"], port=os.environ.get("INFERENCE_DB_PORT", "5432"),
        dbname=os.environ["INFERENCE_DB_NAME"], user=os.environ["INFERENCE_DB_USER"],
        password=os.environ["INFERENCE_DB_PASSWORD"],
    ) as conn:
        rows = conn.execute(
            "SELECT id::text, reviewed_label, reviewed_defect_type, reviewed_boxes FROM inference_requests "
            "WHERE review_status = 'finalized' AND reviewed_label IN ('normal', 'defect')" + period, values
        ).fetchall()
    found = []
    for request_id, label, defect_type, boxes in rows:
        image = next((p for p in (image_dir / f"{request_id}.png", image_dir / f"{request_id}.jpg") if p.exists()), None)
        if image is not None:   # 이미지 저장을 켜기 전에 검사한 요청은 이미지가 없다
            found.append({"id": request_id, "label": label, "type": defect_type, "boxes": boxes or [], "image": image})
    return found


def copy_png(source: Path, target: Path) -> None:
    """학습 코드는 png 만 읽으므로, jpg 로 저장된 검사 이미지는 png 로 바꿔 넣는다"""
    if source.suffix.lower() == ".png":
        shutil.copy2(source, target)
    else:
        with Image.open(source) as image:
            image.convert("RGB").save(target)


def build_anomaly(base: Path, target: Path, reviewed: list[dict]) -> None:
    for folder in ("normal", "anomaly"):
        (target / folder).mkdir(parents=True)
    normal = png_files(base / NORMAL)
    defects = {path.name: path for name in CLASSES for path in png_files(base / name)}   # 두 유형 폴더에 있는 이미지는 한 장
    for path in normal:
        shutil.copy2(path, target / "normal" / path.name)
    for name, path in defects.items():
        shutil.copy2(path, target / "anomaly" / name)
    added = {"normal": 0, "anomaly": 0}
    for item in reviewed:
        folder = "normal" if item["label"] == "normal" else "anomaly"
        copy_png(item["image"], target / folder / f"review_{item['id']}.png")
        added[folder] += 1
    report("normal", len(normal), added["normal"])
    report("anomaly", len(defects), added["anomaly"])
    if not normal and not added["normal"]:
        sys.exit("정상 이미지가 없어 학습할 수 없습니다 (데이터셋이 이미지에 들어 있는지 확인: containers/app/runtime/assets.json)")


def build_classifier(base: Path, target: Path, reviewed: list[dict]) -> None:
    for name in (NORMAL, *CLASSES):
        (target / name).mkdir(parents=True)
        for path in png_files(base / name):
            shutil.copy2(path, target / name / path.name)
    coco_path = base / "coco.json"
    if not coco_path.exists():
        sys.exit("데이터셋에 coco.json 이 없어 결함 분류 모델을 학습할 수 없습니다 (containers/app/runtime/assets.json 확인)")
    coco = json.loads(coco_path.read_text(encoding="utf-8"))
    category_ids = {category["name"]: category["id"] for category in coco["categories"]}
    next_image = max((image["id"] for image in coco["images"]), default=-1) + 1
    next_box = max((annotation["id"] for annotation in coco["annotations"]), default=-1) + 1

    added = {name: 0 for name in (NORMAL, *CLASSES)}
    skipped = 0
    for item in reviewed:
        file_name = f"review_{item['id']}.png"
        if item["label"] == "normal":
            copy_png(item["image"], target / NORMAL / file_name)
            added[NORMAL] += 1
            continue
        folder = TYPE_FOLDERS.get(item["type"] or "")
        if folder is None or not item["boxes"]:
            skipped += 1
            continue
        copy_png(item["image"], target / folder / file_name)
        coco["images"].append({"id": next_image, "file_name": file_name, "width": 184, "height": 597})
        for box in item["boxes"]:   # 재검토 화면의 박스: {x, y, w, h} (184×597 픽셀 기준) → COCO [x, y, 너비, 높이]
            coco["annotations"].append({
                "id": next_box, "image_id": next_image, "category_id": category_ids[folder],
                "bbox": [box["x"], box["y"], box["w"], box["h"]], "area": box["w"] * box["h"], "iscrowd": 0,
            })
            next_box += 1
        next_image += 1
        added[folder] += 1
    (target / "coco.json").write_text(json.dumps(coco, ensure_ascii=False), encoding="utf-8")

    for name in (NORMAL, *CLASSES):
        report(name, len(png_files(base / name)), added[name])
    if skipped:
        note(f"유형이나 박스가 없어 분류 학습에서 뺀 결함 {skipped}장 (이상 탐지 학습에는 들어감)", skipped=skipped)


# 데이터 준비 요약: 로그에는 사람용 줄로, 학습 서버에는 결과 파일(TRAINING_RESULT_FILE, model/run_training.sh 가 넘김)의 data_summary 로
SUMMARY = {"lines": [], "counts": {}}


def note(text: str, **values) -> None:
    print(f"[학습 데이터] {text}")
    SUMMARY["lines"].append(text)
    SUMMARY.update(values)


def report(name: str, base_count: int, reviewed_count: int) -> None:
    note(f"{name}: 기본 {base_count}장 + 작업자 확정 {reviewed_count}장")
    SUMMARY["counts"][name] = {"base": base_count, "reviewed": reviewed_count}


def save_summary() -> None:
    if result_file := os.environ.get("TRAINING_RESULT_FILE"):
        with open(result_file, "a", encoding="utf-8") as stream:
            stream.write(json.dumps({"data_summary": SUMMARY}, ensure_ascii=False) + "\n")


def main() -> None:
    model = sys.argv[1] if len(sys.argv) > 1 else ""
    if model not in ("anomaly", "classifier"):
        sys.exit("사용법: python build_dataset.py <anomaly|classifier>")
    base = Path(os.environ["BASE_DATASET_DIR"])
    target = Path(os.environ["DATASET_ROOT"]) / model
    if target.exists():
        shutil.rmtree(target)
    reviewed = reviewed_requests()
    if model == "anomaly":
        build_anomaly(base, target, reviewed)
    else:
        build_classifier(base, target, reviewed)
    save_summary()


if __name__ == "__main__":
    main()
