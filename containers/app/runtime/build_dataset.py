"""재학습 직전에 학습 폴더를 새로 만든다: 기본 데이터셋 + 최근 작업자 확정 + 놓친 불량. 이 중 20% 는 검증셋으로 떼어 둔다.

model/run_training.sh 가 PREPARE_DATASET_CMD 로 호출한다.

기본 데이터셋은 한 벌(분류 모델 구조: 정상 · 유형 폴더 · coco.json)이고, 모델마다 필요한 모양을 여기서 만든다.
  anomaly     → $DATASET_ROOT/anomaly/normal · anomaly (유형 폴더 4개를 합친 것, 같은 이미지는 한 장)
  classifier  → $DATASET_ROOT/classifier/ 정상 · 유형 폴더 · coco.json. 정상은 CLASSIFIER_NORMAL 장만 (분류는 불량의 유형을 배우는 모델)
  검증셋      → 각 폴더 아래 holdout/ (같은 구조). 학습 코드는 이 폴더를 학습에 쓰지 않고 운영 모델과 새 모델을 비교할 때만 쓴다

무엇을 더하는가 (모델이 혼자 판정한 결과는 정답으로 쓰지 않는다. 모델이 자신의 오판을 다시 배우기 때문)
  작업자 확정  재검토에서 확정한(review_status = 'finalized') 이미지. 최근 것부터 정상 REVIEW_NORMAL_MAX 장, 결함은 유형마다 REVIEW_DEFECT_MAX 장까지
               분류 학습에는 유형과 박스가 있는 결함만 넣는다 (학습 코드가 결함 이미지마다 박스를 요구함)
  놓친 불량    모델이 정상으로 넘겼는데 라인 원본 라벨이 불량인 이미지. 라인 원본 라벨이 최종 공정 검사 결과 역할을 한다
               (검사 이미지는 보관 기간 뒤 지워지므로 라인 원본 폴더에서 가져온다)

같은 사진은 한 장만 (라인은 같은 사진을 반복해서 보낸다)
  사진 내용(md5)이 같으면 한 장으로 합친다. 라벨은 가장 최근 작업자 확정 > 원본 라벨 순으로 따른다.
  학습 · 검증도 사진 내용으로 나눠서, 같은 사진은 언제 다시 학습해도 늘 같은 쪽에 들어간다 (운영 모델이 배운 사진으로 시험 보지 않게).

학습 폴더는 매번 지우고 다시 만들어, 어떤 데이터로 학습했는지가 이 실행의 학습 로그 한 곳에 남게 한다.

사용: python build_dataset.py <anomaly|classifier>
환경변수
  DATASET_ROOT         학습 폴더 (학습 코드 config.py 도 같은 값을 읽는다)
  BASE_DATASET_DIR     기본 데이터셋
  LINE_DATASET_DIR     라인 원본 폴더 (<라인>/<정상 · 유형>/<파일>, 라벨은 바로 아래 coco.json). 없으면 놓친 불량은 더하지 않는다
  INFERENCE_IMAGE_DIR  추론 API 가 저장한 검사 이미지 (requests/<요청 ID>.png)
  INFERENCE_DB_*       검사 이력 DB (추론 API 와 같은 값)
  TRAINING_DATA_SINCE · TRAINING_DATA_UNTIL   더할 검사 기록의 기간 (검사한 시각, 시작 이상 끝 미만). 둘 다 없으면 전체.
                       기본 데이터셋은 기간과 상관없이 항상 들어간다. 학습 서버(gpu_training_api.py)가 넘긴다
"""
import hashlib
import io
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
HOLDOUT = "holdout"
HOLDOUT_PERCENT = 20
REVIEW_NORMAL_MAX = 300
REVIEW_DEFECT_MAX = 30
CLASSIFIER_NORMAL = 115   # 분류 모델을 처음 만들 때 쓴 정상 장 수


def png_files(folder: Path) -> list[Path]:
    return sorted(folder.glob("*.png")) if folder.is_dir() else []


def md5(data: bytes) -> str:
    return hashlib.md5(data).hexdigest()


def is_holdout(digest: str) -> bool:
    return int(digest[:8], 16) % 100 < HOLDOUT_PERCENT


def read_boxes(coco_path: Path) -> dict[str, list]:
    """파일 이름 → [(유형 폴더, [x, y, 너비, 높이])]"""
    if not coco_path.exists():
        return {}
    coco = json.loads(coco_path.read_text(encoding="utf-8"))
    names = {image["id"]: image["file_name"] for image in coco["images"]}
    types = {category["id"]: category["name"] for category in coco["categories"]}
    boxes = {}
    for box in coco["annotations"]:
        boxes.setdefault(names[box["image_id"]], []).append((types[box["category_id"]], box["bbox"]))
    return boxes


def connect():
    return psycopg.connect(
        host=os.environ["INFERENCE_DB_HOST"], port=os.environ.get("INFERENCE_DB_PORT", "5432"),
        dbname=os.environ["INFERENCE_DB_NAME"], user=os.environ["INFERENCE_DB_USER"],
        password=os.environ["INFERENCE_DB_PASSWORD"],
    )


def period() -> tuple[str, tuple]:
    since, until = os.environ.get("TRAINING_DATA_SINCE"), os.environ.get("TRAINING_DATA_UNTIL")
    return (" AND created_at >= %s::timestamptz AND created_at < %s::timestamptz", (since, until)) if since and until else ("", ())


def reviewed_photos(conn) -> dict[str, dict]:
    """작업자가 확정한 사진 {md5: 사진}. 같은 사진을 여러 번 확정했으면 가장 최근 것만 남긴다 (최근 순서 유지)."""
    image_dir = Path(os.environ["INFERENCE_IMAGE_DIR"]) / "requests"
    where, values = period()
    rows = conn.execute(
        "SELECT id::text, reviewed_label, reviewed_defect_type, reviewed_boxes FROM inference_requests "
        "WHERE review_status = 'finalized' AND reviewed_label IN ('normal', 'defect')" + where
        + " ORDER BY reviewed_at DESC, id", values).fetchall()
    photos, repeated = {}, 0
    for request_id, label, defect_type, boxes in rows:
        path = next((p for p in (image_dir / f"{request_id}.png", image_dir / f"{request_id}.jpg") if p.exists()), None)
        if path is None:   # 이미지 저장을 켜기 전에 검사한 요청은 이미지가 없다
            continue
        digest = md5(path.read_bytes())
        if digest in photos:
            repeated += 1
            continue
        folder = NORMAL if label == "normal" else TYPE_FOLDERS.get(defect_type or "")
        photos[digest] = {"source": "reviewed", "name": f"review_{request_id}.png", "path": path, "defect": label == "defect",
                          "folders": [folder] if folder else [],
                          # 재검토 화면의 박스: {x, y, w, h} (184×597 픽셀 기준)
                          "boxes": [(folder, [b["x"], b["y"], b["w"], b["h"]]) for b in boxes or []] if folder and label == "defect" else []}
    if repeated:
        note(f"같은 사진이라 한 장으로 합친 확정 기록 {repeated}건")
    return photos


def missed_photos(conn) -> dict[str, dict]:
    """모델이 정상으로 넘겼는데 라인 원본 라벨이 불량인 사진 {md5: 사진}. 검사 기록의 파일 이름(<라인>/<원본 이름>)으로 찾는다."""
    root = Path(os.environ.get("LINE_DATASET_DIR", "/opt/ksdd2/line-datasets"))
    defects = {}
    for line in sorted(root.iterdir()) if root.is_dir() else []:
        for folder in CLASSES:
            for path in png_files(line / folder):
                defects.setdefault(path.name, {"path": path, "folders": []})["folders"].append(folder)
    if not defects:
        return {}
    where, values = period()
    rows = conn.execute(
        "SELECT DISTINCT split_part(filename, '/', 2) FROM inference_requests "
        "WHERE prediction = 'normal' AND review_status = 'not_required' AND filename LIKE 'line-%%/%%' "
        "AND split_part(filename, '/', 2) = ANY(%s)" + where, (list(defects), *values)).fetchall()
    boxes = read_boxes(root / "coco.json")
    photos = {}
    for (name,) in sorted(rows):
        found = defects[name]
        photos[md5(found["path"].read_bytes())] = {"source": "missed", "name": name, "defect": True, "boxes": boxes.get(name, []), **found}
    return photos


def capped(photos: list[dict]) -> list[dict]:
    """작업자 확정은 최근 것부터 정상 · 유형마다 정한 장 수까지만. 놓친 불량은 원본 불량 수를 넘지 않아 모두 넣는다."""
    used, kept = {}, []
    for photo in photos:
        if photo["source"] == "reviewed":
            key = NORMAL if not photo["defect"] else (photo["folders"] or ["유형 없음"])[0]
            used[key] = used.get(key, 0) + 1
            if used[key] > (REVIEW_DEFECT_MAX if photo["defect"] else REVIEW_NORMAL_MAX):
                continue
        kept.append(photo)
    return kept


def png_bytes(photo: dict) -> bytes:
    """학습 코드는 png 만 읽으므로, jpg 로 저장된 검사 이미지는 png 로 바꾼다"""
    if photo["path"].suffix.lower() == ".png":
        return photo["path"].read_bytes()
    with Image.open(photo["path"]) as image:
        stream = io.BytesIO()
        image.convert("RGB").save(stream, "PNG")
        return stream.getvalue()


class Target:
    """모델 하나의 학습 폴더. 사진을 넣으면 학습 · 검증 중 한쪽에 저장하고 장 수를 센다."""

    def __init__(self, folder: Path, names: tuple[str, ...], classify: bool):
        self.folder, self.names, self.classify = folder, names, classify
        self.counts = {name: {"base": 0, "reviewed": 0, "missed": 0} for name in names}
        self.holdout = {"normal": 0, "defect": 0}
        self.boxes, self.skipped = {}, 0
        for side in (folder, folder / HOLDOUT):
            for name in names:
                (side / name).mkdir(parents=True)

    def add(self, photo: dict, digest: str, data: bytes) -> None:
        if self.classify:
            names = photo["folders"]
            if photo["defect"] and not (names and photo["boxes"]):
                self.skipped += 1
                return
        else:
            names = ["anomaly" if photo["defect"] else "normal"]
        side = self.folder / HOLDOUT if is_holdout(digest) else self.folder
        for name in names:
            (side / name / photo["name"]).write_bytes(data)
        self.counts[names[0]][photo["source"]] += 1
        if photo["boxes"]:
            self.boxes[photo["name"]] = photo["boxes"]
        if side != self.folder:
            self.holdout["defect" if photo["defect"] else "normal"] += 1

    def finish(self) -> None:
        if self.classify:   # 검증셋 박스도 같은 파일에 둔다 (학습 코드는 폴더에 있는 이미지의 박스만 읽는다)
            category = {name: index for index, name in enumerate(CLASSES)}
            coco = {"categories": [{"id": index, "name": name} for name, index in category.items()], "images": [], "annotations": []}
            for image_id, (name, boxes) in enumerate(self.boxes.items()):
                coco["images"].append({"id": image_id, "file_name": name, "width": 184, "height": 597})
                for folder, bbox in boxes:
                    coco["annotations"].append({"id": len(coco["annotations"]), "image_id": image_id, "category_id": category[folder],
                                                "bbox": bbox, "area": bbox[2] * bbox[3], "iscrowd": 0})
            (self.folder / "coco.json").write_text(json.dumps(coco, ensure_ascii=False), encoding="utf-8")
        for name in self.names:
            report(name, self.counts[name])
        if self.skipped:
            note(f"유형이나 박스가 없어 분류 학습에서 뺀 결함 {self.skipped}장 (이상 탐지 학습에는 들어감)", skipped=self.skipped)
        note(f"이 중 검증셋 (학습에 쓰지 않음): 정상 {self.holdout['normal']}장 · 불량 {self.holdout['defect']}장", holdout=self.holdout)


def build(model: str, base: Path, folder: Path, extra: dict[str, dict]) -> None:
    classify = model == "classifier"
    if classify and not (base / "coco.json").exists():
        sys.exit("데이터셋에 coco.json 이 없어 결함 분류 모델을 학습할 수 없습니다 (기본 데이터셋 확인)")
    target = Target(folder, (NORMAL, *CLASSES) if classify else ("normal", "anomaly"), classify)
    boxes = read_boxes(base / "coco.json")
    normal = png_files(base / NORMAL)
    if classify:
        normal = sorted(normal, key=lambda path: md5(path.name.encode()))[:CLASSIFIER_NORMAL]
    photos = {path.name: {"path": path, "folders": [NORMAL]} for path in normal}
    for name in CLASSES:   # 두 유형 폴더에 있는 이미지는 한 장으로 본다
        for path in png_files(base / name):
            photos.setdefault(path.name, {"path": path, "folders": []})["folders"].append(name)

    in_base, changed = set(), 0
    for name, found in photos.items():
        defect = found["folders"] != [NORMAL]
        photo = {"source": "base", "name": name, "defect": defect, "boxes": boxes.get(name, []) if defect else [], **found}
        data = found["path"].read_bytes()
        digest = md5(data)
        in_base.add(digest)
        review = extra.get(digest)
        if review and review["source"] == "reviewed":   # 기본 사진을 작업자가 다시 판정했으면 그 라벨을 따른다
            same = review["defect"] == defect and (not defect or not review["folders"] or review["folders"][0] in found["folders"])
            if not same:
                photo.update({key: review[key] for key in ("defect", "folders", "boxes")})
                changed += 1
        target.add(photo, digest, data)
    new = {id(photo): digest for digest, photo in extra.items() if digest not in in_base}
    for photo in capped([photo for photo in extra.values() if id(photo) in new]):
        target.add(photo, new[id(photo)], png_bytes(photo))
    if changed:
        note(f"작업자 판정에 맞춰 라벨을 바꾼 기본 사진 {changed}장")
    target.finish()
    if not classify and not png_files(folder / "normal"):
        sys.exit("정상 이미지가 없어 학습할 수 없습니다 (기본 데이터셋이 있는지 확인)")


# 데이터 준비 요약: 로그에는 사람용 줄로, 학습 서버에는 결과 파일(TRAINING_RESULT_FILE, model/run_training.sh 가 넘김)의 data_summary 로
SUMMARY = {"lines": [], "counts": {}}


def note(text: str, **values) -> None:
    print(f"[학습 데이터] {text}")
    SUMMARY["lines"].append(text)
    SUMMARY.update(values)


def report(name: str, count: dict[str, int]) -> None:
    missed = f" + 놓친 불량 {count['missed']}장" if count["missed"] else ""
    note(f"{name}: 기본 {count['base']}장 + 작업자 확정 {count['reviewed']}장{missed}")
    SUMMARY["counts"][name] = count


def save_summary() -> None:
    if result_file := os.environ.get("TRAINING_RESULT_FILE"):
        with open(result_file, "a", encoding="utf-8") as stream:
            stream.write(json.dumps({"data_summary": SUMMARY}, ensure_ascii=False) + "\n")


def main() -> None:
    model = sys.argv[1] if len(sys.argv) > 1 else ""
    if model not in ("anomaly", "classifier"):
        sys.exit("사용법: python build_dataset.py <anomaly|classifier>")
    target = Path(os.environ["DATASET_ROOT"]) / model
    if target.exists():
        shutil.rmtree(target)
    with connect() as conn:
        extra = reviewed_photos(conn)
        for digest, photo in missed_photos(conn).items():
            extra.setdefault(digest, photo)   # 작업자가 확정한 사진이면 작업자 판정이 먼저다
    build(model, Path(os.environ["BASE_DATASET_DIR"]), target, extra)
    save_summary()


if __name__ == "__main__":
    main()
