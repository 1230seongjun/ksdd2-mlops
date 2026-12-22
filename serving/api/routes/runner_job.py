"""Run a fixed synthetic recovery inside a disposable working directory."""
import json
from pathlib import Path
import sys
import time

PLAY = """
- hosts: zd-worker-04
  gather_facts: false
  tasks:
    - name: Check inactive marker
      ansible.builtin.stat:
        path: "{{ playbook_dir }}/active"
      register: before
    - name: Require simulated failure
      ansible.builtin.assert:
        that: not before.stat.exists
    - name: Set simulated active marker
      ansible.builtin.file:
        path: "{{ playbook_dir }}/active"
        state: touch
        mode: '0600'
    - name: Read marker
      ansible.builtin.stat:
        path: "{{ playbook_dir }}/active"
      register: after
    - name: Verify simulated recovery
      ansible.builtin.assert:
        that: after.stat.exists
"""


if __name__ == "__main__":
    import ansible_runner

    start = time.monotonic()
    root = Path.cwd()
    project = root / "project"
    project.mkdir()
    (project / "demo.yml").write_text(PLAY)
    inv = root / "demo.ini"
    inv.write_text(f"zd-worker-04 ansible_connection=local ansible_python_interpreter={sys.executable}\n")
    run = ansible_runner.run(private_data_dir=str(root), inventory=str(inv),
                             playbook="demo.yml", quiet=True, timeout=25)
    tasks = [e["event_data"]["task"] for e in run.events if e["event"] == "runner_on_ok"]
    if run.rc != 0 or run.status != "successful" or len(tasks) != 5 or not (project / "active").is_file():
        print(run.stdout.read()[-1200:], file=sys.stderr)
        sys.exit(1)
    print(json.dumps(dict(status="successful", demo=True, tasks=tasks,
                          seconds=round(time.monotonic() - start, 1))))
