#!/usr/bin/env bash
# 불량제로 로컬 실행: 점검 → (빌드) → Pod 하나(web · app · db)를 띄우고, 컨테이너마다 준비될 때까지 확인한다.
#   infra/local/up.sh --build   점검 → 이미지 4개 빌드 → 실행 (처음 받았을 때, 코드를 바꿨을 때)
#   infra/local/up.sh           점검 → 실행 (이미 빌드한 이미지로. 다시 빌드하는 시간을 아낌)
#   infra/local/up.sh --check   점검만
#
# --build 는 아래 빌드 명령 4개를 하나씩 차례로 실행하는 것과 같다 (동시에 빌드하면 디스크 · 메모리를 한꺼번에 써서
# 작은 VM 에서 실패하기 쉽다). 바뀌지 않은 단계는 빌드 캐시를 써서 금방 끝난다.
#   (데이터셋 · 모델은 --build 와 상관없이 데이터 버전이 바뀔 때만 받는다: git clone --depth 1 --branch <ref> <repo> .assets)
#   podman build --network host -f containers/db/Containerfile  -t localhost/ksdd2/db:v1  .
#   podman build --network host -f containers/zd-torch-base-cpu/Containerfile -t localhost/ksdd2/zd-torch-base-cpu:v1 .
#   podman build --network host -f containers/app/Containerfile -t localhost/ksdd2/app:v1 .
#   podman build --network host -f containers/web/Containerfile -t localhost/ksdd2/web:v1 .
#
# 실행 전 점검과 계층별 진행 표시(점 · 걸린 시간 · 실패하면 그 컨테이너의 마지막 로그)는
# 팀원 local-3tier 브랜치의 scripts/local.sh 방식을 가져와 이 구성(kube play, Pod 하나)에 맞춘 것이다.
# 실제로 하는 일은 아래 podman 명령들이고, 단계별 자세한 출력은 logs/ 에 남는다.
set -euo pipefail
cd "$(dirname "$0")"

ROOT="$(cd ../.. && pwd)"
# 사내 저장소 주소 (없으면 공개 주소: PyPI · 공개 Gitea)
[ -f "$ROOT/infra/local/site.env" ] && . "$ROOT/infra/local/site.env"
LOG_DIR="$ROOT/logs"
TIERS=(db app web)
MIN_PODMAN="4.9"
MIN_FREE_GB=3          # 볼륨(DB · 모델 · 검사 이미지)과 API 가 불러오는 모델 복사본 자리
MIN_FREE_GB_BUILD=15   # 처음 빌드할 때 (app 이미지의 PyTorch · 데이터셋 · 모델 + 빌드 중 임시 공간)

CHECK_ONLY=0
BUILD=0
for arg in "$@"; do
    case "$arg" in
        --check) CHECK_ONLY=1 ;;
        --build) BUILD=1 ;;
        -h|--help) sed -n '2,5p' "$(basename "$0")" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "알 수 없는 옵션: $arg (infra/local/up.sh --help)" >&2; exit 2 ;;
    esac
done
PORTS=(8080 5001) # 검사 화면 · MLflow (모두 127.0.0.1 에만 열림)

# ---------- 출력 ----------
ok()      { printf '  ✓ %s\n' "$*"; }
warn()    { printf '  ! %s\n' "$*" >&2; }
die()     { printf '  ✗ %s\n' "$*" >&2; exit 1; }
section() { printf '\n[%s] %s\n' "$1" "$2"; }
elapsed() { local s=$((SECONDS - $1)); if [ "$s" -ge 60 ]; then printf '%d분 %d초' $((s / 60)) $((s % 60)); else printf '%d초' "$s"; fi; }

# 명령을 실행하고 출력은 로그 파일로. 실패하면 로그 끝부분을 보여 주고 멈춘다
run_step() {
    local label="$1" log="$LOG_DIR/$2"; shift 2
    local t=$SECONDS
    printf '  … %s' "$label"
    if "$@" >"$log" 2>&1; then
        printf '\r\033[K  ✓ %s (%s)\n' "$label" "$(elapsed "$t")"
    else
        printf '\n'
        tail -n 20 "$log" | sed 's/^/    | /' >&2
        die "$label 실패 (전체 로그: logs/$(basename "$log"))"
    fi
}

# 오래 걸리는 명령(이미지 빌드)을 실행하며 5초마다 점을 찍는다. 출력은 로그 파일로, 실패하면 끝부분을 보여 주고 멈춘다
run_long() {
    local label="$1" log="$LOG_DIR/$2"; shift 2
    local t=$SECONDS pid status
    printf '  … %s ' "$label"
    "$@" >"$log" 2>&1 &
    pid=$!
    while kill -0 "$pid" 2>/dev/null; do printf '.'; sleep 5; done
    if wait "$pid"; then status=0; else status=$?; fi
    if [ "$status" -eq 0 ]; then
        printf '\r\033[K  ✓ %s (%s)\n' "$label" "$(elapsed "$t")"
    else
        printf '\n'
        tail -n 25 "$log" | sed 's/^/    | /' >&2
        die "$label 실패 (전체 로그: logs/$(basename "$log"))"
    fi
}

# 조건이 참이 될 때까지 점을 찍으며 기다린다.
# 그 사이 컨테이너가 꺼지거나 다시 시작되면(죽었다는 뜻) 바로 그 컨테이너의 마지막 로그를 보여 주고 멈춘다.
#   wait_until <설명> <최대 횟수(2초 간격)> <컨테이너> <확인 명령...>
wait_until() {
    local label="$1" tries="$2" container="$3"; shift 3
    local t=$SECONDS state restarts first_restarts
    first_restarts="$(podman inspect -f '{{.RestartCount}}' "$container" 2>/dev/null || echo 0)"
    printf '  … %s ' "$label"
    for _ in $(seq "$tries"); do
        if "$@" >/dev/null 2>&1; then
            printf '\r\033[K  ✓ %s (%s)\n' "$label" "$(elapsed "$t")"
            return 0
        fi
        read -r state restarts < <(podman inspect -f '{{.State.Status}} {{.RestartCount}}' "$container" 2>/dev/null || echo "missing 0")
        if [ "$state" = "exited" ] || [ "$state" = "dead" ] || [ "$restarts" -gt "$first_restarts" ]; then
            printf '\n'
            echo "  ✗ $container 이(가) 종료되거나 다시 시작됐습니다. 마지막 로그:" >&2
            podman logs --tail 30 "$container" 2>&1 | sed 's/^/    | /' >&2
            exit 1
        fi
        printf '.'
        sleep 2
    done
    printf '\n'
    die "$label 시간 초과 — 확인: podman logs $container"
}

# ---------- 0. 점검 ----------
preflight() {
    section "0/2" "점검"

    command -v podman >/dev/null 2>&1 || die "podman 이 없습니다. 설치 방법: docs/build.md 1절"
    local version
    version="$(podman version --format '{{.Client.Version}}' 2>/dev/null || podman --version | awk '{print $NF}')"
    if [ "$(printf '%s\n%s\n' "$MIN_PODMAN" "$version" | sort -V | head -n1)" != "$MIN_PODMAN" ]; then
        die "Podman $version — $MIN_PODMAN 이상이 필요합니다 (kube play 의 --configmap · 고정 IP 사용)"
    fi
    podman info >/dev/null 2>&1 || die "Podman 이 동작하지 않습니다: $(podman info 2>&1 | tail -n1)"
    ok "Podman $version ($([ "$(id -u)" -eq 0 ] && echo root || echo "rootless, 사용자 $(id -un)"))"

    local driver
    driver="$(podman info --format '{{.Store.GraphDriverName}}' 2>/dev/null || echo '?')"
    if [ "$driver" = "overlay" ]; then
        ok "저장 드라이버: overlay"
    else
        warn "저장 드라이버가 $driver 입니다. vfs 면 레이어를 공유하지 않아 용량을 몇 배로 씁니다 (~/.config/containers/storage.conf 확인)"
    fi

    local tier missing=0 need=$MIN_FREE_GB
    for tier in "${TIERS[@]}"; do
        podman image exists "localhost/ksdd2/$tier:v1" || missing=1
    done
    if [ "$BUILD" -eq 1 ]; then
        ok "이미지: 이번에 빌드 ($([ "$missing" -eq 0 ] && echo '이미 있음, 바뀐 부분만 다시' || echo '처음 빌드'))"
        podman image exists localhost/ksdd2/app:v1 || need=$MIN_FREE_GB_BUILD
    elif [ "$missing" -eq 1 ]; then
        for tier in "${TIERS[@]}"; do
            podman image exists "localhost/ksdd2/$tier:v1" || warn "이미지 없음: localhost/ksdd2/$tier:v1"
        done
        die "이미지를 먼저 빌드하세요 → infra/local/up.sh --build (빌드부터 실행까지 한 번에)"
    else
        ok "이미지 3개: localhost/ksdd2/{db,app,web}:v1"
    fi

    local store free
    store="$(podman info --format '{{.Store.GraphRoot}}' 2>/dev/null || echo /)"
    free=$(( $(df -Pk "$store" | awk 'NR==2 {print $4}') / 1024 / 1024 ))
    [ "$free" -ge "$need" ] || die "디스크 여유 ${free}GB (필요 ${need}GB, 저장 위치 $store). 정리: podman image prune"
    ok "디스크 여유 ${free}GB (필요 ${need}GB, 저장 위치 $store)"

    local mem_gb
    mem_gb=$(awk '/^MemTotal:/ {printf "%.1f", $2 / 1024 / 1024}' /proc/meminfo)
    if awk -v m="$mem_gb" 'BEGIN {exit !(m < 3.5)}'; then
        warn "메모리 ${mem_gb}GB — 4GB 이상을 권장합니다. 검사는 되지만 재학습은 메모리 부족으로 끝날 수 있습니다"
    elif awk -v m="$mem_gb" 'BEGIN {exit !(m < 7.5)}'; then
        ok "메모리 ${mem_gb}GB (결함 분류 재학습은 배치 8 이라 8GB 권장 — 이 메모리에서는 OOM 으로 끝날 수 있음)"
    else
        ok "메모리 ${mem_gb}GB"
    fi

    if grep -qw avx2 /proc/cpuinfo; then
        ok "CPU: AVX2 있음"
    else
        ok "CPU: AVX2 없음 → PyTorch 수학 라이브러리를 호환 모드로 실행 (containers/app/runtime/cpu-env.sh, 자동)"
    fi

    # 포트: 이미 이 구성이 떠 있으면 다시 띄우는 것이므로 건너뛴다
    if podman pod exists ksdd2 2>/dev/null; then
        ok "포트: 이미 실행 중인 구성을 다시 띄움"
    elif command -v ss >/dev/null 2>&1; then
        local p used=()
        for p in "${PORTS[@]}"; do
            ss -Hltn "sport = :$p" | grep -q . && used+=("$p")
        done
        [ "${#used[@]}" -eq 0 ] || die "포트 ${used[*]} 를 다른 프로그램이 쓰고 있습니다 (확인: ss -ltnp | grep -E '$(IFS='|'; echo "${used[*]}")')"
        ok "포트 ${PORTS[*]} 사용 가능"
    else
        warn "ss 명령이 없어 포트 점검을 건너뜁니다 (${PORTS[*]} 를 씁니다)"
    fi

    command -v getenforce >/dev/null 2>&1 && ok "SELinux: $(getenforce)"
    if [ "$(id -u)" -ne 0 ] && command -v loginctl >/dev/null 2>&1 \
        && [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" != "yes" ]; then
        warn "linger 가 꺼져 있어 SSH 를 끊으면 컨테이너가 멈출 수 있습니다 → sudo loginctl enable-linger $(id -un)"
    fi
}

# ---------- 확인용 명령 ----------
db_ready()     { podman exec ksdd2-db sh -c 'pg_isready -q -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'; }
inference_db_exists() { podman exec ksdd2-db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "SELECT datname FROM pg_database"' | grep -qx inference; }
upgrade_inference_db() { podman exec ksdd2-db sh -c 'for f in /schema/[0-9][0-9][0-9]_*.sql; do case "${f##*/}" in 001_*|002_*) continue ;; esac; echo "적용: ${f##*/}"; psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d inference -f "$f" || exit 1; done'; }
in_api()       { podman exec ksdd2-api python -c "import urllib.request,sys; sys.stdout.write(urllib.request.urlopen('$1', timeout=5).read().decode())"; }
in_trainer()   { podman exec ksdd2-trainer python -c "import urllib.request; urllib.request.urlopen('$1', timeout=5)"; }
models_ready() { in_api http://127.0.0.1:8000/health | grep -q '"model_loaded":true,"classifier_loaded":true'; }

# ---------- 실행 ----------
mkdir -p "$LOG_DIR"
START=$SECONDS
preflight
if [ "$CHECK_ONLY" -eq 1 ]; then
    printf '\n점검만 했습니다. 실행: infra/local/up.sh%s\n' "$([ "$BUILD" -eq 1 ] && echo ' --build')"
    exit 0
fi

# 다시 빌드하면 예전 이미지는 이름 없는 이미지로 남아 공간을 차지한다(app 은 수 GB).
# 빌드 전 이미지 ID 를 기억해 두었다가, 새 이미지로 Pod 를 다시 띄운 뒤 이 구성의 옛 이미지만 지운다
OLD_IMAGES=()
if [ "$BUILD" -eq 1 ]; then
    # 사내 devpi 를 쓰면 PyPI · PyTorch 대신 그곳에서만 받는다
    BASE_ARGS=()
    if [ -n "${ZD_PIP_INDEX_URL:-}" ]; then
        pip_host="$(python3 -c 'import sys,urllib.parse;print(urllib.parse.urlparse(sys.argv[1]).hostname)' "$ZD_PIP_INDEX_URL")"
        BASE_ARGS=(--build-arg "PIP_INDEX_URL=$ZD_PIP_INDEX_URL" --build-arg "PIP_TRUSTED_HOST=$pip_host" --build-arg "PIP_EXTRA_INDEX_URL=")
    fi

    section "빌드" "이미지 4개 (하나씩 차례로, 자세한 출력: logs/build-*.log)"
    for tier in db zd-torch-base-cpu app web; do
        old="$(podman image inspect -f '{{.Id}}' "localhost/ksdd2/$tier:v1" 2>/dev/null || true)"
        hint=""
        [ "$tier" = zd-torch-base-cpu ] && [ -z "$old" ] && hint=" — 처음에는 PyTorch 를 받느라 오래 걸립니다"
        extra=()
        [ "$tier" = zd-torch-base-cpu ] && extra=("${BASE_ARGS[@]}")
        [ "$tier" = app ] && extra+=(--build-arg "LOCAL_RUNNER=${ZD_RUNNER_DEMO:-0}")
        run_long "$tier 이미지$hint" "build-$tier.log" \
            podman build --network host "${extra[@]}" \
                -f "$ROOT/containers/$tier/Containerfile" -t "localhost/ksdd2/$tier:v1" "$ROOT"
        new="$(podman image inspect -f '{{.Id}}' "localhost/ksdd2/$tier:v1")"
        [ -n "$old" ] && [ "$old" != "$new" ] && OLD_IMAGES+=("$old")
    done
fi

# 데이터셋 · 모델 · 사전학습 가중치: 이미지 밖 볼륨(ksdd2-assets)에 한 번 풀어 둔다 (ref 가 바뀌면 다시)
ASSETS_DIR="$ROOT/.assets"
ASSETS_REPO="${ZD_ASSETS_REPO:-$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["repo"])' "$ROOT/containers/app/runtime/assets.json")}"
ASSETS_REF="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["ref"])' "$ROOT/containers/app/runtime/assets.json")"
podman volume exists ksdd2-assets || podman volume create ksdd2-assets >/dev/null
if [ "$(podman run --rm -v ksdd2-assets:/a:ro localhost/ksdd2/app:v1 cat /a/.ref 2>/dev/null || true)" != "$ASSETS_REF" ]; then
    section "데이터" "데이터셋 · 모델 · 가중치 ($ASSETS_REF)"
    if [ "$(git -C "$ASSETS_DIR" describe --tags 2>/dev/null || true)" != "$ASSETS_REF" ]; then
        rm -rf "$ASSETS_DIR"
        run_step "받기" assets.log \
            git clone --quiet --depth 1 --branch "$ASSETS_REF" "$ASSETS_REPO" "$ASSETS_DIR"
    fi
    if grep -rlI '^version https://git-lfs' --exclude-dir=.git "$ASSETS_DIR" >/dev/null; then
        rm -rf "$ASSETS_DIR"
        die "LFS 파일 본문을 받지 못했습니다 → git-lfs 설치 후 'git lfs install' 하고 다시 실행"
    fi
    run_step "볼륨에 풀기" assets-volume.log \
        podman run --rm -e "REF=$ASSETS_REF" \
            -v ksdd2-assets:/a -v "$ASSETS_DIR:/src:ro,Z" localhost/ksdd2/app:v1 sh -euc '
                rm -rf /a/dataset /a/models /a/cache /a/.ref
                mkdir -p /a/dataset /a/models /a/cache
                tar -xzf /src/dataset/ksdd2-dataset.tar.gz -C /a/dataset
                tar -xzf /src/weights/pretrained-weights.tar.gz -C /a/cache
                cp /src/models/*/*.tar.gz /a/models/
                cp /app/local/assets.json /a/assets.json
                printf "%s" "$REF" > /a/.ref'
fi

section "1/2" "Pod 실행 (ksdd2)"
run_step "Pod 실행" pod.log podman kube play --replace --configmap demo-config.yaml ksdd2.yaml
wait_until "PostgreSQL 준비 (처음에는 DB 초기화 포함)" 90 ksdd2-db db_ready
# 검사 이력 DB 를 지금 코드에 맞춘다 (이미 쓰던 DB 에 나중에 추가된 SQL 적용, 여러 번 실행해도 안전)
if ! inference_db_exists; then
    run_step "inference DB 만들기 (빠져 있었음)" db-inference.log podman exec ksdd2-db bash /docker-entrypoint-initdb.d/10-inference.sh
fi
run_step "검사 이력 DB 스키마 맞추기 (003 이후 SQL 전부)" db-upgrade.log upgrade_inference_db

section "2/2" "서비스 준비 확인"
wait_until "MLflow" 90 ksdd2-mlflow curl -fsS http://127.0.0.1:5001/health
wait_until "추론 API (처음에는 운영 모델 등록 포함)" 150 ksdd2-api in_api http://127.0.0.1:8000/health
wait_until "학습 서버" 60 ksdd2-trainer in_trainer http://127.0.0.1:8100/health
wait_until "검사 화면 (nginx)" 60 ksdd2-web curl -fsS -o /dev/null http://127.0.0.1:8080/
wait_until "nginx → 추론 API" 30 ksdd2-web curl -fsS -o /dev/null http://127.0.0.1:8080/api/health

section "완료" "$(elapsed "$START")"
# 모델은 API 가 뜬 뒤 백그라운드에서 불러온다. 로그인은 이미 되므로 여기서는 기다리되 실패로 보지 않는다
t=$SECONDS
printf '  … 모델 불러오기 '
for _ in $(seq 150); do
    if models_ready 2>/dev/null; then printf '\r\033[K  ✓ 모델 불러오기 (%s) — 바로 검사할 수 있습니다\n' "$(elapsed "$t")"; break; fi
    printf '.'; sleep 2
done
models_ready 2>/dev/null || { printf '\n'; warn "모델을 아직 불러오는 중입니다. 로그인은 됩니다. 확인: curl -s http://localhost:8080/api/health"; }

if [ "${#OLD_IMAGES[@]}" -gt 0 ]; then
    removed=0
    for id in "${OLD_IMAGES[@]}"; do podman rmi "$id" >/dev/null 2>&1 && removed=$((removed + 1)); done
    ok "예전 이미지 ${removed}개 정리 (다시 빌드하기 전 것)"
fi

printf '\n'
podman ps --filter pod=ksdd2 --format '  {{.Names}}\t{{.Status}}' | sort
cat <<'MSG'

  검사 화면     http://localhost:8080          데모 관리자 admin@example.com / localdemo-admin
  Grafana       http://localhost:8080/grafana/ (검사 화면에 로그인한 뒤)
  MLflow        http://localhost:5001

  가상머신이면 내 PC에서: ssh -L 8080:127.0.0.1:8080 -L 5001:127.0.0.1:5001 <계정>@<서버>
  로그: podman logs ksdd2-api · 단계별 출력: logs/ · 종료: infra/local/down.sh
MSG
