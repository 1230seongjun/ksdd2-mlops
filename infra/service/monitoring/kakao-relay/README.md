# infra/service/monitoring/kakao-relay — Grafana 알림 → 카카오톡 중계 (운영)

Grafana 알림을 받아 카카오톡 '나에게 보내기'로 요약 메시지를 보내는 작은 중계 서버입니다. 카카오 앱 키 · 토큰이 있어야 해서 로컬 실행에서는 쓰지 않습니다.

| 파일 | 내용 |
|---|---|
| `relay.py` | `POST /alert`로 받은 Grafana webhook을 카카오 메시지로 보냅니다. 표준 라이브러리만 쓰고, 토큰이 만료되면 refresh token으로 갱신합니다. `Authorization: Bearer <RELAY_TOKEN>`이 맞는 요청만 받습니다 |
| `get_kakao_token.py` | 처음 한 번 카카오 로그인으로 토큰을 발급받아 저장합니다 (화면에 토큰을 출력하지 않음) |
| `compose.kakao-relay.yaml` | 서비스 스택 네트워크에 붙여 실행 |
| `.env.example` | 필요한 환경변수 이름 (값은 서버 `.env`에만) |
