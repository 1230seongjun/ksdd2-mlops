"""Foreground, one request, fixed inventory. Run as rocky on zd-control."""
import fcntl
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time
import ansible_runner

ROOT = Path.home() / "ansible-test-wsy/ha/incoming"
NODE = "zd-worker-04.novalocal"
NAME = "zd-worker04-session"


def kube(*args, body=None):
    raw = subprocess.check_output(["kubectl", "--request-timeout=6s", "-n", "stage", *args, "-o", "json"],
                                  input=json.dumps(body).encode() if body else None)
    return json.loads(raw) if raw else None


def read():
    return kube("get", "cm", NAME, "--ignore-not-found")


def save(cm, **fields):
    cm["data"].update(fields)
    return kube("replace" if cm["metadata"].get("resourceVersion") else "create", "-f", "-", body=cm)


def check_node(d):
    n = kube("get", "node", NODE)
    ready = next(c for c in n["status"]["conditions"] if c["type"] == "Ready")
    if (n["metadata"]["uid"] != d["uid"] or n["metadata"].get("deletionTimestamp")
            or not any(a["type"] == "InternalIP" and a["address"] == "192.168.0.101" for a in n["status"]["addresses"])):
        raise ValueError("node identity changed")
    if d["action"] == "recover" and (ready["status"] not in ("False", "Unknown")
                                     or ready["lastTransitionTime"] != d["transition"]):
        raise ValueError("incident changed")


def run(d):
    recover = d["action"] == "recover"
    with tempfile.TemporaryDirectory() as tmp:
        r = ansible_runner.run(private_data_dir=tmp, project_dir=str(ROOT),
                               inventory=str(ROOT / "inventory.ini"), playbook="ha-service-recovery.yaml",
                               limit="zd-worker-04", cmdline="" if recover else "--check",
                               extravars={"ha_recover_target": "zd-worker-04" if recover else ""},
                               envvars={"ANSIBLE_HOST_KEY_CHECKING": "True"}, timeout=200)
        ok = [e["event_data"] for e in r.events if e["event"] == "runner_on_ok"]
        if r.status != "successful" or r.rc != 0:
            return "failed", "Playbook 실패 · zd-control 로그 확인"
        messages = [str(e.get("res", {}).get("msg", "")) for e in ok]
        if recover and any(NODE + " recovered | kubelet active | heartbeat renewed | Ready" in m for m in messages):
            return "done", "복구 성공 · kubelet active · Heartbeat 갱신 · Ready"
        for state in ("active", "inactive", "failed"):
            if any(NODE + " kubelet=" + state + " action=" in m for m in messages):
                return "inspected", "변경 없음 · kubelet " + state
        return "failed", "결과 확인 불가 · 노드 상태 확인 필요"


def history():
    from collections import deque
    rows = []
    path = Path.home() / "zd-worker04.jsonl"
    if path.exists():
        with path.open() as stream:
            for line in reversed(deque(stream, maxlen=20)):
                try:
                    row = json.loads(line)
                    rows.append({k: str(row.get(k, ""))[:160] for k in
                                 ("at", "actor", "action", "state", "seconds", "message")})
                except (ValueError, AttributeError):
                    continue
    return json.dumps(rows, ensure_ascii=False)


def main():
    if socket.gethostname().split(".")[0] != "zd-control" or os.getuid() == 0:
        raise SystemExit("Run as rocky on zd-control")
    os.umask(0o077)
    lock = (Path.home() / ".zd-worker04.lock").open("a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    session = secrets.token_hex(16)
    end = int(time.time()) + 600
    old = read()
    cm = {"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": NAME, "namespace": "stage"}, "data": {}}
    if old:
        cm["metadata"]["resourceVersion"] = old["metadata"]["resourceVersion"]
    audit = Path.home() / ".zd-worker04-audit.json"
    continuous = os.getenv("ZD_CONTINUOUS") == "1"
    save(cm, state="armed", session=session, until=str(end), message="한 번 실행 가능",
         history=history(), audit=audit.read_text() if audit.exists() else "{}",
         mode="service" if continuous else "manual")
    print("Worker-04 | 상시 대기" if continuous else "Worker-04 | 10분간 1건 대기", flush=True)
    while continuous or time.time() < end:
        time.sleep(2)
        cm = read()
        d = cm["data"]
        if d["session"] != session:
            raise SystemExit("session changed")
        refresh = continuous and end - time.time() < 300
        changed = audit.exists() and d.get("audit") != audit.read_text()
        if d["state"] == "armed" and (changed or refresh):
            try:
                renewed = int(time.time()) + 600 if refresh else end
                save(cm, until=str(renewed), audit=audit.read_text() if audit.exists() else "{}")
                end = renewed
            except subprocess.CalledProcessError:
                pass
            continue
        if d["state"] != "pending":
            continue
        start = int(time.time())
        try:
            if d["action"] not in ("inspect", "recover") or not 0 <= start - int(d["at"]) < 20:
                raise ValueError("invalid request")
            check_node(d)
            if time.time() >= min(end, int(d["at"]) + 20):
                raise ValueError("expired")
            cm = save(cm, state="running", until=str(start + 240), message="Ansible 실행 중")
            state, message = run(d)
        except Exception as exc:
            print(type(exc).__name__, str(exc)[:200])
            state, message = "failed", "실행 중단 · zd-control 로그 확인"
        seconds = str(int(time.time()) - start)
        cm["data"].update(state=state, message=message, seconds=seconds)
        with (Path.home() / "zd-worker04.jsonl").open("a") as log:
            print(json.dumps({k: cm["data"].get(k) for k in ("at", "actor", "action", "state", "seconds", "message")}, ensure_ascii=False), file=log)
        save(cm, history=history())
        print(message, seconds, "초")
        return


if __name__ == "__main__":
    main()
