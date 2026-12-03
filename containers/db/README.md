# containers/db — db 계층 이미지 · 초기화

db 이미지(`containers/db/Containerfile`, PostgreSQL 16)가 **빈 데이터 폴더로 처음 뜰 때 한 번** 실행하는 스크립트입니다.

| 파일 | 내용 |
|---|---|
| `10-inference.sh` | 검사 이력용 `inference` DB를 만들고, 운영과 같은 스키마 SQL(`infra/mlops/db/001~005`)을 적용한 뒤 Grafana 읽기 계정의 비밀번호를 정합니다 |

- MLflow용 `mlflow` DB는 PostgreSQL 공식 이미지가 `POSTGRES_DB` 값으로 만듭니다.
- 스키마를 바꾼 뒤 다시 적용하려면 `infra/local/down.sh --volumes`로 DB 볼륨을 비워야 합니다. 이미 쓰던 DB에는 해당 SQL만 직접 실행합니다.
