# 불량제로 로컬 실행 가이드

이 저장소를 받아 **노트북 한 대에서 불량제로를 빌드하고 실행하는 방법**입니다. 명령을 위에서부터 순서대로 따라 하면 됩니다. 받은 뒤에는 `infra/local/up.sh --build` 한 번으로 빌드부터 실행까지 합니다.

- 구성: db · app · web 3계층(Podman Pod 3개). 운영 때 쓰던 최종 모델(이상 탐지 · 결함 분류)과 데이터셋이 이미지에 들어가 실행 직후 바로 검사할 수 있습니다.
- 왜 이렇게 구성했는지는 [로컬 실행 설계](docs/local-run-design.md), 프로젝트 전체 소개는 [README](README.md)에 있습니다.

---

## 1. 준비

| 항목 | 기준 |
|---|---|
| Podman | 4.9 이상 (Docker가 아니라 Podman의 `kube play`를 씁니다) |
| 메모리 | 4GB 이상 (검사 · 이상 탐지 재학습). **결함 분류 재학습은 8GB 권장** (운영과 같은 배치 8) |
| 디스크 | 여유 15GB 정도 (app 이미지에 PyTorch가 들어갑니다) |
| 인터넷 | 빌드할 때만 (기반 이미지 · 패키지 · GitHub Release의 데이터셋과 모델) |

**확인한 환경:** Rocky Linux 가상머신(2코어 · 4GB, AVX2 없는 CPU), GitHub Actions `ubuntu-24.04`(Podman 4.9.3). macOS · Windows는 아직 확인하지 않았습니다.

### Podman 설치

```bash
# Rocky Linux · RHEL · Fedora
sudo dnf install -y podman

# Ubuntu 24.04 이상 (22.04의 기본 패키지는 3.4라 4.9 이상을 따로 설치해야 합니다)
sudo apt-get update && sudo apt-get install -y podman

podman --version   # 4.9 이상인지 확인
```

macOS · Windows는 [Podman Desktop](https://podman-desktop.io/)이나 `podman machine`으로 리눅스 가상머신을 만들어 씁니다. 가상머신의 기본 메모리(2GB)로는 부족하니 늘려 주세요.

```bash
podman machine init --cpus 2 --memory 6144 --disk-size 40
podman machine start
```

---

## 2. 받기

```bash
git clone -b 3tier/main https://github.com/1230seongjun/ksdd2-mlops.git
cd ksdd2-mlops
```

> `-b 3tier/main`를 꼭 붙여 주세요. 기본 브랜치(`main`)는 운영 당시 상태라 로컬 실행 파일이 없습니다.

---

## 3. 빌드하고 실행 (명령 한 번)

저장소 최상위에서 실행합니다.

```bash
infra/local/up.sh --build
```

점검 → 이미지 4개 빌드 → db · app · web 실행까지 한 번에 합니다. 기다리는 동안 점(`.`)이 찍히고, 단계가 끝나면 걸린 시간이 나옵니다. 빌드가 실패하거나 실행 중 컨테이너가 죽으면, 그 로그의 끝부분을 보여 주고 멈춥니다. 단계별 자세한 출력은 저장소의 `logs/`에 남습니다.

```text
[0/3] 점검      Podman 버전 · 저장 드라이버 · 디스크 · 메모리 · CPU(AVX2) · 포트 · SELinux · linger
[빌드]          db 이미지 → app 이미지 → web 이미지 (하나씩 차례로)
[1/3] DB 계층   네트워크 → Pod 실행 → PostgreSQL 준비 → 검사 이력 DB 스키마 맞추기
[2/3] app 계층  Pod 실행 → MLflow → 추론 API(처음에는 운영 모델 등록 포함) → 학습 서버
[3/3] web 계층  Pod 실행 → 검사 화면 → nginx → 추론 API
[완료]          모델 불러오기 확인 · 컨테이너 상태 · 접속 주소
```

마지막에 `✓ 모델 불러오기 — 바로 검사할 수 있습니다`가 나오면 준비가 끝난 것입니다. 처음 실행하면 app 계층이 이미지 안의 운영 모델 2개를 로컬 MLflow에 v1로 등록하고, 데모 관리자 계정을 만든 뒤 모델을 불러옵니다.

| 이미지 | 내용 | 빌드 시간(참고) |
|---|---|---|
| `db` | PostgreSQL 16 + 검사 이력 스키마 | 1분 이내 |
| `app` | Python 3.11 + CPU PyTorch + 추론 API · MLflow · 학습 서버 · 실험 대시보드, GitHub Release에서 받은 데이터셋(약 50MB) · 모델 2개(약 210MB). 받은 파일은 sha256으로 확인합니다 | 처음 수 분~수십 분 (인터넷 속도에 따라) |
| `web` | nginx + 검사 화면 | 1분 이내 |

- **빌드 순서:** 이미지는 동시에 빌드하지 않고 하나씩 빌드합니다. 동시에 하면 디스크와 메모리를 한꺼번에 써서 작은 VM에서 실패하기 쉽기 때문입니다.
- **다시 빌드할 때:** 바뀌지 않은 단계는 빌드 캐시를 써서 금방 끝나고, 다시 빌드하기 전의 옛 이미지는 끝에서 자동으로 지웁니다.

<details>
<summary>빌드와 실행을 따로 하고 싶을 때</summary>

`--build`는 아래 명령을 차례로 실행하는 것과 같습니다. `--label`은 이미지를 어느 커밋으로 빌드했는지 남기는 것으로, `infra/local/up.sh`가 실행 전에 지금 코드와 비교합니다. 빼고 빌드하면 점검에서 "커밋 기록 없음"으로 멈춥니다.

```bash
REV=$(git rev-parse HEAD)
podman build --label org.opencontainers.image.revision=$REV -f containers/db/Containerfile  -t localhost/ksdd2/db:v1  .
podman build --label org.opencontainers.image.revision=$REV -f containers/app/Containerfile -t localhost/ksdd2/app:v1 .
podman build --label org.opencontainers.image.revision=$REV -f containers/web/Containerfile -t localhost/ksdd2/web:v1 .
podman build --label org.opencontainers.image.revision=$REV -f containers/monitoring/Containerfile -t localhost/ksdd2/monitoring:v1 .
infra/local/up.sh
```

</details>

---

## 4. 다시 실행하기 · 준비 확인

이미 빌드한 이미지로 다시 띄울 때(종료 후 다시 켤 때, `infra/local/`의 Pod 매니페스트(`*.yaml`)만 바뀌었을 때)는 빌드 없이 실행합니다.

```bash
infra/local/up.sh            # 점검 → 실행 (빌드 안 함)
infra/local/up.sh --check    # 점검만
podman images | grep ksdd2   # 빌드된 이미지 확인
```

나중에 모델 준비 상태만 확인할 때:

```bash
curl -s http://localhost:8080/api/health; echo
# {"status":"ok","model_loaded":true,"classifier_loaded":true} 이면 검사할 수 있습니다
```

---

## 5. 접속

| 주소 | 내용 |
|---|---|
| http://localhost:8080 | 검사 화면 — 데모 관리자 `admin@example.com` / `localdemo-admin` |
| http://localhost:8080/grafana/ | 모니터링 대시보드 (검사 화면에 로그인한 뒤) |
| http://localhost:5000 | MLflow (실험 기록 · 모델 Registry) |
| http://localhost:8502 | 실험 비교 대시보드 |

포트는 보안을 위해 모두 `127.0.0.1`(실행한 컴퓨터 자신)에만 열립니다. **가상머신이나 원격 서버에서 실행했다면** 내 PC에서 SSH 터널을 열고 내 PC 브라우저로 접속합니다.

```bash
# 내 PC의 터미널(PowerShell도 같음)에서. 이 창을 열어 둔 동안 터널이 유지됩니다
ssh -L 8080:127.0.0.1:8080 -L 5000:127.0.0.1:5000 -L 8502:127.0.0.1:8502 <계정>@<서버 주소> -p <SSH 포트>
```

---

## 6. 해 볼 것

### 검사

검사용 이미지(KSDD2, 가로 184 × 세로 597 PNG)는 app 이미지 안에 들어 있어 이렇게 꺼낼 수 있습니다.

```bash
mkdir -p samples && podman cp ksdd2-app-trainer:/opt/ksdd2/dataset/. samples/
ls samples   # 정상/  갈적색결함/  청색 결함/  표면 결함/  흑색 결함/  coco.json
```

검사 화면의 **이미지 검사** 탭에서 이미지를 추가하고(폴더째 끌어 놓아도 됨) 검사를 실행합니다. 이상 탐지가 불량으로 판정하면 결함 분류가 유형 · 위치 박스 · 확신도를 붙입니다.

### 재검토

불량으로 판정했는데 결함 위치(박스)나 유형을 찾지 못한 결과는 재검토 대기로 갑니다. 작업자가 정상 · 불량과 결함 유형 · 박스를 정해 확정합니다. 저장됐는지 확인:

```bash
podman exec ksdd2-db-postgres psql -U mlflow -d inference -c "
SELECT id, prediction, review_status, reviewed_label, reviewed_defect_type,
       jsonb_array_length(reviewed_boxes) AS boxes, reviewed_at
FROM inference_requests WHERE review_status <> 'not_required'
ORDER BY reviewed_at DESC NULLS LAST LIMIT 10;"
```

`review_status`가 `finalized`인 것만 재학습에 쓰입니다.

### 재학습

관리자로 로그인 → **재학습** 탭 → 모델(**이상 탐지** 또는 **결함 분류**) 선택 → "MLflow 모델 버전 등록" 체크 → **학습 시작**.

- 기본 데이터셋에 **작업자가 확정한 검사 이미지**를 더해 CPU로 학습합니다. 학습 로그 위쪽에 `기본 N장 + 작업자 확정 M장`이 나옵니다.
- 이상 탐지는 2코어 기준 몇 분 걸립니다(CPU에 맞게 파인튜닝을 끔).
- 결함 분류는 운영과 같은 설정(최대 60에폭, 15에폭 동안 개선이 없으면 조기 종료, 배치 8)으로 학습합니다. CPU라 2코어 기준 에폭당 약 12분, 끝까지 돌면 10시간 이상 걸리고 메모리가 8GB 정도 필요합니다.
- 끝나면 로컬 MLflow에 v2, v3 … 로 등록됩니다. 새 모델로 검사하려면:

```bash
podman restart ksdd2-app-api
```

> **알려진 한계:** 위에서 꺼낸 검사용 이미지는 학습 데이터셋에 들어 있는 이미지입니다. 그래서 이 이미지를 재검토해 재학습하면 "새 데이터"가 아니라 같은 이미지가 한 번 더 들어갑니다. 학습에 쓰지 않은 별도 샘플 세트와 재학습 시 중복 제외를 추가할 예정입니다.

---

## 7. 상태 확인 명령

```bash
podman pod ps                                           # Pod 3개 (ksdd2-db · ksdd2-app · ksdd2-web)
podman ps --format "{{.Names}}  {{.Status}}"            # 컨테이너별 상태
podman logs ksdd2-app-api 2>&1 | grep -E "bootstrap|MKL_CBWR|Model loaded"
podman logs --tail 50 ksdd2-app-trainer                 # 학습 서버
podman stats --no-stream                                # CPU · 메모리
```

컨테이너 이름은 `<Pod>-<컨테이너>` 형태입니다: `ksdd2-db-postgres`, `ksdd2-app-api`, `ksdd2-app-mlflow`, `ksdd2-app-trainer`, `ksdd2-app-experiments-ui`, `ksdd2-app-prometheus`, `ksdd2-app-grafana`, `ksdd2-web-nginx`.

---

## 8. 종료 · 초기화

```bash
infra/local/down.sh              # 종료. 검사 이력 · 학습한 모델 · 검사 이미지는 볼륨에 남아 다음 up.sh 때 그대로 씀
infra/local/down.sh --volumes    # 볼륨까지 지워 처음 상태로
```

완전히 지우려면(이미지 · 네트워크까지):

```bash
infra/local/down.sh --volumes
podman network rm ksdd2-app-db ksdd2-web-app
podman rmi localhost/ksdd2/db:v1 localhost/ksdd2/app:v1 localhost/ksdd2/web:v1
```

---

## 9. 코드를 받아 다시 반영하기

```bash
git pull
infra/local/up.sh --build        # 바뀐 이미지만 실제로 다시 빌드되고(나머지는 캐시), Pod를 다시 띄움 (데이터는 유지)
```

- Pod 매니페스트(`infra/local/*.yaml`)만 바뀌었으면 빌드 없이 `infra/local/up.sh`만 실행하면 됩니다.
- DB 스키마: `up.sh`가 실행할 때마다 검사 이력 DB를 지금 코드에 맞춥니다(005 임계값 컬럼). 그 밖에 초기화 SQL이 바뀌면 `infra/local/down.sh --volumes`로 DB를 새로 만들어야 반영됩니다.

---

## 10. 문제 해결

| 증상 | 원인 · 해결 |
|---|---|
| `[0/3] 점검`에서 멈춤 | 화면의 ✗ 줄에 원인과 해결 명령이 나옵니다(이미지 없음 → `infra/local/up.sh --build`, 포트 사용 중, 디스크 부족, Podman 4.9 미만). `infra/local/up.sh --check`로 점검만 다시 해 볼 수 있습니다 |
| `[0/3] 점검`에서 `이미지가 지금 코드(…)보다 예전 것입니다` | `git pull`로 코드는 새로 받았지만 이미지는 예전 코드로 빌드한 것입니다. 이미지 안의 코드는 빌드할 때 들어가므로 `infra/local/up.sh --build`로 다시 빌드합니다(바뀐 부분만 다시 빌드). 그 사이 문서만 바뀌었으면 멈추지 않습니다 |
| `[빌드]`에서 `✗ … 이미지 실패` | 그 아래에 나온 빌드 로그 끝부분이 원인입니다. 인터넷 연결(PyTorch · Release 다운로드)과 디스크 여유를 확인하고, 전체 로그는 `logs/build-<이미지>.log` |
| 실행 중 `✗ … 종료되거나 다시 시작됐습니다` | 그 아래에 나온 컨테이너 로그가 원인입니다. 단계별 전체 출력은 `logs/` |
| 로그인할 때 "로그인 요청에 실패했습니다" | API가 아직 시작 중입니다(502). 1분쯤 기다렸다 다시 시도합니다. 계속되면 `podman logs ksdd2-app-api` |
| 검사할 때 "선택 모델을 불러오는 중"이 계속됨 | 모델을 불러오는 중입니다. `curl -s http://localhost:8080/api/health`에서 두 값이 `true`가 될 때까지 기다립니다 |
| 검사 결과 대신 "추론 실패", API가 다시 시작됨 | `sudo dmesg -T \| tail`에 `invalid opcode`가 보이면 오래된 CPU(AVX2 없음) 문제입니다. `podman logs ksdd2-app-api \| grep MKL_CBWR`가 `MKL_CBWR=COMPATIBLE`인지 확인합니다(자동으로 켜짐). 원인은 [설계 문서 8절](docs/local-run-design.md#8-직접-실행해-보며-고친-것) |
| 결함 분류 재학습이 `code=137`로 끝남 | 메모리 부족입니다(배치 8은 학습 프로세스만 2GB 이상). 메모리 8GB 이상에서 실행하거나, 다른 프로그램을 끄고 다시 시도합니다 |
| `포트 … 를 다른 프로그램이 쓰고 있습니다` | 8080 · 5000 · 8502 포트를 쓰는 프로그램을 끄고 다시 `infra/local/up.sh` |
| `linger 가 꺼져 있어…` 경고 | 일반 사용자로 실행할 때 SSH를 끊으면 컨테이너가 멈출 수 있습니다. `sudo loginctl enable-linger <사용자>` |
| 빌드 중 디스크 부족 | `podman system df`로 확인하고 `podman image prune`으로 안 쓰는 이미지를 지웁니다 |
| 모니터링 탭에 "Dashboard not found" | 대시보드를 넣기 전에 만든 app 이미지입니다. `git pull` 후 `infra/local/up.sh --build` |
| 브라우저에서 접속이 안 됨(가상머신) | 포트가 `127.0.0.1`에만 열려 있습니다. 5단계의 SSH 터널로 접속합니다 |
