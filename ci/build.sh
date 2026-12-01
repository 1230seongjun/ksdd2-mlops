#!/usr/bin/env bash
# CI 파이프라인: 스모크 테스트 → 이미지 3개 빌드 → zot 에 push. 결과는 Gitea 커밋 옆에 성공 · 실패로 표시한다.
# 저장소 루트에서 실행한다: bash ci/build.sh <커밋 SHA>
# 사람이 손으로 실행해도, 시작 계기(지금은 infra/onprem/ci/poll.sh, 나중에 Jenkins 등)가 불러도 똑같이 돈다.
# 필요한 것: podman(zot 에 로그인된 상태), python3.11, git. 커밋 상태 표시는 GITEA_URL · GITEA_REPO · GITEA_TOKEN 이 있을 때만.
set -euo pipefail

SHA=${1:?사용법: bash ci/build.sh <커밋 SHA>}
TAG=${SHA:0:7}                                  # 이미지 태그 = 커밋 앞 7자
REGISTRY=${REGISTRY:-10.250.253.246:5000}       # zot (저장소 VM)
TIERS=${TIERS:-"db app web"}                    # Containerfile.<계층>
VENV=${VENV:-$HOME/ci/venv}                     # pytest 를 설치해 둘 곳 (저장소 밖)

status() {   # Gitea 커밋 상태 API. 실패해도 빌드는 계속한다
  [ -n "${GITEA_TOKEN:-}" ] || return 0
  printf 'header = "Authorization: token %s"\n' "$GITEA_TOKEN" | curl -sf -o /dev/null -K - -X POST \
    -H 'Content-Type: application/json' \
    -d "{\"state\":\"$1\",\"context\":\"ci/build\",\"description\":\"$2\"}" \
    "$GITEA_URL/api/v1/repos/$GITEA_REPO/statuses/$SHA" || echo "커밋 상태 표시 실패 (무시)"
}
step=시작
trap 'status failure "실패: $step"' ERR
status pending "빌드 중"

step=테스트
[ -x "$VENV/bin/pytest" ] || { python3.11 -m venv "$VENV" && "$VENV/bin/pip" install -q pytest; }
"$VENV/bin/pytest" -q serving/tests

step=빌드
for t in $TIERS; do podman build -f "Containerfile.$t" -t "$REGISTRY/ksdd2/$t:$TAG" .; done

step=push
for t in $TIERS; do podman push "$REGISTRY/ksdd2/$t:$TAG"; done

status success "ksdd2/{${TIERS// /,}}:$TAG"
echo "완료: $TAG"
