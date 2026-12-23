"""Kubernetes 스냅샷 비교 (resilience.py). 끝난 Job 파드를 장애로 세지 않고, 서비스 파드의 이상은 그대로 잡는지 본다."""
import sys
from pathlib import Path

import pytest

pytest.importorskip("fastapi")
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "api"))
resilience = pytest.importorskip("resilience")
incidents = pytest.importorskip("incidents")


def pod(name, kind, owner, ready=True):
    return {"name": name, "app": None, "node": "node-a", "all_ready": ready, "phase": "Running" if ready else "Succeeded", "owner": {"kind": kind, "name": owner}}


def snap(*pods, **more):
    return {"status": "ok", "nodes": [], "services": [], "pods": list(pods), **more}


def changes(*snaps):
    return [{**e, "at": i} for i, (a, b) in enumerate(zip(snaps, snaps[1:])) for e in resilience.diff_inventory(a, b)]


def test_finished_job_pods_are_not_failures():
    api = pod("api-1", "ReplicaSet", "api-rs")
    events = changes(snap(api), snap(api, pod("retention-1-a", "Job", "retention-1")),
                     snap(api, pod("retention-1-a", "Job", "retention-1", ready=False)),
                     snap(api, pod("retention-2-b", "Job", "retention-2")), snap(api))
    assert events == []


def test_service_pod_loss_and_replacement_still_tracked():
    old, new = pod("api-1", "ReplicaSet", "api-rs"), pod("api-2", "ReplicaSet", "api-rs")
    lost = changes(snap(old), snap())
    assert [(e["object"], e["to"], e["failure"]) for e in lost] == [("api-1", "삭제됨", True)]
    assert [o["object"] for o in resilience.recoveries(lost, now=9)["ongoing"]] == ["api-1"]
    result = resilience.recoveries(changes(snap(old), snap(), snap(new)), now=9)
    assert [r["replacement"] for r in result["recovered"]] == ["api-2"] and result["ongoing"] == []


def test_pod_without_owner_still_tracked():
    assert changes(snap({**pod("solo", "", ""), "owner": None}), snap())[0]["failure"] is True


def test_failed_job_still_opens_incident():
    """Job 파드를 변화 기록에서 빼도, 작업이 실패하면 Kubernetes 경고 이벤트로 장애가 등록된다."""
    event = {"type": "Warning", "reason": "BackoffLimitExceeded", "object": "Job/retention-1", "message": "Job has reached the specified backoff limit",
             "count": 1, "last_seen": "2026-12-23T00:00:00Z"}
    at = incidents._ts(event["last_seen"]).timestamp()
    result = incidents.candidates(None, snap(events=[event]), None, now=at + 60)
    assert "k8s:Job/retention-1" in str(result)
