# infra/mlops/mlflow — MLflow 서버 이미지

실험 기록과 모델 Registry를 맡는 MLflow 서버 이미지입니다.

| 파일 | 내용 |
|---|---|
| `Dockerfile` | 운영 이미지 (python:3.11-slim + MLflow) |
| `requirements.txt` | MLflow 3.6 · psycopg2(PostgreSQL) · boto3(Object Storage) · SQLAlchemy |

- **운영:** 메타데이터는 PostgreSQL, 모델 파일은 MLflow 서버가 Object Storage에 대신 읽고 씁니다(`--serve-artifacts`). Object Storage 키를 MLflow 서버만 갖게 하기 위해서였습니다. 실행 옵션은 [`compose.mlops.yaml`](../compose.mlops.yaml)에 있습니다.
- **로컬 실행:** app 이미지가 이 `requirements.txt`로 같은 버전을 설치합니다. 모델 파일은 볼륨에 두고 각 컨테이너가 직접 읽습니다(키가 없어 MLflow를 거칠 이유가 없고, 거치면 2코어에서 모델 하나에 3~4분 걸렸음). 자세한 내용은 [`infra/local/app/start.sh`](../../../infra/local/app/start.sh)의 mlflow 부분 주석에 있습니다.
