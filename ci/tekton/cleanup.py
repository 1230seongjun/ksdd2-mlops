"""완료된 Tekton PipelineRun(최근 KEEP_RUNS 개 유지)과 안 쓰는 임시 pvc-* 를 정리한다."""

import json
import os
import ssl
import urllib.request
from pathlib import Path

SA = Path("/var/run/secrets/kubernetes.io/serviceaccount")
NS = SA.joinpath("namespace").read_text().strip()
TOKEN = SA.joinpath("token").read_text().strip()
CTX = ssl.create_default_context(cafile=str(SA / "ca.crt"))
API = "https://kubernetes.default.svc"
KEEP = int(os.environ.get("KEEP_RUNS", "5"))


def req(method: str, path: str) -> dict:
    request = urllib.request.Request(
        f"{API}{path}",
        method=method,
        headers={"Authorization": f"Bearer {TOKEN}"},
    )
    with urllib.request.urlopen(request, context=CTX, timeout=15) as resp:
        return json.load(resp)


def main() -> None:
    runs = req("GET", f"/apis/tekton.dev/v1/namespaces/{NS}/pipelineruns")["items"]
    done = [r for r in runs if r.get("status", {}).get("completionTime")]
    done.sort(key=lambda r: r["metadata"]["creationTimestamp"], reverse=True)
    for old in done[KEEP:]:
        name = old["metadata"]["name"]
        req("DELETE", f"/apis/tekton.dev/v1/namespaces/{NS}/pipelineruns/{name}")
        print("deleted pipelinerun:", name, flush=True)

    pods = req("GET", f"/api/v1/namespaces/{NS}/pods")["items"]
    in_use = {
        v["persistentVolumeClaim"]["claimName"]
        for p in pods
        for v in p.get("spec", {}).get("volumes", [])
        if "persistentVolumeClaim" in v
    }
    pvcs = req("GET", f"/api/v1/namespaces/{NS}/persistentvolumeclaims")["items"]
    for pvc in pvcs:
        name = pvc["metadata"]["name"]
        if name.startswith("pvc-") and name not in in_use and not pvc["metadata"].get("deletionTimestamp"):
            req("DELETE", f"/api/v1/namespaces/{NS}/persistentvolumeclaims/{name}")
            print("deleted pvc:", name, flush=True)


if __name__ == "__main__":
    main()
