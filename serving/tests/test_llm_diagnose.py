"""에러 진단 규칙 (serving/api/llm/diagnose.py): 원인과 영향 묶기, runbook 고르기, 복사할 글의 가림."""
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "api"))

import k8s_inventory  # noqa: E402
from llm import diagnose as d  # noqa: E402
from llm import focus as llm_focus  # noqa: E402
from llm import runbook as llm_runbook  # noqa: E402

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


# ---------------------------------------------------------------- 한 장 그림 (GET /llm/map)
def test_map_reads_the_shared_kubernetes_parsers():
    """그림이 쓰는 값이 k8s_inventory 의 결과에 그대로 있는지 (쿠버네티스 응답 → 공통 함수 → 그림). 공통 함수의 이름이 바뀌면 여기서 걸린다."""
    node = lambda name, ready="True", **labels: {"metadata": {"name": name, "labels": labels}, "status": {"allocatable": {"cpu": "4", "memory": "8Gi"},   # noqa: E731
                                                 "conditions": [{"type": "Ready", "status": ready, "lastTransitionTime": at(6)}]}}
    raw = {"metadata": {"name": "api-7d9f-aaaaa", "labels": {"app": "api"}, "ownerReferences": [{"kind": "ReplicaSet", "name": "api-7d9f"}]},
           "spec": {"nodeName": "zd-worker-01", "volumes": [{"persistentVolumeClaim": {"claimName": "ksdd2-assets-shared"}}]},
           "status": {"phase": "Running", "startTime": at(134), "containerStatuses": [{"name": "api", "ready": True, "restartCount": 0, "state": {"running": {}}}]}}
    deploy = {"metadata": {"name": "api", "annotations": {k8s_inventory.NOTE_DESCRIPTION: "검사 요청을 받는다"}}, "status": {"readyReplicas": 1},
              "spec": {"replicas": 1, "template": {"spec": {"containers": [{"resources": {"limits": {"cpu": "2", "memory": "1Gi"}}}]}}}}
    pvc = lambda name, mode: {"metadata": {"name": name}, "spec": {"accessModes": [mode]}, "status": {"phase": "Bound", "capacity": {"storage": "5Gi"}}}   # noqa: E731
    workloads, _ = k8s_inventory.parse_workloads({"items": [deploy]}, {"items": []}, {"items": []})
    control = node("zd-control-01", **{"node-role.kubernetes.io/control-plane": ""})
    inventory = {"status": "ok", "errors": {}, "workloads": workloads, "pods": [{**p, "health": k8s_inventory.pod_health(p)} for p in k8s_inventory.parse_pods({"items": [raw]})],
                 "nodes": k8s_inventory.parse_nodes({"items": [control, node("zd-worker-02", "Unknown"), node("zd-worker-01"), node("zd-gpu-01")]}),
                 "pvcs": k8s_inventory.parse_pvcs({"items": [pvc("ksdd2-assets-shared", "ReadWriteMany"), pvc("zd-pg-2", "ReadWriteOnce"), pvc("zd-pg-1", "ReadWriteOnce"), pvc("new-data", "ReadWriteOnce")]})}
    usage = {"nodes": {"zd-worker-01": {"cpu_cores": 1, "memory_bytes": 6 * 2**30}}, "pods": {"api-7d9f-aaaaa": {"cpu_cores": .5, "memory_bytes": 2**29}}}
    nodes = d.map_nodes(inventory, usage, NOW.timestamp())
    assert [(n["label"], n["state"], n["cpu"], n["memory"]) for n in nodes] == [("worker-01", "up", 25, 75), ("worker-02", "down", None, None), ("gpu-01", "up", None, None), ("control-01", "up", None, None)]
    assert nodes[1]["note"] == "연결 끊김 6분째"
    assert [n["share"] and (n["share"]["cpu"], n["share"]["memory"]) for n in nodes[:3]] == [([12, 13], [6, 69]), None, None]
    assert d.map_nodes(inventory, {**usage, "pods": {}}, NOW.timestamp())[0]["share"] is None   # 파드 값을 못 읽었는데 '그 밖'이라고 하지 않는다
    seen = nodes[0]["pods"][0]
    assert {k: seen[k] for k in ("app", "state", "cpu", "memory", "memory_text", "description", "pvcs")} == {
        "app": "api", "state": "ok", "cpu": 25, "memory": 50, "memory_text": "512MiB / 1.0GiB", "description": "검사 요청을 받는다", "pvcs": ["ksdd2-assets-shared"]}
    volumes = d.map_pvcs(inventory, {"status": "ok", "pvcs": [{"name": "zd-pg-1", "capacity_bytes": 10 * 2**30, "used_bytes": 4 * 2**30, "available_bytes": 6 * 2**30}]})
    assert [(v["label"], v["ratio"], v["shared"]) for v in volumes] == [("이름 없음", None, False), ("DB 1", 40, False), ("DB 2", None, False), ("학습 자료", None, True)]
    assert volumes[-1]["users"] == {"api": 1} and volumes[0]["name"] == "new-data"   # 누르면 보이는 실제 이름


def test_shared_volumes_are_read_from_the_mount():
    volume = {"name": "ksdd2-assets-shared", "capacity": "5Gi"}
    read = lambda total: lambda paths: [{"mounts": paths, "total_bytes": total * 2**30, "used_bytes": 2**30}]   # noqa: E731
    assert d._mounted(volume, read(5), lambda p: p == "/opt/ksdd2") == {"used_bytes": 2**30, "capacity_bytes": 5 * 2**30}
    assert d._mounted(volume, read(5), lambda p: False) == {}      # 연결 안 된 경로는 파드 자체 디스크라 쓰지 않는다
    assert d._mounted(volume, read(900), lambda p: True) == {}     # 저장소 전체 용량은 이 볼륨의 값이 아니다
    assert d._mounted({"name": "zd-pg-1", "capacity": "5Gi"}, read(5), lambda p: True) == {}


def test_map_marks_the_same_pods_as_the_diagnosis():
    old = pod("api-7d9f-old00", "api", health="failed", reason="Error", age=90000)
    inventory = cluster([OOM, old, pod("api-7d9f-aaaaa", "api")], [load("inspection-consumer", 1), load("api", 1, 1)])
    pods = {p["name"]: p for n in d.map_nodes(inventory, {}, NOW.timestamp()) for p in n["pods"]}
    assert old["name"] not in pods   # 지난 실패 기록은 지금 파드가 아니다
    bad = pods[OOM["name"]]
    assert (bad["state"], bad["note"], bad["last"], bad["memory"]) == ("bad", "메모리 부족으로 종료", "메모리 부족으로 종료 (OOMKilled) · 3분 전", None)
    found = d.find(inventory, {"alerts": []}, {"stages": [stage("queue", app="rabbitmq", alerts=["QueueBacklog"])]}, .5, .8, NOW.timestamp())
    assert [i["title"] for i in d.map_issues(found, inventory)] == ["inspection-consumer 메모리 부족으로 종료"]   # 대기열 밀림은 영향이라 세지 않는다
    assert d.map_issues([], inventory) == []


def test_map_keeps_unread_parts_empty():
    broken = {"status": "disconnected", "reason": "K8s API 없음"}
    assert d.map_nodes(broken, {}) is None and d.map_pvcs(broken, {}) is None and d.map_nodes({}, {}) is None
    assert d.map_pipeline({"status": "unavailable", "stages": [], "kpis": None}, {}, 100) is None


def test_map_pipeline_uses_the_real_stages():
    from observability import QUERIES, build_pipeline
    values = {**dict.fromkeys(QUERIES), "intake_per_min": 8.4, "throughput_per_min": 5.1, "rabbitmq_ready": 142.0, "outbox_unpublished": 0.0, "published_per_min": 8.4}
    jobs = ("defectcatch-api", "inspection-publisher", "rabbitmq", "inspection-consumer", "model-server")
    prom = {"source": {"status": "ok"}, "values": values, "vectors": {}, "alerts": [], "targets": [{"job": j, "health": "up", "instance": j, "last_error": None} for j in jobs]}
    picture = d.map_pipeline(build_pipeline(prom), cluster(workloads=[load("inspection-consumer", 1), load("model-server", 2)]), 100)
    assert [(s["id"], s["value"]) for s in picture["stages"]] == [("intake", "8.4건/분"), ("outbox", "미전송 0"), ("publisher", "8.4건/분"), ("queue", "대기 142건"),
                                                                 ("consumer", "1 / 2 준비"), ("model", "2 / 2 준비"), ("result", "5.1건/분")]
    assert {s["id"]: s["level"] for s in picture["stages"]}["queue"] == "warn"
    assert (picture["queue"], picture["limit"], picture["intake"], picture["done"]) == (142, 100, 8.4, 5.1)


def test_node_question_finds_the_problem_pod_on_it():
    crashed = pod("api-7d9f-x", "api", node="node-b", health="crashloop", reason="CrashLoopBackOff", restarts=4)
    inventory = cluster([crashed, pod("web-7d9f-y", "web")], [load("api", 1), load("web", 1, 1)])
    found = d.find(inventory, {}, {}, None, .8)
    assert d.on_node("node-b", found, inventory) == "api" and d.on_node("node-a", found, inventory) is None
    lost = cluster([crashed], [load("api", 1)], down=("node-b",))   # 노드 자체가 문제면 노드를 답한다
    assert d.on_node("node-b", d.find(lost, {}, {}, None, .8), lost) is None


def test_recovered_pod_leaves_the_picture_but_can_still_be_asked():
    def look(minutes):
        inventory = cluster([pod("db-1", "db", ended=("Error", minutes), restarts=3)])
        found = d.find(inventory, {}, {}, None, .8, NOW.timestamp())
        tile = next(p for n in d.map_nodes(inventory, {}, NOW.timestamp()) for p in n["pods"])
        return [i["title"] for i in d.map_issues(found, inventory)], tile["state"], tile["note"], d.group(found, inventory, "db")
    assert look(1)[:3] == (["db 최근 비정상 종료 (지금은 정상)"], "bad", "최근 비정상 종료 · 지금은 실행 중")
    titles, state, note, asked = look(5)
    assert (titles, state, note) == ([], "ok", "정상") and asked[0]["healed"]


def test_later_success_of_a_repeating_job_clears_the_failure():
    failed = pod("clean-1-a", "clean", health="failed", ended=("Error", 9), age=600)
    seen = lambda *pods: [f["name"] for f in d.find(cluster(pods), {}, {}, None, .8, NOW.timestamp())]   # noqa: E731
    assert seen(failed) == ["clean"]
    assert seen(failed, pod("clean-2-b", "clean", health="succeeded", age=300)) == []
    assert seen(failed, pod("clean-0-z", "clean", health="succeeded", age=900)) == ["clean"]   # 실패 전의 성공은 회복이 아니다
