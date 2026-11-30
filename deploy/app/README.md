# deploy/app — app 계층 스크립트 · 설정

app 이미지(`Containerfile.app`)에 `/app/local/`로 들어가는 파일입니다. 운영 코드(`serving/api`, `model/`)는 그대로 두고, 로컬 실행에만 필요한 준비 작업을 여기에 모았습니다.

## 빌드할 때

| 파일 | 내용 |
|---|---|
| `assets.json` | GitHub Release `assets-v1`에서 받을 데이터셋 · 모델 목록과 sha256 |
| `fetch_assets.py` | 빌드할 때 위 목록을 받아 sha256을 확인하고 `/opt/ksdd2`에 풉니다 |

## 실행할 때

| 파일 | 내용 |
|---|---|
| `start-api.sh` | 추론 API 시작 스크립트. `cpu-env.sh` → `bootstrap.py` → uvicorn 순서로 실행 (app 이미지의 기본 실행 명령) |
| `start-mlflow.sh` | MLflow 시작 스크립트. 실행 인자(DB 주소, 모델 파일 위치 `/mlartifacts`, 허용 주소, 작업 프로세스 1개)와 그 이유를 담고, DB 비밀번호만 받습니다 |
| `start-trainer.sh` | 학습 서버 시작 스크립트. `cpu-env.sh` 후 `127.0.0.1:8100`에 띄웁니다 |
| `bootstrap.py` | DB · MLflow가 뜰 때까지 기다린 뒤, 이미지 안의 운영 모델을 로컬 MLflow에 v1로 등록하고(운영 번호는 태그 `prod_version`) 데모 관리자를 만들고 기본 모델을 정합니다 |
| `cpu-env.sh` | AVX2가 없는 CPU에서만 `MKL_CBWR=COMPATIBLE`을 켭니다. 이런 CPU에서 MKL이 없는 AVX-512 코드로 빠져 검사 중 API가 죽는 문제를 막습니다(파일 주석에 확인 과정) |
| `build_dataset.py` | 재학습 직전에 학습 서버가 실행. 기본 데이터셋에 **작업자가 재검토에서 확정한 검사 이미지**(판정 · 결함 유형 · 박스)를 더해 학습 폴더를 만듭니다 |
| `prometheus.yml` | Prometheus 수집 설정 (같은 Pod의 API `127.0.0.1:8000`) |
| `grafana/` | Grafana 데이터 소스(Prometheus · 검사 이력 DB)와 대시보드 자동 등록 설정. 대시보드 JSON은 운영 것(`infra/service/monitoring/grafana/dashboards`)을 그대로 씁니다 |

## Release 파일을 만들 때 (팀이 한 번만)

| 파일 | 내용 |
|---|---|
| `pack_dataset.py` | 분류 폴더 + `coco.json`에서 로컬용 데이터셋(약 50MB)을 골라 묶고 라이선스 파일을 넣습니다 |
| `pack_model.py` | MLflow 모델 폴더(`MLmodel`이 있는 폴더)를 묶고 `assets.json`에 넣을 항목을 출력합니다 |

## 이미지 기본값과 실행할 때 넘기는 값

3계층 구성에서 고정인 값은 이미지에 넣어 두고(`Containerfile.app`의 `ENV`), 실행할 때는 비밀번호 · 토큰과 Pod 구성에 따라 달라지는 주소만 넘깁니다(`deploy/app.yaml`). 다른 값이 필요하면 `-e`로 덮어씁니다.

| 값 | 어디에 | 쓰는 곳 |
|---|---|---|
| `INFERENCE_DB_HOST=ksdd2-db` · `INFERENCE_DB_NAME=inference` · `INFERENCE_DB_USER=mlflow` | 이미지 ENV | 추론 API, 학습 데이터 준비, MLflow(같은 서버 · 계정, DB 이름만 `mlflow`) |
| DB 포트 5432 · 검사 이미지 폴더 `/data/inference` · 기본 데이터셋 `/opt/ksdd2/dataset` · 관리자 이메일 `admin@example.com` | 코드 기본값 | 같은 값을 환경변수로 다시 적지 않습니다 |
| `INFERENCE_IMAGE_STORE=local` · `DATASET_ROOT` · `PREPARE_DATASET_CMD` · `PYTHONFAULTHANDLER=1` | 이미지 ENV | 검사 이미지 저장, 재학습 데이터 준비, 크래시 위치 기록 |
| `INFERENCE_DB_PASSWORD` · `GPU_TRAINING_TOKEN` · `ADMIN_PASSWORD` | 실행할 때 (`demo-config.yaml`) | 비밀번호 · 토큰은 이미지에 넣지 않습니다 |
| `MLFLOW_TRACKING_URI` · `GPU_TRAINING_URL` | 실행할 때 (`app.yaml`) | 같은 Pod(`127.0.0.1`)인지 따로 띄웠는지에 따라 달라집니다 |

