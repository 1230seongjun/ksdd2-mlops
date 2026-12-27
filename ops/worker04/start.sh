#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
test "$(hostname -s)" = zd-control
test "$(id -un)" = rocky
test "$(kubectl -n stage get deploy api -o jsonpath='{.spec.template.spec.serviceAccountName}')" = api-monitor || { echo 'Stage API service account mismatch'; exit 1; }
V="$HOME/.zd-worker04-venv"
if ! "$V/bin/python" -c 'import ansible_runner' 2>/dev/null; then
    python3 -m venv "$V"
    "$V/bin/python" -m pip install 'ansible-runner==2.4.1'
fi
kubectl apply -f access.yaml
export PATH="$V/bin:$PATH"
exec "$V/bin/python" -u arm.py
