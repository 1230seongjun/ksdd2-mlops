#!/bin/bash
# 사내망에서: 받은 파일을 devpi 의 zerodefect/internal 에 올린다 (이미 있는 파일은 그대로 두므로 다시 돌려도 된다)
# 사용: ci/devpi/upload.sh <라이브러리 폴더> <devpi 이미지>   비밀번호는 실행하면 물어본다 (화면에 안 보임)
# 주소를 바꾸려면 DEVPI_URL, 컨테이너 네트워크를 바꾸려면 DEVPI_NET
set -eu
wheels=$(cd "$1" && pwd); image=$2; url=${DEVPI_URL:-http://pypi.zerodefect.internal:3141}; net=${DEVPI_NET:-host}
[ -n "${ROOT_PW:-}" ] || { read -rsp "devpi root 비밀번호: " ROOT_PW; echo; }
[ -n "${UP_PW:-}" ] || { read -rsp "업로드 계정(zerodefect) 비밀번호: " UP_PW; echo; }
export ROOT_PW UP_PW
podman run --rm --network "$net" -e ROOT_PW -e UP_PW -v "$wheels:/w:ro" --entrypoint sh "$image" -c '
    set -eu
    devpi use "'"$url"'" >/dev/null
    if ! devpi login zerodefect --password "$UP_PW" >/dev/null 2>&1; then
        devpi login root --password "$ROOT_PW" >/dev/null
        devpi user -c zerodefect password="$UP_PW" >/dev/null && echo "업로드 계정 만듦"
        devpi login zerodefect --password "$UP_PW" >/dev/null
    fi
    # bases 를 비워야 인터넷(PyPI)으로 넘어가지 않고 우리가 넣은 것만 나온다
    devpi index zerodefect/internal >/dev/null 2>&1 || { devpi index -c internal bases= volatile=False >/dev/null; echo "저장 칸 zerodefect/internal 만듦"; }
    devpi use zerodefect/internal >/dev/null
    devpi upload --from-dir /w > /tmp/up.log 2>&1 || { tail -5 /tmp/up.log; exit 1; }
    echo "라이브러리 $(devpi list | wc -l)종"'
