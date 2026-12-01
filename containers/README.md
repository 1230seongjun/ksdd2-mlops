# containers — 3계층 이미지 정의

db · app · web 이미지의 `Containerfile`과, 각 이미지 안에 들어가는 파일이 계층별 폴더에 있습니다. 실행(Pod 매니페스트, 스크립트)은 [`infra/local/`](../infra/local/)에 있습니다.

이미지는 저장소 여러 곳의 운영 코드를 그대로 가져가므로 빌드 기준 폴더(context)는 저장소 최상위입니다.

```bash
# 저장소 최상위에서 (infra/local/up.sh --build 가 하는 일과 같음)
podman build -f containers/db/Containerfile  -t localhost/ksdd2/db:v1  .
podman build -f containers/app/Containerfile -t localhost/ksdd2/app:v1 .
podman build -f containers/web/Containerfile -t localhost/ksdd2/web:v1 .
```

빌드 기준 폴더에서 빼는 파일(데이터셋, 모델 파일, 비밀값, 로그 등)은 저장소 최상위의 [`.containerignore`](../.containerignore)에 있습니다.

**여기 두는 기준:** 서비스 하나만 담는 이미지는 그 코드 옆에 둡니다(`serving/api/Dockerfile`, `infra/mlops/mlflow/Dockerfile` 등). 여러 폴더의 코드를 묶는 3계층 이미지는 어느 한 폴더의 것이 아니라서 여기 둡니다.

## db/ — PostgreSQL

| 파일 | 내용 |
|---|---|
| `Containerfile` | PostgreSQL 16 + 운영과 같은 스키마 SQL(`infra/mlops/db/001~005`) |
| `10-inference.sh` | **빈 데이터 폴더로 처음 뜰 때 한 번** 실행: 검사 이력용 `inference` DB를 만들고 스키마를 적용한 뒤 Grafana 읽기 계정의 비밀번호를 정합니다. MLflow용 `mlflow` DB는 공식 이미지가 `POSTGRES_DB`로 만듭니다 |

## app/ — 추론 API · MLflow · 학습 서버 · 실험 대시보드 · 모니터링 설정

| 파일 | 내용 |
|---|---|
| `Containerfile` | 이미지 하나를 mlflow · api · trainer · experiments-ui가 함께 씁니다(학습과 서빙의 torch · mlflow 버전을 맞추려고). 운영 코드(`serving/api`, `model/`, `infra/mlops/experiments-ui`)를 그대로 넣고, 빌드할 때 Release에서 데이터셋 · 운영 모델을 받습니다 |
| `start.sh` | 시작 스크립트. `start.sh api`(이미지 기본) · `start.sh mlflow …` · `start.sh trainer`로 서비스를 고릅니다. AVX2가 없는 CPU에서는 PyTorch(MKL)가 죽지 않도록 `MKL_CBWR=COMPATIBLE`을 자동으로 켭니다(확인 과정은 파일 주석) |
| `bootstrap.py` | API가 뜨기 전에: DB · MLflow를 기다리고, 이미지 안의 운영 모델을 로컬 MLflow에 v1로 등록하고(운영 번호는 태그 `prod_version`), 데모 관리자를 만들고, 기본 모델을 정합니다 |
| `build_dataset.py` | 재학습 직전에 학습 서버가 실행. 기본 데이터셋에 **작업자가 재검토에서 확정한 검사 이미지**(판정 · 결함 유형 · 박스)를 더해 학습 폴더를 만듭니다 |
| `assets/assets.json` | GitHub Release `assets-v1`에서 받을 데이터셋 · 모델 목록과 sha256 |
| `assets/fetch_assets.py` | 빌드할 때 위 목록을 받아 sha256을 확인하고 이미지의 `/opt/ksdd2`에 풉니다 |
| `assets/pack_dataset.py` | **이미지에 안 들어감.** 팀이 한 번: 분류 폴더 + `coco.json`에서 로컬용 데이터셋(약 50MB)을 골라 묶고 라이선스 파일을 넣습니다 |
| `assets/pack_model.py` | **이미지에 안 들어감.** 팀이 한 번: MLflow 모델 폴더(`MLmodel`이 있는 폴더)를 묶고 `assets.json`에 넣을 항목을 출력합니다 |
| `monitoring/prometheus.yml` | Prometheus 수집 설정 (같은 Pod의 API `127.0.0.1:8000`) |
| `monitoring/grafana/` | Grafana 데이터 소스(Prometheus · 검사 이력 DB)와 대시보드 자동 등록. 대시보드 JSON은 운영 것(`infra/service/monitoring/grafana/dashboards`)을 그대로 씁니다 |

이미지 안에서는 이 파일들이 `/app/local/`(스크립트 · 모니터링 설정)과 `/opt/ksdd2/`(데이터셋 · 운영 모델)에 들어갑니다. Prometheus · Grafana 컨테이너는 공식 이미지를 쓰고, Pod가 시작할 때 init 컨테이너(`monitoring-config`)가 app 이미지 안의 이 설정을 공유 볼륨으로 복사해 넘깁니다(`infra/local/app.yaml`).

`assets/`는 app 이미지가 GitHub Release에서 받는 데이터셋 · 운영 모델을 다룹니다. 목록(`assets.json`)과 받는 도구(`fetch_assets.py`), 만드는 도구(`pack_*.py`)를 한곳에 두었습니다. Containerfile은 COPY에서 `assets.json`과 `fetch_assets.py` 두 파일만 집어 가므로 `pack_*.py`는 이미지에 들어가지 않습니다. 데이터셋(KolektorSDD2, CC BY-NC-SA)은 저장소에 넣지 않고 Release로만 받습니다.

### 기본값

로컬에서 새로 만든 값은 실행할 때 넘기지 않아도 되도록 기본값으로 두었습니다. 운영(mlops · 서비스 스택)에서 온 값은 `infra/local/app.yaml`에 그대로 둡니다. 다른 값이 필요하면 `-e`로 덮어씁니다.

| 값 | 어디에 |
|---|---|
| `INFERENCE_IMAGE_STORE=local` · `DATASET_ROOT=/work/dataset` · `PREPARE_DATASET_CMD` · `PYTHONFAULTHANDLER=1` | 이미지 ENV (`app/Containerfile`) |
| 검사 이미지 폴더 `/data/inference` | 코드 기본값 (`serving/api/image_store.py`, `app/build_dataset.py`) |
| 기본 데이터셋 `/opt/ksdd2/dataset`, 학습 서버의 DB 주소 `ksdd2-db` · 이름 `inference` | 코드 기본값 (`app/build_dataset.py`) |
| 데모 관리자 이메일 `admin@example.com` | 코드 기본값 (`app/bootstrap.py`) |
| MLflow 모델 파일 위치 · `--no-serve-artifacts` · `--workers 1` | `app/start.sh` 의 mlflow 모드 |

## web/ — nginx + 검사 화면

| 파일 | 내용 |
|---|---|
| `Containerfile` | nginx(운영과 같은 이미지) + 검사 화면(`serving/web`) |
| `default.conf.template` | nginx 설정. 시작할 때 컨테이너의 DNS 주소를 채워 `default.conf`가 됩니다 |

운영 설정([`infra/service/nginx/default.conf`](../infra/service/nginx/default.conf))과 경로 · 인증 흐름은 같고, 다음만 다릅니다.

- HTTPS 대신 HTTP(80): `localhost`는 브라우저가 안전한 주소로 봐서 로그인 쿠키(Secure)가 그대로 동작합니다.
- 전달 대상: compose 서비스 이름 대신 app 계층 Pod 이름 `ksdd2-app`.
- DNS: Docker 고정 주소 대신 컨테이너의 DNS 주소를 씁니다. app Pod를 다시 띄워 주소가 바뀌어도 따라갑니다.
