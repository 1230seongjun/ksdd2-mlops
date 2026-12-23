"""One short-lived recovery session armed by the operator on zd-control."""
import json
from pathlib import Path
import ssl
import time
from urllib import request, error

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from deps import require_admin

router = APIRouter(prefix="/automation/worker04", dependencies=[Depends(require_admin)])
SA = Path("/var/run/secrets/kubernetes.io/serviceaccount")
BASE = "https://kubernetes.default.svc/api/v1/"
CM = "namespaces/stage/configmaps/zd-worker04-session"
WORKERS = {"zd-worker-0%d.novalocal" % i: ip for i, ip in enumerate(
    ("192.168.0.75", "192.168.0.32", "192.168.0.37", "192.168.0.101"), 1)}
TARGETS = {**WORKERS, "zd-control.novalocal": "192.168.0.85",
           "zd-control-02.novalocal": "192.168.0.7", "zd-control-03.novalocal": "192.168.0.20",
           "zd-gpu-01": "192.168.0.5"}


def allowed(target, action):
    return (action == "inspect" and target in TARGETS) or (action == "recover" and target in WORKERS)



def in_stage():
    return (SA / "namespace").is_file() and (SA / "namespace").read_text().strip() == "stage"


def kube(path, patch=None):
    try:
        req = request.Request(BASE + path, method="PATCH" if patch else "GET",
                              data=json.dumps(patch).encode() if patch else None,
                              headers={"Authorization": "Bearer " + (SA / "token").read_text().strip(),
                                       "Content-Type": "application/merge-patch+json"})
        with request.urlopen(req, timeout=4, context=ssl.create_default_context(cafile=str(SA / "ca.crt"))) as resp:
            return json.load(resp)
    except error.HTTPError as exc:
        if exc.code == 409:
            raise HTTPException(409, "다른 요청이 먼저 처리됐습니다.") from exc
        raise HTTPException(503, "복구 세션 또는 접근 권한을 확인하세요.") from exc
    except (OSError, ValueError) as exc:
        raise HTTPException(503, "Kubernetes API 연결 실패") from exc


def public(cm):
    d = cm["data"]
    result = {k: d.get(k, "") for k in ("audits", "before", "protocol", "target", "state", "message", "actor", "at", "seconds", "session", "mode", "action")}
    result.update(history=[], audit={})
    try:
        rows = json.loads(d.get("history", "[]"))
        if isinstance(rows, list):
            result["history"] = [r for r in rows[:20] if isinstance(r, dict)]
        audit = json.loads(d.get("audit", "{}"))
        if isinstance(audit, dict) and isinstance(audit.get("checks"), list):
            result["audit"] = audit
        ha = json.loads(d.get("ha", "{}"))
        if isinstance(ha, dict) and isinstance(ha.get("checks"), list):
            result["ha"] = ha
    except ValueError:
        pass
    if d["state"] in ("armed", "pending", "running") and int(d["until"]) <= time.time():
        result.update(state="expired", message="대기 종료 · 다음 세션을 기다려 주세요.")
    return result


@router.get("")
def status(response: Response):
    response.headers["Cache-Control"] = "no-store"
    return public(kube(CM))


@router.post("/nodes/{action}", status_code=202)
def start(action: str, request: Request, user=Depends(require_admin)):
    if action not in ("inspect", "recover") or request.headers.get("origin") != "https://stage.zerodefect.bond":
        raise HTTPException(403, "허용되지 않은 요청입니다.")
    target = request.headers.get("x-zd-node", "")
    if not allowed(target, action):
        raise HTTPException(403, "대상 또는 작업이 허용되지 않았습니다.")
    cm = kube(CM)
    if cm["data"].get("protocol") != "nodes-v1":
        raise HTTPException(409, "실행기 버전을 확인하세요.")
    if public(cm)["state"] != "armed" or request.headers.get("x-zd-session") != cm["data"]["session"]:
        raise HTTPException(409, "세션이 변경되었거나 이미 사용 중입니다.")
    node = kube("nodes/" + target)
    meta = node["metadata"]
    if (meta["name"] != target or meta.get("deletionTimestamp") or not any(
            a["type"] == "InternalIP" and a["address"] == TARGETS[target] for a in node["status"]["addresses"])
            or (target in WORKERS and any("node-role.kubernetes.io/" + role in meta["labels"]
                                          for role in ("control-plane", "master")))):
        raise HTTPException(409, "노드 식별 정보가 일치하지 않습니다.")
    ready = next((x for x in node["status"]["conditions"] if x["type"] == "Ready"), {})
    if action == "recover" and ready.get("status") not in ("False", "Unknown"):
        raise HTTPException(409, "현재 NotReady 상태가 아닙니다.")
    now = int(time.time())
    return public(kube(CM, {"metadata": {"resourceVersion": cm["metadata"]["resourceVersion"]},
                            "data": {"target": target, "state": "pending", "message": "요청 접수", "action": action,
                                     "actor": str(user[0]), "at": str(now), "until": str(now + 20),
                                     "uid": node["metadata"]["uid"], "transition": ready.get("lastTransitionTime", "")}}))


@router.post("/history/page")
def history_page(before: int, request: Request, response: Response):
    response.headers["Cache-Control"] = "no-store"
    if not in_stage() or request.headers.get("origin") != "https://stage.zerodefect.bond":
        raise HTTPException(403, "Stage 전용입니다.")
    if not 0 < before < 2**63:
        raise HTTPException(400, "조회 위치 오류")
    path = "namespaces/stage/configmaps/zd-node-history"
    cm = kube(path)
    data = cm["data"]
    if data.get("cursor") == str(before) and data.get("page"):
        result = json.loads(data["page"])
        if result.get("error"):
            raise HTTPException(409, "목록을 새로고침하세요.")
        return result
    if data.get("cursor") != str(before):
        if not data.get("page") and time.time() - int(data.get("since", "0")) < 10:
            return {"waiting": True}
        kube(path, {"metadata": {"resourceVersion": cm["metadata"]["resourceVersion"]},
                    "data": {"cursor": str(before), "since": str(int(time.time())), "page": ""}})
    return {"waiting": True}


@router.post("/checks/{scope}", status_code=202)
def check_cluster(scope: str, request: Request, user=Depends(require_admin)):
    targets = {"audit": "cluster", "ha": "ha"}
    if (not in_stage() or scope not in targets
            or request.headers.get("origin") != "https://stage.zerodefect.bond"):
        raise HTTPException(403, "허용되지 않은 점검입니다.")
    cm = kube(CM)
    d = cm["data"]
    if (d.get("audits") != "v4" or d.get("mode") != "service" or d.get("protocol") != "nodes-v1"
            or public(cm)["state"] != "armed" or not d.get("session")
            or request.headers.get("x-zd-session") != d["session"]):
        raise HTTPException(409, "실행기가 대기 상태가 아닙니다. 새로고침하세요.")
    now = int(time.time())
    return public(kube(CM, {"metadata": {"resourceVersion": cm["metadata"]["resourceVersion"]},
                            "data": {"target": targets[scope], "state": "pending", "message": "점검 접수",
                                     "action": scope, "actor": str(user[0]), "at": str(now),
                                     "until": str(now + 20)}}))
