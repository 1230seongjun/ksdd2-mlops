import os
import time
from pathlib import Path

import psycopg

ROOT = Path(os.environ.get("INFERENCE_IMAGE_DIR", "/data/inference")) / "requests"
RETENTION_MINUTES = int(os.environ.get("RETENTION_MINUTES", "10"))


def review_ids():
    with psycopg.connect(
        host=os.environ["INFERENCE_DB_HOST"],
        port=os.environ.get("INFERENCE_DB_PORT", "5432"),
        dbname=os.environ["INFERENCE_DB_NAME"],
        user=os.environ["INFERENCE_DB_USER"],
        password=os.environ["INFERENCE_DB_PASSWORD"],
    ) as conn:
        rows = conn.execute(
            "SELECT id::text FROM inference_requests WHERE review_status IN ('pending', 'finalized') "
            "UNION SELECT request_id::text FROM inference_review_queue WHERE cancelled_at IS NULL"
        ).fetchall()
    return {row[0] for row in rows}


def main():
    keep = review_ids()
    cutoff = time.time() - RETENTION_MINUTES * 60
    deleted = kept = 0
    for path in ROOT.glob("*"):
        if path.name.startswith("."):
            continue
        if path.stem in keep:
            kept += 1
        elif path.stat().st_mtime < cutoff:
            path.unlink(missing_ok=True)
            deleted += 1
    print(f"[retention] deleted={deleted} kept_for_review={kept} older_than={RETENTION_MINUTES}m", flush=True)


if __name__ == "__main__":
    main()
