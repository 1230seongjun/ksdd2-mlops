#!/bin/sh
# 모델 서버 시작 스크립트. 모델은 추론 API(start-api.sh)와 같은 방법으로 고른다.
set -eu
. /app/local/cpu-env.sh
cd /app/api
exports=$(PYTHONPATH=/app/api python /app/local/bootstrap.py)
MODEL_URI=$(printf '%s\n' "$exports" | sed -n 's/^MODEL_URI=//p' | tail -n 1)
CLASSIFIER_MODEL_URI=$(printf '%s\n' "$exports" | sed -n 's/^CLASSIFIER_MODEL_URI=//p' | tail -n 1)
export MODEL_URI CLASSIFIER_MODEL_URI
exec uvicorn model_server:app --host 0.0.0.0 --port 8000 --timeout-graceful-shutdown 25 --no-access-log   # Consumer 가 /ready 를 자주 불러 로그가 넘침
