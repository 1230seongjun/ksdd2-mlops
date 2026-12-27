import os
import time
from pathlib import Path

import psycopg

ROOT = Path(os.environ.get("INFERENCE_IMAGE_DIR", "/data/inference")) / "requests"
NORMAL = int(os.environ.get("RETENTION_MINUTES", "10"))
DEFECT = int(os.environ.get("DEFECT_RETENTION_MINUTES", "120"))
DRY_RUN = os.environ.get("RETENTION_DRY_RUN", "true").lower() != "false"


def request_states():
    with psycopg.connect(
        host=os.environ["INFERENCE_DB_HOST"],
        port=os.environ.get("INFERENCE_DB_PORT", "5432"),
        dbname=os.environ["INFERENCE_DB_NAME"],
        user=os.environ["INFERENCE_DB_USER"],
        password=os.environ["INFERENCE_DB_PASSWORD"],
    ) as conn:
        rows = conn.execute("""
            SELECT id::text, prediction, review_status FROM inference_requests
            UNION ALL
            SELECT request_id::text, NULL::text,
                CASE WHEN cancelled_at IS NULL THEN 'pending' ELSE 'cancelled' END
            FROM inference_review_queue
        """).fetchall()

    states = {}
    for request_id, prediction, status in rows:
        states.setdefault(request_id, []).append((prediction, status))
    return states


def retention_minutes(states):
    if not states or any(s in ("pending", "finalized") for _, s in states):
        return None
    if all(s == "cancelled" for _, s in states):
        return NORMAL
    if len(states) != 1:
        return None

    prediction, status = states[0]
    return {"normal": NORMAL, "defect": DEFECT}.get(prediction) if status == "not_required" else None


def main():
    states = request_states()
    now = time.time()
    deleted = kept = candidates = 0

    for path in ROOT.glob("*"):
        if path.name.startswith(".") or path.is_symlink() or not path.is_file():
            continue
        if path.suffix.lower() not in (".png", ".jpg"):
            continue

        minutes = retention_minutes(states.get(path.stem))
        if minutes is None or path.stat().st_mtime >= now - minutes * 60:
            kept += 1
            continue

        candidates += 1
        if DRY_RUN:
            print(f"[dry-run] {path.name} retention={minutes}m")
        else:
            path.unlink(missing_ok=True)
            deleted += 1

    print(f"[retention] dry_run={DRY_RUN} candidates={candidates} deleted={deleted} kept={kept}", flush=True)


if __name__ == "__main__":
    main()