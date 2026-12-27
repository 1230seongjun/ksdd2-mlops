# containers/web — web 계층 이미지 (nginx)

web 이미지(`containers/web/Containerfile`, nginx)에 들어가는 설정입니다. 검사 화면(`serving/web`)을 제공하고 `/api/` · `/grafana/` 요청을 같은 Pod 의 API · Grafana 로 전달합니다.

| 파일 | 내용 |
|---|---|
| `default.conf.template` | nginx 공식 이미지가 시작할 때 환경변수를 채워 `default.conf`로 만듭니다 |

운영 설정([`infra/service/nginx/default.conf`](../../infra/service/nginx/default.conf))과 경로 · 인증 흐름은 같고, 다음만 다릅니다.

- HTTPS 대신 HTTP(80): `localhost`는 브라우저가 안전한 주소로 봐서 로그인 쿠키(Secure)가 그대로 동작합니다.
- 전달 대상: compose 서비스 이름 대신 `127.0.0.1` (같은 Pod 안이라 localhost 로 통신).
