# infra/mlops/backup — PostgreSQL 백업 (운영)

mlops 서버에서 cron으로 매일 실행하던 DB 백업 스크립트입니다. 로컬 실행에서는 쓰지 않습니다.

| 파일 | 내용 |
|---|---|
| `pg_backup.sh` | `mlflow` · `inference` DB를 `pg_dump -Fc`로 덤프하고 목차를 검증한 뒤 Object Storage `backups` 버킷에 올리고, 크기를 확인하고 보관 기간이 지난 것을 지웁니다. 계정 정보는 비밀번호를 빼고 함께 백업합니다 |

설치와 cron 등록 방법은 스크립트 맨 위 주석에 있습니다. 이 백업으로 운영이 끝난 뒤에도 MLflow 모델 버전 기록을 복원해, 로컬 실행에 넣을 최종 모델(이상 탐지 v5 · 결함 분류 v2)의 저장 위치를 정확히 찾았습니다.
