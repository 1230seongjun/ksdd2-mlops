# deploy/k8s — Kubernetes(kind) 실행 구성 (0.7)

podman Pod 하나(`deploy/pod.yaml`)로 돌리던 불량제로를 Kubernetes로 옮긴 구성입니다. 기능은 같고, db · app · web 계층을 각각 다른 Pod로 나눴습니다. 계층끼리는 `127.0.0.1` 대신 Service 이름으로 부릅니다.

클러스터는 kind로 만듭니다. kind는 Kubernetes 노드를 컨테이너로 띄우는 도구이고, 여기서는 Docker 대신 podman 위에서 돌립니다. 노드는 관리용 1개와 일꾼 2개이고, 앱 Pod는 일꾼 노드에 올라갑니다.

## 구성

| 계층 | 종류 | 내용 |
|---|---|---|
| db | Service `ksdd2-db:5432` (셀렉터 없음) + EndpointSlice | PostgreSQL. 0.8부터 클러스터 밖 저장소 VM에서 돌고, 클러스터 안에서는 이름으로만 부릅니다([`infra/onprem/`](../../infra/onprem/)). 0.7에서는 StatefulSet이었습니다 |
| app | Deployment `ksdd2-app`, Service `ksdd2-app` | mlflow · api · trainer · experiments-ui · prometheus · grafana 컨테이너 6개. 이 안에서는 0.6처럼 `127.0.0.1`로 부릅니다 |
| web | Deployment `ksdd2-web`, Service `ksdd2-web` (NodePort 30080) | nginx와 검사 화면. 서버의 `127.0.0.1:8081`로 열립니다 |
| 저장소 | Service `seaweedfs` + EndpointSlice | SeaweedFS는 클러스터 밖 저장소 VM([infra/onprem](../../infra/onprem/))에 둡니다. 클러스터 안에서는 `seaweedfs`라는 이름으로 부릅니다 |

app Pod는 시작할 때 init 컨테이너 3개를 차례로 실행합니다. 검사 이력 DB 스키마 맞추기(`infra/mlops/db/005_detector_threshold.sql`, 이상 탐지 임계값 컬럼 추가), 모니터링 설정 복사, SeaweedFS에서 데이터셋과 모델 받기입니다. 첫 번째가 DB가 준비될 때까지 기다리므로 mlflow와 api는 DB가 떠 있는 상태에서 시작합니다. 0.6에서 `deploy/up.sh`가 하던 일을 Pod가 스스로 하게 바꾼 것입니다.

## 파일

| 파일 | 내용 |
|---|---|
| `kind-config.yaml` | 클러스터 설정. 노드 3개, NodePort 30080을 서버의 `127.0.0.1:8081`로 연결 (8080은 podman 1 Pod 구성이 씀) |
| `kustomization.yaml` | `kubectl apply -k`로 올리는 목록. namespace는 `ksdd2` |
| `namespace.yaml` | namespace `ksdd2` |
| `config.yaml` | ConfigMap `ksdd2-demo`. `deploy/demo-config.yaml`과 이름 · 키가 같고 값만 다릅니다(DB 주소, S3 주소, Grafana 주소, Grafana가 믿는 주소, nginx가 보낼 곳) |
| `seaweedfs.yaml` | 클러스터 밖 SeaweedFS를 가리키는 Service와 EndpointSlice (저장소 VM 10.250.253.246) |
| `db.yaml` · `app.yaml` · `web.yaml` | 계층별 Service와 워크로드, 볼륨 |

비밀값은 이 폴더에 없습니다. `deploy/secrets.sh`가 0.6과 같은 Secret 5개를 namespace에 넣습니다.

## 처음 실행

### 준비

| 항목 | 기준 |
|---|---|
| kind · kubectl | 확인한 버전은 kind v0.33.0, Kubernetes v1.37.0 |
| podman | root로 실행합니다(rootful). kind의 podman 지원은 아직 실험 기능입니다 |
| SeaweedFS | 저장소 VM에 띄우고 데이터셋 · 모델을 올려 둡니다 ([infra/onprem](../../infra/onprem/)). 올리는 경로는 [build.md 2절](../../build.md#2-받기)과 같습니다 |
| 비밀값 파일 | `/root/ksdd2-secrets.env`, `/root/seaweedfs.env` (build.md 2절). S3 키 파일은 저장소 VM과 같은 값이어야 합니다 |

### 서버 설정 (처음 한 번)

kind 노드 컨테이너는 안에서 프로세스를 많이 띄웁니다. podman 기본 프로세스 수 제한(2048)이 낮아서 kind 문서의 권장값으로 올립니다. `/etc/containers/containers.conf`가 이미 있으면 `[containers]` 아래에 한 줄만 더합니다.

```bash
cat > /etc/containers/containers.conf <<'EOF'
[containers]
pids_limit = 65536
EOF
```

kind가 쓰는 podman 네트워크 `kind`를 대역을 정해 먼저 만듭니다. 서버의 호스트 대역(10.0.0.0/8)이 podman 기본 대역과 겹쳐서, 대역을 정하지 않으면 네트워크를 만들지 못합니다. 이 서버의 `kind` 네트워크는 아래 두 대역으로 되어 있습니다.

```bash
podman network create --subnet 172.30.0.0/16 --subnet fc00:f853:ccd:e793::/64 kind
```

### 실행

저장소 최상위에서 순서대로 실행합니다.

```bash
# 1. 클러스터 (노드 3개)
kind create cluster --config deploy/k8s/kind-config.yaml
kubectl get nodes                      # 3개 모두 Ready

# 2. 이미지 3개를 빌드해 클러스터의 모든 노드에 넣기 (레지스트리 없이)
for t in db app web; do podman build -f Containerfile.$t -t localhost/ksdd2/$t:0.7 . || break; done
mkdir -p /var/tmp/ksdd2-images && for t in db app web; do podman save -o /var/tmp/ksdd2-images/$t-0.7.tar localhost/ksdd2/$t:0.7 && kind load image-archive --name ksdd2 /var/tmp/ksdd2-images/$t-0.7.tar; done; rm -rf /var/tmp/ksdd2-images

# 3. 저장소 VM의 SeaweedFS에 닿는지 확인 (seaweedfs.yaml에 적은 주소)
curl -s -o /dev/null -w '%{http_code}\n' http://10.250.253.246:8333/    # 403 이면 정상 (키 없이 물어 거절)

# 4. namespace를 만들고 비밀값 넣기
kubectl apply -f deploy/k8s/namespace.yaml
K8S_NAMESPACE=ksdd2 deploy/secrets.sh

# 5. 올리기
kubectl apply -k deploy/k8s
kubectl get pods -n ksdd2 -w           # 셋 다 Running · READY 가 되면 Ctrl+C
curl -s http://localhost:8081/api/health; echo
```

빈 볼륨에서 처음 올렸을 때 db는 1분쯤, app은 4분 40초쯤 걸려 준비됐습니다. app은 처음에 운영 모델 2개를 MLflow에 등록하고 불러오느라 오래 걸립니다. health가 `{"status":"ok","model_loaded":true,"classifier_loaded":true}`이면 검사할 수 있습니다.

## 접속

| 주소 | 내용 |
|---|---|
| http://localhost:8081 | 검사 화면 |
| http://localhost:8081/grafana/ | 모니터링 (검사 화면에 로그인한 뒤) |

원격 서버라면 내 PC에서 터널을 엽니다.

```bash
ssh -L 8081:127.0.0.1:8081 <계정>@<서버 주소> -p <SSH 포트>
```

MLflow와 실험 대시보드는 밖으로 열지 않았습니다. 볼 때만 서버에서 port-forward를 열고, 내 PC에서는 같은 포트로 터널을 엽니다. 이 방법은 아직 직접 확인하지 않았습니다.

```bash
kubectl port-forward -n ksdd2 svc/ksdd2-app 5000:5000 8502:8501
```

## 상태 확인

```bash
kubectl get pods -n ksdd2                              # app 6/6, web 1/1 (db 는 저장소 VM 에서 systemctl status ksdd2-db)
kubectl describe pod -n ksdd2 -l tier=app | tail -30   # 준비가 안 될 때 이벤트 확인
kubectl logs -n ksdd2 deploy/ksdd2-app -c fetch-assets # init 컨테이너 로그 (db-schema · monitoring-config 도 같은 방식)
kubectl logs -n ksdd2 deploy/ksdd2-app -c api | grep -E "bootstrap|Model loaded"
```

## 다시 반영

yaml만 바뀌었으면 `kubectl apply -k deploy/k8s`만 다시 실행합니다.

코드가 바뀌었으면 2번(빌드와 넣기)을 다시 하고, 바뀐 계층을 다시 시작합니다. 태그가 같은 `0.7`이라 다시 시작해야 새 이미지로 뜹니다.

```bash
kubectl rollout restart -n ksdd2 deploy/ksdd2-app     # web 이면 deploy/ksdd2-web, db 는 저장소 VM 에서 systemctl restart ksdd2-db
```

app은 볼륨을 한 Pod만 쓸 수 있어서(ReadWriteOnce) 옛 Pod를 먼저 내리고 새 Pod를 올립니다(Recreate). 그동안 잠깐 검사를 할 수 없습니다.

## 종료

```bash
kind delete cluster --name ksdd2
```

클러스터를 지우면 학습한 모델 파일과 검사 이미지가 함께 지워집니다. 볼륨이 kind 노드 컨테이너 안에 있기 때문입니다. 검사 이력과 MLflow 기록(DB), SeaweedFS의 데이터셋과 모델은 클러스터 밖이라 남습니다. 다만 MLflow 기록은 남고 그 기록이 가리키는 모델 파일은 지워지므로, 모델 파일을 SeaweedFS로 옮기기 전까지는 클러스터를 지우지 않습니다.

`kubectl delete -k deploy/k8s`도 namespace째 지우므로 볼륨이 함께 지워집니다.

## 알고 쓰는 한계

- NetworkPolicy가 아직 없습니다. 클러스터 안의 다른 Pod도 DB와 Grafana에 닿을 수 있고, Grafana는 Pod 대역(10.244.0.0/16) 전체에서 온 로그인 헤더를 믿습니다. nginx Pod만 Grafana에, app Pod만 DB에 닿게 막는 일이 다음 순서입니다.
- trainer와 prometheus에는 상태 확인(probe)이 없습니다. 둘 다 `127.0.0.1`에만 열려 있어 Pod 밖에서 확인할 수 없기 때문입니다.
- 이미지는 `kind load`로 넣습니다. 노드를 새로 만들면 다시 넣어야 합니다. 저장소 VM에 레지스트리(zot)가 생겼지만, kind 노드가 거기서 받게 하는 설정은 하지 않았습니다. VM 클러스터에서 합니다.
- Secret은 base64로만 바뀌어 저장되고 암호화되지 않습니다. 비밀값 관리는 0.8에서 정합니다.
- Pod에서 저장소 VM으로 가는 요청은 kind 노드와 개발 서버를 거쳐 나갑니다. 개발 서버가 내부망에 닿아야 합니다.

## 미리 맞춘 것

처음 올렸을 때 한 번에 떴습니다. 아래는 그 전에 문서와 동작 방식을 보고 미리 맞춘 것입니다.

| 문제가 될 것 | 이유 | 맞춘 방법 |
|---|---|---|
| nginx가 `ksdd2-app`이라는 짧은 이름을 찾지 못함 | nginx의 `resolver`는 Pod의 검색 도메인을 붙이지 않음 | 보낼 곳을 `ksdd2-app.ksdd2.svc.cluster.local`로 끝까지 적음 (`config.yaml`) |
| podman 1 Pod 구성에서 nginx 설정이 깨짐 | nginx 공식 이미지는 정의된 환경변수만 설정 파일에 넣음 | `Containerfile.web`에 기본값(`127.0.0.1:8000`, `127.0.0.1:3000`)을 두고 K8s에서만 덮어씀 |
| Grafana 데이터 소스가 DB를 못 찾음 | 0.6은 `127.0.0.1:5432`로 고정 | `datasources.yaml`이 ConfigMap의 `INFERENCE_DB_HOST`를 쓰도록 바꿈 |
| Grafana가 nginx의 로그인 헤더를 믿지 않음 | nginx Pod IP는 다시 뜰 때마다 바뀜 | 믿는 주소를 kind Pod 대역 `10.244.0.0/16`으로 정함. 범위가 넓은 문제는 NetworkPolicy로 막을 예정 |
| app Pod가 SeaweedFS를 못 찾음 | SeaweedFS는 클러스터 밖 컨테이너 | 셀렉터 없는 Service와 EndpointSlice로 이름을 줌. 0.7에서는 kind 네트워크에 고정 IP로 붙였고, 0.8에서 저장소 VM 주소로 바꿈 |
| 새 app Pod가 볼륨을 못 붙여 멈춤 | 기본 업데이트 방식은 새 Pod를 먼저 띄우는데, 볼륨은 한 Pod만 쓸 수 있음 | `strategy: Recreate` |
