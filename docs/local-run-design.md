# 로컬 실행 설계 (3계층)

이 문서는 저장소를 받은 사람이 노트북 한 대에서 불량제로를 실행할 수 있도록 바꾼 이유와 방법을 정리합니다.
코드나 설정을 바꿀 때는 이 문서에 적은 이유 중 하나에 해당해야 하며, 이유가 없는 변경은 하지 않습니다.

## 1. 왜 바꾸는가

운영 당시 저장소는 NHN Cloud 서버 두 대, NHN Container Registry(NCR), 자가 호스팅 GitHub 러너, 사설 IP,
private Object Storage를 전제로 짜여 있었습니다. 그래서 외부 사용자가 저장소를 받아도 실행할 수 없었습니다.

**목표:** 저장소를 받은 사람이 이미지 4개(db · app · web · monitoring)를 빌드하고 실행 명령 한 줄로
운영 때와 같은 기능(로그인, 검사, 재검토, 검사 이력, 재학습, 모델 관리, 모니터링)을 직접 써 볼 수 있게 합니다.

```bash
podman build -f containers/db/Containerfile  -t localhost/ksdd2/db:v1  .
podman build -f containers/app/Containerfile -t localhost/ksdd2/app:v1 .
podman build -f containers/web/Containerfile -t localhost/ksdd2/web:v1 .
podman build -f containers/monitoring/Containerfile -t localhost/ksdd2/monitoring:v1 .
infra/local/up.sh
```

## 2. 외부 의존 항목을 어떻게 바꾸는가

| 항목 | 운영 당시 | 로컬 실행 | 이유 |
|---|---|---|---|
| 이미지 저장소 | NCR (사설) | 받은 사람이 직접 `podman build` | 레지스트리 계정 없이 소스만으로 재현하기 위해 |
| PostgreSQL | mlops 서버 (사설 IP) | db 계층 이미지 | 사설 IP에 닿을 수 없음 |
| MLflow 메타데이터 · 모델 레지스트리 | 운영 DB | db 계층의 `mlflow` DB | 위와 같음 |
| 모델 파일 | NHN Object Storage | GitHub Release에서 빌드할 때 받아 이미지에 포함 → 처음 실행할 때 로컬 MLflow에 등록 | NHN 계정은 부트캠프가 끝나면 사라져, NHN에 의존하면 지원 시점에 동작하지 않음 |
| 모델 파일 저장 · 읽기 방식 | MLflow 서버가 대신 읽고 씀(`--serve-artifacts`) | app 계층 컨테이너가 같은 볼륨(`/mlartifacts`)을 직접 읽고 씀(`--no-serve-artifacts`) | 운영은 Object Storage 키를 MLflow만 갖게 하려고 거쳤지만 로컬엔 키가 없음. 거치면 2코어에서 모델 하나 받는 데 3~4분(MLflow CPU 85%) 걸렸음 |
| 학습 데이터셋 | NHN Object Storage (이상 탐지용 · 분류용 두 벌) | 한 벌로 합친 약 50MB 데이터셋을 GitHub Release에서 빌드할 때 받아 이미지에 포함 | 위와 같은 이유 + CPU로 학습할 수 있는 크기 |
| GPU 학습 서버 | 별도 서버 (외부 URL) | app 계층 안에서 CPU로 학습 | 재학습 버튼이 동작해야 함 |
| HTTPS · 공인 IP | 서버 인증서, 공인 IP 하드코딩 | `http://localhost:8080` | localhost는 브라우저가 안전한 주소로 취급해 로그인 쿠키가 그대로 동작함. 자체 서명 인증서는 경고만 늘림 |
| Slack · 카카오 알림 | 외부 토큰 | 사용하지 않음 (코드는 운영 기록으로 유지) | 토큰 없이는 동작할 수 없음 |
| CI/CD (NCR push, 러너, 서버 배포) | GitHub Actions + 자가 호스팅 러너 | 운영 배포 워크플로는 그대로 두고(NHN 서버 · 러너가 있으면 동작), 3계층 빌드 · 실행 검증 CI를 더함 | 한 코드로 로컬과 NHN 을 함께 운용 (7절) |

## 3. 3계층 구성

```
  브라우저 ── 127.0.0.1:8080 ──▶ [web 계층]  nginx: 검사 화면, /api · /grafana 전달
                                     │  ksdd2-web-app 네트워크
                                     ▼
                               [app 계층]  추론 API · MLflow · 학습 서버 · 실험 대시보드 · Prometheus · Grafana
                                     │  ksdd2-app-db 네트워크
                                     ▼
                               [db 계층]   PostgreSQL (mlflow DB, inference DB)
```

- 계층마다 Pod 하나로 실행합니다(`podman kube play`). 같은 계층 안의 컨테이너는 localhost로 통신합니다.
- 네트워크는 web ↔ app, app ↔ db 두 개로 나눕니다. web 계층은 DB에 닿을 수 없습니다. 운영 때 Public/Private 서브넷으로 나눴던 구조를 로컬에서도 같은 원칙으로 보여 주기 위해서입니다.
- 바깥에 여는 포트는 모두 `127.0.0.1`에만 엽니다: 검사 화면 8080, MLflow 5000, 실험 대시보드 8502.
- 학습 서버(8100)와 Prometheus(9090)는 app Pod 안에서만 엽니다. 학습 서버는 추론 API만 호출하면 되기 때문입니다.

### 이미지 4개

| 이미지 | 내용 | 이유 |
|---|---|---|
| `db` | PostgreSQL 16 + 스키마 SQL + 초기화 스크립트 | 처음 실행할 때 DB와 계정을 자동으로 만들기 위해 |
| `app` | Python 3.11 + CPU PyTorch + 추론 API · 학습 · MLflow · 실험 대시보드 코드, 데이터셋, 모델 파일, 모니터링 설정 | 학습과 서빙이 같은 torch · mlflow 버전을 써야 학습한 모델을 그대로 불러올 수 있음. 서비스마다 이미지를 나누면 빌드가 6번이 되고 버전이 어긋날 수 있음 |
| `web` | nginx + 검사 화면 정적 파일 + nginx 설정 | 운영과 같은 경로(`/api`, `/grafana`)로 전달 |
| `monitoring` | Grafana 공식 이미지 + Prometheus 실행 파일 + `GF_*` 설정 | 두 컨테이너가 이미지 하나를 함께 쓰고 실행 모드(`start.sh grafana` · `prometheus`)로 나눔. 실행 인자 · 설정을 매니페스트 밖으로 빼기 위해 |

Prometheus와 Grafana는 운영 당시 버전(`v3.15.1`, `13.3.0`)을 고정해 monitoring 이미지 하나로 만들고, 컨테이너는 따로 띄웁니다.
수집 설정과 대시보드는 app 이미지에 넣어 두고, Pod 시작 시 init 컨테이너가 공유 볼륨으로 복사합니다.

## 4. 데이터셋과 모델 (GitHub Release)

- **데이터셋을 한 벌로 합침:** 운영 때는 이상 탐지용(`normal/`, `anomaly/`)과 결함 분류용(`정상/`, 유형 폴더 4개, 박스 `coco.json`)을 따로 보관했지만, 들어 있는 이미지는 같습니다. 두 벌을 따로 관리하면 한쪽만 고쳤을 때 두 모델이 다른 데이터로 학습하므로, 분류 모델 구조 한 벌만 두고 이상 탐지용 모양은 학습 직전에 만듭니다(5절).
- **결함마스크(`_GT`)는 넣지 않음:** 분류 모델의 정답은 WISE AIOps로 그린 박스(`LABEL_TYPE: bbox`)이고, 두 유형이 섞인 이미지의 박스 유형도 `coco.json`에 박스마다 들어 있는 결함 분류로 정합니다. 그래서 학습 코드(`model/분류 모델/data.py`)가 박스만 쓸 때는 마스크를 요구하지 않도록 고쳤습니다(마스크로 학습하는 설정은 그대로 동작).
- **크기:** 결함 이미지는 모두 넣고(유형별 장 수가 적어 줄이면 분류 학습이 안 됨), 정상 이미지는 시드 42로 일부만 골라 약 50MB로 맞춥니다.
- **공개 범위와 라이선스:** 원본 KolektorSDD2(CC BY-NC-SA 4.0)를 가공한 데이터이므로 같은 라이선스와 출처 · 변경 내용을 압축 파일 안에 넣어 배포합니다. 결함 유형은 원저작자에게 문의해 받은 공식 분류(공개되지 않은 자료)를 바탕으로 팀이 묶은 것이며, 이 사실도 함께 적습니다.
- **모델:** 운영에서 쓰던 이상 탐지 모델과 결함 분류 모델을 MLflow 모델 폴더째 묶어 Release에 올립니다. 넣는 모델은 README의 최종 모델인 이상 탐지 운영 v5와, 그 짝인 결함 분류 운영 v2입니다. 로컬에는 모델마다 하나씩만 있으므로 운영 번호를 맞추지 않고 둘 다 **v1**로 등록합니다. 운영 번호는 버전 태그 `prod_version`에 남깁니다. 로컬에서 재학습한 모델은 v2부터 로컬에만 저장됩니다.
- **받는 방법과 검증:** 파일 주소와 sha256은 `containers/app/assets/assets.json` 한 곳에 적습니다. app 이미지를 빌드할 때 받아서 해시를 확인하므로, 누가 빌드해도 같은 데이터와 모델을 쓰고 빌드 후에는 인터넷 없이 실행됩니다.
- **Release 파일 만들기:** `containers/app/assets/pack_dataset.py`(이미지 크기와 결함 이미지마다 박스가 있는지 학습 코드와 같은 검사를 한 뒤 묶음), `containers/app/assets/pack_model.py`로 만들고 해시를 출력합니다(팀이 한 번만 실행).

## 5. 검사 이미지로 재학습하기

운영 때는 검사 이미지를 저장하면 Object Storage 비용이 계속 늘어서 저장하지 않았습니다. 로컬에서는 검사 이미지를 저장하고, 작업자가 확정한 이미지만 재학습에 씁니다.

1. **저장:** 검사할 때 추론 API가 원본 이미지를 `<요청 ID>.png`로 app 계층 볼륨에 저장합니다(`INFERENCE_IMAGE_STORE=local`, 운영 기본값은 저장 안 함).
2. **라벨:** 작업자가 재분류한 판정 · 결함 유형 · 박스는 이미 검사 이력 DB(`inference_requests.review_status`, `reviewed_label`, `reviewed_defect_type`, `reviewed_boxes`)에 저장되므로 새 테이블을 만들지 않습니다. 요청 ID로 이미지와 이어집니다.
3. **어떤 이미지를 쓰는가:** 작업자가 확정한(`review_status = 'finalized'`) 이미지만 씁니다. 모델이 혼자 판정한 이미지까지 넣으면 모델이 자신의 오류를 다시 학습하기 때문입니다.
4. **학습 폴더 만들기:** 재학습을 시작하면 학습 직전에 `containers/app/build_dataset.py`가 학습 폴더를 새로 만들고, 모델마다 "기본 몇 장 + 작업자 확정 몇 장"을 학습 로그에 남깁니다.
   - 이상 탐지: `정상/` → `normal/`, 유형 폴더 4개를 합친 것(같은 이미지는 한 장) → `anomaly/`. 작업자가 정상으로 확정한 이미지(모델이 불량으로 잘못 본 정상)는 `normal/`, 결함으로 확정한 이미지는 `anomaly/`에 더합니다.
   - 결함 분류: 기본 데이터셋 그대로 + 작업자가 고른 유형 폴더에 이미지를 넣고, 작업자가 그린 박스를 그 유형으로 `coco.json`에 더합니다. 박스가 없는 확정 결함은 분류 학습에서 뺍니다(학습 코드가 결함 이미지마다 박스를 요구).
5. **CPU 학습 설정:** 이상 탐지는 파인튜닝을 끄고 coreset 후보 수를 줄입니다(이미지 안에서만, 원본 설정은 그대로). 결함 분류는 운영 모델과 같은 조건으로 재학습하도록 원본 설정(최대 60에폭 · 조기 종료 15 · 배치 8)을 그대로 씁니다. 그래서 CPU에서는 오래 걸리고(2코어 기준 에폭당 약 12분) 메모리가 8GB 정도 필요합니다. 테스트 중 한때 5에폭 · 배치 4로 줄였다가 되돌렸습니다.

## 6. 팀원 `local-3tier` 브랜치와의 관계

팀원이 같은 목표(3계층 로컬 실행)로 먼저 만든 브랜치입니다. 두 브랜치는 **대상이 다릅니다.** `local-3tier`는 데이터셋과 모델을 팀에서 따로 받은 **팀원**이 VM에서 운영처럼 띄우는 구성(HTTPS, rootless 준비 스크립트, 운영 도구 명령)이고, 이 브랜치는 아무것도 없는 **외부 사람**이 clone만으로 띄우는 구성(GitHub Release, 이미지 3개)입니다. 2026-11-29 기준으로 비교했습니다.

**가져온 것**
- db · app · web 3계층 구분과 계층별 네트워크 분리(web은 DB에 닿지 않음)
- DB 초기화 방식: 빈 데이터 폴더로 처음 뜰 때 `inference` DB를 만들고 스키마를 순서대로 적용
- 실행할 때마다 검사 이력 DB를 지금 코드에 맞추기(`upgrade.sh` 방식): 이미 쓰던 DB에도 나중에 추가된 SQL(005)을 적용 → `infra/local/up.sh`
- 실행 전 점검과 계층별 진행 표시(점 · 걸린 시간 · 실패하면 그 컨테이너의 마지막 로그, 단계별 로그 파일) → `infra/local/up.sh`
- Grafana 작업자 대시보드(`worker-dashboard.json`)와, 관리자 탭에 `backend-flow.json`을 uid만 바꿔 쓰는 방식: 검사 화면의 모니터링 탭이 이 uid로 대시보드를 부름
- nginx resolver를 컨테이너 DNS 주소로 채우는 템플릿(Docker와 Podman 모두 동작)
- 학습 코드 `config.py`의 `DATASET_ROOT` 덮어쓰기(이상 탐지 · 결함 분류): 팀 학습 코드를 거의 건드리지 않고 학습 폴더만 바꿀 수 있음

**다르게 한 것과 이유**

| 항목 | `local-3tier` | 이 브랜치 | 이유 |
|---|---|---|---|
| 실행 도구 | `podman-compose` 또는 `docker compose` + `scripts/local.sh` | Podman 기본 `kube play` | 따로 설치할 도구가 없게. 처음 크로스 테스트 때 podman-compose 가 중간에 실패하면 web 계층이 뜨지 않았음 |
| 데이터셋 · 모델 | 팀에서 직접 전달(공개하지 않음) | GitHub Release(약 50MB 데이터셋 + 운영 모델 2개, sha256 확인) | 외부 사람이 받을 방법이 있어야 함. 데이터셋은 CC BY-NC-SA 4.0 이라 출처 · 라이선스를 넣으면 비상업 재배포 가능 |
| 이상 탐지 모델 | 11/24 웹 재학습 모델(운영 v7). 운영 DB 기록 없이 버킷만 보고 고름 | README 최종 모델 운영 v5(AP 0.982) | MLflow DB 백업(11/24)을 복원해 버전 · 폴더 · 태그를 확인함(`ui_selectable` 짝: 이상 탐지 v3=v5와 같은 모델 + 분류 v2) |
| 접속 | HTTPS 자체 서명 인증서 `:8443` | HTTP `localhost:8080` | localhost 는 브라우저가 안전한 주소로 봐서 로그인 쿠키가 그대로 동작하고, 인증서 경고가 없음 |
| 모델 파일 읽기 | MLflow 를 거침(`--serve-artifacts`) | 같은 볼륨을 직접 읽음 | 2코어에서 거치면 모델 하나에 3~4분(8절) |
| 실험 대시보드 · 운영 구성 | 실험 대시보드, 카카오 중계, 운영 CI/CD 를 삭제 | 실험 대시보드는 실행하고, 운영 배포 구성(compose · 워크플로)은 그대로 둠 | 한 코드로 로컬과 NHN 을 함께 운용하기 위해 (7절) |

8절의 문제 중 MLflow 경유 로딩 지연과 AVX2 없는 CPU의 MKL 크래시는 `local-3tier`에도 해당하므로 팀원에게 공유합니다.

## 7. 운영 배포와 함께 운용하기

- `infra/`의 compose 파일과 모니터링 · 알림 코드는 운영 당시 구성 그대로 둡니다. 로컬 실행에서도 DB 스키마(`infra/mlops/db/*.sql`), Grafana 대시보드, 실험 대시보드 코드는 같은 파일을 그대로 씁니다.
- 운영 배포 워크플로(`deploy`, `ncr-check`, `runner-check`, `train`)와 `deploy_stack.sh`는 원래 자리(`.github/`)에 그대로 둡니다. 처음에는 기록 폴더로 옮겼지만, 로컬용과 NHN용을 따로 두지 않고 **한 코드로 어느 환경에서든 같게 동작하도록** 운용하기로 해서 되돌렸습니다. 공통 코드의 로컬 전용 동작은 환경변수로만 켜지고(검사 이미지 저장, 학습 폴더, 학습 데이터 준비), 운영 학습 방식이 달라지는 것은 설정으로 나눴습니다(결함 분류 `BOX_COLOR_SOURCE`: 운영 `mask`, 로컬 이미지 `category`). 운영 당시 상태 그대로의 저장소는 태그 `v1.0-operated`에서 볼 수 있습니다.
- main CI는 기존 테스트(`ci.yaml`)에 더해, 받은 사람과 같은 방법으로 이미지 4개를 빌드하고 실행해 확인하는 워크플로를 둡니다. README의 실행 방법이 실제로 동작하는지 PR마다 확인하기 위해서입니다.

## 8. 직접 실행해 보며 고친 것

4GB 메모리 · 2코어(Ivy Bridge, AVX2 없음) 가상머신에서 받은 사람과 같은 순서로 실행해 보며 찾은 문제와 고친 방법입니다.

| 증상 | 원인 | 고친 방법 |
|---|---|---|
| 검사 결과가 검사 이력에 저장되지 않음 | 추론 API는 `detector_results.threshold`를 저장하는데 스키마 SQL(001~004)에 이 컬럼이 없었음(운영 DB에는 수동으로 추가돼 있던 것으로 보임) | `005_detector_threshold.sql` 추가 (`ADD COLUMN IF NOT EXISTS`라 운영 DB에도 안전) |
| 재학습한 모델을 API가 불러오지 못함 | MLflow DB 드라이버를 psycopg(v3)로 바꾸자 모델 버전 조회 SQL이 `integer = character varying`으로 실패 | 운영과 같은 psycopg2로 되돌림 |
| 결함 분류 재학습이 강제 종료(exit 137) | 배치 8에서 학습 프로세스가 2GB를 넘어 메모리 부족 | MLflow 작업 프로세스 1개로 메모리 절약. 배치는 운영과 같게 8로 두고 결함 분류 재학습 권장 메모리를 8GB로 안내(테스트 중 배치 4로 줄였다가 되돌림) |
| 실행 직후 로그인까지 502 | API가 기본 모델을 다 불러올 때까지 요청을 받지 않음 | 모델을 모두 백그라운드에서 불러오고, 검사만 "모델 준비 중"(503)으로 답함 |
| "선택 모델을 불러오는 중"이 5분 넘게 이어지다 시간 초과 | ① 화면이 기본 모델과 같은 조합을 따로 준비해 달라고 해서 같은 모델을 두 번 받음 ② 모델 파일을 MLflow 서버를 거쳐 받아 2코어에서 모델 하나에 3~4분 | ① 모델 주소마다 잠금을 두어 한 번만 받음 ② 모델 파일을 볼륨에서 직접 읽음(`--no-serve-artifacts`). 233초 → 14초 |
| 실제 이미지로 검사하면 API가 소리 없이 죽음 | 이 CPU에서 MKL이 이상 탐지 점수 계산(`torch.cdist`)의 제곱근을 AVX-512 코드로 실행(invalid opcode). faulthandler와 심볼 조회로 위치를 찾고, 죽는 입력을 저장해 새 프로세스에서 재현 | AVX2가 없는 CPU에서만 `MKL_CBWR=COMPATIBLE` (`containers/app/start.sh`). AVX2 이상 CPU는 아무것도 바꾸지 않음 |
| 처음 실행할 때 API가 `eval: 🏃: not found`로 죽음 | MLflow가 모델을 등록하며 표준 출력에 `🏃 View run …`을 찍어, 시작 스크립트(`start.sh api`)가 `eval`하는 출력에 섞임 | `bootstrap.py`에서 작업 중 표준 출력을 표준 오류로 돌리고 export 한 줄만 내보냄 |
| 고친 뒤에도 팀원 첫 실행에서 같은 오류 | `git pull`만 하고 `--build` 없이 실행해, 고치기 전 코드로 만든 이미지가 그대로 뜸(이미지 안의 코드는 빌드할 때 들어감) | 빌드할 때 이미지에 커밋 라벨(`org.opencontainers.image.revision`)을 붙이고, `up.sh` 점검에서 지금 커밋과 다르면(문서 · CI 설정만 바뀐 경우 제외) 실행하지 않고 `--build`를 안내 |
