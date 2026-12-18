# ZeroDefect 2차 — 폐쇄망 공장에 설치하는 온프레미스 k8s MLOps 플랫폼

> 표면 결함 검사 서비스(불량제로)를 **공장 서버 랙 안의 쿠버네티스 클러스터**에서 돌리도록 다시 설계했습니다.
> 클러스터 구축부터 저장소, DB, 배포 파이프라인까지 전부 **Ansible과 Git으로 재현**할 수 있고, **노드 한 대가 죽어도 서비스가 계속 돌아가는지** 직접 장애를 내서 확인했습니다.

이 문서는 "무엇을 만들었나"보다 **"왜 이렇게 설계했나"** 를 설명하는 데 초점을 둡니다. 각 선택마다 검토한 대안과 버린 이유를 함께 적었습니다.

---

## 1. 한눈에 보기

| 항목 | 내용 |
|---|---|
| 시나리오 | 폐쇄망 현장 솔루션을 파는 중견기업. 고객 공장에 서버 랙을 설치하고 추론·재학습·LLM을 현장에서 운영 |
| 클러스터 | kubeadm k8s 1.33 · CRI-O · Calico(VXLAN) · control 1 + worker 3, Rocky Linux 9 |
| 자동화 | Ansible 플레이북 6개로 노드 준비 → 클러스터 생성 → 애드온 → GitOps 연결까지 (재실행 시 `changed=0`) |
| 배포 | Tekton(빌드) → **배포 PR**(사람 승인) → Argo CD(자동 반영) |
| 저장 | SeaweedFS(파일 공유, 3중 분산) + CloudNativePG(Postgres primary/replica) |
| 접속 | 클러스터 밖 HAProxy LB → Traefik 2개(서로 다른 노드) |
| 서비스 | 라인 시뮬레이터가 이미지를 계속 보내는 **실시간 추론** + 라인별 모니터/정지 버튼 |
| 검증 | 입구 노드 장애, 저장 노드 전원 차단, DB primary 삭제 시험을 모두 통과 (8장) |

---

## 2. 시나리오 — 폐쇄망 현장 설치와 무중단 운영

### 2.1 팀 공동 시나리오

- 우리는 **폐쇄망 현장에서 도는 불량 검사 솔루션**을 파는 중견기업입니다.
- 본사 온프레미스에서 개발하고, 고객사 공장에 **서버 랙(GPU 포함)을 설치**하고 3교대 운영 인력을 보냅니다. 설치 뒤 비용은 교대 인력 인건비뿐입니다.
- 한 현장에서 여러 라인의 추론, 재학습, LLM 트래픽을 함께 처리해야 해서 쿠버네티스를 씁니다.

### 2.2 개인 시나리오: 현장에서 생기는 일

팀 시나리오의 큰 틀(온프레미스, 중견 솔루션 기업, 불량제로)은 그대로 두었습니다. 그 위에 **"현장에 어떻게 설치하고, 설치한 뒤 어떻게 멈추지 않게 운영하나"** 를 보완했습니다.

1. **인터넷이 없다.** 설치 기사가 서버를 들고 가서 그 자리에서 설치합니다. 다른 공장에도 **똑같이** 설치해야 합니다.
2. **라인은 멈추지 않는다.** 라인마다 카메라가 제품을 계속 찍어 보냅니다. 판정이 늦으면 라인이 기다리고, 공장이 잘되면 라인이 늘어납니다.
3. **서버도 고장 난다.** 랙의 서버 한 대가 죽어도 검사는 계속돼야 합니다. 3교대 야간조가 바로 고칠 수 없기 때문입니다.
4. **모델은 바뀐다.** 조명 같은 환경이 바뀌면 판정이 흔들립니다. 현장에서 다시 학습해 새 모델로 바꿔야 하는데, 그동안 라인을 멈출 수 없습니다.
5. **바꾸는 건 승인을 거쳐야 한다.** 고객 공장의 운영 환경을 아무나 바꾸면 안 됩니다. 언제 누가 무엇을 바꿨는지 남아야 합니다.
6. **작업자는 AI 전문가가 아니다.** "왜 불량인지, 어떻게 대응하는지"를 쉬운 말로 봐야 합니다(LLM 설명, 다음 단계).

### 2.3 그래서 이렇게 구성했다: 트래픽 · 상황별 대응

| 상황 · 트래픽 | 특징 | 구성 | 상태 |
|---|---|---|---|
| 현장 설치 · 업데이트 | 인터넷 없음, 같은 구성을 반복 | Ansible `site.yaml`(재실행 안전) + 사내 저장소(Gitea · zot · devpi) + 사내 이름은 CoreDNS | ✅ worker-3을 Ansible로 추가해 노드 증설 확인 |
| 실시간 추론 (라인 → api) | 라인 수에 비례, 끊임없이 들어옴, 지연에 민감 | api HPA 2~3 + 노드 분산, 파드당 CPU 고정, readinessProbe. 라인은 시뮬레이터 StatefulSet | ✅ 라인 1 → 3에 api 자동 증가 |
| 검사 화면 (작업자 → web) | 양은 적지만 끊기면 안 됨 | web ×2 노드 분산, LB VM(HAProxy) → Traefik ×2 | ✅ 입구 노드 차단 시험 통과 |
| 라인 운영 | 라인별 상태를 보고 멈출 수 있어야 함 | 라인 모니터 탭: 라인별 상태, 정지/시작, 실시간 피드, 미분류 목록 | ✅ |
| 서버 한 대 고장 | 파일 · DB까지 살아 있어야 함 | SeaweedFS 3노드 복제 + CloudNativePG 자동 승격 | ✅ 전원 차단 · primary 삭제 시험 통과 |
| 배포 · 변경 | 현장마다 같은 상태, 손 실수 방지, 승인 기록 | Tekton 빌드 → 배포 PR(사람 승인) → Argo CD 자동 동기화 | ✅ |
| 비밀값 | Git에 평문 금지 | Sealed Secrets (Git에는 암호문, 클러스터만 복호화) | ✅ |
| 검사 원본 보관 | 계속 쌓임, 재학습에 쓸 것만 남김 | CronJob 정리, 재검토 대상 보존 (설계상 90일 + 아카이브) | ✅ |
| 재학습 | 가끔, 무겁다 (CPU 가득, 메모리 6~8GB, 수십 분) | Job(평소 0개), GPU 노드(worker-2) 전용 taint | 📝 설계 (팀 통합 때) |
| LLM 설명 | 불량이 나올 때, 메모리 4~6GB, 느림 | GPU 노드에서 api가 호출, 추론 경로와 분리 | 📝 설계 |
| 모델 교체 | 바꾸는 동안에도 추론은 계속 | 카나리 배포(Argo Rollouts): 일부 트래픽으로 먼저 확인 후 전환 | 📝 계획 |
| 이미지 반입 | 외부 이미지의 취약점 | zot 내장 Trivy 스캔, zot 인증 | 📝 계획 |

> **측정값:** CPU 추론 기준으로 api 파드 하나(2스레드)는 초당 약 0.5장을 처리합니다(한 장에 약 2초). 라인이 6초 간격으로 보내면 "라인 N개 = api N개"가 맞습니다. 그보다 많아지면 노드를 추가하거나 GPU 추론으로 넘어가야 합니다.

### 2.4 시연 흐름

1. `ansible-playbook site.yaml` 재실행 → `changed=0` (이미 구성된 클러스터를 다시 돌려도 안전)
2. 인벤토리에 worker 한 줄 추가 → 새 노드만 바뀌고 기존 노드는 그대로
3. 코드 push → Tekton 빌드 → 배포 PR 머지 → Argo CD가 반영
4. 라인 증설(`line` 1 → 3) → api가 자동으로 늘어남
5. 라인 모니터에서 라인 하나 정지 → 그 라인만 멈춤
6. 입구 노드 차단 → HAProxy가 빼고, 검사 화면 유지
7. DB primary 삭제 → replica 승격, 검사 계속 기록
8. 저장 노드 전원 차단 → 장애 중에도 파일 쓰기, 복귀 후 자동 복구

---

## 3. 1차 대비 무엇을 추가했나

1차(NHN Cloud 운영)의 검사 모델과 앱 기능은 그대로 쓰고, **그 아래 운영 기반을 통째로 바꾸고 새 기능을 더했습니다.**

| 영역 | 1차 | 2차 (이번 작업) |
|---|---|---|
| 실행 환경 | 클라우드 서버 2대, 컨테이너를 compose로 실행 | 온프레미스 k8s 클러스터 (control 1 + worker 3), **Ansible로 구축** |
| 외부 의존 | 클라우드 레지스트리·오브젝트 스토리지·GitHub | 사내 Gitea·zot·devpi만 사용 (폐쇄망 가정) |
| 구성 단위 | 한 덩어리 실행 (로컬 실행판은 Pod 하나에 컨테이너 8개) | **티어 분리**: web·api·trainer·mlflow·모니터링·DB를 각각 Deployment/StatefulSet으로, 설정은 ConfigMap, 비밀값은 Sealed Secret |
| 배포 | GitHub Actions가 바로 배포 | **Tekton 빌드 → 배포 PR(사람 승인) → Argo CD** GitOps |
| 외부 접속 | 단일 nginx 입구 | **HAProxy LB VM + Traefik 2개**, 입구 노드 1대 장애 허용 |
| 파일 저장 | 서버 로컬 디스크 / 클라우드 오브젝트 스토리지 | **SeaweedFS** 3노드 분산 (RWX, 복제) |
| DB | Postgres 컨테이너 1개 | **CloudNativePG** primary + replica, 자동 승격 |
| 확장 | 고정 1개 | api **HPA 2~3** + 노드 분산 + PDB, 자원 요청·제한 측정 후 설정 |
| 검사 방식 | 사람이 이미지 업로드 | **실시간 추론**: 라인 시뮬레이터(StatefulSet)가 계속 송신 |
| 화면 | 업로드 검사·재검토·대시보드 | **라인 모니터 탭** 추가: 라인별 상태, 정지/시작 버튼, 실시간 피드, 미분류 목록 |
| 데이터 관리 | 계속 쌓임 | **보관 정리 CronJob** (재검토 대상은 보존) |

### 추가한 순서

| 날짜 | 추가한 것 |
|---|---|
| 12-07 | 클라우드 의존 제거, 사내 저장소(Gitea·zot·devpi), kind로 k8s 배포 연습 |
| 12-09 | VM 3대에 kubeadm·CRI-O·Calico 클러스터를 손으로 구축 → 같은 단계를 Ansible로 (`node-prep`·`init`·`join`) |
| 12-10 | worker-3을 Ansible로 추가, 애드온(local-path·metrics-server·helm·Traefik) 자동화, 앱 티어 분리 |
| 12-11 | Secret 분리 + Sealed Secrets, Argo CD GitOps, 도메인 접속 |
| 12-12 | 실시간 추론(라인 시뮬레이터, HPA, 라인 증설 시연), 보관 CronJob, Traefik 2개 + HAProxy LB VM |
| 12-13 | Tekton CI + 배포 PR 흐름, 라인 모니터 UI, SeaweedFS 3노드, CloudNativePG 전환, 노드·DB 장애 시험 |

---

## 4. 설계 원칙

모든 선택은 아래 다섯 가지 원칙에서 나왔습니다.

1. **폐쇄망에서 돌아야 한다.** 고객 공장은 인터넷이 없습니다. 그래서 코드(Gitea), 이미지(zot), 파이썬 패키지(devpi)를 사내 서버에 두고, 클러스터는 이 셋만 바라봅니다.
2. **손으로 만든 것은 다시 만들 수 없다.** 현장마다 같은 클러스터를 설치해야 합니다. 그래서 노드 설정은 Ansible로, 앱 상태는 Git으로만 바꿉니다(GitOps). 손으로 한 작업은 먼저 기록한 뒤 플레이북으로 옮겼습니다.
3. **노드 한 대가 죽어도 라인은 멈추면 안 된다.** 3교대로 운영하는 공장에서 서버 한 대 고장으로 검사가 멈추면 생산이 멈춥니다. 그래서 상태가 있는 구성 요소(파일, DB, 입구)까지 모두 다중화했습니다.
4. **운영 환경 변경은 사람이 승인한다.** 빌드는 자동으로 하지만, 배포는 사람이 PR을 머지해야 반영됩니다. 무엇이 언제 누구 승인으로 바뀌었는지 Git 기록으로 남습니다.
5. **표준을 지킨다(OCI · CRI · CNI · CSI).** 구현체는 바뀔 수 있어도 인터페이스는 바뀌지 않게 했습니다. 예를 들어 네트워크 정책은 Calico 전용 CRD를 쓰지 않고 표준 NetworkPolicy만 쓰기로 정해, 다른 CNI로 바꿔도 그대로 쓸 수 있습니다.

---

## 5. 전체 구성

```mermaid
flowchart LR
  user[작업자·관리자] --> lb[LB VM<br/>HAProxy]
  lb --> t1[Traefik<br/>worker-1]
  lb --> t3[Traefik<br/>worker-3]

  subgraph k8s[쿠버네티스 클러스터]
    t1 & t3 --> web[web ×2]
    web --> api[api ×2~3<br/>HPA]
    line[라인 시뮬레이터<br/>line-0..N] --> api
    api --> pg[(CNPG<br/>primary + replica)]
    api --> sw[(SeaweedFS<br/>RWX 공유 파일)]
    mlflow[MLflow] --> pg
    mlflow --> sw
    trainer[trainer] --> mlflow
    argocd[Argo CD]
    tekton[Tekton]
  end

  subgraph platform[클러스터 밖 플랫폼 서버]
    gitea[Gitea<br/>코드]
    zot[zot<br/>이미지]
    devpi[devpi<br/>패키지]
  end

  gitea -- 웹훅 --> tekton
  tekton -- 이미지 push --> zot
  tekton -- 배포 PR 브랜치 --> gitea
  gitea -- main 감시 --> argocd
  ansible[Ansible 실행 서버] -. 구축·관리 .-> k8s
```

### 노드 역할

노드 역할은 Ansible 인벤토리 그룹 하나로 정하고, 플레이북이 이를 노드 라벨로 바꿉니다. 노드를 추가할 때 인벤토리에 한 줄만 넣으면 됩니다.

| 노드 | 그룹(라벨) | 올라가는 것 |
|---|---|---|
| control | control | API 서버, etcd (앱 파드 없음) |
| worker-1 | ingress, storage | Traefik, SeaweedFS, CNPG, 앱 |
| worker-2 | storage | SeaweedFS, 앱 (나중에 GPU 학습·LLM 전용으로 taint 예정) |
| worker-3 | ingress, storage | Traefik, SeaweedFS, CNPG, 앱 |

---

## 6. 구성 요소별 선택과 이유

### 6.1 클러스터 기반

| 영역 | 선택 | 검토한 대안 | 이유 |
|---|---|---|---|
| 설치 방식 | **kubeadm + Ansible** | k3s, RKE2, 손 설치 | 각 단계(커널 모듈, sysctl, 런타임, init, join)를 직접 다뤄야 현장 장애 때 원인을 알 수 있음. 손으로 한 번 하고 같은 단계를 Ansible 작업으로 옮김 |
| 컨테이너 런타임 | **CRI-O** | containerd | k8s와 버전 번호가 같이 올라가 호환 관리가 쉽고, k8s 전용이라 가벼움 |
| CNI | **Calico (VXLAN)** | Flannel, Cilium | Flannel은 NetworkPolicy가 없음. OpenStack 포트 보안이 다른 노드 IP를 가진 패킷을 막아서 BGP 대신 VXLAN 캡슐화 사용 |
| API 주소 | **DNS 이름**(`k8s-api.zerodefect.internal`) | control IP | 처음부터 이름으로 init해야 나중에 control을 3대로 늘리고 앞에 LB를 둘 때 인증서를 다시 만들지 않음 |
| 버전 | **k8s 1.33** | 최신 버전 | 최신은 애드온 호환이 덜 검증됨. 대신 지원 종료 버전이라 업그레이드 계획을 한계에 적음 |

### 6.2 클러스터 밖에 둔 것: 플랫폼 서버

Gitea · zot · devpi는 **클러스터 안에 넣지 않았습니다.** 클러스터를 처음 설치하거나 복구할 때 이미지와 코드를 받아 와야 하는데, 그 저장소가 클러스터 안에 있으면 닭과 달걀 문제가 생깁니다. 그래서 별도 VM에서 rootless Podman + systemd(Quadlet)로 돌립니다.

### 6.3 외부 접속: HAProxy LB VM + Traefik 2개

- 일반 온프레미스라면 **MetalLB**(가상 IP)가 표준입니다. 직접 시험해 봤습니다. 노드에 IP를 붙이고 ARP를 보냈더니 OpenStack 포트 보안이 막았습니다. 포털에서는 포트 설정을 바꿀 수 없어서 쓸 수 없었습니다.
- 그래서 **클러스터 밖 VM에 HAProxy**를 두었습니다. HAProxy가 Traefik이 있는 두 노드를 2초마다 확인하다가, 죽은 노드는 빼고 보냅니다.
- Traefik은 2개를 서로 다른 노드에 두고 PDB를 걸었습니다. 노드 점검 중에도 하나는 남습니다.
- 공장 랙에서는 이 LB VM이 MetalLB나 하드웨어 L4로 바뀌는 자리입니다.

### 6.4 저장: SeaweedFS + CloudNativePG

처음에는 노드 로컬 디스크(local-path)를 썼습니다. 그런데 파드가 그 노드에 묶여서, **노드가 죽으면 api와 DB도 같이 멈추는** 구조였습니다. 원칙 3을 지키려고 두 가지로 나눴습니다.

| 데이터 | 저장소 | 이유 |
|---|---|---|
| 공유 파일 (데이터셋·모델 assets, MLflow 아티팩트, 검사 이미지) | **SeaweedFS** (CSI, RWX) | 여러 api 파드가 어느 노드에서든 같은 파일을 읽고 써야 함. Rook-Ceph는 노드 3대·RAM 16G 환경에 너무 무거움. SeaweedFS는 가볍고 나중에 MLflow용 S3 게이트웨이로도 쓸 수 있음 |
| DB (검사 이력, MLflow 메타데이터) | **CloudNativePG** | Postgres는 파일 공유로 다중화하면 안 됨(동시 쓰기로 손상). DB 자체 복제(스트리밍 복제)와 자동 승격이 필요. CNPG는 이걸 k8s 방식으로 관리 |

- **SeaweedFS:** master 3(Raft로 리더 선출), filer 3, volume 3을 worker 3대에 하나씩 둡니다. 복제 설정은 `001`이에요(같은 랙 안 다른 서버에 사본 1개). GPU 노드(worker-2)도 포함했습니다. 노드 한 대 장애를 견디려면 최소 3대가 있어야 해서, 자원이 아까워도 넣었습니다.
- **CNPG:** 인스턴스 2개를 서로 다른 노드에 강제로 띄웁니다(anti-affinity required). 앱은 `zd-pg-rw` 서비스 이름만 알면 되고, primary가 바뀌면 이 주소가 새 primary를 따라갑니다.
- **이전:** 옛 DB에서 CNPG `import`로 옮겼고, 9개 테이블의 건수가 같은지 확인했습니다. 공유 파일은 복사 Job으로 옮긴 뒤 파일 수를 비교했습니다. 옛 DB와 옛 볼륨은 하루 운영한 뒤 지우려고 안전망으로 남겨 두었습니다.

### 6.5 배포: Tekton → 배포 PR → Argo CD

```mermaid
sequenceDiagram
  participant Dev as 개발자
  participant Git as Gitea
  participant Tk as Tekton
  participant Zot as zot
  participant Rev as 승인자
  participant Argo as Argo CD
  Dev->>Git: main에 코드 push
  Git->>Tk: 웹훅 (서명 검증, deploy/만 바뀐 push는 무시)
  Tk->>Tk: clone → 테스트(serving/tests) → 베이스 이미지(해시로 재사용) → app·web 병렬 빌드
  Tk->>Zot: 이미지 push (태그 = 커밋 12자리)
  Tk->>Git: main 에 stage 이미지 태그 커밋 (deploy/overlays/stage)
  Git->>Argo: main 변경 감지 → stage 자동 동기화
  Rev->>Git: stage 확인 후 prod 태그 PR 머지 (deploy/overlays/prod)
  Git->>Argo: prod 동기화
```

| 결정 | 이유 |
|---|---|
| Jenkins를 버리고 **Tekton** | Jenkins VM은 클러스터 밖에서 kubeconfig를 들고 있어야 했음. Tekton은 클러스터 안에서 파드로 빌드하고, 파이프라인 자체도 YAML이라 Git으로 관리됨 |
| CI는 **stage 태그만** 올리고 prod는 **배포 PR** | 빌드 성공이 곧 운영 배포면 잘못된 이미지가 공장에 바로 나감. stage에서 확인한 태그만 PR 한 단계로 승인 기록을 남겨 prod에 올리고, 되돌릴 때도 PR revert면 됨 |
| 태그 = **커밋 해시** | `latest`를 쓰면 어떤 코드가 돌고 있는지 알 수 없음. 해시면 이미지 ↔ 코드가 1:1 |
| `deploy/`만 바뀐 push 무시 | 배포 PR 머지가 다시 빌드를 부르는 무한 반복을 막음 |
| 쓰기 키는 **마지막 단계에만** 마운트 | 빌드 단계에서 쓰기 권한이 새지 않게 최소 권한 |
| **Argo CD** 자동 동기화 + selfHeal | 누가 kubectl로 손대도 Git 상태로 되돌아감. 클러스터의 정답은 Git 하나 |

### 6.6 비밀값: Sealed Secrets

DB 비밀번호 같은 값을 Git에 그대로 넣을 수는 없습니다. 그렇다고 Git 밖에 두면 GitOps가 깨집니다. 그래서 **클러스터 공개키로 암호화한 값만 Git에 넣습니다.** 복호화는 클러스터 안 컨트롤러만 할 수 있습니다. Vault/OpenBao는 더 강력하지만 운영 부담이 커서, 현 규모에서는 과하다고 보고 다음 단계로 미뤘습니다.

---

## 7. 서비스: 실시간 추론

1차 때는 사람이 이미지를 업로드하는 방식이었습니다. 실제 공장은 카메라가 계속 이미지를 보내서, **라인이 계속 흘러가는 상황**을 재현했습니다.

| 구성 | 방식 | 이유 |
|---|---|---|
| 라인 시뮬레이터 | **StatefulSet** `line` (파드 이름 `line-0`, `line-1` … = 라인 이름) | 라인마다 고정된 이름이 필요함. `replicas`를 늘리면 라인이 늘어남 |
| 추론 api | Deployment + **HPA 2~3** (CPU 70%), 노드 분산(topologySpread), PDB | 라인이 늘면 api가 따라 늘어남. 최소 2개를 서로 다른 노드에 두어 노드 1대 장애에도 추론 유지 |
| CPU 제한 | api 스레드 2개, 요청 1코어 / 제한 2코어 | 측정해 보니 제한이 없을 때 PyTorch가 라인 하나에 3.9코어를 씀. 그대로면 HPA가 의미 없어서 파드당 자원을 고정 |
| 준비 확인 | readinessProbe `/ready` | 모델 로딩(수십 초)이 끝나기 전에 트래픽을 받지 않게 함. 무중단 교체의 전제 |
| 라인 모니터 UI | 라인별 상태·정지/시작 버튼, 최근 검사 피드, 미분류 목록 (3초/10초/30초/수동 갱신 선택) | 화면에는 이미지가 아닌 **결과 목록**만 보냄. 원본은 미분류 건만 열어 봄 |
| 보관 정리 | CronJob (15분마다, 시연용 10분 보관) | 원본 이미지가 계속 쌓이면 디스크가 참. 작업자 재검토 대상은 지우지 않음 (설계상 운영은 90일 보관 후 아카이브) |

**라인 증설 시연:** 라인을 1개에서 3개로 늘렸을 때 HPA가 api를 1개 → 2개 → 3개로 늘리는 것을 확인했습니다.

---

## 8. 검증한 것 (직접 장애를 내서 확인)

| 시험 | 방법 | 결과 |
|---|---|---|
| 입구 노드 장애 | worker-1의 Traefik 포트를 iptables로 차단 | HAProxy가 worker-1을 DOWN 처리, 웹 접속 유지 → 차단 해제 후 자동 복귀 |
| 저장 노드 전원 차단 | worker-3 poweroff | SeaweedFS 리더 재선출. **장애 중에도 새 파일 쓰기 성공**. 노드 복귀 후 자동 재합류, 복제 복구, worker-3에서 장애 중 쓴 파일 읽기 성공 |
| DB primary 삭제 | primary 파드 강제 삭제 | 2~3분 안에 replica가 primary로 승격, 옛 primary는 replica로 재합류, `zd-pg-rw` 주소 자동 전환. 앱 설정 변경 없이 다음 검사가 새 primary에 기록됨 |
| 데이터 이전 | 옛 DB → CNPG, 로컬 볼륨 → SeaweedFS | 9개 테이블 건수 일치, 파일 수 일치 (413/413, 21/21, 18/18) |
| 라인 증설 | 라인 1 → 3 | api 자동 증가 1 → 2 → 3 |
| 자동화 재현성 | 플레이북 전체 재실행 | `changed=0` (멱등). worker-3은 인벤토리에 한 줄 추가 후 `site.yaml`로 합류 |
| CI/CD | main push | 빌드 → 배포 PR → 머지 → Argo가 dev 전체를 새 태그로 교체 |

---

## 9. 자동화 구조 (Ansible)

```
site.yaml
 ├─ node-prep.yaml          swap off, SELinux permissive, 커널 모듈(overlay·br_netfilter·fuse), sysctl,
 │                          k8s·CRI-O 저장소와 패키지, 사내 레지스트리 신뢰, 사내 이름(/etc/hosts)
 ├─ init.yaml               kubeadm config 템플릿으로 init, Calico 설치
 ├─ join.yaml               이미 합류한 노드는 건너뛰고 worker join
 ├─ addons.yaml             local-path, metrics-server, helm, 노드 역할 라벨, SeaweedFS + CSI,
 │                          CloudNativePG, Traefik, CoreDNS 사내 이름, Argo CD, Sealed Secrets, Tekton
 └─ argocd-bootstrap.yaml   Argo CD에 앱 저장소 연결(읽기 키), root 앱, CI용 키·웹훅 비밀값
lb.yaml                     LB VM에 HAProxy (백엔드는 인벤토리 ingress 그룹에서 자동 생성)
```

- **버전은 `group_vars/all.yaml` 한 곳에서** 관리합니다. 버전을 고정하지 않으면 현장마다 다른 클러스터가 생깁니다.
- **긴 설정은 `templates/*.j2`로 분리**했습니다(kubeadm, Calico, CoreDNS, HAProxy, SeaweedFS). 플레이북에는 무엇을 하는지만 남겨 팀원이 읽기 쉽게 했습니다.
- **멱등성:** 모든 작업은 두 번 실행해도 결과가 같습니다. 예를 들어 Calico 설정이 매번 `configured`로 나오던 문제는, `kubectl diff`로 오퍼레이터가 기본값을 채워 넣는다는 것을 찾아서 그 값을 명시해 해결했습니다.
- **역할은 데이터로:** 어떤 노드가 입구/저장 역할인지는 인벤토리 그룹이 정하고, 라벨·HAProxy 백엔드·SeaweedFS 개수(`replicas: groups['storage'] | length`)가 모두 여기서 계산됩니다.

---

## 10. 알려진 한계와 다음 단계

숨기지 않고 적습니다. 대부분은 "시간 때문에 뒤로 미룬 것"이며 해결 방향을 정해 두었습니다.

| 한계 | 영향 | 다음 단계 |
|---|---|---|
| control plane 1대 | control이 죽으면 새 배포·스케줄링 불가(돌던 파드는 유지) | API 주소를 이미 DNS 이름으로 만들어 두어, control 3대 + LB로 확장 가능 |
| GPU 학습 미구현 | 재학습은 아직 CPU | worker-2를 GPU 노드로 지정(라벨 + taint). 저장소 파드에는 toleration 추가, 학습은 Job |
| 폐쇄망 완전 분리 미완 | 애드온 매니페스트와 helm 차트를 아직 인터넷에서 받음 | 매니페스트·차트를 사내 Gitea/zot(OCI)로 반입 |
| 빈 환경 처음부터 설치 미검증 | 애드온 일부는 손 설치 후 플레이북에 맞춤. Sealed Secrets 키 복원 단계가 플레이북에 없음 | 새 환경에서 리허설 + 설치 순서 문서화 |
| 보안 | zot이 http, 앱 컨테이너가 root, metrics-server가 kubelet 인증서 검증 생략, 보안그룹이 넓음 | zot TLS, non-root 이미지, kubelet 인증서 정식 발급, 보안그룹 출발지 축소 |
| DB 백업 없음 | 복제는 있지만 시점 복구 불가 | SeaweedFS S3 게이트웨이에 CNPG 백업(WAL 아카이브) 연결 |
| SeaweedFS 볼륨이 루트 디스크 | 용량 상한 없음 | 별도 디스크 마운트 + 볼륨 개수 상한 |
| 배포 PR을 사람이 만듦 | 브랜치까지만 자동 | 봇 계정 토큰으로 PR 자동 생성 |
| 버전 지원 종료 | k8s 1.33, Calico 3.31, CNPG 1.29 | 함께 업그레이드 (CNPG 1.30은 k8s 1.34 이상 필요) |
| 라인 구분이 파일명 접두어 | DB에서 라인별 집계가 불편 | DB `line_id` 컬럼 + 지표 라벨 (LLM이 라인별 결함 증가를 설명하는 시나리오의 기반) |

---

## 11. 저장소 구성

코드는 **두 저장소**로 나뉩니다. 클러스터를 만드는 쪽과 클러스터 위에서 도는 쪽의 변경 주기와 권한이 다르기 때문입니다.

| 저장소 | 내용 | 주요 경로 |
|---|---|---|
| `platform` | 클러스터와 플랫폼 서버 구축 | `ansible/k8s-cluster/` (플레이북, `group_vars/all.yaml`, `templates/`), `repo-server/` (Gitea·zot·devpi Quadlet) |
| `ksdd2-mlops` | 앱과 배포 설정 | `serving/` (api·web), `containers/` (Containerfile), `ci/tekton/` (파이프라인·트리거), `deploy/` (kustomize base · features · overlays, Argo CD가 main 감시), `deploy/argocd/` (Application) |

이미지 태그는 `deploy/overlays/stage/kustomization.yaml`(Tekton이 main에 자동 커밋)과 `deploy/overlays/prod/kustomization.yaml`(관리자 PR)에서만 바뀝니다. 각각 app · web 두 줄입니다.

### 디렉터리

```text
ksdd2-mlops/
├── serving/            공통 앱 소스 (DEV · STAGE · PROD 같은 코드)
│   ├── api/            FastAPI: 검사 · 라인 · 계정 · 모니터링 API, Publisher · Consumer
│   ├── web/            검사 화면 (HTML · JS · CSS, 번들러 없음)
│   └── tests/          CI(Tekton test 단계)가 돌리는 pytest
├── model/              학습 · 추론 모델 코드 (anomaly, classifier)
├── containers/         이미지 정의: app · web · db(DEV 전용) · zd-torch-base-cpu
├── infra/
│   ├── local/          DEV 실행: up.sh · down.sh · ksdd2.yaml(Pod) · demo-config.yaml
│   ├── mlops/db/       inference DB SQL: schema.sql(신규 구축) · 003(읽기 권한) · 001~026(기존 DB 전환)
│   └── service/        nginx · Prometheus · Grafana 설정 (app 이미지에 포함)
├── deploy/
│   ├── base/           공통 매니페스트 (api · web · CNPG · 라인 시뮬레이터 · 모니터링 …)
│   ├── features/       선택 구성: security · async(RabbitMQ · Publisher · Consumer) · model-server
│   ├── overlays/       stage(features 3개 포함, 태그 자동) · prod(base만, 태그 PR)
│   └── argocd/         Argo CD Application (main 감시)
├── ci/tekton/          CI 파이프라인 · 트리거 · 정리 작업
└── docs/               설계 문서 · 그림
```

---

## 12. 환경별 구성 (DEV · STAGE · PROD)

세 환경 모두 같은 `serving/` · `model/` 코드를 같은 Containerfile로 빌드합니다. 다른 것은 실행 기반 · DB 구축 방식 · 켜는 구성 요소뿐입니다.

| 항목 | DEV (노트북) | STAGE | PROD |
|---|---|---|---|
| 실행 기반 | Podman Pod `ksdd2` (`infra/local/ksdd2.yaml`) | k8s `stage` 네임스페이스 | k8s `prod` 네임스페이스 |
| 실행 · 반영 | `infra/local/up.sh [--build]` · `down.sh` | Argo CD `ksdd2-stage` (main · `deploy/overlays/stage`, 자동 동기화 · prune · selfHeal) | Argo CD `ksdd2-prod` (main · `deploy/overlays/prod`) |
| 이미지 빌드 | 로컬 Podman: db · app · web | Tekton: app · web (태그 = 커밋 12자리), 베이스 이미지는 해시 태그 재사용 | STAGE에서 확인한 태그를 그대로 사용 |
| 이미지 태그 변경 | 로컬 태그 | Tekton이 main에 자동 커밋 | 관리자 PR |
| DB | db 이미지 (PostgreSQL 16) 1개 | CNPG `zd-pg` 2대 (primary + replica) | STAGE와 같은 base |
| DB 신규 구축 | `containers/db/10-inference.sh`: `schema.sql` → `003` | `postgres.yaml` postInit: `schema.sql` → `003` → `900_owner` | STAGE와 같음 |
| 기존 DB 전환 | `up.sh`가 실행마다 `003~026` 적용 (멱등) | Publisher initContainer가 시작마다 `020~026` 적용 (멱등) | 없음 (아래 확인 항목) |
| 네트워크 | Pod 안 `127.0.0.1`, 포트는 localhost에만 | Traefik Ingress + NetworkPolicy(들어오는 것) + CiliumNetworkPolicy(나가는 것) | Traefik Ingress, 정책 없음 |
| 저장소 | Podman 볼륨 | PVC (SeaweedFS RWX 공유) | STAGE와 같은 base |
| 설정 | `demo-config.yaml` (로컬 데모 값) | ConfigMap: web-config · prometheus-config · grafana-datasources · inference-schema · line-simulator | 같음 |
| 비밀값 | 로컬 파일 (커밋하지 않음) | SealedSecret: `ksdd2-secret` · `zd-pg-app` · `zd-pg-grafana` · `rabbitmq` | SealedSecret: `ksdd2-secret` · `zd-pg-app` · `zd-pg-grafana` |
| 비동기 검사 · 모델 서버 | 로컬 추가 구성 (저장소 밖) | `features/async` · `features/model-server` 켬 | 끔 (api 안에서 동기 추론) |
| 모니터링 | Prometheus · Grafana (+ 로컬 추가: Loki · Alloy · 경보 규칙) | Prometheus · Grafana (api 수집만) | 같음 |

### DB 스키마 경로

- **신규 구축**은 최종 CREATE TABLE 파일 `infra/mlops/db/schema.sql` 하나를 씁니다. ALTER를 쌓지 않습니다. DEV와 STAGE가 같은 파일입니다.
- **기존 DB 전환**은 번호 마이그레이션(004~026)이 맡습니다. 모두 `IF NOT EXISTS` 형식이라 다시 돌려도 바뀌는 것이 없습니다.
- 두 경로의 결과(테이블 · 제약 · 인덱스 · 소유자 · 권한)가 같은지 `pg_dump -s`로 비교했습니다.
- 새 컬럼이나 테이블은 `schema.sql`과 새 번호 마이그레이션에 함께 넣습니다.
- `003_grafana_reader.sql`(Grafana 읽기 계정 권한)과 `deploy/base/db/900_owner.sql`(CNPG에서 테이블 소유자를 앱 계정으로 바꿈)은 환경별 설정이라 `schema.sql`에 넣지 않습니다.

### 생산라인 늘리기 (예: 5개)

라인 이름은 StatefulSet `line`의 파드 이름(`line-0` … `line-4`)이고, 검사 파일명 접두어로 API에 전달됩니다. 라인 수를 코드에 고정한 곳은 없습니다. RabbitMQ 큐와 Consumer · 모델 서버는 라인 수와 관계없이 공용입니다.

1. 라인 시뮬레이터 수를 늘립니다: `kubectl -n stage scale statefulset line --replicas=5`. Argo CD가 `replicas`를 무시하도록 설정되어 있어 매니페스트(`replicas: 0`)는 바꾸지 않습니다.
2. 관리자 화면의 라인 관리에서 `line-0` ~ `line-4`를 등록하고 작업자를 배정합니다. 등록하지 않은 라인도 검사는 기록되지만 이름과 배정이 없습니다.
3. 라인별 속도나 불량 비율이 다르면 `deploy/base/line-simulator/lines.json`에 파드 이름을 키로 추가합니다(선택).

### 문서와 실제 구성의 차이

- **CNI:** §6.1은 Calico(VXLAN)로 적혀 있습니다. STAGE 매니페스트는 Cilium을 전제로 합니다(CiliumNetworkPolicy, Hubble 흐름 수집). 실제 클러스터 CNI는 `platform` 저장소 기준으로 확인이 필요합니다.
- **CI:** Jenkins는 쓰지 않습니다. CI는 Tekton(`ci/tekton/`)이고, 이미지 저장소는 zot, 배포는 Argo CD입니다.
