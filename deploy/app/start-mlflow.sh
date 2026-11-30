#!/bin/sh
# app 계층의 MLflow 시작 스크립트.
# 로컬 3계층에서 새로 정한 실행 인자만 여기에 두고, 운영(mlops 스택)에서 온 인자(--host, --port, --backend-store-uri,
# --allowed-hosts)는 실행할 때 그대로 넘겨받는다 (deploy/app.yaml).
#   podman run … localhost/ksdd2/app:v1 /app/local/start-mlflow.sh --host 0.0.0.0 --port 5000 --backend-store-uri … --allowed-hosts …
#
# --default-artifact-root /mlartifacts --no-serve-artifacts:
#   모델 파일은 MLflow 를 거치지 않고 같은 볼륨(/mlartifacts)을 붙인 api · trainer · experiments-ui 가 직접 읽고 쓴다.
#   운영이 MLflow 를 거친(--serve-artifacts) 이유는 Object Storage 키를 MLflow 서버만 갖게 하려는 것인데 로컬엔 키가 없고,
#   MLflow 를 거치면 2코어에서 MLflow 가 큰 파일을 보내느라 CPU 를 85% 쓰고 모델 하나 받는 데 3~4분 걸렸다(확인함).
# --workers 1: 기본 4개 작업 프로세스는 동시 요청용인데 로컬은 한 사람이 써서, 학습에 쓸 메모리를 남기려고 하나로 줄인다
set -eu
exec mlflow server --default-artifact-root /mlartifacts --no-serve-artifacts --workers 1 "$@"
