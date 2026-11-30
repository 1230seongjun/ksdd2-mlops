# infra/service/monitoring/prometheus — 운영 Prometheus 설정

| 파일 | 내용 |
|---|---|
| `prometheus.yml` | 추론 API(`api:8000/metrics`)를 15초마다 수집 |

로컬 실행은 같은 Pod 안의 API(`127.0.0.1:8000`)를 수집하는 [`infra/local/app/monitoring/prometheus.yml`](../../../../infra/local/app/monitoring/prometheus.yml)을 씁니다.
