# infra/local — 로컬 3계층 실행

노트북 한 대에서 불량제로를 실행하는 Podman 구성입니다. 운영에서는 NHN Cloud 서버 두 대([`infra/mlops/`](../mlops/) · [`infra/service/`](../service/))와 사설 네트워크를 썼지만, 여기서는 같은 기능을 **db · app · web 3계층**(Pod 3개)으로 다시 묶었습니다.

- 이 폴더: **실행**에 쓰는 파일만 있습니다(스크립트, Pod 매니페스트, 데모 설정).
- 이미지 정의(Containerfile과 이미지에 들어가는 파일): [`containers/`](../../containers/)
- 따라 하기용 안내: [`build.md`](../../build.md) · 설계 이유: [로컬 실행 설계](../../docs/local-run-design.md)

```bash
# 저장소 최상위에서
infra/local/up.sh --build      # 점검 → 이미지 3개 빌드 → Pod 3개를 띄우고 계층마다 준비될 때까지 확인
infra/local/up.sh              # 빌드 없이 실행 (이미 빌드한 이미지로)
infra/local/down.sh            # 종료 (데이터 유지) · --volumes 를 붙이면 처음 상태로
```

## 파일

| 파일 | 내용 |
|---|---|
| `up.sh` | 실행 스크립트. 이미지 빌드(`--build`, `containers/<계층>/Containerfile`을 저장소 최상위 기준으로 하나씩, 옛 이미지 정리), 실행 전 점검(Podman 버전, 이미지와 지금 코드의 커밋 비교, 디스크, 메모리, CPU, 포트), 계층별 진행 표시, 검사 이력 DB 스키마 맞추기(이미 쓰던 DB에도 005 적용)까지 합니다. 단계별 출력은 저장소 최상위의 `logs/`에 남습니다 |
| `down.sh` | 종료 스크립트. web → app → db 순서로 내립니다 |
| `demo-config.yaml` | 로컬 전용 데모 값(DB 계정 · 비밀번호, Grafana 읽기 계정 비밀번호, 데모 관리자 비밀번호, 학습 서버 토큰). 운영 비밀값이 아닙니다 |
| `db.yaml` | Pod `ksdd2-db` — PostgreSQL. 바깥 포트는 열지 않습니다 |
| `app.yaml` | Pod `ksdd2-app` — 컨테이너 6개(mlflow · api · trainer · experiments-ui + Prometheus · Grafana 공식 이미지)와 볼륨 |
| `web.yaml` | Pod `ksdd2-web` — nginx + 검사 화면. 바깥에서 들어오는 입구입니다 |

## 실행 시 값

로컬에서 새로 만든 값은 실행할 때 넘기지 않아도 되도록 이미지나 코드의 기본값으로 두었습니다([`containers/README.md`](../../containers/README.md#기본값)). 운영(mlops · 서비스 스택)에서 온 값은 `app.yaml`에 그대로 둡니다. 다른 값이 필요하면 `-e`로 덮어씁니다.

## 네트워크

| 네트워크 | 연결 | 이유 |
|---|---|---|
| `ksdd2-app-db` (192.168.210.0/24) | app ↔ db | DB는 app 계층만 접근 |
| `ksdd2-web-app` (192.168.220.0/24) | web ↔ app | web 계층은 DB에 닿지 않음. nginx는 고정 주소 192.168.220.10 (Grafana가 이 주소에서 온 인증 헤더만 믿음) |

포트는 모두 `127.0.0.1`에만 열립니다(8080 검사 화면, 5000 MLflow, 8502 실험 대시보드).

## 데이터 초기화

DB 스키마를 처음부터 다시 적용하려면 `infra/local/down.sh --volumes`로 볼륨을 비웁니다. 이미 쓰던 DB에는 해당 SQL만 직접 실행합니다.
