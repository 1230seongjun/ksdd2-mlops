# .github/workflows — CI

이 브랜치(`local-run/3tier-jsj`)에 push하거나 main으로 PR을 열면 실행되는 검사입니다.

| 파일 | 하는 일 |
|---|---|
| `ci.yaml` | 스모크 테스트([`serving/tests`](../../serving/tests/)): Python 문법, YAML 탭, 셸 스크립트 문법, 비밀값 · 데이터셋 · 큰 파일이 커밋되지 않았는지 |
| `local-build.yaml` | README의 로컬 실행 방법을 그대로 따라 합니다. 이미지 3개 빌드 → `deploy/up.sh` → 헬스 체크 · 데모 관리자 로그인 · Grafana 인증(401) · MLflow · DB 테이블 확인. 실패하면 컨테이너 로그를 남깁니다 |

운영 당시 쓰던 배포 워크플로(NCR push, 서버별 자가 호스팅 러너 배포)는 NHN 시크릿과 러너가 있어야 해서 [`docs/operations/github-actions`](../../docs/operations/github-actions/)로 옮겨 기록으로 보존했습니다.
