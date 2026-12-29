<img src="docs/images/banner.gif" alt="불량제로 ZeroDefect. 공장의 폐쇄망 안에서 제품 표면의 결함을 찾는 AI 검사 플랫폼. 마스코트가 벨트 위 제품을 검사해 정상과 불량을 가려낸다" width="100%">

<p align="center">
  <img alt="마지막 커밋" src="https://img.shields.io/github/last-commit/team-zerodefect/zerodefect?style=flat-square&amp;color=2459D3">
  <img alt="주 언어" src="https://img.shields.io/github/languages/top/team-zerodefect/zerodefect?style=flat-square">
  <img alt="방문 수" src="https://hits.sh/github.com/team-zerodefect/zerodefect.svg?style=flat-square&amp;label=visitors&amp;color=1E7F56">
</p>

<p align="center">
  <a href="#서비스"><img alt="서비스" src="https://img.shields.io/badge/%EC%84%9C%EB%B9%84%EC%8A%A4-1C2940?style=for-the-badge"></a>
  <a href="#구조도"><img alt="구조도" src="https://img.shields.io/badge/%EA%B5%AC%EC%A1%B0%EB%8F%84-1C2940?style=for-the-badge"></a>
  <a href="#직접-시험한-결과"><img alt="시험 결과" src="https://img.shields.io/badge/%EC%8B%9C%ED%97%98_%EA%B2%B0%EA%B3%BC-1C2940?style=for-the-badge"></a>
  <a href="#기술-스택"><img alt="기술 스택" src="https://img.shields.io/badge/%EA%B8%B0%EC%88%A0_%EC%8A%A4%ED%83%9D-1C2940?style=for-the-badge"></a>
  <a href="#활용한-데이터와-모델"><img alt="데이터와 모델" src="https://img.shields.io/badge/%EB%8D%B0%EC%9D%B4%ED%84%B0%EC%99%80_%EB%AA%A8%EB%8D%B8-1C2940?style=for-the-badge"></a>
  <a href="#팀"><img alt="팀" src="https://img.shields.io/badge/%ED%8C%80-1C2940?style=for-the-badge"></a>
  <a href="#실행하기"><img alt="실행하기" src="https://img.shields.io/badge/%EC%8B%A4%ED%96%89%ED%95%98%EA%B8%B0-1C2940?style=for-the-badge"></a>
  <a href="docs/phase2.md"><img alt="자세한 문서" src="https://img.shields.io/badge/%EC%9E%90%EC%84%B8%ED%95%9C_%EB%AC%B8%EC%84%9C-2459D3?style=for-the-badge"></a>
</p>

불량제로는 공장 라인의 제품 사진을 받아 **불량인지, 위치가 어디인지, 어떤 색 유형인지** 알려 주는 검사 시스템입니다. 공장 안 서버에 설치하며, 검사뿐 아니라 관제, 재학습, 장애 대응까지 한 화면에서 합니다.

## 서비스

<p align="center">
<a href="docs/images/screens/ops.jpg"><img src="docs/images/card-ops.png" alt="통합 관제. 라인 5개의 사진을 쉬지 않고 검사하고 공장 상황을 한 화면에 보여 줍니다 담당 장준환 · 지연궁(비동기 검사)" width="49%"></a>
<a href="docs/images/screens/line.jpg"><img src="docs/images/card-line.png" alt="불량 원인 분석. 불량이 늘면 언제, 어떤 색으로, 어디에 몰렸는지 평소와 비교합니다 담당 장준환 · 우성윤(검사 이력)" width="49%"></a>
<a href="docs/images/screens/infra.jpg"><img src="docs/images/card-infra.png" alt="인프라 관제와 장애 대응. 서버와 파드의 이상을 색으로 알리고 장애를 일부러 내서 복구도 시험합니다 담당 장준환 · 조성준(알림, 장애 주입)" width="49%"></a>
<a href="docs/images/screens/llm.jpg"><img src="docs/images/card-llm.png" alt="분석 LLM. 말로 물으면 원인을 설명하고 화면에서 위치까지 짚어 줍니다 담당 김찬희" width="49%"></a>
<a href="docs/images/screens/train.jpg"><img src="docs/images/card-train.png" alt="재학습. 작업자가 확정한 사진으로 다시 배우고 품질 기준을 넘은 모델만 남깁니다 담당 지연궁 · 김찬희(모델 개발)" width="49%"></a>
<a href="docs/images/screens/deploy.jpg"><img src="docs/images/card-deploy.png" alt="모델 배포. 서버 1대로 먼저 시험해 비교한 뒤 관리자가 승인하면 라인에 반영합니다 담당 지연궁" width="49%"></a>
</p>

<p align="center"><sub>카드를 누르면 큰 화면을 볼 수 있습니다. 화면 속 숫자는 시연용 예시입니다.</sub></p>

### 현장에서 다시 배우는 모델

<img src="docs/images/retrain.svg" alt="재학습 흐름: 학습, 검증, 카나리 시험, 관리자 승인" width="100%">

새 모델은 네 단계를 모두 지나야 라인에 쓰입니다. 바꾸는 동안에도 검사는 계속되고, 문제가 있으면 이전 모델로 바로 되돌립니다.<br>
<sub>담당: 지연궁(재학습 파이프라인, 모델 배포 화면) · 김찬희(모델 개발과 승격)</sub>

## 구조도

<img src="docs/images/architecture.svg" alt="불량제로 구조도" width="100%">

- **검사:** 라인은 사진을 맡기고 바로 넘어갑니다. 할 일은 DB에 먼저 적어 두기 때문에 큐가 꺼져도 사라지지 않습니다.
- **재학습:** 작업자가 확정한 사진으로 새 모델을 만들고, 시험과 승인을 거쳐 모델 서버에 반영합니다.
- **배포:** 코드를 합치면 stage까지 자동으로 가고, prod는 사람이 확인한 뒤 올립니다.

<sub>담당: 김찬희(클러스터 구축, stage/prod 분리) · 조성준(CI, 통신 정책) · 지연궁(prod 승격 관리) · 우성윤(MLflow와 DB 연동)</sub>

## 직접 시험한 결과

<img src="docs/images/results.svg" alt="평소의 최대 8배로 사진을 보냈을 때 실패 0건, 주 DB를 지운 뒤 4.2초 만에 쓰기 재개, 라인 5개의 사진을 초당 5장 처리, 제어 노드 3대 중 1대를 멈췄을 때 웹 접속 유지" width="100%">

시험 방법과 날짜, 고친 문제, 남은 한계는 [자세한 문서](docs/phase2.md#장애를-내-본-결과)에 있습니다.

## 기술 스택

<p align="center">
  <img alt="PyTorch" src="https://img.shields.io/badge/PyTorch-EE4C2C?style=flat-square&amp;logo=pytorch&amp;logoColor=white" height="26">
  <img alt="FastAPI" src="https://img.shields.io/badge/FastAPI-009688?style=flat-square&amp;logo=fastapi&amp;logoColor=white" height="26">
  <img alt="MLflow" src="https://img.shields.io/badge/MLflow-0194E2?style=flat-square&amp;logo=mlflow&amp;logoColor=white" height="26">
  <img alt="llama.cpp" src="https://img.shields.io/badge/llama.cpp-1C2940?style=flat-square" height="26">
  <img alt="RabbitMQ" src="https://img.shields.io/badge/RabbitMQ-FF6600?style=flat-square&amp;logo=rabbitmq&amp;logoColor=white" height="26">
  <img alt="PostgreSQL" src="https://img.shields.io/badge/PostgreSQL-4169E1?style=flat-square&amp;logo=postgresql&amp;logoColor=white" height="26">
  <img alt="CloudNativePG" src="https://img.shields.io/badge/CloudNativePG-1C2940?style=flat-square" height="26"><br>
  <img alt="SeaweedFS" src="https://img.shields.io/badge/SeaweedFS-1E7F56?style=flat-square" height="26">
  <img alt="Kubernetes" src="https://img.shields.io/badge/Kubernetes-326CE5?style=flat-square&amp;logo=kubernetes&amp;logoColor=white" height="26">
  <img alt="CRI-O" src="https://img.shields.io/badge/CRI--O-1C2940?style=flat-square" height="26">
  <img alt="Cilium" src="https://img.shields.io/badge/Cilium-F8C517?style=flat-square&amp;logo=cilium&amp;logoColor=black" height="26">
  <img alt="Traefik" src="https://img.shields.io/badge/Traefik-24A1C1?style=flat-square&amp;logo=traefikproxy&amp;logoColor=white" height="26">
  <img alt="Ansible" src="https://img.shields.io/badge/Ansible-EE0000?style=flat-square&amp;logo=ansible&amp;logoColor=white" height="26">
  <img alt="Gitea" src="https://img.shields.io/badge/Gitea-609926?style=flat-square&amp;logo=gitea&amp;logoColor=white" height="26"><br>
  <img alt="Tekton" src="https://img.shields.io/badge/Tekton-FD495C?style=flat-square&amp;logo=tekton&amp;logoColor=white" height="26">
  <img alt="Argo CD" src="https://img.shields.io/badge/Argo_CD-EF7B4D?style=flat-square&amp;logo=argo&amp;logoColor=white" height="26">
  <img alt="zot" src="https://img.shields.io/badge/zot-1C2940?style=flat-square" height="26">
  <img alt="Sealed Secrets" src="https://img.shields.io/badge/Sealed_Secrets-5C6472?style=flat-square" height="26">
  <img alt="Prometheus" src="https://img.shields.io/badge/Prometheus-E6522C?style=flat-square&amp;logo=prometheus&amp;logoColor=white" height="26">
  <img alt="Grafana" src="https://img.shields.io/badge/Grafana-F46800?style=flat-square&amp;logo=grafana&amp;logoColor=white" height="26">
  <img alt="Loki" src="https://img.shields.io/badge/Loki-F2A900?style=flat-square&amp;logo=grafana&amp;logoColor=black" height="26">
</p>

<p align="center">각 기술을 고른 이유는 <a href="docs/phase2.md#기술을-고른-이유">기술 선택</a>에 정리했습니다.</p>

## 활용한 데이터와 모델

<table>
<tr>
<th width="230">이름</th>
<th width="530">어디에 썼나</th>
<th width="250">라이선스 · 출처</th>
</tr>
<tr>
<td width="230"><b><a href="https://www.vicos.si/resources/kolektorsdd2/">KolektorSDD2</a></b></td>
<td width="530">제품 표면 사진 데이터셋. 원본은 정상 2,979장, 결함 356장입니다. 가운데를 184×597로 자르고 검수해 정상 2,978장, 결함 279장을 썼습니다.</td>
<td width="250"><b>CC BY-NC-SA 4.0</b><br>비상업 용도만 가능, 출처 표기, 같은 라이선스로 공유<br>Kolektor Group · ViCoS Lab</td>
</tr>
<tr>
<td width="230"><b>PatchCore<br>+ Wide ResNet50-2</b></td>
<td width="530">1단계 검사. 정상 사진만 배워서 다른 점이 있으면 불량으로 판정합니다.</td>
<td width="250">CVPR 2022 논문을 직접 구현<br>torchvision 사전학습 가중치</td>
</tr>
<tr>
<td width="230"><b>U-Net<br>+ ResNet34</b></td>
<td width="530">2단계 검사. 불량의 위치와 색 유형 4가지를 구분합니다.</td>
<td width="250"><a href="https://github.com/qubvel-org/segmentation_models.pytorch">segmentation_models.pytorch</a><br>MIT</td>
</tr>
<tr>
<td width="230"><b><a href="https://huggingface.co/Qwen/Qwen2.5-14B-Instruct">Qwen2.5-14B-Instruct</a></b></td>
<td width="530">분석 LLM. 지금 상황과 원인을 말로 설명합니다. 4비트로 줄인 파일을 사내 GPU에서 돌립니다.</td>
<td width="250">Apache 2.0</td>
</tr>
<tr>
<td width="230"><b><a href="https://github.com/ggml-org/llama.cpp">llama.cpp</a></b></td>
<td width="530">위 LLM을 인터넷 없이 실행합니다.</td>
<td width="250">MIT</td>
</tr>
</table>

데이터셋 논문 인용과 라벨 검수 과정, 모델 성능은 [1차 README](docs/phase1-README.md)에 있습니다. 이 저장소에는 데이터셋 사진을 넣지 않았습니다.

## 팀

<img src="docs/images/team-hub.svg" alt="불량제로 팀 대시보드. 팀원 5명의 역할, 날짜별 커밋 415개, 핵심 기술, 사용한 언어, 만든 서비스 6가지" width="100%">

<p align="center">
<a href="https://github.com/1230seongjun"><img src="docs/images/team-1230seongjun.svg" alt="조성준. CI · 보안 · 알림. 코드 저장소 관리, 통신 정책, 장애 주입" width="18.5%"></a>
<a href="https://github.com/cksgml0614"><img src="docs/images/team-cksgml0614.svg" alt="김찬희. 클러스터 · LLM. 클러스터 구축과 이전, stage/prod 분리, 모델 개발과 승격" width="18.5%"></a>
<a href="https://github.com/junhwan12"><img src="docs/images/team-junhwan12.svg" alt="장준환. 웹 · 관제. 웹 서비스와 UI, 추론 API, 인증, 모니터링, 라인 데이터" width="18.5%"></a>
<a href="https://github.com/wonair1"><img src="docs/images/team-wonair1.svg" alt="지연궁. 비동기 검사 · 재학습. RabbitMQ 비동기 처리, 재학습과 모델 배포, prod 승격 관리, 모델 개발" width="18.5%"></a>
<a href="https://github.com/seongyunu6"><img src="docs/images/team-seongyunu6.svg" alt="우성윤. 검사 이력 · 데이터. 검사 이력 조회, CSV 내보내기, MLflow, DB 연동, 환경변수 관리" width="18.5%"></a>
</p>

## 실행하기

Kubernetes 없이 노트북에서 기본 검사와 재학습을 볼 수 있습니다. RabbitMQ, 카나리, LLM은 들어 있지 않습니다.

```bash
git clone https://github.com/team-zerodefect/zerodefect.git
cd zerodefect
infra/local/up.sh --build
```

Podman 4.9 이상, git-lfs, 디스크 15GB, 메모리 4GB(재학습은 8GB)가 필요합니다. 실행이 끝나면 `http://localhost:8080`으로 접속합니다. 자세한 내용은 [로컬 실행 안내](infra/local/README.md)에 있습니다.

## 저장소 구성

<img src="docs/images/structure.svg" alt="저장소 구성. serving: 검사 서비스, api · consumer · publisher · 모델 서버 · 웹 화면 / model: 모델, 이상 탐지 · 색 분류 학습 코드와 등록 기준 / deploy: 배포 설정, base 공통 · features 기능별 · overlays 환경별 · argocd / ci/tekton: 자동화, PR 테스트 · 이미지 빌드 · stage 배포 / containers: 이미지, 서비스와 학습 서버의 이미지 정의 / infra: 기반, DB 스키마 · 모니터링 설정 · 로컬 실행 / ops: 운영 도구, 장애 시연과 점검에 쓰는 도구 / docs: 문서, 자세한 설계 · 1차 README · 그림" width="100%">

## 문서

<p align="center">
<a href="docs/phase2.md"><img src="docs/images/doc-phase2.svg" alt="2차 자세한 문서" width="32%"></a>
<a href="docs/phase1-README.md"><img src="docs/images/doc-phase1.svg" alt="1차 README" width="32%"></a>
<a href="docs/local-run-design.md"><img src="docs/images/doc-local.svg" alt="로컬 실행 설계" width="32%"></a>
</p>

<img src="https://capsule-render.vercel.app/api?type=waving&amp;color=0:1C2940,100:2459D3&amp;height=110&amp;section=footer" alt="" width="100%">
