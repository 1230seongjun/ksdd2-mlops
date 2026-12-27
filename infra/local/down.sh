#!/usr/bin/env bash
# 불량제로 종료
#   infra/local/down.sh            데이터(볼륨)는 남긴다
#   infra/local/down.sh --volumes  볼륨까지 지운다
set -euo pipefail
cd "$(dirname "$0")"

force=()
[ "${1:-}" = "--volumes" ] && force=(--force)
podman kube down "${force[@]}" ksdd2.yaml
