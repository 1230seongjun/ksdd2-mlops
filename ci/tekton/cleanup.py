"""완료된 Tekton PipelineRun(최근 KEEP_RUNS 개 유지)과 안 쓰는 임시 pvc-* 를 정리한다."""

import json
import os
import ssl
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

SA = Path("/var/run/secrets/kubernetes.io/serviceaccount")
NS = SA.joinpath("namespace").read_text().strip()
TOKEN = SA.joinpath("token").read_text().strip()
CTX = ssl.create_default_context(cafile=str(SA / "ca.crt"))
API = "https://kubernetes.default.svc"
KEEP = int(os.environ.get("KEEP_RUNS", "5"))
TRIES = 6
MIN_PVC_AGE = 3600   # 초. 방금 시작한 실행의 PVC 는 아직 파드가 안 붙었을 수 있어 건너뛴다


def req(method: str, path: str) -> dict:
    request = urllib.request.Request(
        f"{API}{path}",
        method=method,
        headers={"Authorization": f"Bearer {TOKEN}"},
    )
    for attempt in range(1, TRIES + 1):
        wait = min(2 ** attempt, 30)
        try:
            with urllib.request.urlopen(request, context=CTX, timeout=15) as resp:
                return json.load(resp)
        except urllib.error.HTTPError as error:
            reason = f"{error.code} {error.read(300).decode(errors='replace').strip()}"
            if method == "DELETE" and error.code == 404:   # 쿠버네티스가 먼저 지웠으면 할 일이 끝난 것
                return {}
            # 429 · 5xx 는 API 서버가 잠깐 바쁜 것이라 다시 시도하고, 나머지(권한 등)는 바로 실패
            if attempt == TRIES or (error.code != 429 and error.code < 500):
                print(f"failed: {method} {path}: {reason}", flush=True)
                raise
            retry_after = error.headers.get("Retry-After", "")
            if retry_after.isdigit():
                wait = min(max(wait, int(retry_after)), 30)
        except (urllib.error.URLError, TimeoutError) as error:
            reason = str(error)
            if attempt == TRIES:
                print(f"failed: {method} {path}: {reason}", flush=True)
                raise
        print(f"retry {attempt}/{TRIES - 1} in {wait}s: {method} {path}: {reason}", flush=True)
        time.sleep(wait)
    raise AssertionError("unreachable")


def age_seconds(item: dict) -> float:
    created = datetime.fromisoformat(item["metadata"]["creationTimestamp"].replace("Z", "+00:00"))
    return (datetime.now(timezone.utc) - created).total_seconds()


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
        if (name.startswith("pvc-") and name not in in_use and not pvc["metadata"].get("deletionTimestamp")
                and age_seconds(pvc) > MIN_PVC_AGE):
            req("DELETE", f"/api/v1/namespaces/{NS}/persistentvolumeclaims/{name}")
            print("deleted pvc:", name, flush=True)


if __name__ == "__main__":
    main()
