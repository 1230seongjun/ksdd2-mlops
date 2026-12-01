# infra — 환경별 실행 구성

같은 시스템을 환경마다 어떻게 띄우는지 모은 곳입니다. `mlops/` · `service/`는 NHN Cloud에서 운영할 때 서버 두 대에 띄우던 Docker Compose 스택과 설정입니다. 서버 · 사설 네트워크 · Object Storage가 있어야 해서 compose 파일 자체는 로컬에서 실행하지 않습니다. 대신 **안에 든 코드 · 설정 중 일부를 로컬 실행 이미지가 그대로 가져다 씁니다**(아래 표).

| 폴더 | 운영에서 | 로컬 실행에서 쓰는 것 |
|---|---|---|
| [`mlops/`](mlops/) | mlops-instance(Private): MLflow · PostgreSQL · 실험 대시보드 · DB 백업 | DB 스키마 SQL(`db/`) → db 이미지, MLflow · 실험 대시보드 의존성과 코드 → app 이미지 |
| [`service/`](service/) | service-instance(Public): Nginx · 추론 API · Prometheus · Grafana · 카카오 알림 중계 | Grafana 대시보드 JSON → app 이미지 |
| [`local/`](local/) | (운영에서는 쓰지 않음) | 로컬 3계층 실행: Podman으로 db · app · web Pod를 띄우는 매니페스트 · 스크립트 |

로컬 3계층 이미지 정의(db · app · web)는 특정 실행 환경에 속하지 않아 저장소 최상위 [`containers/`](../containers/)에 있습니다.
