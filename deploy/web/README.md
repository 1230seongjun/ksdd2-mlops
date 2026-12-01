# deploy/web — web 계층 nginx 설정

web 이미지(`Containerfile.web`, nginx)에 들어가는 설정입니다. 검사 화면(`serving/web`)을 제공하고 `/api/` · `/grafana/` 요청을 같은 Pod의 app 계층 컨테이너로 전달합니다.

| 파일 | 내용 |
|---|---|
| `default.conf.template` | nginx 공식 이미지가 시작할 때 환경변수를 채워 `default.conf`로 만듭니다 |

운영 설정([`infra/service/nginx/default.conf`](../../infra/service/nginx/default.conf))과 경로 · 인증 흐름은 같고, 다음만 다릅니다.

- HTTPS 대신 HTTP(80): `localhost`는 브라우저가 안전한 주소로 봐서 로그인 쿠키(Secure)가 그대로 동작합니다.
- 전달 대상: compose 서비스 이름 대신 같은 Pod의 `127.0.0.1` (API 8000, Grafana 3000).
- DNS: Docker 고정 주소 대신 컨테이너의 DNS 주소를 씁니다. Pod를 나눠 이름으로 부르게 될 때를 위해 남겨 두었고, 지금은 쓰이지 않습니다.
- `127.0.0.1`로 들어오면 `localhost`로 옮깁니다. 브라우저가 로그인 쿠키를 주소 이름별로 따로 저장하기 때문입니다.
- 로그인하지 않고 `/grafana/`를 열면 401 화면 대신 검사 화면(로그인)으로 보냅니다.
- Grafana Live(웹소켓) 요청을 전달합니다. Grafana 공식 문서 "Run Grafana behind a reverse proxy"의 설정을 따랐습니다.
