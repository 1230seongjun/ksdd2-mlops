#!/bin/sh
# 경량 실행 시작: MLflow 서버 없이 SQLite 파일을 모델 저장소로 쓰고, 모델 준비는 기존 bootstrap.py 에 맡긴다.
set -eu
. /app/local/cpu-env.sh
mkdir -p /data/mlflow /data/inference /data/inspection
# 모델 파일은 실행 폴더 아래(mlruns)에 저장되므로 볼륨 안에서 실행한다
cd /data/mlflow
exports=$(PYTHONPATH=/app/api python /app/local/bootstrap.py)
MODEL_URI=$(printf '%s\n' "$exports" | sed -n 's/^MODEL_URI=//p' | tail -n 1)
CLASSIFIER_MODEL_URI=$(printf '%s\n' "$exports" | sed -n 's/^CLASSIFIER_MODEL_URI=//p' | tail -n 1)
export MODEL_URI CLASSIFIER_MODEL_URI
export PYTHONPATH=/app/api:/app/lite
exec uvicorn lite_main:app --host 127.0.0.1 --port 8000 --no-access-log --timeout-graceful-shutdown 5
