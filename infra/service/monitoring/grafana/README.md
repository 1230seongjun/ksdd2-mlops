# Grafana

현재 Grafana 데이터는 Compose의 grafana-data 볼륨에 저장된다.

데이터 소스와 대시보드의 파일 관리 방식은
현재 Grafana 설정을 확인한 뒤 결정한다.

## 대시보드 파일 (`dashboards/`)

| 파일 | uid | 쓰는 곳 |
|---|---|---|
| `worker-dashboard.json` | `worker-dashboard` | 검사 화면 모니터링 탭(작업자). 운영 Grafana에서 내보낸 것을 팀원 `local-3tier` 브랜치에서 가져옴 |
| `backend-flow.json` | `zerodefect-flow` | 백엔드 처리 흐름. 로컬 실행에서는 uid만 `admin-dashboard`로 바꿔 모니터링 탭(관리자)에 씀 |

로컬 실행(app 이미지)은 이 폴더를 그대로 넣고 데이터 소스 자리표시자(`${DS_PROMETHEUS}`, `${DS_INFERENCE}`)를 바꿔 자동 등록합니다(`infra/local/app/Containerfile`).
