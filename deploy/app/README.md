# deploy/app — app 계층 스크립트 · 설정

app 이미지(`Containerfile.app`)에 `/app/local/`로 들어가는 파일입니다. 운영 코드(`serving/api`, `model/`)는 그대로 두고, 로컬 실행에만 필요한 준비 작업을 여기에 모았습니다.

## Pod가 시작할 때 (init 컨테이너)

| 파일 | 내용 |
|---|---|
| `assets.json` | 받을 데이터셋 · 모델 목록. SeaweedFS 버킷과 경로, 데이터셋 파일 수, 모델 sha256 |
| `fetch_s3.py` | init 컨테이너 `fetch-assets`가 실행. 위 목록대로 SeaweedFS(S3)에서 받아 볼륨 `ksdd2-assets`(`/opt/ksdd2`)에 둡니다. 이미 받았고 확인값이 맞으면 건너뜁니다 |
| `grafana.ini` | Grafana 고정 설정. init 컨테이너 `monitoring-config`가 Prometheus · Grafana 설정과 함께 공유 볼륨으로 복사합니다 |
| `fetch_assets.py` | v0.5 방식(빌드할 때 GitHub Release에서 받아 이미지에 넣음). 지금은 쓰지 않습니다 |

## 실행할 때

| 파일 | 내용 |
|---|---|
| `start-api.sh` | 추론 API 시작 스크립트. `cpu-env.sh` → `bootstrap.py` → uvicorn 순서로 실행 |
| `bootstrap.py` | DB · MLflow가 뜰 때까지 기다린 뒤, 받아 둔 운영 모델을 로컬 MLflow에 v1로 등록하고(운영 번호는 태그 `prod_version`) 관리자 계정을 만들고 기본 모델을 정합니다 |
| `cpu-env.sh` | AVX2가 없는 CPU에서만 `MKL_CBWR=COMPATIBLE`을 켭니다. 이런 CPU에서 MKL이 없는 AVX-512 코드로 빠져 검사 중 API가 죽는 문제를 막습니다(파일 주석에 확인 과정) |
| `build_dataset.py` | 재학습 직전에 학습 서버가 실행. 기본 데이터셋에 **작업자가 재검토에서 확정한 검사 이미지**(판정 · 결함 유형 · 박스)를 더해 학습 폴더를 만듭니다 |
| `prometheus.yml` | Prometheus 수집 설정 (같은 Pod의 API `127.0.0.1:8000`) |
| `grafana/` | Grafana 데이터 소스(Prometheus · 검사 이력 DB)와 대시보드 자동 등록 설정. 대시보드 JSON은 운영 것(`infra/service/monitoring/grafana/dashboards`)을 그대로 씁니다 |

## 올릴 파일을 만들 때 (한 번만)

만든 파일은 SeaweedFS 버킷에 올립니다(올리는 방법은 `build.md` 2절).

| 파일 | 내용 |
|---|---|
| `pack_dataset.py` | 분류 폴더 + `coco.json`에서 로컬용 데이터셋(약 50MB)을 골라 묶고 라이선스 파일을 넣습니다 |
| `pack_model.py` | MLflow 모델 폴더(`MLmodel`이 있는 폴더)를 묶고 `assets.json`에 넣을 항목을 출력합니다 |
