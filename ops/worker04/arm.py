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
WORKERS = {"zd-worker-0%d.novalocal" % i: ip for i, ip in enumerate(
    ("192.168.0.75", "192.168.0.32", "192.168.0.37", "192.168.0.101"), 1)}
TARGETS = {**WORKERS, "zd-control.novalocal": "192.168.0.85",
           "zd-control-02.novalocal": "192.168.0.7", "zd-control-03.novalocal": "192.168.0.20",
           "zd-gpu-01": "192.168.0.5"}


STOP = "zd-worker-04.novalocal"   # the only node this runner may stop (demo)
# The restore timer runs on the node itself, before eviction (about 340s), even if this runner is gone.
STOP_CMD = ("set -eu; test \"$(hostname -s)\" = zd-worker-04; "
            "systemctl stop zd-kubelet-restore.timer 2>/dev/null || true; "
            "systemctl reset-failed zd-kubelet-restore.service 2>/dev/null || true; "
            "systemd-run --quiet --unit=zd-kubelet-restore --on-active=240 --timer-property=AccuracySec=1s "
            "/usr/bin/systemctl start kubelet; "
            "systemctl stop kubelet; systemctl show kubelet --property=ActiveState --value")


def allowed(target, action):
    return ((action == "inspect" and target in TARGETS) or (action == "recover" and target in WORKERS)
            or (action == "stop" and target == STOP))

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
    target = d["target"]
    if d.get("protocol") != "nodes-v1" or not allowed(target, d["action"]):
        raise ValueError("unsupported request")
    n = kube("get", "node", target)
    if n["metadata"]["name"] != target or (target in WORKERS and any(
            "node-role.kubernetes.io/" + role in n["metadata"]["labels"] for role in ("control-plane", "master"))):
        raise ValueError("unexpected node role")
    ready = next(c for c in n["status"]["conditions"] if c["type"] == "Ready")
    stop = d["action"] == "stop"   # requested by chaos-console, which cannot read nodes
    if ((not stop and n["metadata"]["uid"] != d["uid"]) or n["metadata"].get("deletionTimestamp")
            or not any(a["type"] == "InternalIP" and a["address"] == TARGETS[target] for a in n["status"]["addresses"])):
        raise ValueError("node identity changed")
    if stop:
        for name in WORKERS:
            other = kube("get", "node", name)
            if not any(c["type"] == "Ready" and c["status"] == "True" for c in other["status"]["conditions"]):
                raise ValueError("a worker is not ready")
    if d["action"] == "recover" and (ready["status"] not in ("False", "Unknown")
                                     or ready["lastTransitionTime"] != d["transition"]):
        raise ValueError("incident changed")


def run(d):
    target = d["target"]
    if not allowed(target, d["action"]):
        raise ValueError("invalid target")
    host = target.split(".")[0]
    recover = d["action"] == "recover"
    with tempfile.TemporaryDirectory() as tmp:
        if d["action"] == "stop":
            result = ansible_runner.run(private_data_dir=tmp, project_dir=str(ROOT),
                                        inventory=str(ROOT / "inventory.ini"), host_pattern=host,
                                        module="ansible.builtin.shell", module_args=STOP_CMD, cmdline="--become",
                                        envvars={"ANSIBLE_HOST_KEY_CHECKING": "True"}, timeout=60)
            out = [e["event_data"]["res"].get("stdout", "").strip() for e in result.events
                   if e["event"] == "runner_on_ok" and e["event_data"]["host"] == host]
            if result.status == "successful" and result.rc == 0 and out == ["inactive"]:
                return "stopped", "kubelet 중지 · 4분 뒤 자동 시작"
            return "failed", "kubelet 중지 실패 · zd-control 로그 확인"
        if target not in WORKERS:
            # A fixed read-only command. No recovery playbook for control or GPU.
            result = ansible_runner.run(private_data_dir=tmp, project_dir=str(ROOT),
                                        inventory=str(ROOT / "inventory.ini"), host_pattern=host,
                                        module="ansible.builtin.command",
                                        module_args="systemctl show kubelet --property=ActiveState --value",
                                        envvars={"ANSIBLE_HOST_KEY_CHECKING": "True"}, timeout=45)
            states = [e["event_data"]["res"].get("stdout", "").strip() for e in result.events
                      if e["event"] == "runner_on_ok" and e["event_data"]["host"] == host]
            if (result.status == "successful" and result.rc == 0 and len(states) == 1
                    and states[0] in ("active", "inactive", "failed", "activating", "deactivating")):
                return "inspected", "변경 없음 · kubelet " + states[0]
            return "failed", "kubelet 상태 조회 실패"
        r = ansible_runner.run(private_data_dir=tmp, project_dir=str(ROOT),
                               inventory=str(ROOT / "inventory.ini"), playbook="ha-service-recovery.yaml",
                               limit=host, cmdline="" if recover else "--check",
                               extravars={"ha_recover_target": host if recover else ""},
                               envvars={"ANSIBLE_HOST_KEY_CHECKING": "True"}, timeout=200)
        ok = [e["event_data"] for e in r.events if e["event"] == "runner_on_ok"]
        if r.status != "successful" or r.rc != 0:
            return "failed", "Playbook 실패 · zd-control 로그 확인"
        messages = [str(e.get("res", {}).get("msg", "")) for e in ok]
        if recover and any(target + " recovered | kubelet active | heartbeat renewed | Ready" in m for m in messages):
            return "done", "복구 성공 · kubelet active · Heartbeat 갱신 · Ready"
        for state in ("active", "inactive", "failed"):
            if any(target + " kubelet=" + state + " action=" in m for m in messages):
                return "inspected", "변경 없음 · kubelet " + state
        return "failed", "결과 확인 불가 · 노드 상태 확인 필요"


def page(before=0):
    """Read backwards from a byte boundary so new appends never shift a page."""
    path = Path.home() / "zd-worker04.jsonl"
    if not path.exists() and not before:
        return [], 0
    rows = []
    with path.open("rb") as f:
        end = f.seek(0, 2)
        if before:
            if not 0 < before <= end:
                raise ValueError("stale cursor")
            f.seek(before - 1)
            if f.read(1) != b"\n":
                raise ValueError("invalid boundary")
            end = before
        while end and len(rows) < 20:
            start = max(0, end - 16384)
            f.seek(start)
            chunk = f.read(end - start)
            i = chunk.rfind(b"\n", 0, len(chunk) - int(chunk.endswith(b"\n")))
            if i < 0 and start:
                raise ValueError("oversized row")
            end = start + i + 1
            try:
                item = json.loads(chunk[i+1:])
                item.setdefault("target", "zd-worker-04.novalocal")
                rows.append({k: str(item.get(k, ""))[:160] for k in
                             ("target", "at", "actor", "action", "state", "seconds", "message")})
            except (ValueError, AttributeError):
                continue
    return rows, end


def snapshot():
    try:
        rows, offset = page()
    except (ValueError, OSError):
        return dict(history="[]", before="")
    return dict(history=json.dumps(rows, ensure_ascii=False), before=str(offset))


def archive_loop():
    # Separate resource and thread. Never touch the recovery session here.
    name = "zd-node-history"
    while True:
        try:
            cm = kube("get", "cm", name, "--ignore-not-found")
            if not cm:
                save({"apiVersion": "v1", "kind": "ConfigMap",
                      "metadata": {"name": name, "namespace": "stage"}, "data": {}}, cursor="", page="")
            elif cm["data"].get("cursor") and not cm["data"].get("page"):
                try:
                    offset = int(cm["data"]["cursor"])
                    if offset <= 0:
                        raise ValueError()
                    rows, older = page(offset)
                    payload = dict(rows=rows, before=str(older))
                except (ValueError, OSError):
                    payload = dict(error=True)
                save(cm, page=json.dumps(payload, ensure_ascii=False))
        except Exception as exc:
            print("history:", type(exc).__name__, flush=True)
        time.sleep(2)


AUDITS = {"audit": "cluster", "ha": "ha"}
HA = ("HAProxy", "LB API readyz", "Control Plane", "etcd voters", "etcd endpoints", "etcd alarms clear")
FULL = HA + ("Worker", "GPU", "Inventory matches cluster", "cilium", "cilium-envoy")


def audit_run(action):
    keys = HA if action == "ha" else FULL
    with tempfile.TemporaryDirectory() as tmp:
        result = ansible_runner.run(
            private_data_dir=tmp, project_dir=str(ROOT), inventory=str(ROOT / "inventory.ini"),
            playbook=str(Path(__file__).resolve().with_name("web-audit.yaml")),
            extravars={"ha_only": action == "ha"},
            envvars={"ANSIBLE_HOST_KEY_CHECKING": "True"}, timeout=200)
        passed, failed = set(), set()
        for event in result.events:
            data = event.get("event_data", {})
            if data.get("task") != "Check API, membership, health, alarms and networking":
                continue
            for line in data.get("res", {}).get("stdout_lines", []):
                for key in keys:
                    for status, found in (("PASS", passed), ("FAIL", failed)):
                        if (line + " ").startswith(status + " " + key + " "):
                            found.add(key)
        passed -= failed
        success = result.status == "successful" and result.rc == 0 and passed == set(keys)
        return dict(at=str(int(time.time())), checks=sorted(passed), failed=sorted(failed),
                    ok=success, scope=action)


def reports(audit):
    result = {}
    for key, path in (("audit", audit), ("ha", Path.home() / ".zd-ha-web.json")):
        try:
            raw = path.read_text()
            result[key] = raw if isinstance(json.loads(raw), dict) else "{}"
        except (ValueError, OSError):
            result[key] = "{}"
    return result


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
    save(cm, protocol="nodes-v1", state="armed", session=session, until=str(end), message="한 번 실행 가능",
         **snapshot(), **reports(audit), audits="v4", stop="worker-04",
         mode="service" if continuous else "manual")
    print("Nodes | 상시 대기" if continuous else "Nodes | 10분간 1건 대기", flush=True)
    if continuous:
        import threading
        threading.Thread(target=archive_loop, daemon=True).start()
    while continuous or time.time() < end:
        time.sleep(2)
        cm = read()
        d = cm["data"]
        if d["session"] != session:
            raise SystemExit("session changed")
        refresh = continuous and end - time.time() < 300
        latest = reports(audit)
        changed = any(d.get(k) != v for k, v in latest.items())
        if d["state"] == "armed" and (changed or refresh):
            try:
                renewed = int(time.time()) + 600 if refresh else end
                save(cm, until=str(renewed), **latest)
                end = renewed
            except subprocess.CalledProcessError:
                pass
            continue
        if d["state"] != "pending":
            continue
        start = int(time.time())
        try:
            action = d["action"]
            if not 0 <= start - int(d["at"]) < 20:
                raise ValueError("invalid request")
            if action in AUDITS:
                if (not continuous or d.get("audits") != "v4" or d.get("target") != AUDITS[action]
                        or d.get("protocol") != "nodes-v1"):
                    raise ValueError("invalid audit")
            else:
                check_node(d)
            if time.time() >= min(end, int(d["at"]) + 20):
                raise ValueError("expired")
            cm = save(cm, state="running", until=str(start + 240), message="Ansible 실행 중")
            if action in AUDITS:
                report = audit_run(action)
                path = audit if action == "audit" else Path.home() / ".zd-ha-web.json"
                temp = path.with_suffix(".webtmp")
                temp.write_text(json.dumps(report))
                temp.replace(path)
                cm["data"].update(reports(audit))
                state = "audited" if report["ok"] else "failed"
                total = 11 if action == "audit" else 6
                message = f"{len(report['checks'])}/{total} 통과"
                if not report["ok"]:
                    message += " · 점검 실패 또는 미확인 항목 확인 필요"
            else:
                state, message = run(d)
        except Exception as exc:
            print(type(exc).__name__, str(exc)[:200])
            state, message = "failed", "실행 중단 · zd-control 로그 확인"
        seconds = str(int(time.time()) - start)
        cm["data"].update(state=state, message=message, seconds=seconds)
        with (Path.home() / "zd-worker04.jsonl").open("a") as log:
            print(json.dumps({k: cm["data"].get(k) for k in ("target", "at", "actor", "action", "state", "seconds", "message")}, ensure_ascii=False), file=log)
        save(cm, **snapshot())
        print(message, seconds, "초")
        return


if __name__ == "__main__":
    main()
