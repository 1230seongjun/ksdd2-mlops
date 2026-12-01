#!/usr/bin/env bash
# 비밀값을 podman secret 으로 만든다. 컨테이너는 envFrom.secretRef 로 필요한 것만 받는다 (deploy/pod.yaml).
# 값은 저장소에 두지 않는다. 처음 한 번, 그리고 값이 바뀌었을 때 다시 실행한다 (화면에 값을 출력하지 않음).
#
# 사용: deploy/secrets.sh [비밀값 파일] [S3 키 파일]
#       K8S_NAMESPACE=ksdd2 deploy/secrets.sh   같은 Secret 을 kubectl 로 그 namespace 에 넣는다 (0.7 kind)
#   비밀값 파일  기본 /root/ksdd2-secrets.env  (키 목록: deploy/secrets.env.example)
#   S3 키 파일   기본 /root/seaweedfs.env      (AWS_ACCESS_KEY_ID · AWS_SECRET_ACCESS_KEY)
#
# 만드는 secret — 쓰는 컨테이너에만 넘기려고 나눈다 (trainer 가 관리자 비밀번호를 받지 않게)
#   ksdd2-db              INFERENCE_DB_PASSWORD · POSTGRES_PASSWORD (같은 값)  db · mlflow · api · trainer
#   ksdd2-grafana-reader  GRAFANA_READER_PASSWORD                            db · grafana
#   ksdd2-training        GPU_TRAINING_TOKEN                                 api · trainer
#   ksdd2-admin           ADMIN_EMAIL · ADMIN_PASSWORD                       api
#   ksdd2-s3              AWS_ACCESS_KEY_ID · AWS_SECRET_ACCESS_KEY          fetch-assets (init)
set -euo pipefail
APP_ENV="${1:-/root/ksdd2-secrets.env}"
S3_ENV="${2:-/root/seaweedfs.env}"
for f in "$APP_ENV" "$S3_ENV"; do [ -r "$f" ] || { echo "파일을 읽을 수 없습니다: $f" >&2; exit 1; }; done
set -a; . "$APP_ENV"; . "$S3_ENV"; set +a
for v in DB_PASSWORD GRAFANA_READER_PASSWORD GPU_TRAINING_TOKEN ADMIN_EMAIL ADMIN_PASSWORD AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY; do
    [ -n "${!v:-}" ] || { echo "값이 비어 있습니다: $v" >&2; exit 1; }
done

b64() { printf %s "$1" | base64 -w0; }
secret() {   # secret 이름, 그다음 "키=값" 여러 개
    printf -- '---\napiVersion: v1\nkind: Secret\nmetadata:\n  name: %s\ndata:\n' "$1"; shift
    for kv in "$@"; do printf '  %s: %s\n' "${kv%%=*}" "$(b64 "${kv#*=}")"; done
}

tmp="$(mktemp)"; chmod 600 "$tmp"; trap 'rm -f "$tmp"' EXIT
{
    secret ksdd2-db             "INFERENCE_DB_PASSWORD=$DB_PASSWORD" "POSTGRES_PASSWORD=$DB_PASSWORD"
    secret ksdd2-grafana-reader "GRAFANA_READER_PASSWORD=$GRAFANA_READER_PASSWORD"
    secret ksdd2-training       "GPU_TRAINING_TOKEN=$GPU_TRAINING_TOKEN"
    secret ksdd2-admin          "ADMIN_EMAIL=$ADMIN_EMAIL" "ADMIN_PASSWORD=$ADMIN_PASSWORD"
    secret ksdd2-s3             "AWS_ACCESS_KEY_ID=$AWS_ACCESS_KEY_ID" "AWS_SECRET_ACCESS_KEY=$AWS_SECRET_ACCESS_KEY"
} > "$tmp"

if [ -n "${K8S_NAMESPACE:-}" ]; then
    kubectl apply -n "$K8S_NAMESPACE" -f "$tmp"
    exit 0
fi

for s in ksdd2-db ksdd2-grafana-reader ksdd2-training ksdd2-admin ksdd2-s3; do podman secret rm "$s" >/dev/null 2>&1 || true; done
# --network: 지정하지 않으면 podman 이 기본 네트워크를 새로 만들려다 실패한다
#            (이 서버는 호스트 대역 10.0.0.0/8 이 podman 기본 대역과 겹침). up.sh 와 같은 네트워크를 쓴다
podman network exists ksdd2-storage || podman network create --subnet 192.168.230.0/24 ksdd2-storage >/dev/null
podman kube play --network ksdd2-storage "$tmp" >/dev/null
podman secret ls --filter name=ksdd2- --format '  ✓ {{.Name}}'
