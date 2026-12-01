#!/usr/bin/env bash
# 사용: down.sh (데이터 유지) | down.sh --volumes (볼륨까지 삭제)
set -euo pipefail
cd "$(dirname "$0")"

force=()
if [ "${1:-}" = "--volumes" ]; then
    force=(--force)
fi

for file in web.yaml app.yaml db.yaml; do
    podman kube down "${force[@]}" "$file" || true
done
