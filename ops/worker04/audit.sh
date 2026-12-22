#!/usr/bin/env bash
set -euo pipefail
test "$(hostname -s)" = zd-control
umask 077
cd "$HOME/ansible-test-wsy/ha/incoming"
out=$(mktemp)
trap 'rm -f "$out"' EXIT
ansible-playbook -i inventory.ini ha-health-check.yaml | tee "$out"
python3 - "$out" <<'PY'
import json,sys,time,re,pathlib
s=open(sys.argv[1]).read()
keys=['HAProxy','LB API readyz','Control Plane','Worker','GPU','Inventory matches cluster','cilium','cilium-envoy','etcd voters','etcd endpoints','etcd alarms clear']
checks=[k for k in keys if re.search(r'PASS '+re.escape(k)+r'(?=[ "\n])',s)]
if len(checks)!=len(keys):sys.exit("일부 결과를 읽지 못해 이전 스냅샷 유지")
p=pathlib.Path.home()/'.zd-worker04-audit.json'
tmp=p.with_suffix('.tmp')
tmp.write_text(json.dumps(dict(at=str(int(time.time())),checks=checks)))
tmp.replace(p)
PY
