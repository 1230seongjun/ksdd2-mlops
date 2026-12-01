# deploy — 로컬 실행 구성

노트북 한 대에서 불량제로를 실행하기 위한 Podman 구성입니다. 운영에서는 NHN Cloud 서버 두 대와 사설 네트워크를 썼지만, 여기서는 같은 기능을 db · app · web 컨테이너로 나눠 **Pod 하나**(`ksdd2`)에 묶었습니다. 컨테이너끼리는 `127.0.0.1`로 부릅니다. 왜 이렇게 바꿨는지는 [로컬 실행 설계](../docs/local-run-design.md)에 있습니다.

같은 이미지를 Kubernetes(kind)에 올려 계층마다 Pod를 나누는 0.7 구성은 [`k8s/`](k8s/)에 있습니다. 아래 내용은 podman Pod 하나 구성 기준입니다.

## 실행

```bash
# 저장소 최상위에서
deploy/secrets.sh            # 처음 한 번: 비밀값을 podman secret 으로 만듦 (준비는 build.md 2절)
deploy/up.sh --build         # 점검 → 이미지 3개 빌드(최상위의 Containerfile.*) → Pod 실행 → 계층마다 준비될 때까지 확인
deploy/up.sh                 # 빌드 없이 실행 (이미 빌드한 이미지로)
deploy/up.sh --check         # 점검만
deploy/down.sh               # 종료 (데이터 유지)
deploy/down.sh --volumes     # 종료 + 데이터 · 모델 등록 기록까지 지움 (처음 상태로)
```

## 파일

| 파일 · 폴더 | 내용 |
|---|---|
| `up.sh` · `down.sh` | 실행 · 종료 스크립트. `up.sh`는 이미지 빌드(`--build`, 하나씩 차례로, 옛 이미지 정리), 실행 전 점검(Podman 버전, 이미지와 지금 코드의 커밋 비교, 디스크, 메모리, CPU, 포트, 예전 3 Pod 구성), 계층별 진행 표시, 검사 이력 DB 스키마 맞추기(이미 쓰던 DB에도 005 적용)까지 합니다. 단계별 출력은 저장소의 `logs/`에 남습니다 |
| `pod.yaml` | Pod `ksdd2`. db(`postgres`), app(`mlflow` · `api` · `trainer` · `experiments-ui` · `prometheus` · `grafana`), web(`nginx`) 컨테이너와 init 컨테이너 2개(모니터링 설정 복사, 데이터셋 · 모델 받기) |
| `demo-config.yaml` | 환경마다 바뀌는 설정(ConfigMap 4개 값: DB 주소, S3 주소, Grafana 주소, Grafana가 믿는 프록시 주소). 비밀값은 넣지 않습니다 |
| `secrets.sh` · `secrets.env.example` | 비밀값을 podman secret 5개로 만드는 스크립트와 키 목록. 값은 저장소 밖 파일(`/root/ksdd2-secrets.env`, `/root/seaweedfs.env`)에서 읽습니다. `K8S_NAMESPACE=ksdd2`를 앞에 붙이면 같은 Secret을 Kubernetes namespace에 넣습니다 |
| [`k8s/`](k8s/) | Kubernetes(kind) 구성 (0.7). db · app · web을 Pod별로 나눈 매니페스트와 kind 클러스터 설정 |
| [`app/`](app/) | app 계층이 쓰는 스크립트와 설정 (데이터셋 · 모델 받기, 시작 스크립트, 재학습 데이터 만들기) |
| [`db/`](db/) | db 계층 초기화 스크립트 |
| [`web/`](web/) | web 계층 nginx 설정 |

## 설정값이 있는 곳

| 어디에 | 무엇을 |
|---|---|
| `demo-config.yaml` (ConfigMap) | 구성이 바뀌면 달라지는 주소 · 이름. Pod 하나에서 K8s로 옮길 때 이 파일만 고칩니다 |
| podman secret (`secrets.sh`) | 비밀번호 · 토큰 · 키. 쓰는 컨테이너에만 넘깁니다 |
| 이미지 ENV (`Containerfile.app` · `.db`) | 어디서 돌려도 같은 값. ConfigMap에 같은 이름을 넣으면 덮어씁니다 |
| `app/grafana.ini` | Grafana 고정 설정 |

## 네트워크

Pod는 `ksdd2-storage` 네트워크(192.168.230.0/24) 하나에만 붙습니다. 데이터셋 · 모델 저장소인 `seaweedfs` 컨테이너에 닿기 위해서입니다. 대역을 직접 정하는 이유는 서버의 호스트 대역(10.0.0.0/8)이 Podman 기본 대역(10.89.x)과 겹치기 때문입니다.

포트는 모두 `127.0.0.1`에만 열립니다(8080 검사 화면, 5000 MLflow, 8502 실험 대시보드).
