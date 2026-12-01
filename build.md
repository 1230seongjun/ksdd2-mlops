# 불량제로 로컬 실행 가이드

이 저장소를 받아 **노트북 한 대에서 불량제로를 빌드하고 실행하는 방법**입니다. 명령을 위에서부터 순서대로 따라 하면 됩니다. 처음 한 번 저장소(SeaweedFS)와 비밀값을 준비하고 나면, `deploy/up.sh --build` 한 번으로 빌드부터 실행까지 합니다.

- 구성: db · app · web 컨테이너를 Podman Pod 하나(`ksdd2`)에 넣습니다. 컨테이너끼리는 `127.0.0.1`로 부릅니다.
- 운영 때 쓰던 최종 모델(이상 탐지 · 결함 분류)과 데이터셋은 이미지에 넣지 않습니다. Pod가 시작할 때 SeaweedFS에서 받아 오므로 실행 직후 바로 검사할 수 있습니다.
- 왜 이렇게 구성했는지는 [로컬 실행 설계](docs/local-run-design.md), 프로젝트 전체 소개는 [README](README.md)에 있습니다.
- 같은 이미지를 Kubernetes(kind)에 올려 계층마다 Pod를 나누는 방법(0.7)은 [11절](#11-kuberneteskind로-실행-07)에 있습니다.

---

## 1. 준비

| 항목 | 기준 |
|---|---|
| Podman | 4.9 이상 (Docker가 아니라 Podman의 `kube play`를 씁니다) |
| 메모리 | 4GB 이상 (검사 · 이상 탐지 재학습). **결함 분류 재학습은 8GB 권장** (운영과 같은 배치 8) |
| 디스크 | 여유 15GB 정도 (app 이미지에 PyTorch가 들어갑니다) |
| 인터넷 | 빌드할 때만 (기반 이미지 · 패키지) |
| SeaweedFS | 데이터셋과 모델을 올려 둔 `seaweedfs` 컨테이너 (2절) |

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
git clone http://10.250.251.107:3000/wonair/zero_defect.git
cd zero_defect
```

Gitea는 Gitea VM(server-307-09)의 3000번에 있고 내부망에서만 열립니다. 다른 VM에서는 위 주소로 받고, 내 PC에서는 SSH 터널(`-L 3000:10.250.251.107:3000`)을 연 뒤 `http://localhost:3000/...`으로 받습니다. VM 구성은 [infra/onprem](infra/onprem/)에 있습니다.

### 데이터 저장소 (SeaweedFS, 처음 한 번)

데이터셋과 모델은 S3 호환 저장소인 SeaweedFS에 둡니다. Pod는 `seaweedfs` 컨테이너가 떠 있다고 보고 시작합니다.

```bash
# S3 키 파일 (값은 직접 만든 임의 문자열. 화면에 출력하지 않음)
( umask 077; printf 'AWS_ACCESS_KEY_ID=%s\nAWS_SECRET_ACCESS_KEY=%s\n' "$(openssl rand -hex 16)" "$(openssl rand -hex 32)" > /root/seaweedfs.env )

podman run -d --name seaweedfs --restart=always \
  -p 127.0.0.1:8333:8333 -p 127.0.0.1:9333:9333 -p 127.0.0.1:8888:8888 \
  --env-file /root/seaweedfs.env -e S3_BUCKET=zerodefect \
  -v seaweedfs-data:/data docker.io/chrislusf/seaweedfs:4.54
```

버킷 `zerodefect`에는 아래 경로로 올립니다. 경로와 파일 수, 모델 sha256은 `deploy/app/assets.json`에 적혀 있습니다.

| 경로 | 내용 |
|---|---|
| `datasets/ksdd2-local/v1/` | 데이터셋 (정상, 결함 유형 4개, `coco.json`, `LICENSE`. 398개 파일) |
| `models/detector/prod-v5/zero-defects-prod-v5.tar.gz` | 이상 탐지 운영 v5 |
| `models/classifier/prod-v2/zero-defects-classifier-prod-v2.tar.gz` | 결함 분류 운영 v2 |

올릴 때는 파일을 컨테이너 안으로 복사한 뒤 `weed filer.copy`를 씁니다. 폴더를 주면 폴더째 복사됩니다.

```bash
podman cp v1 seaweedfs:/tmp/
podman exec seaweedfs weed filer.copy /tmp/v1 http://127.0.0.1:8888/buckets/zerodefect/datasets/ksdd2-local/
```

### 비밀값 (처음 한 번, 값을 바꿀 때마다)

DB 비밀번호, Grafana 읽기 계정, 학습 서버 토큰, 관리자 계정은 저장소에 두지 않고 podman secret으로 만듭니다.

```bash
( umask 077; cp deploy/secrets.env.example /root/ksdd2-secrets.env )
vi /root/ksdd2-secrets.env     # 키 목록에 값을 채움 (DB 비밀번호에는 @ : / 를 쓰지 않음)
deploy/secrets.sh              # podman secret 5개를 만듦 (값은 화면에 나오지 않음)
```

- DB를 이미 만든 뒤라면 `DB_PASSWORD`와 `GRAFANA_READER_PASSWORD`는 처음 만들 때 쓴 값과 같아야 합니다. PostgreSQL은 비밀번호를 처음 초기화할 때만 정합니다.
- `umask 077`은 괄호 안에서만 씁니다. 지금 쉘에 남으면 그 뒤에 만드는 저장소 파일이 root만 읽을 수 있게 되어 이미지 안에서 Grafana가 설정 파일을 읽지 못합니다(10절).

---

## 3. 빌드하고 실행 (명령 한 번)

저장소 최상위에서 실행합니다.

```bash
deploy/up.sh --build
```

점검, 이미지 3개 빌드, Pod 실행까지 한 번에 합니다. 기다리는 동안 점(`.`)이 찍히고, 단계가 끝나면 걸린 시간이 나옵니다. 빌드가 실패하거나 실행 중 컨테이너가 죽으면, 그 로그의 끝부분을 보여 주고 멈춥니다. 단계별 자세한 출력은 저장소의 `logs/`에 남습니다.

```text
[0/3] 점검      Podman 버전 · 저장 드라이버 · 디스크 · 메모리 · CPU(AVX2) · 포트 · SELinux · linger
[빌드]          db 이미지 → app 이미지 → web 이미지 (하나씩 차례로)
[1/3] Pod 실행  seaweedfs 확인 → 네트워크(ksdd2-storage) → Pod 실행(처음에는 데이터셋 · 모델 받기 포함)
[2/3] db 계층   PostgreSQL 준비 → 검사 이력 DB 스키마 맞추기
[3/3] app · web MLflow → 추론 API(처음에는 운영 모델 등록 포함) → 학습 서버 → 검사 화면 → nginx → 추론 API
[완료]          모델 불러오기 확인 · 컨테이너 상태 · 접속 주소
```

마지막에 `✓ 모델 불러오기 — 바로 검사할 수 있습니다`가 나오면 준비가 끝난 것입니다. 처음 실행하면 SeaweedFS에서 받은 운영 모델 2개를 로컬 MLflow에 v1로 등록하고, 관리자 계정을 만든 뒤 모델을 불러옵니다.

| 이미지 | 내용 | 빌드 시간(참고) |
|---|---|---|
| `db` | PostgreSQL 16 + 검사 이력 스키마 | 1분 이내 |
| `app` | Python 3.11 + CPU PyTorch + 추론 API · MLflow · 학습 서버 · 실험 대시보드. 데이터셋과 모델은 넣지 않습니다 | 처음 수 분~수십 분 (인터넷 속도에 따라) |
| `web` | nginx + 검사 화면 | 1분 이내 |

- **빌드 순서:** 이미지는 동시에 빌드하지 않고 하나씩 빌드합니다. 동시에 하면 디스크와 메모리를 한꺼번에 써서 작은 VM에서 실패하기 쉽기 때문입니다.
- **다시 빌드할 때:** 바뀌지 않은 단계는 빌드 캐시를 써서 금방 끝나고, 다시 빌드하기 전의 옛 이미지는 끝에서 자동으로 지웁니다.

<details>
<summary>빌드와 실행을 따로 하고 싶을 때</summary>

`--build`는 아래 명령을 차례로 실행하는 것과 같습니다. `--label`은 이미지를 어느 커밋으로 빌드했는지 남기는 것으로, `deploy/up.sh`가 실행 전에 지금 코드와 비교합니다. 빼고 빌드하면 점검에서 "커밋 기록 없음"으로 멈춥니다.

```bash
REV=$(git rev-parse HEAD)
podman build --label org.opencontainers.image.revision=$REV -f Containerfile.db  -t localhost/ksdd2/db:0.6  .
podman build --label org.opencontainers.image.revision=$REV -f Containerfile.app -t localhost/ksdd2/app:0.6 .
podman build --label org.opencontainers.image.revision=$REV -f Containerfile.web -t localhost/ksdd2/web:0.6 .
deploy/up.sh
```

</details>

---

## 4. 다시 실행하기 · 준비 확인

이미 빌드한 이미지로 다시 띄울 때(종료 후 다시 켤 때, `deploy/*.yaml`만 바뀌었을 때)는 빌드 없이 실행합니다.

```bash
deploy/up.sh            # 점검 → 실행 (빌드 안 함)
deploy/up.sh --check    # 점검만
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
| http://localhost:8080 | 검사 화면. 관리자 계정은 `/root/ksdd2-secrets.env`에 넣은 `ADMIN_EMAIL` / `ADMIN_PASSWORD` |
| http://localhost:8080/grafana/ | 모니터링 대시보드 (검사 화면에 로그인한 뒤. 로그인 전이면 로그인 화면으로 이동) |
| http://localhost:5000 | MLflow (실험 기록 · 모델 Registry) |
| http://localhost:8502 | 실험 비교 대시보드 |

`127.0.0.1:8080`으로 열면 `localhost:8080`으로 옮겨집니다. 브라우저가 로그인 쿠키를 주소 이름별로 따로 저장하므로 한 주소로 맞춘 것입니다.

포트는 보안을 위해 모두 `127.0.0.1`(실행한 컴퓨터 자신)에만 열립니다. **가상머신이나 원격 서버에서 실행했다면** 내 PC에서 SSH 터널을 열고 내 PC 브라우저로 접속합니다.

```bash
# 내 PC의 터미널(PowerShell도 같음)에서. 이 창을 열어 둔 동안 터널이 유지됩니다
ssh -L 8080:127.0.0.1:8080 -L 5000:127.0.0.1:5000 -L 8502:127.0.0.1:8502 <계정>@<서버 주소> -p <SSH 포트>
```

---

## 6. 해 볼 것

### 검사

검사용 이미지(KSDD2, 가로 184 × 세로 597 PNG)는 Pod가 받아 둔 데이터셋에 있어 이렇게 꺼낼 수 있습니다.

```bash
mkdir -p samples && podman cp ksdd2-trainer:/opt/ksdd2/dataset/. samples/
ls samples   # 정상/  갈적색결함/  청색 결함/  표면 결함/  흑색 결함/  coco.json
```

검사 화면의 **이미지 검사** 탭에서 이미지를 추가하고(폴더째 끌어 놓아도 됨) 검사를 실행합니다. 이상 탐지가 불량으로 판정하면 결함 분류가 유형 · 위치 박스 · 확신도를 붙입니다.

### 재검토

불량으로 판정했는데 결함 위치(박스)나 유형을 찾지 못한 결과는 재검토 대기로 갑니다. 작업자가 정상 · 불량과 결함 유형 · 박스를 정해 확정합니다. 저장됐는지 확인:

```bash
podman exec ksdd2-postgres psql -U mlflow -d inference -c "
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
podman restart ksdd2-api
```

> **알려진 한계:** 위에서 꺼낸 검사용 이미지는 학습 데이터셋에 들어 있는 이미지입니다. 그래서 이 이미지를 재검토해 재학습하면 "새 데이터"가 아니라 같은 이미지가 한 번 더 들어갑니다. 학습에 쓰지 않은 별도 샘플 세트와 재학습 시 중복 제외를 추가할 예정입니다.

---

## 7. 상태 확인 명령

```bash
podman pod ps                                           # Pod 하나 (ksdd2)
podman ps --format "{{.Names}}  {{.Status}}"            # 컨테이너별 상태
podman logs ksdd2-api 2>&1 | grep -E "bootstrap|cpu-env|Model loaded"
podman logs --tail 50 ksdd2-trainer                     # 학습 서버
podman stats --no-stream                                # CPU · 메모리
```

컨테이너 이름은 `<Pod>-<컨테이너>` 형태입니다: `ksdd2-postgres`, `ksdd2-api`, `ksdd2-mlflow`, `ksdd2-trainer`, `ksdd2-experiments-ui`, `ksdd2-prometheus`, `ksdd2-grafana`, `ksdd2-nginx`.

---

## 8. 종료 · 초기화

```bash
deploy/down.sh              # 종료. 검사 이력 · 학습한 모델 · 검사 이미지는 볼륨에 남아 다음 up.sh 때 그대로 씀
deploy/down.sh --volumes    # 볼륨까지 지워 처음 상태로
```

완전히 지우려면(이미지 · 비밀값까지):

```bash
deploy/down.sh --volumes
podman secret rm ksdd2-db ksdd2-grafana-reader ksdd2-training ksdd2-admin ksdd2-s3
podman rmi localhost/ksdd2/db:0.6 localhost/ksdd2/app:0.6 localhost/ksdd2/web:0.6
```

네트워크 `ksdd2-storage`는 `seaweedfs`도 쓰므로 지우지 않습니다.

---

## 9. 코드를 받아 다시 반영하기

```bash
git pull
deploy/up.sh --build        # 바뀐 이미지만 실제로 다시 빌드되고(나머지는 캐시), Pod를 다시 띄움 (데이터는 유지)
```

- `deploy/*.yaml`만 바뀌었으면 빌드 없이 `deploy/up.sh`만 실행하면 됩니다.
- DB 스키마: `up.sh`가 실행할 때마다 검사 이력 DB를 지금 코드에 맞춥니다(005 임계값 컬럼). 그 밖에 초기화 SQL이 바뀌면 `deploy/down.sh --volumes`로 DB를 새로 만들어야 반영됩니다.

---

## 10. 문제 해결

| 증상 | 원인 · 해결 |
|---|---|
| `[0/3] 점검`에서 멈춤 | 화면의 ✗ 줄에 원인과 해결 명령이 나옵니다(이미지 없음 → `deploy/up.sh --build`, 포트 사용 중, 디스크 부족, Podman 4.9 미만). `deploy/up.sh --check`로 점검만 다시 해 볼 수 있습니다 |
| `[0/3] 점검`에서 `이미지가 지금 코드(…)보다 예전 것입니다` | `git pull`로 코드는 새로 받았지만 이미지는 예전 코드로 빌드한 것입니다. 이미지 안의 코드는 빌드할 때 들어가므로 `deploy/up.sh --build`로 다시 빌드합니다(바뀐 부분만 다시 빌드). 그 사이 문서만 바뀌었으면 멈추지 않습니다 |
| `[빌드]`에서 `✗ … 이미지 실패` | 그 아래에 나온 빌드 로그 끝부분이 원인입니다. 인터넷 연결(PyTorch 다운로드)과 디스크 여유를 확인하고, 전체 로그는 `logs/build-<이미지>.log` |
| `secret ksdd2-… 이 없습니다` | 비밀값을 아직 만들지 않았습니다. 2절대로 `deploy/secrets.sh`를 실행합니다 |
| `seaweedfs 컨테이너가 없습니다` | 데이터 저장소가 떠 있지 않습니다. 2절의 `podman run … seaweedfs` |
| `예전 3 Pod 구성(…)이 떠 있습니다` | v0.5 구성이 남아 포트가 겹칩니다. 안내된 `podman pod rm -f ksdd2-web ksdd2-app ksdd2-db`로 내립니다. 데이터 볼륨은 이름이 같아 그대로 이어 씁니다 |
| `[1/3] Pod 실행`에서 실패 | 처음 시작할 때 SeaweedFS에서 데이터를 받다 실패한 경우가 많습니다. `logs/pod.log` 끝부분에서 S3 키 오류, 파일 수 불일치, sha256 불일치를 확인합니다 |
| 실행 중 `✗ … 종료되거나 다시 시작됐습니다` | 그 아래에 나온 컨테이너 로그가 원인입니다. 단계별 전체 출력은 `logs/` |
| `mlflow` 또는 `api`가 `password authentication failed` | 비밀값 파일의 `DB_PASSWORD`가 DB를 처음 만들 때 쓴 값과 다릅니다. 값을 고친 뒤 `deploy/secrets.sh`, `deploy/up.sh` |
| 모니터링이 502, `ksdd2-grafana`가 계속 다시 시작됨 | `podman logs ksdd2-grafana`에 `permission denied`가 보이면 저장소 파일이 root만 읽을 수 있는 권한입니다(쉘에 `umask 077`이 남은 채 받은 경우). `umask 022` 후 `find . -path ./.git -prune -o -type f ! -perm -o=r -exec chmod go+rX {} +`, 그리고 `deploy/up.sh --build` |
| 로그인할 때 "로그인 요청에 실패했습니다" | API가 아직 시작 중입니다(502). 1분쯤 기다렸다 다시 시도합니다. 계속되면 `podman logs ksdd2-api` |
| 검사할 때 "선택 모델을 불러오는 중"이 계속됨 | 모델을 불러오는 중입니다. `curl -s http://localhost:8080/api/health`에서 두 값이 `true`가 될 때까지 기다립니다 |
| 검사 결과 대신 "추론 실패", API가 다시 시작됨 | `sudo dmesg -T \| tail`에 `invalid opcode`가 보이면 오래된 CPU(AVX2 없음) 문제입니다. `podman logs ksdd2-api | grep cpu-env`\| grep cpu-env`가 `MKL_CBWR=COMPATIBLE`인지 확인합니다(자동으로 켜짐). 원인은 [설계 문서 8절](docs/local-run-design.md#8-직접-실행해-보며-고친-것) |
| 결함 분류 재학습이 `code=137`로 끝남 | 메모리 부족입니다(배치 8은 학습 프로세스만 2GB 이상). 메모리 8GB 이상에서 실행하거나, 다른 프로그램을 끄고 다시 시도합니다 |
| `포트 … 를 다른 프로그램이 쓰고 있습니다` | 8080 · 5000 · 8502 포트를 쓰는 프로그램을 끄고 다시 `deploy/up.sh` |
| `linger 가 꺼져 있어…` 경고 | 일반 사용자로 실행할 때 SSH를 끊으면 컨테이너가 멈출 수 있습니다. `sudo loginctl enable-linger <사용자>` |
| 빌드 중 디스크 부족 | `podman system df`로 확인하고 `podman image prune`으로 안 쓰는 이미지를 지웁니다 |
| 모니터링 탭에 "Dashboard not found" | 대시보드를 넣기 전에 만든 app 이미지입니다. `git pull` 후 `deploy/up.sh --build` |
| 브라우저에서 접속이 안 됨(가상머신) | 포트가 `127.0.0.1`에만 열려 있습니다. 5단계의 SSH 터널로 접속합니다 |

---

## 11. Kubernetes(kind)로 실행 (0.7)

위 1~10절은 podman Pod 하나 구성입니다. 같은 기능을 Kubernetes에 올려 db · app · web을 각각 다른 Pod로 나눠 띄울 수도 있습니다. 클러스터는 kind로 podman 위에 만들고, 노드는 관리용 1개와 일꾼 2개입니다.

준비물은 비밀값 파일(2절)과 kind · kubectl입니다. SeaweedFS는 이 구성에서 저장소 VM에 따로 둡니다([infra/onprem](infra/onprem/)). 처음 한 번 서버 설정(프로세스 수 제한, `kind` 네트워크 대역)을 하고 나면 아래 순서로 올립니다.

```bash
kind create cluster --config deploy/k8s/kind-config.yaml      # 클러스터
# 이미지 3개를 :0.7 로 빌드해 kind load image-archive 로 노드에 넣기
kubectl apply -f deploy/k8s/namespace.yaml
K8S_NAMESPACE=ksdd2 deploy/secrets.sh                         # 같은 비밀값을 Secret으로
kubectl apply -k deploy/k8s
```

검사 화면은 `http://localhost:8081`입니다. 8080은 podman Pod 하나 구성이 쓰므로 두 구성을 한 서버에서 함께 띄울 수 있습니다. 서버 설정, 이미지 넣는 명령, 접속, 다시 반영, 종료, 알고 쓰는 한계는 [deploy/k8s/README.md](deploy/k8s/README.md)에 있습니다.
