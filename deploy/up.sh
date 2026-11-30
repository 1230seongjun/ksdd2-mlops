#!/usr/bin/env bash
# 불량제로 로컬 실행: 점검 → db → app → web 순서로 Pod 3개를 띄우고, 계층마다 준비될 때까지 확인한다.
#   deploy/up.sh           점검 후 실행
#   deploy/up.sh --check   점검만
#
# 먼저 이미지 3개를 빌드한다 (build.md 참고):
#   podman build -f Containerfile.db  -t localhost/ksdd2/db:v1  .
#   podman build -f Containerfile.app -t localhost/ksdd2/app:v1 .
#   podman build -f Containerfile.web -t localhost/ksdd2/web:v1 .
#
# 실행 전 점검과 계층별 진행 표시(점 · 걸린 시간 · 실패하면 그 컨테이너의 마지막 로그)는
# 팀원 local-3tier 브랜치의 scripts/local.sh 방식을 가져와 이 구성(kube play, Pod 3개)에 맞춘 것이다.
# 실제로 하는 일은 아래 podman 명령들이고, 단계별 자세한 출력은 logs/ 에 남는다.
set -euo pipefail
cd "$(dirname "$0")"

LOG_DIR="$(cd .. && pwd)/logs"
MIN_PODMAN="4.9"
MIN_FREE_GB=3          # 볼륨(DB · 모델 · 검사 이미지)과 API 가 불러오는 모델 복사본 자리
PORTS=(8080 5000 8502) # 검사 화면 · MLflow · 실험 대시보드 (모두 127.0.0.1 에만 열림)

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
    section "0/3" "점검"

    command -v podman >/dev/null 2>&1 || die "podman 이 없습니다. 설치 방법: build.md 1절"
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

    local tier missing=0
    for tier in db app web; do
        if ! podman image exists "localhost/ksdd2/$tier:v1"; then
            warn "이미지 없음: localhost/ksdd2/$tier:v1 → podman build -f Containerfile.$tier -t localhost/ksdd2/$tier:v1 ."
            missing=1
        fi
    done
    [ "$missing" -eq 0 ] || die "이미지를 먼저 빌드하세요 (저장소 최상위에서, build.md 3절)"
    ok "이미지 3개: localhost/ksdd2/{db,app,web}:v1"

    local store free
    store="$(podman info --format '{{.Store.GraphRoot}}' 2>/dev/null || echo /)"
    free=$(( $(df -Pk "$store" | awk 'NR==2 {print $4}') / 1024 / 1024 ))
    [ "$free" -ge "$MIN_FREE_GB" ] || die "디스크 여유 ${free}GB (필요 ${MIN_FREE_GB}GB, 저장 위치 $store). 정리: podman image prune"
    ok "디스크 여유 ${free}GB (저장 위치 $store)"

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
        ok "CPU: AVX2 없음 → PyTorch 수학 라이브러리를 호환 모드로 실행 (deploy/app/cpu-env.sh, 자동)"
    fi

    # 포트: 이미 이 구성이 떠 있으면 다시 띄우는 것이므로 건너뛴다
    if podman pod exists ksdd2-web 2>/dev/null || podman pod exists ksdd2-app 2>/dev/null; then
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
db_ready()     { podman exec ksdd2-db-postgres sh -c 'pg_isready -q -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'; }
inference_db_exists() { podman exec ksdd2-db-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "SELECT datname FROM pg_database"' | grep -qx inference; }
upgrade_inference_db() { podman exec ksdd2-db-postgres sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d inference -f /schema/005_detector_threshold.sql'; }
in_api()       { podman exec ksdd2-app-api python -c "import urllib.request,sys; sys.stdout.write(urllib.request.urlopen('$1', timeout=5).read().decode())"; }
in_trainer()   { podman exec ksdd2-app-trainer python -c "import urllib.request; urllib.request.urlopen('$1', timeout=5)"; }
models_ready() { in_api http://127.0.0.1:8000/health | grep -q '"model_loaded":true,"classifier_loaded":true'; }

# ---------- 실행 ----------
mkdir -p "$LOG_DIR"
START=$SECONDS
preflight
[ "${1:-}" = "--check" ] && { printf '\n점검만 했습니다. 실행: deploy/up.sh\n'; exit 0; }

section "1/3" "DB 계층 (ksdd2-db)"
# 계층 사이 네트워크 두 개: web ↔ app, app ↔ db (web 은 DB 에 닿지 않는다)
# 대역을 직접 정하는 이유: Grafana 가 web 계층 nginx 의 고정 주소(192.168.220.10)에서 온 로그인 헤더만 믿기 때문
podman network exists ksdd2-app-db  || run_step "네트워크 ksdd2-app-db (192.168.210.0/24)"  net-app-db.log  podman network create --subnet 192.168.210.0/24 ksdd2-app-db
podman network exists ksdd2-web-app || run_step "네트워크 ksdd2-web-app (192.168.220.0/24)" net-web-app.log podman network create --subnet 192.168.220.0/24 ksdd2-web-app
run_step "Pod 실행" db.log podman kube play --replace --configmap demo-config.yaml --network ksdd2-app-db db.yaml
wait_until "PostgreSQL 준비 (처음에는 DB 초기화 포함)" 90 ksdd2-db-postgres db_ready
# 검사 이력 DB 를 지금 코드에 맞춘다 (팀원 upgrade.sh 방식). 초기화 SQL 은 빈 DB 에서 한 번만 돌기 때문에,
# 이미 쓰던 DB 에는 나중에 추가된 SQL 이 적용되지 않는다. 여러 번 실행해도 안전한 것만 매번 적용한다.
if ! inference_db_exists; then
    run_step "inference DB 만들기 (빠져 있었음)" db-inference.log podman exec ksdd2-db-postgres bash /docker-entrypoint-initdb.d/10-inference.sh
fi
run_step "검사 이력 DB 스키마 맞추기 (005 임계값 컬럼)" db-upgrade.log upgrade_inference_db

section "2/3" "app 계층 (ksdd2-app)"
run_step "Pod 실행" app.log podman kube play --replace --configmap demo-config.yaml --network ksdd2-app-db --network ksdd2-web-app app.yaml
wait_until "MLflow" 90 ksdd2-app-mlflow curl -fsS http://127.0.0.1:5000/health
wait_until "추론 API (처음에는 운영 모델 등록 포함)" 150 ksdd2-app-api in_api http://127.0.0.1:8000/health
wait_until "학습 서버" 60 ksdd2-app-trainer in_trainer http://127.0.0.1:8100/health

section "3/3" "web 계층 (ksdd2-web)"
run_step "Pod 실행" web.log podman kube play --replace --network ksdd2-web-app:ip=192.168.220.10 web.yaml
wait_until "검사 화면 (nginx)" 60 ksdd2-web-nginx curl -fsS -o /dev/null http://127.0.0.1:8080/
wait_until "nginx → 추론 API" 30 ksdd2-web-nginx curl -fsS -o /dev/null http://127.0.0.1:8080/api/health

section "완료" "$(elapsed "$START")"
# 모델은 API 가 뜬 뒤 백그라운드에서 불러온다. 로그인은 이미 되므로 여기서는 기다리되 실패로 보지 않는다
t=$SECONDS
printf '  … 모델 불러오기 '
for _ in $(seq 150); do
    if models_ready 2>/dev/null; then printf '\r\033[K  ✓ 모델 불러오기 (%s) — 바로 검사할 수 있습니다\n' "$(elapsed "$t")"; break; fi
    printf '.'; sleep 2
done
models_ready 2>/dev/null || { printf '\n'; warn "모델을 아직 불러오는 중입니다. 로그인은 됩니다. 확인: curl -s http://localhost:8080/api/health"; }

printf '\n'
podman ps --filter name=ksdd2- --format '  {{.Names}}\t{{.Status}}' | sort
cat <<'MSG'

  검사 화면     http://localhost:8080          데모 관리자 admin@example.com / localdemo-admin
  Grafana       http://localhost:8080/grafana/ (검사 화면에 로그인한 뒤)
  MLflow        http://localhost:5000
  실험 대시보드  http://localhost:8502

  가상머신이면 내 PC에서: ssh -L 8080:127.0.0.1:8080 -L 5000:127.0.0.1:5000 -L 8502:127.0.0.1:8502 <계정>@<서버>
  로그: podman logs ksdd2-app-api · 단계별 출력: logs/ · 종료: deploy/down.sh
MSG
