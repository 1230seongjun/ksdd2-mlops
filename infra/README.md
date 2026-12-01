# infra — 운영 서버 구성

NHN Cloud에서 운영할 때 서버 두 대에 띄우던 Docker Compose 스택과 설정입니다. 서버 · 사설 네트워크 · Object Storage가 있어야 해서 compose 파일 자체는 로컬에서 실행하지 않습니다. 대신 **안에 든 코드 · 설정 중 일부를 로컬 실행 이미지가 그대로 가져다 씁니다**(아래 표).

| 폴더 | 운영에서 | 로컬 실행에서 쓰는 것 |
|---|---|---|
| [`mlops/`](mlops/) | mlops-instance(Private): MLflow · PostgreSQL · 실험 대시보드 · DB 백업 | DB 스키마 SQL(`db/`) → db 이미지, MLflow · 실험 대시보드 의존성과 코드 → app 이미지 |
| [`service/`](service/) | service-instance(Public): Nginx · 추론 API · Prometheus · Grafana · 카카오 알림 중계 | Grafana 대시보드 JSON → app 이미지 |

온프레미스에서 클러스터 밖에 두는 서비스(SeaweedFS, zot, Gitea)의 VM 구성은 [`onprem/`](onprem/)에 있습니다. 위 두 폴더와 달리 실제로 VM에 놓고 쓰는 파일입니다.

로컬 실행 구성은 [`deploy/`](../deploy/)에 있습니다.
