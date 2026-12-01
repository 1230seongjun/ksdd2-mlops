# deploy/web — web 계층 nginx 설정

web 이미지(`web/Containerfile`, nginx)에 들어가는 설정입니다. 검사 화면(`serving/web`)을 제공하고 `/api/` · `/grafana/` 요청을 app 계층으로 전달합니다.

| 파일 | 내용 |
|---|---|
| `default.conf.template` | nginx 공식 이미지가 시작할 때 환경변수를 채워 `default.conf`로 만듭니다 |

운영 설정([`infra/service/nginx/default.conf`](../../infra/service/nginx/default.conf))과 경로 · 인증 흐름은 같고, 다음만 다릅니다.

- HTTPS 대신 HTTP(80): `localhost`는 브라우저가 안전한 주소로 봐서 로그인 쿠키(Secure)가 그대로 동작합니다.
- 전달 대상: compose 서비스 이름 대신 app 계층 Pod 이름 `ksdd2-app`.
- DNS: Docker 고정 주소 대신 컨테이너의 DNS 주소를 씁니다. app Pod를 다시 띄워 주소가 바뀌어도 따라갑니다.
