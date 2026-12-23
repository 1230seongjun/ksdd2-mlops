"""에러 진단 규칙 (serving/api/llm_diagnose.py): 원인과 영향 묶기, runbook 고르기, 복사할 글의 가림."""
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "api"))

import k8s_inventory  # noqa: E402
import llm_diagnose as d  # noqa: E402
import llm_focus  # noqa: E402
import llm_runbook  # noqa: E402

book = lambda signals: llm_runbook.pick(llm_runbook.DEFAULTS, signals)  # noqa: E731
NOW = datetime(2026, 12, 22, 5, 0, tzinfo=timezone.utc)
at = lambda minutes: (NOW - timedelta(minutes=minutes)).isoformat().replace("+00:00", "Z")  # noqa: E731
hide = lambda text: k8s_inventory.NOTE_HIDDEN.sub("[가림]", text)  # noqa: E731


def pod(name, owner, node="node-a", health="running", reason=None, ended=None, restarts=0, age=9000, code=1, **extra):
    c = {"name": "app", "ready": health == "running", "restarts": restarts, "reason": reason, "image": "registry.internal:5000/ksdd2/app:abc",
         "last_terminated_reason": ended and ended[0], "last_terminated_at": ended and at(ended[1]), "last_exit_code": code if ended else None}
    return {"name": name, "app": owner, "labels": {"app": owner}, "node": node, "health": health, "reason": reason, "restarts": restarts, "age_seconds": age,
            "owner": {"kind": "ReplicaSet", "name": f"{owner}-7d9f"}, "containers": [c], "pvcs": [], "unschedulable_reason": None, **extra}


def load(name, ready, desired=2, depends=()):
    return {"name": name, "ready": ready, "desired": desired, "depends": list(depends), "labels": {"app": name}, "description": None}


def cluster(pods=(), workloads=(), down=(), events=(), pvcs=()):
    nodes = [{"name": n, "ready": n not in down, "ready_status": "Unknown" if n in down else "True", "ready_since": at(6), "ready_message": "Kubelet stopped posting node status." if n in down else None,
              "pressure": [], "internal_ip": f"10.0.0.{i}"} for i, n in enumerate(("node-a", "node-b"), 1)]
    return {"status": "ok", "errors": {}, "nodes": nodes, "pods": list(pods), "workloads": list(workloads), "events": list(events), "pvcs": list(pvcs)}


def stage(id_, status="delayed", app=None, alerts=()):
    return {"id": id_, "label": id_, "status": status, "reasons": [f"{id_} 지연"], "alerts": list(alerts), "app": app}


def run(inventory, stages=(), alerts=(), storage=.5, target=None):
    found = d.find(inventory, {"alerts": list(alerts)}, {"stages": list(stages)}, storage, .8, NOW.timestamp())
    return d.group(found, inventory, target)


def firing(name, **labels):
    return {"name": name, "state": "firing", "severity": "critical", "summary": name, "labels": labels, "active_at": at(17)}


OOM = pod("inspection-consumer-7d9f-aaaaa", "inspection-consumer", health="crashloop", reason="CrashLoopBackOff", ended=("OOMKilled", 3), restarts=6)


def test_healthy_cluster_has_no_problem():
    assert run(cluster([pod("api-7d9f-aaaaa", "api")], [load("api", 2)])) is None
    assert run(cluster([pod("api-7d9f-aaaaa", "api", health="not_ready", age=30)], [load("api", 1)])) is None   # 방금 뜬 파드
    assert run(cluster([pod("api-7d9f-aaaaa", "api", ended=("Error", 5), restarts=1)], [load("api", 2)])) is None   # 한 번 재시작하고 정상
    assert run(cluster(workloads=[load("line", 0, desired=0)])) is None   # 꺼 둔 것


def test_crash_explains_the_backlog():
    root, hit, others = run(cluster([OOM], [load("inspection-consumer", 1)]), [stage("queue", app="rabbitmq", alerts=["QueueBacklog"]), stage("result", app="zd-pg")],
                            [firing("QueueBacklog"), firing("PodCrashLooping", pod=OOM["name"])])
    assert (root["name"], [f["name"] for f in hit], others) == ("inspection-consumer", ["queue", "result"], [])
    assert "PodCrashLooping" in root["signals"] and root["since"] == (NOW - timedelta(minutes=17)).timestamp()
    picture = d.picture(root, hit, others, [], NOW.timestamp())
    assert (picture["title"], picture["unknown"], picture["runbook"]["basic"]) == ("메모리 부족 오류", False, False)
    assert "17분째" in picture["sub"] and "이상 3건" in picture["sub"]


def test_unknown_crash_is_a_new_error_with_basic_steps():
    bad = pod("model-server-7d9f-aaaaa", "model-server", health="crashloop", reason="CrashLoopBackOff", ended=("Error", 1), restarts=4)
    root, hit, others = run(cluster([bad], [load("model-server", 1)]), [stage("model", "failed", "model-server", ["ModelServerAbsent"])])
    picture = d.picture(root, hit, others, [], NOW.timestamp())
    assert (picture["title"], picture["unknown"], picture["runbook"]["basic"]) == ("신규 오류", True, True)


def test_old_exit_reason_is_not_blamed():
    bad = pod("api-7d9f-aaaaa", "api", health="crashloop", reason="CrashLoopBackOff", ended=("OOMKilled", 600), restarts=4)
    root, *_ = run(cluster([bad], [load("api", 1)]))
    assert book(root["signals"])[1] is False


def test_lost_node_explains_its_pods():
    # 노드가 끊겨도 컨테이너 상태는 준비됨으로 남는다
    pods = [pod("api-7d9f-aaaaa", "api", node="node-b"), pod("api-7d9f-bbbbb", "api")]
    root, hit, _ = run(cluster(pods, [load("api", 1)], down=["node-b"]), [stage("intake", "failed", "api")], [firing("NodeNotReady", node="node-b")])
    assert (root["name"], root["note"], [f["name"] for f in hit]) == ("node-b", "연결 끊김 · 파드 1개 영향", ["api", "intake"])
    assert book(root["signals"])[0]["id"] == "node"
    assert d.evidence(root, cluster(down=["node-b"]), [], hide, NOW.timestamp())[0]["text"] == "Kubelet stopped posting node status."


def test_dependency_and_unrelated_problem():
    db = pod("zd-pg-1", "zd-pg", health="crashloop", reason="CrashLoopBackOff", restarts=3)
    db |= {"labels": {"cnpg.io/cluster": "zd-pg"}, "app": None, "owner": {"kind": "Cluster", "name": "zd-pg"}}
    api = pod("api-7d9f-aaaaa", "api", health="crashloop", reason="CrashLoopBackOff", restarts=3)
    web = pod("web-7d9f-aaaaa", "web", health="pending", reason="ImagePullBackOff")
    root, hit, others = run(cluster([db, api, web], [load("api", 1, depends=["zd-pg"]), load("web", 1)]))
    assert (root["name"], [f["name"] for f in hit], [f["name"] for f in others]) == ("zd-pg", ["api"], ["web"])
    root, *_ = run(cluster([db, api, web], [load("api", 1, depends=["zd-pg"]), load("web", 1)]), target="web")
    assert book(root["signals"])[0]["id"] == "image-pull"
    root, *_ = run(cluster([db, api], [load("api", 1, depends=["zd-pg"])]), target="api")
    assert root["name"] == "zd-pg"   # 물어본 대상의 원인을 따라 올라간다
    assert run(cluster([db], [load("api", 2)]), target="api") is None


def test_storage_volume_and_alert():
    assert run(cluster(), storage=.93)[0]["signals"] == {"StorageUsageHigh"}
    waiting = pod("trainer-7d9f-aaaaa", "trainer", health="pending", pvcs=["work"])
    root, hit, _ = run(cluster([waiting], [load("trainer", 0, 1)], pvcs=[{"name": "work", "phase": "Pending"}, {"name": "spare", "phase": "Pending"}]))
    assert (root["name"], [f["name"] for f in hit]) == ("work", ["trainer"])
    root, *_ = run(cluster(), alerts=[firing("DBReplicaMissing")])
    assert (root["name"], book(root["signals"])[0]["id"]) == ("zd-pg", "db")
    assert run(cluster(), alerts=[{**firing("QueueBacklog"), "state": "pending"}]) is None


def test_evidence_does_not_repeat_the_name():
    event = {"type": "Warning", "reason": "BackOff", "count": 7, "last_seen": at(2), "object": f"Pod/{OOM['name']}", "message": f"Back-off restarting failed container app in pod {OOM['name']}"}
    logs = [{"ts": (NOW - timedelta(minutes=1)).timestamp() * 1000, "line": "2026-12-22 04:59:00,000 ERROR model load failed from 10.1.2.3:9000"}]
    inventory = cluster([OOM], [load("inspection-consumer", 1)], events=[event])
    texts = [e["text"] for e in d.evidence(run(inventory)[0], inventory, logs, hide, NOW.timestamp())]
    assert texts[:2] == ["3분 전 OOMKilled (exit 1)", "2분 전 BackOff ×7: Back-off restarting failed container app"]
    assert texts[2] == "13:59 ERROR model load failed from [가림]"


def test_report_keeps_paths_and_hides_secrets():
    line = lambda text: {"ts": NOW.timestamp() * 1000, "line": text}   # noqa: E731
    logs = [line('File "/usr/local/lib/python3.11/site-packages/torch/nn/modules/module.py", line 118'), line("password=hunter22 user=a@b.co"), line("token AbCdEf0123456789AbCdEf0123456789XyZ1")]
    inventory = cluster([OOM], [load("inspection-consumer", 1)])
    root, hit, _ = run(inventory)
    result = d.report(root, hit, inventory, logs, "v1.33.1", hide, NOW.timestamp())
    assert "site-packages/torch/nn/modules/module.py" in result["text"] and OOM["name"] in result["text"]
    assert not any(secret in result["text"] for secret in ("hunter22", "a@b.co", "AbCdEf", "registry.internal"))
    assert result["hidden"] == 3


def test_error_lines():
    lines = ["GET /healthz 200", "errors=0", "0 errors found", "RuntimeError: size mismatch", "2026 ERROR failed"]
    assert [e["line"] for e in d.error_lines([{"line": x} for x in lines])] == lines[3:]


def test_questions():
    for q in ("뭐가 문제야?", "에러 있어?", "model-server 왜 그래?", "검사가 멈췄어"):
        assert d.PROBLEM.search(q), q
    for q in ("노드 다 떠 있어?", "이상 탐지 모델 상태", "디스크 얼마나 썼어?"):
        assert not d.PROBLEM.search(q), q
    assert (d.scope_of("노드에 문제 있어?"), d.scope_of("뭐가 문제야?")) == (("node",), None)


def test_runbook_file_is_usable():
    matches = [m for r in llm_runbook.DEFAULTS for m in r["match"]]
    assert len(matches) == len(set(matches)), "같은 신호가 두 항목에 있다"
    for r in llm_runbook.DEFAULTS:
        assert r["name"] and 1 <= len(r["steps"]) <= 6 and all(len(s) <= 90 for s in r["steps"]), r["id"]


def test_lost_node_stays_in_the_picture():
    inventory = cluster([pod("api-7d9f-aaaaa", "api", node="node-b")], down=["node-b"])
    for n in inventory["nodes"]:
        n |= {"allocatable_cpu_cores": 4, "allocatable_memory_bytes": 100}
    rows = llm_focus.node_rows(inventory, {"nodes": {"node-a": {"cpu_cores": 1, "memory_bytes": 50}}})
    assert [(r["name"], r["state"], r["cpu"]) for r in rows] == [("node-b", "down", None), ("node-a", "up", 25)]
    assert rows[0]["note"].startswith("연결 끊김") and rows[0]["pods"] == "이 노드의 파드: api"


def test_summary_counts_pods_like_the_diagnosis():
    old = [pod(f"api-7d9f-old{i}", "api", health="failed", reason="Error", age=90000) for i in range(4)]
    live = pod("api-7d9f-aaaaa", "api")
    fresh = pod("web-7d9f-aaaaa", "web", health="not_ready", age=30)
    found, past, starting = d.pod_state(cluster([live, *old, fresh], [load("api", 1, 1), load("web", 2)]), NOW.timestamp())
    assert not found and len(past) == 4 and starting == [fresh]   # 진단이 '문제 없음' 이면 요약도 문제로 세지 않는다
    found, past, _ = d.pod_state(cluster([OOM, *old], [load("inspection-consumer", 1), load("api", 0)]), NOW.timestamp())
    assert {f["name"]: f["pods"] for f in found} == {"inspection-consumer": [OOM["name"]], "api": []} and len(past) == 4   # 파드가 없는 것도 문제
