#!/bin/bash
# 인터넷이 되는 PC 에서: packages/ 목록에 적힌 버전 그대로 라이브러리 파일을 받는다 (약 3.8GB, 이미 받은 파일은 해시만 확인)
# 사용: ci/devpi/fetch.sh [저장 폴더]   (Podman 필요)
set -eu
here=$(cd "$(dirname "$0")" && pwd); out=${1:-$here/wheels}; mkdir -p "$out"
get() {   # 목록 파일, PyTorch 주소
    podman run --rm -v "$here/packages:/l:ro" -v "$out:/w" docker.io/library/python:3.11-slim \
        pip download -q --no-deps --disable-pip-version-check --timeout 120 -d /w --extra-index-url "$2" -r "/l/$1"
    echo "$1 완료"
}
get cpu.txt https://download.pytorch.org/whl/cpu
get gpu.txt https://download.pytorch.org/whl/cu126
get tools.txt https://download.pytorch.org/whl/cpu
get devpi-server.txt https://download.pytorch.org/whl/cpu
echo "파일 $(ls "$out" | wc -l)개, $(du -sh "$out" | cut -f1)"
