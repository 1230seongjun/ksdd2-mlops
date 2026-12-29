# 데이터셋 · 모델 · 사전학습 가중치를 볼륨 ksdd2-assets 에 채운다 (up.sh · lite.sh 가 불러 쓴다: . ./assets.sh)
# 목록과 sha256 은 containers/app/runtime/assets.json 한 곳에 있다. 받은 파일은 저장소의 .assets/ 에 남아 다시 받지 않는다.
#   fetch_assets <이미지> full    전부 (재학습 포함). 완료 표시 .ref
#   fetch_assets <이미지> infer   검사에 필요한 것만 (가중치 제외). 완료 표시 .ref-infer
# 부르는 쪽에 ROOT · run_step · die 가 있어야 한다. 사내 서버에 파일을 모아 두었으면 ZD_ASSETS_URL 로 덮어쓴다
fetch_assets() {
    local image="$1" kind="$2" dir="$ROOT/.assets" manifest="$ROOT/containers/app/runtime/assets.json" ref file sum url
    ref="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["ref"])' "$manifest")"
    podman volume exists ksdd2-assets || podman volume create ksdd2-assets >/dev/null
    podman run --rm -v ksdd2-assets:/a:ro "$image" sh -c '
        grep -qxF "$1" /a/.ref || { [ "$2" = infer ] && grep -qxF "$1" /a/.ref-infer; }' sh "$ref" "$kind" 2>/dev/null && return

    command -v curl >/dev/null 2>&1 || die "curl 이 필요합니다 (모델 · 데이터셋 받기)"
    mkdir -p "$dir"
    while read -r file sum url; do
        echo "$sum  $dir/$file" | sha256sum -c --status 2>/dev/null && continue
        run_step "받기 $file" "assets-$file.log" curl -fL --retry 3 --connect-timeout 20 -o "$dir/$file" "$url"
        echo "$sum  $dir/$file" | sha256sum -c --status || die "$file 이 원본과 다릅니다 → 다시 실행하세요"
    done < <(python3 - "$manifest" "$kind" "${ZD_ASSETS_URL:-}" <<'PY'
import json, sys
manifest, kind, mirror = json.load(open(sys.argv[1], encoding="utf-8")), sys.argv[2], sys.argv[3].rstrip("/")
for item in [manifest["dataset"], *manifest["models"], *(manifest["weights"] if kind == "full" else [])]:
    url = f'{mirror}/{item["file"]}' if mirror else item.get("url", f'{manifest["release"]}/{item["file"]}')
    print(item["file"], item["sha256"], url)
PY
    )
    run_step "볼륨에 풀기" assets-volume.log \
        podman run --rm --user 0 -v ksdd2-assets:/a -v "$dir:/src:ro,Z" -v "$manifest:/manifest.json:ro,Z" "$image" python -c '
import json, shutil, sys, tarfile
from pathlib import Path
kind, src, out = sys.argv[1], Path("/src"), Path("/a")
manifest = json.loads(Path("/manifest.json").read_text(encoding="utf-8"))
for mark in (".ref", ".ref-infer"):
    (out / mark).unlink(missing_ok=True)
for name in ("dataset", "models"):
    shutil.rmtree(out / name, ignore_errors=True)
    (out / name).mkdir()
with tarfile.open(src / manifest["dataset"]["file"]) as tar:
    tar.extractall(out / "dataset", filter="data")
for item in manifest["models"]:
    shutil.copy(src / item["file"], out / "models")
if kind == "full":
    shutil.rmtree(out / "cache", ignore_errors=True)
    for item in manifest["weights"]:
        path = out / "cache" / item["cache"]
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(src / item["file"], path)
shutil.copy("/manifest.json", out / "assets.json")
(out / (".ref" if kind == "full" else ".ref-infer")).write_text(manifest["ref"] + "\n")' "$kind"
}
