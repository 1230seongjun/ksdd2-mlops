#!/bin/bash
# db 계층이 빈 데이터 폴더로 처음 뜰 때 한 번만 실행된다 (postgres 공식 이미지의 초기화 단계).
# - POSTGRES_DB(mlflow)는 공식 이미지가 만들고, 여기서는 검사 이력용 inference DB 를 만든다.
# - 신규 DB 는 최종 CREATE TABLE 스키마 하나를 사용한다. 번호 SQL 은 기존 DB 마이그레이션 전용이다.
# - Grafana 계정/권한은 환경별 설정이라 별도로 적용한다.
set -euo pipefail

INFERENCE_DB="${INFERENCE_DB_NAME:-inference}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
    -c "CREATE DATABASE \"$INFERENCE_DB\""

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$INFERENCE_DB" -f /schema/schema.sql
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$INFERENCE_DB" -f /schema/003_grafana_reader.sql

# psql 변수(:'pw')는 -c 에서는 치환되지 않아 표준 입력으로 넘긴다 (따옴표 처리를 psql 에 맡겨 비밀번호를 안전하게 넣기 위해)
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$INFERENCE_DB" \
    -v pw="${GRAFANA_READER_PASSWORD:?GRAFANA_READER_PASSWORD 가 필요합니다}" <<'SQL'
ALTER ROLE grafana_reader PASSWORD :'pw';
SQL
