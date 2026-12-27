#!/bin/sh
# 비동기 검사 Consumer 시작 스크립트. 모델은 추론 API(start-api.sh)와 같은 방법으로 고른다.
# 재학습한 모델을 쓰려면 API 와 함께 다시 띄워야 한다.
set -eu
. /app/local/cpu-env.sh
cd /app/api
[ -z "${MODEL_SERVER_URL:-}" ] || exec python inspection_consumer.py   # 모델 서버를 쓰면 모델을 고를 필요가 없다
exports=$(PYTHONPATH=/app/api python /app/local/bootstrap.py)
MODEL_URI=$(printf '%s\n' "$exports" | sed -n 's/^MODEL_URI=//p' | tail -n 1)
CLASSIFIER_MODEL_URI=$(printf '%s\n' "$exports" | sed -n 's/^CLASSIFIER_MODEL_URI=//p' | tail -n 1)
export MODEL_URI CLASSIFIER_MODEL_URI
exec python inspection_consumer.py
