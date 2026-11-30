#!/bin/sh
# app 계층의 MLflow 시작 스크립트.
# 실행 인자는 3계층 구성에서 고정이라 여기에 두고, 실행할 때는 DB 비밀번호(INFERENCE_DB_PASSWORD)만 받는다.
#   podman run … -e INFERENCE_DB_PASSWORD=… localhost/ksdd2/app:v1 /app/local/start-mlflow.sh
#
# DB 접속 값은 추론 API 와 같은 이름(INFERENCE_DB_*)을 쓴다: 같은 PostgreSQL 서버 · 같은 계정이고 DB 이름만 다르다(mlflow).
# 이름을 따로 두면(예전 DB_USER · DB_PASSWORD) 같은 값을 두 번 넘겨야 해서 하나로 맞췄다.
# 계정 · 주소의 기본값은 Containerfile.app 의 ENV, 포트 기본값 5432 는 추론 API(serving/api/db.py)와 같다.
#
# --default-artifact-root /mlartifacts --no-serve-artifacts:
#   모델 파일은 MLflow 를 거치지 않고 같은 볼륨(/mlartifacts)을 붙인 api · trainer · experiments-ui 가 직접 읽고 쓴다.
#   운영이 MLflow 를 거친(--serve-artifacts) 이유는 Object Storage 키를 MLflow 서버만 갖게 하려는 것인데 로컬엔 키가 없고,
#   MLflow 를 거치면 2코어에서 모델 하나 받는 데 3~4분 걸렸다(확인함). DB 드라이버는 운영과 같은 psycopg2 (Containerfile.app 참고)
# --allowed-hosts: 브라우저(localhost:5000), 같은 Pod 의 컨테이너(127.0.0.1:5000),
#   컨테이너를 Pod 없이 따로 띄울 때 이름으로 접속하는 경우(mlflow:5000, 운영 설정과 같음)
# --workers 1: 기본 4개 작업 프로세스는 동시 요청용인데 로컬은 한 사람이 써서, 학습에 쓸 메모리를 남기려고 하나로 줄인다
set -eu
# 비밀번호에 @ : / 같은 문자가 있어도 접속 주소가 깨지지 않게 인코딩한다
# (운영은 이를 위해 POSTGRES_PASSWORD_URLENCODED 변수를 따로 두었는데, 여기서 만들어 같은 값을 두 번 받지 않게 한다)
password=$(python -c 'import os, urllib.parse; print(urllib.parse.quote(os.environ["INFERENCE_DB_PASSWORD"], safe=""))')
exec mlflow server --host 0.0.0.0 --port 5000 \
    --backend-store-uri "postgresql+psycopg2://${INFERENCE_DB_USER}:${password}@${INFERENCE_DB_HOST}:${INFERENCE_DB_PORT:-5432}/mlflow" \
    --default-artifact-root /mlartifacts --no-serve-artifacts \
    --allowed-hosts "localhost:5000,127.0.0.1:5000,mlflow:5000" \
    --workers 1
