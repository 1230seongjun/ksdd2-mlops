#!/bin/bash
# 검사 이력용 inference DB 생성 + 스키마 적용 (003 은 앞 테이블에 권한을 주므로 마지막)
set -euo pipefail

INFERENCE_DB="${INFERENCE_DB_NAME:-inference}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
    -c "CREATE DATABASE \"$INFERENCE_DB\""

for file in 001_inference_schema.sql 002_accounts.sql 004_inference_review.sql 005_detector_threshold.sql 003_grafana_reader.sql; do
    echo "inference DB 에 $file 적용"
    psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$INFERENCE_DB" -f "/schema/$file"
done

# :'pw' 는 -c 에서 치환되지 않아 표준 입력으로 넘긴다
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$INFERENCE_DB" \
    -v pw="${GRAFANA_READER_PASSWORD:?GRAFANA_READER_PASSWORD 가 필요합니다}" <<'SQL'
ALTER ROLE grafana_reader PASSWORD :'pw';
SQL
