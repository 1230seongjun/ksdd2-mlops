#!/usr/bin/env bash
# 불량제로 경량 로컬 실행: 컨테이너 4개(web · api · db · line)만 띄운다.
#   infra/local/lite.sh               실행 (이미지가 없으면 빌드)
#   infra/local/lite.sh --build       다시 빌드하고 실행 (코드를 바꿨을 때)
#   infra/local/lite.sh status        상태 · 메모리
#   infra/local/lite.sh down          종료 (데이터 유지)
#   infra/local/lite.sh down --volumes  종료 + 경량 실행의 데이터 삭제
#
# 환경변수: LITE_PORT=8090  LITE_LINES=2(0 이면 라인 없음)  LITE_INTERVAL=10(초)  LITE_DEFECT_RATIO=0.1  LITE_THREADS=4
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$(cd ../.. && pwd)"
[ -f site.env ] && . ./site.env   # 사내 저장소 주소 (없으면 공개 주소)
. ./assets.sh

PORT="${LITE_PORT:-8090}"
URL="http://127.0.0.1:$PORT"
LOG_DIR="$ROOT/logs"
VOLUMES=(zd-lite-pgdata zd-lite-data)   # ksdd2-assets 는 기존 구성과 같이 쓰므로 지우지 않는다

die() { printf '✗ %s\n' "$*" >&2; exit 1; }
ok()  { printf '✓ %s\n' "$*"; }

run_step() {   # run_step <설명> <로그 파일> <명령...>
    local label="$1" log="$LOG_DIR/$2" started=$SECONDS; shift 2
    printf '… %s\n' "$label"
    "$@" >"$log" 2>&1 || { tail -n 20 "$log" >&2; die "$label 실패 (전체 로그: $log)"; }
    ok "$label ($((SECONDS - started))초)"
}

wait_until() {   # wait_until <설명> <초> <컨테이너> <확인 명령...>
    local label="$1" limit="$2" container="$3" started=$SECONDS; shift 3
    until "$@" >/dev/null 2>&1; do
        if [ $((SECONDS - started)) -ge "$limit" ] || [ "$(podman inspect -f '{{.RestartCount}}' "$container" 2>/dev/null || echo 1)" -gt 0 ]; then
            podman logs --tail 30 "$container" >&2 || true
            die "$label 실패 → 확인: podman logs $container"
        fi
        sleep 1
    done
    ok "$label ($((SECONDS - started))초)"
}

build() {
    local pip=() host
    if [ -n "${ZD_PIP_INDEX_URL:-}" ]; then
        host="$(python3 -c 'import sys,urllib.parse;print(urllib.parse.urlparse(sys.argv[1]).hostname)' "$ZD_PIP_INDEX_URL")"
        pip=(--build-arg "PIP_INDEX_URL=$ZD_PIP_INDEX_URL" --build-arg "PIP_TRUSTED_HOST=$host" --build-arg "PIP_EXTRA_INDEX_URL=")
    fi
    run_step "db 이미지" lite-build-db.log podman build --network host -f "$ROOT/containers/db/Containerfile" -t localhost/ksdd2/db-lite:v1 "$ROOT"
    run_step "web 이미지" lite-build-web.log podman build --network host -f "$ROOT/containers/web/Containerfile" -t localhost/ksdd2/web-lite:v1 "$ROOT"
    run_step "app 이미지 (처음에는 PyTorch 를 받느라 오래 걸림)" lite-build-app.log \
        podman build --network host "${pip[@]}" -f "$ROOT/containers/app-lite/Containerfile" -t localhost/ksdd2/app-lite:v1 "$ROOT"
}

options() {
    cat <<YAML
apiVersion: v1
kind: ConfigMap
metadata: {name: zd-lite-options}
data:
  lines: "${LITE_LINES:-2}"
  interval: "${LITE_INTERVAL:-10}"
  defect-ratio: "${LITE_DEFECT_RATIO:-0.1}"
  threads: "${LITE_THREADS:-4}"
YAML
}

db_ready() { podman exec zd-lite-db sh -c 'psql -h 127.0.0.1 -U "$POSTGRES_USER" -d inference -c "SELECT 1 FROM users LIMIT 1"'; }
# 이미 쓰던 DB 에도 새로 추가된 SQL 을 적용한다 (여러 번 실행해도 안전, up.sh 와 같음)
upgrade_db() { podman exec zd-lite-db sh -c 'for f in /schema/[0-9][0-9][0-9]_*.sql; do case "${f##*/}" in 001_*|002_*) continue ;; esac; psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d inference -f "$f" || exit 1; done'; }
models_ready() { curl -fsS "$URL/api/health" | grep -q '"model_loaded":true,"classifier_loaded":true'; }

up() {
    local image missing=0 temp
    command -v podman >/dev/null 2>&1 || die "podman 이 없습니다 (설치: docs/build.md 1절)"
    [[ "$PORT" =~ ^[0-9]+$ ]] || die "LITE_PORT 는 숫자여야 합니다: $PORT"
    [[ "${LITE_LINES:-2}" =~ ^[0-9]+$ ]] || die "LITE_LINES 는 0 이상의 정수여야 합니다"
    mkdir -p "$LOG_DIR"
    for image in db web app; do podman image exists "localhost/ksdd2/$image-lite:v1" || missing=1; done
    if [ "${1:-}" = --build ] || [ "$missing" -eq 1 ]; then build; fi
    fetch_assets localhost/ksdd2/app-lite:v1 infer

    podman pod exists zd-lite && podman pod rm -f -t 10 zd-lite >/dev/null
    if command -v ss >/dev/null 2>&1 && ss -Hltn "sport = :$PORT" | grep -q .; then
        die "포트 $PORT 를 다른 프로그램이 쓰고 있습니다 → LITE_PORT=$((PORT + 1)) infra/local/lite.sh"
    fi
    temp="$(mktemp -d)"
    trap "rm -rf '$temp'" EXIT
    options > "$temp/options.yaml"
    sed "s/hostPort: 8090/hostPort: $PORT/" lite.yaml > "$temp/lite.yaml"
    run_step "Pod 실행" lite-pod.log podman kube play --configmap demo-config.yaml --configmap "$temp/options.yaml" "$temp/lite.yaml"
    wait_until "DB 준비" 90 zd-lite-db db_ready
    run_step "DB 스키마 맞추기" lite-db.log upgrade_db
    wait_until "모델 준비 (처음에는 모델 등록 포함)" 240 zd-lite-api models_ready
    printf '\n  검사 화면  http://localhost:%s   admin@example.com / localdemo-admin\n  종료       infra/local/lite.sh down\n' "$PORT"
}

case "${1:-up}" in
    up|--build) up "${1:-}" ;;
    status)
        podman pod exists zd-lite || die "실행 중이 아닙니다"
        podman stats --no-stream --format '{{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}' $(podman ps --filter pod=zd-lite -q) ;;
    down)
        podman pod exists zd-lite && podman pod rm -f -t 10 zd-lite >/dev/null
        if [ "${2:-}" = --volumes ]; then
            for volume in "${VOLUMES[@]}"; do ! podman volume exists "$volume" || podman volume rm "$volume" >/dev/null; done
            ok "종료, 데이터 삭제"
        else
            ok "종료 (데이터 유지)"
        fi ;;
    -h|--help) sed -n '2,9p' lite.sh | sed 's/^# \{0,1\}//' ;;
    *) die "알 수 없는 명령: $1 (infra/local/lite.sh --help)" ;;
esac
