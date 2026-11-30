# deploy — 로컬 실행 구성

노트북 한 대에서 불량제로를 실행하기 위한 Podman 구성입니다. 운영에서는 NHN Cloud 서버 두 대와 사설 네트워크를 썼지만, 여기서는 같은 기능을 **db · app · web 3계층**(Pod 3개)으로 다시 묶었습니다. 왜 이렇게 바꿨는지는 [로컬 실행 설계](../docs/local-run-design.md)에 있습니다.

## 실행

```bash
# 저장소 최상위에서
deploy/up.sh --build         # 점검 → 이미지 3개 빌드(최상위의 Containerfile.*) → Pod 3개를 띄우고 계층마다 준비될 때까지 확인
deploy/up.sh                 # 빌드 없이 실행 (이미 빌드한 이미지로)
deploy/up.sh --check         # 점검만
deploy/down.sh               # 종료 (데이터 유지)
deploy/down.sh --volumes     # 종료 + 데이터 · 모델 등록 기록까지 지움 (처음 상태로)
```

## 파일

| 파일 · 폴더 | 내용 |
|---|---|
| `up.sh` · `down.sh` | 실행 · 종료 스크립트. `up.sh`는 이미지 빌드(`--build`, 하나씩 차례로, 옛 이미지 정리), 실행 전 점검(Podman 버전, 이미지와 지금 코드의 커밋 비교, 디스크, 메모리, CPU, 포트), 계층별 진행 표시, 검사 이력 DB 스키마 맞추기(이미 쓰던 DB에도 005 적용)까지 합니다. 단계별 출력은 저장소의 `logs/`에 남습니다 |
| `db.yaml` | db 계층 Pod `ksdd2-db` (PostgreSQL) |
| `app.yaml` | app 계층 Pod `ksdd2-app` (추론 API · MLflow · 학습 서버 · 실험 대시보드 · Prometheus · Grafana) |
| `web.yaml` | web 계층 Pod `ksdd2-web` (nginx. 바깥에 열리는 곳은 여기뿐) |
| `demo-config.yaml` | 로컬 전용 데모 비밀번호 · 토큰 4개(DB, Grafana 읽기 계정, 데모 관리자, 학습 서버 호출). 운영 비밀값이 아닙니다. 그 밖의 고정값은 이미지 기본값(`Containerfile.*`의 `ENV`)입니다 |
| [`app/`](app/) | app 계층이 쓰는 스크립트와 설정 (모델 · 데이터셋 받기, 시작 스크립트, 재학습 데이터 만들기) |
| [`db/`](db/) | db 계층 초기화 스크립트 |
| [`web/`](web/) | web 계층 nginx 설정 |

## 네트워크

| 네트워크 | 연결 | 이유 |
|---|---|---|
| `ksdd2-app-db` (192.168.210.0/24) | app ↔ db | DB는 app 계층만 접근 |
| `ksdd2-web-app` (192.168.220.0/24) | web ↔ app | web 계층은 DB에 닿지 않음. nginx는 고정 주소 192.168.220.10 (Grafana가 이 주소에서 온 인증 헤더만 믿음) |

포트는 모두 `127.0.0.1`에만 열립니다(8080 검사 화면, 5000 MLflow, 8502 실험 대시보드).
