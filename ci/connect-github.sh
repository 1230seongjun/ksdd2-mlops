#!/usr/bin/env bash
# CI · Argo CD 를 깃허브에 연결한다. kubectl 로 클러스터를 관리하는 곳(zd-control)에서 한 번 실행한다
#   ci/connect-github.sh keys     배포 키와 웹훅 비밀값을 만들고, 깃허브에 등록할 내용을 보여 준다
#   ci/connect-github.sh switch   (깃허브에 등록한 뒤) 루트 앱이 깃허브를 보게 한다. 이때부터 STAGE · PROD 가 깃허브 main 을 따른다
#   ci/connect-github.sh status   연결 상태
# 비밀값은 클러스터 Secret 에만 둔다. 이미 있으면 다시 만들지 않는다
set -euo pipefail
REPO=team-zerodefect/zerodefect
HOOK=https://stage.zerodefect.bond/hooks/ksdd2
ci() { kubectl -n ksdd2-ci "$@"; }

keys() {
    local tmp; tmp="$(mktemp -d)"; trap "rm -rf '$tmp'" EXIT
    if ! ci get secret git-write -o jsonpath='{.metadata.labels.host}' 2>/dev/null | grep -qx github; then
        ssh-keygen -q -t ed25519 -N '' -C tekton-zerodefect -f "$tmp/key"
        # 깃허브 서버 키는 https 로 받는다 (ssh-keyscan 은 상대를 확인하지 못한다)
        curl -fsS https://api.github.com/meta | python3 -c 'import json,sys;[print("github.com",k) for k in json.load(sys.stdin)["ssh_keys"]]' > "$tmp/known_hosts"
        ci create secret generic git-write --from-file=ssh-privatekey="$tmp/key" --from-file=ssh-publickey="$tmp/key.pub" \
            --from-file=known_hosts="$tmp/known_hosts" --dry-run=client -o yaml | kubectl label --local -f - host=github -o yaml | ci apply -f - >/dev/null
    fi
    if ! ci get secret github-webhook >/dev/null 2>&1; then
        openssl rand -hex 32 | tr -d '\n' > "$tmp/token"
        ci create secret generic github-webhook --from-file=token="$tmp/token" >/dev/null
    fi
    cat <<MSG
깃허브 저장소 관리자가 두 가지를 등록합니다.

1) https://github.com/$REPO/settings/keys/new
   Title: tekton    Allow write access: 체크    Key:
   $(ci get secret git-write -o jsonpath='{.data.ssh-publickey}' | base64 -d)

2) https://github.com/$REPO/settings/hooks/new
   Payload URL: $HOOK
   Content type: application/json
   Events: Pushes, Pull requests
   Secret: 아래 명령으로 확인 (채팅 · 문서에 남기지 않기)
     kubectl -n ksdd2-ci get secret github-webhook -o jsonpath='{.data.token}' | base64 -d

선택) PR 화면에 시험 결과를 표시하려면 Commit statuses 쓰기 권한만 있는 토큰을 넣습니다.
     read -rs T && printf %s "\$T" | kubectl -n ksdd2-ci create secret generic github-status --from-file=token=/dev/stdin

등록한 뒤: $0 switch
MSG
}

switch() {
    ci get secret git-write -o jsonpath='{.metadata.labels.host}' | grep -qx github || { echo "먼저 $0 keys 를 실행하세요" >&2; exit 1; }
    curl -fsS "https://raw.githubusercontent.com/$REPO/main/deploy/argocd/ksdd2-stage.yaml" | grep -q "github.com/$REPO" \
        || { echo "깃허브 main 의 deploy/argocd 가 아직 Gitea 를 봅니다. 주소를 바꾼 PR 을 먼저 main 에 합치세요" >&2; exit 1; }
    kubectl -n argocd patch application ksdd2-root --type merge -p "{\"spec\":{\"source\":{\"repoURL\":\"https://github.com/$REPO.git\"}}}"
    echo "바꿨습니다. 몇 분 뒤 $0 status 로 확인하세요"
    echo "첫 빌드: status 가 모두 Synced 이면 깃허브 웹훅 화면의 Recent Deliveries 에서 마지막 push 를 Redeliver 하세요"
}

status() {
    kubectl -n argocd get application -o custom-columns='앱:.metadata.name,저장소:.spec.source.repoURL,동기화:.status.sync.status,상태:.status.health.status'
    ci get eventlistener,ingress
    ci get pipelinerun --sort-by=.metadata.creationTimestamp | tail -5
}

case "${1:-}" in keys | switch | status) "$1" ;; *) sed -n '2,6p' "$0"; exit 1 ;; esac
