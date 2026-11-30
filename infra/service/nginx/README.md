# infra/service/nginx — 운영 nginx 설정

운영 service-instance의 입구(HTTPS) 설정입니다. 검사 화면을 제공하고 `/api/`는 추론 API로, `/grafana/`는 로그인 확인(`auth_request`)을 거쳐 Grafana로 전달합니다.

| 파일 | 내용 |
|---|---|
| `default.conf` | 80 · 443(HTTPS) · 업로드 크기 제한 · Docker DNS · 경로별 전달 · Grafana 인증 헤더 |

로컬 실행은 같은 경로 · 인증 흐름을 HTTP와 Pod 이름으로 바꾼 [`infra/local/web/default.conf.template`](../../../infra/local/web/default.conf.template)을 씁니다.
