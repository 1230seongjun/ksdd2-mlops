"""공용 데이터셋을 라인별 자동 공급 데이터셋으로 나눈다 (TX03). 원본은 읽기만 한다.

  python split_dataset.py <공용 데이터셋> <출력 폴더> line-0 line-1 ...   없는 라인만 만든다 (있는 라인은 그대로 둔다)
  python split_dataset.py --check <출력 폴더>                            라인 간 SHA-256 중복 검사

라인 번호 = 칸 번호. 유형마다 이미지를 --slots 개 칸에 돌아가며 넣고 line-N 은 N번째 칸을 받는다.
  → 어느 라인을 언제 만들어도 서로 겹치지 않고, 라인을 늘려도 이미 있는 라인의 이미지는 바뀌지 않는다.
  라인 번호가 --slots 이상이면 만들지 않는다 (겹치지 않게 줄 이미지가 없음). 칸 수를 바꾸려면 새 출력 폴더에 모두 다시 만든다.
내용이 같은 파일은 유형 폴더 · 이름이 달라도 한 이미지로 보고 같은 칸에 넣는다.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import sys
from pathlib import Path

IMAGE_EXT = (".png", ".jpg", ".jpeg")
MANIFEST = "manifest.json"


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def scan(root):
    """[(유형, 경로, sha256)] 유형 · 이름 순"""
    return [(folder.name, path, digest(path))
            for folder in sorted(root.iterdir()) if folder.is_dir() and not folder.name.startswith(".")
            for path in sorted(folder.iterdir()) if path.suffix.lower() in IMAGE_EXT]


def assign(images, slots):
    """sha256 → 칸. 유형 안에서 sha256 순으로 돌아가며 나눈다 (파일 이름 · 실행 순서와 무관)"""
    slot_of, next_slot = {}, 0
    for kind in sorted({kind for kind, _, _ in images}):
        for sha in sorted({sha for k, _, sha in images if k == kind} - set(slot_of)):
            slot_of[sha] = next_slot % slots
            next_slot += 1   # 유형마다 0 에서 다시 시작하지 않아 앞 번호 라인에 몰리지 않는다
    return slot_of


def source_id(images):
    return hashlib.sha256("\n".join(sorted(f"{kind}/{path.name} {sha}" for kind, path, sha in images)).encode()).hexdigest()


def split(source, out, lines, slots):
    numbers = {}
    for line in lines:
        match = re.fullmatch(r"line-(0|[1-9][0-9]{0,2})", line)
        if not match:
            sys.exit(f"라인 이름이 잘못됨: {line} (line-0 ~ line-999)")
        if int(match[1]) >= slots:
            sys.exit(f"{line}: --slots {slots} 을 넘어 겹치지 않게 나눌 수 없음")
        numbers[line] = int(match[1])
    images = scan(source)
    if not images:
        sys.exit(f"이미지 없음: {source}")
    origin, slot_of = source_id(images), assign(images, slots)
    out.mkdir(parents=True, exist_ok=True)
    for path in sorted(out.glob("line-*/" + MANIFEST)):   # 다른 원본 · 칸 수로 만든 라인과 섞이면 겹칠 수 있다
        made = json.loads(path.read_text(encoding="utf-8"))
        if (made["source"], made["slots"]) != (origin, slots):
            sys.exit(f"{path.parent.name} 은 다른 원본 또는 칸 수로 만들어짐: 새 출력 폴더를 쓰세요")
    for line, number in numbers.items():
        target = out / line
        if target.exists():
            if not (target / MANIFEST).exists():
                sys.exit(f"{target} 은 이 도구가 만든 폴더가 아님: 그대로 둠")
            print(f"{line}: 이미 있음 (그대로 둠)")
            continue
        temp = out / f".{line}.{os.getpid()}.tmp"   # 다 만든 뒤 이름을 바꿔 시뮬레이터가 반쯤 만든 폴더를 읽지 않게 한다
        counts = {}
        for kind, path, sha in images:
            if slot_of[sha] == number:
                (temp / kind).mkdir(parents=True, exist_ok=True)
                shutil.copyfile(path, temp / kind / path.name)
                counts[kind] = counts.get(kind, 0) + 1
        if not counts:
            sys.exit(f"{line}: 나눠 줄 이미지가 없음 (이미지보다 칸이 많음)")
        (temp / MANIFEST).write_text(json.dumps({"line": line, "slots": slots, "source": origin, "counts": counts},
                                                ensure_ascii=False, indent=1), encoding="utf-8")
        os.rename(temp, target)
        print(f"{line}: 만듦 {counts}")


def check(out):
    """라인 간 같은 내용이 있으면 1. 라인마다 유형별 장 수를 출력한다"""
    owners, failed = {}, False
    for folder in sorted((p for p in out.iterdir() if p.is_dir() and p.name.startswith("line-")), key=lambda p: (len(p.name), p.name)):
        images, counts = scan(folder), {}
        for kind, _, sha in images:
            counts[kind] = counts.get(kind, 0) + 1
            owners.setdefault(sha, set()).add(folder.name)
        failed |= not images
        print(f"{folder.name}: {len(images)}장 {counts}")
    shared = {sha: sorted(lines) for sha, lines in owners.items() if len(lines) > 1}
    print(f"서로 다른 이미지 {len(owners)}장 · 라인 간 중복 {len(shared)}장")
    for sha, lines in shared.items():
        print(f"  {sha[:16]} {lines}")
    return 1 if shared or failed or not owners else 0


def main():
    parser = argparse.ArgumentParser(description="라인별 자동 공급 데이터셋 만들기 · 중복 검사")
    parser.add_argument("--check", action="store_true", help="출력 폴더의 라인 간 중복만 검사")
    parser.add_argument("--slots", type=int, default=10, help="나눌 칸 수 = 만들 수 있는 최대 라인 수 (기본 10)")
    parser.add_argument("paths", nargs="+", help="<공용 데이터셋> <출력 폴더> <라인>...  또는 --check <출력 폴더>")
    args = parser.parse_args()
    if args.check:
        if len(args.paths) != 1:
            parser.error("--check 에는 출력 폴더 하나만 적습니다")
        sys.exit(check(Path(args.paths[0])))
    if len(args.paths) < 3 or args.slots < 1:
        parser.error("<공용 데이터셋> <출력 폴더> <라인>... 이 필요합니다")
    split(Path(args.paths[0]), Path(args.paths[1]), args.paths[2:], args.slots)


if __name__ == "__main__":
    main()
