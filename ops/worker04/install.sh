#!/usr/bin/env bash
set -euo pipefail
test "$(hostname -s)" = zd-control
test "$(id -un)" = rocky
cd "$HOME/zd-worker04-runner"
test -f arm.py
test -f access.yaml
test -f "$HOME/ansible-test-wsy/ha/incoming/ha-service-recovery.yaml"
test "$(kubectl -n stage get deploy api -o jsonpath='{.spec.template.spec.serviceAccountName}')" = api-monitor
"$HOME/.zd-worker04-venv/bin/python" -c 'import ansible_runner,ast; ast.parse(open("arm.py").read())'
exec 9>"$HOME/.zd-worker04.lock"
flock -n 9 || { echo '실행 중인 작업이 끝난 후 설치하세요.'; exit 1; }
kubectl apply -f access.yaml
sudo tee /etc/systemd/system/zd-worker04.service >/dev/null <<'UNIT'
[Unit]
Description=ZeroDefect Stage Worker-04 Ansible session
After=network-online.target
Wants=network-online.target
[Service]
User=rocky
WorkingDirectory=/home/rocky/zd-worker04-runner
Environment=HOME=/home/rocky
Environment=PATH=/home/rocky/.zd-worker04-venv/bin:/usr/local/bin:/usr/bin:/bin
Environment=ZD_CONTINUOUS=1
ExecStart=/home/rocky/.zd-worker04-venv/bin/python -u arm.py
UMask=0077
Restart=always
RestartSec=15
TimeoutStopSec=250
[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
flock -u 9
sudo systemctl enable --now zd-worker04.service
sleep 3
sudo systemctl is-active zd-worker04.service
sudo journalctl -u zd-worker04.service -n 5 --no-pager
