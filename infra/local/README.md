# infra/local — 로컬 3계층

노트북 한 대에서 불량제로를 실행하기 위한 Podman 구성입니다. 운영에서는 NHN Cloud 서버 두 대([`../mlops/`](../mlops/) · [`../service/`](../service/))와 사설 네트워크를 썼지만, 여기서는 같은 기능을 **db · app · web 3계층**(Pod 3개)으로 다시 묶었습니다. 따라 하기용 안내는 [`build.md`](../../build.md), 왜 이렇게 바꿨는지는 [로컬 실행 설계](../../docs/local-run-design.md)에 있습니다.

```bash
# 저장소 최상위에서
infra/local/up.sh --build      # 점검 → 이미지 3개 빌드 → Pod 3개를 띄우고 계층마다 준비될 때까지 확인
infra/local/up.sh              # 빌드 없이 실행 (이미 빌드한 이미지로)
infra/local/down.sh            # 종료 (데이터 유지) · --volumes 를 붙이면 처음 상태로
```

계층마다 이미지(`Containerfile`), Pod 매니페스트(`*.yaml`), 그 계층이 쓰는 설정이 한 폴더에 있습니다. 이미지는 저장소 여러 곳의 파일을 가져가므로 빌드 기준 폴더는 저장소 최상위입니다(`podman build -f infra/local/app/Containerfile .`).

## 공통

| 파일 | 내용 |
|---|---|
| `up.sh` | 실행 스크립트. 이미지 빌드(`--build`, 하나씩 차례로, 옛 이미지 정리), 실행 전 점검(Podman 버전, 이미지와 지금 코드의 커밋 비교, 디스크, 메모리, CPU, 포트), 계층별 진행 표시, 검사 이력 DB 스키마 맞추기(이미 쓰던 DB에도 005 적용)까지 합니다. 단계별 출력은 저장소 최상위의 `logs/`에 남습니다 |
| `down.sh` | 종료 스크립트. web → app → db 순서로 내립니다 |
| `demo-config.yaml` | 로컬 전용 데모 값(DB 계정 · 비밀번호, 데모 관리자 비밀번호 등). 운영 비밀값이 아닙니다 |

## db/ — PostgreSQL

| 파일 | 내용 |
|---|---|
| `Containerfile` | PostgreSQL 16 + 운영과 같은 스키마 SQL(`infra/mlops/db/001~005`) |
| `db.yaml` | Pod `ksdd2-db`. 바깥 포트는 열지 않습니다 |
| `10-inference.sh` | **빈 데이터 폴더로 처음 뜰 때 한 번** 실행: 검사 이력용 `inference` DB를 만들고 스키마를 적용한 뒤 Grafana 읽기 계정의 비밀번호를 정합니다. MLflow용 `mlflow` DB는 공식 이미지가 `POSTGRES_DB`로 만듭니다 |

스키마를 처음부터 다시 적용하려면 `infra/local/down.sh --volumes`로 DB 볼륨을 비웁니다. 이미 쓰던 DB에는 해당 SQL만 직접 실행합니다.

## app/ — 추론 API · MLflow · 학습 서버 · 실험 대시보드 · 모니터링

| 파일 | 내용 |
|---|---|
| `Containerfile` | 이미지 하나를 mlflow · api · trainer · experiments-ui가 함께 씁니다(학습과 서빙의 torch · mlflow 버전을 맞추려고). 운영 코드(`serving/api`, `model/`, `infra/mlops/experiments-ui`)를 그대로 넣고, 빌드할 때 Release에서 데이터셋 · 운영 모델을 받습니다 |
| `app.yaml` | Pod `ksdd2-app`. 컨테이너 6개(위 4개 + Prometheus · Grafana 공식 이미지)와 볼륨 |
| `start.sh` | 시작 스크립트. `start.sh api`(이미지 기본) · `start.sh mlflow …` · `start.sh trainer`로 서비스를 고릅니다. AVX2가 없는 CPU에서는 PyTorch(MKL)가 죽지 않도록 `MKL_CBWR=COMPATIBLE`을 자동으로 켭니다(확인 과정은 파일 주석) |
| `bootstrap.py` | API가 뜨기 전에: DB · MLflow를 기다리고, 이미지 안의 운영 모델을 로컬 MLflow에 v1로 등록하고(운영 번호는 태그 `prod_version`), 데모 관리자를 만들고, 기본 모델을 정합니다 |
| `build_dataset.py` | 재학습 직전에 학습 서버가 실행. 기본 데이터셋에 **작업자가 재검토에서 확정한 검사 이미지**(판정 · 결함 유형 · 박스)를 더해 학습 폴더를 만듭니다 |
| `monitoring/prometheus.yml` | Prometheus 수집 설정 (같은 Pod의 API `127.0.0.1:8000`) |
| `monitoring/grafana/` | Grafana 데이터 소스(Prometheus · 검사 이력 DB)와 대시보드 자동 등록. 대시보드 JSON은 운영 것(`infra/service/monitoring/grafana/dashboards`)을 그대로 씁니다 |

로컬에서 새로 만든 값은 실행할 때 넘기지 않아도 되도록 기본값으로 두었습니다. 운영(mlops · 서비스 스택)에서 온 값은 `app.yaml`에 그대로 둡니다. 다른 값이 필요하면 `-e`로 덮어씁니다.

| 값 | 어디에 |
|---|---|
| `INFERENCE_IMAGE_STORE=local` · `DATASET_ROOT=/work/dataset` · `PREPARE_DATASET_CMD` · `PYTHONFAULTHANDLER=1` | 이미지 ENV (`Containerfile`) |
| 검사 이미지 폴더 `/data/inference` | 코드 기본값 (`serving/api/image_store.py`, `build_dataset.py`) |
| 기본 데이터셋 `/opt/ksdd2/dataset`, 학습 서버의 DB 주소 `ksdd2-db` · 이름 `inference` | 코드 기본값 (`build_dataset.py`) |
| 데모 관리자 이메일 `admin@example.com` | 코드 기본값 (`bootstrap.py`) |
| MLflow 모델 파일 위치 · `--no-serve-artifacts` · `--workers 1` | `start.sh mlflow` |

## web/ — nginx + 검사 화면

| 파일 | 내용 |
|---|---|
| `Containerfile` | nginx(운영과 같은 이미지) + 검사 화면(`serving/web`) |
| `web.yaml` | Pod `ksdd2-web`. 바깥에 열리는 곳은 여기뿐입니다(`127.0.0.1:8080`) |
| `default.conf.template` | nginx 설정. 시작할 때 컨테이너의 DNS 주소를 채워 `default.conf`가 됩니다 |

운영 설정([`infra/service/nginx/default.conf`](../service/nginx/default.conf))과 경로 · 인증 흐름은 같고, 다음만 다릅니다.

- HTTPS 대신 HTTP(80): `localhost`는 브라우저가 안전한 주소로 봐서 로그인 쿠키(Secure)가 그대로 동작합니다.
- 전달 대상: compose 서비스 이름 대신 app 계층 Pod 이름 `ksdd2-app`.
- DNS: Docker 고정 주소 대신 컨테이너의 DNS 주소를 씁니다. app Pod를 다시 띄워 주소가 바뀌어도 따라갑니다.

## assets/ — GitHub Release 자산 (데이터셋 · 운영 모델)

| 파일 | 언제 | 내용 |
|---|---|---|
| `assets.json` | 빌드할 때 | Release `assets-v1`에서 받을 데이터셋 · 모델 목록과 sha256 |
| `fetch_assets.py` | 빌드할 때 | 위 목록을 받아 sha256을 확인하고 이미지의 `/opt/ksdd2`에 풉니다 |
| `pack_dataset.py` | 팀이 한 번 | 분류 폴더 + `coco.json`에서 로컬용 데이터셋(약 50MB)을 골라 묶고 라이선스 파일을 넣습니다 |
| `pack_model.py` | 팀이 한 번 | MLflow 모델 폴더(`MLmodel`이 있는 폴더)를 묶고 `assets.json`에 넣을 항목을 출력합니다 |

## 네트워크

| 네트워크 | 연결 | 이유 |
|---|---|---|
| `ksdd2-app-db` (192.168.210.0/24) | app ↔ db | DB는 app 계층만 접근 |
| `ksdd2-web-app` (192.168.220.0/24) | web ↔ app | web 계층은 DB에 닿지 않음. nginx는 고정 주소 192.168.220.10 (Grafana가 이 주소에서 온 인증 헤더만 믿음) |

포트는 모두 `127.0.0.1`에만 열립니다(8080 검사 화면, 5000 MLflow, 8502 실험 대시보드).
