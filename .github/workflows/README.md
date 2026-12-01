# .github/workflows — CI/CD

한 저장소 · 한 코드로 **로컬 실행**과 **NHN Cloud 운영 배포**를 함께 운용합니다. 공통 코드(`serving/`, `model/`)는 같고, 로컬 전용 동작은 환경변수로만 켜지므로 어느 환경에서 실행해도 같은 코드가 같은 방식으로 동작합니다.

## 검사 (PR · push)

| 파일 | 언제 | 하는 일 |
|---|---|---|
| `ci.yaml` | main 으로 PR, 이 브랜치 push | 스모크 테스트([`serving/tests`](../../serving/tests/)): Python 문법, YAML 탭, 셸 스크립트 문법, 비밀값 · 데이터셋 · 큰 파일이 커밋되지 않았는지 |
| `local-build.yaml` | main 으로 PR · push, 이 브랜치 push | README 의 로컬 실행 방법(`infra/local/up.sh --build`)을 그대로 실행 → 헬스 체크 · 데모 관리자 로그인 · Grafana 인증(401) · MLflow · DB 테이블 확인. 실패하면 단계별 로그와 컨테이너 로그를 남깁니다 |

## NHN Cloud 운영 배포

NHN 시크릿(NCR 키 등)과 서버마다 설치한 자가 호스팅 러너가 있어야 동작합니다.

| 파일 | 언제 | 하는 일 | 실행 위치 |
|---|---|---|---|
| `deploy.yaml` | main 으로 PR(빌드 확인) · main push(배포) · 수동 | 바뀐 경로를 감지해 api · mlflow · experiments-ui 이미지를 빌드하고 NCR 에 push 한 뒤, mlops → service 순서로 서버에 배포 | 빌드: GitHub 호스트 러너 / 배포: 서버별 자가 호스팅 러너(`mlops`, `service`) |
| [`../scripts/deploy_stack.sh`](../scripts/deploy_stack.sh) | `deploy.yaml` 이 서버에서 실행 | 파일 · 이미지를 백업하고 compose 로 교체한 뒤, 준비 검사(`/api/ready` 등)가 실패하면 직전 태그로 되돌림 | 자가 호스팅 러너 |
| `ncr-check.yaml` | 수동 | NCR 로그인 · push 가능 여부 점검 | GitHub 호스트 러너 |
| `runner-check.yaml` | 수동 · 이 파일이 바뀐 main push | 서버별 자가 호스팅 러너 동작 점검 | 자가 호스팅 러너 |
| `train.yaml` | 수동 | 학습 PC(Windows GPU)에서 모델 학습 실행 | 자가 호스팅 러너(`windows`, `gpu`) |

> main 에 병합하면 `deploy.yaml` 이 바뀐 경로에 해당하는 서비스를 NHN 서버에 배포합니다. 병합 전에 러너(`runner-check`)와 NCR(`ncr-check`)이 살아 있는지 먼저 확인하세요. 러너가 꺼져 있으면 배포 작업이 러너를 기다리며 대기합니다.
