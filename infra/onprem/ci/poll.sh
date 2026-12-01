#!/usr/bin/env bash
# CI 시작 계기: systemd timer(ci-poll.timer)가 2분마다 실행한다.
# Gitea main 에 새 커밋이 있으면 그 커밋을 받아 저장소 안의 ci/build.sh 를 부른다. 로그는 ~/ci/logs/<커밋>.log
# 이 파일은 "언제 돌릴지"만 맡는다. Jenkins 등으로 바꿀 때는 이 파일과 timer 대신 그 도구가 ci/build.sh 를 부르면 된다.
set -euo pipefail

set -a; source "$HOME/.config/ci.env"; set +a           # GITEA_URL, GITEA_REPO, GITEA_USER, GITEA_TOKEN (권한 600)
export REGISTRY_AUTH_FILE=$HOME/.config/containers/auth.json   # zot 로그인 정보 (재부팅해도 남는 곳)
# git 인증 헤더는 환경변수로 넘긴다 (명령 인자로 넘기면 ps 에 토큰이 보임)
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader
export GIT_CONFIG_VALUE_0="Authorization: Basic $(printf '%s:%s' "$GITEA_USER" "$GITEA_TOKEN" | base64 -w0)"

WORK=$HOME/ci/work; LOGS=$HOME/ci/logs; LAST=$HOME/ci/last-sha
mkdir -p "$LOGS"
exec 9>"$HOME/ci/lock"; flock -n 9 || exit 0             # 이전 빌드가 아직 돌면 이번은 건너뜀

URL=$GITEA_URL/$GITEA_REPO.git
SHA=$(git ls-remote "$URL" refs/heads/main | cut -f1)
[ -n "$SHA" ] && [ "$SHA" != "$(cat "$LAST" 2>/dev/null)" ] || exit 0

[ -d "$WORK/.git" ] || git clone -q "$URL" "$WORK"
git -C "$WORK" fetch -q origin main
git -C "$WORK" checkout -qf "$SHA"
echo "$SHA" > "$LAST"                                    # 실패한 커밋을 2분마다 다시 빌드하지 않게 먼저 적음
echo "빌드 $SHA → $LOGS/$SHA.log"
cd "$WORK" && bash ci/build.sh "$SHA" > "$LOGS/$SHA.log" 2>&1 || echo "실패: $LOGS/$SHA.log"
