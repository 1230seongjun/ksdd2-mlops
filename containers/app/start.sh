#!/bin/sh
# 사용: start.sh api | mlflow <인자…> | trainer | <그 밖의 명령>
set -eu

# AVX2 없는 CPU 에서 MKL 이 AVX-512 코드로 빠져 죽는 것을 막는다 (COMPATIBLE 만 효과 있었음)
cpu_env() {
    if [ -z "${MKL_CBWR:-}" ]; then
        flags=" $(grep -m1 '^flags' /proc/cpuinfo) "
        case "$flags" in
            *" avx2 "*) ;;
            *) export MKL_CBWR=COMPATIBLE ;;
        esac
    fi
    echo "[start] MKL_CBWR=${MKL_CBWR:-설정 안 함(AVX2 이상 CPU)}" >&2
}

mode="${1:-api}"
[ "$#" -gt 0 ] && shift

case "$mode" in
    api)
        cpu_env
        cd /app/api
        # 변수로 먼저 받아야 bootstrap.py 실패 시 set -e 로 멈춘다
        exports=$(PYTHONPATH=/app/api python /app/local/bootstrap.py)
        eval "$exports"
        exec uvicorn main:app --host 0.0.0.0 --port 8000
        ;;
    mlflow)
	# 로컬 MLflow 서버 기본 실행 설정
        exec mlflow server \
            --host 0.0.0.0 \
            --port 5000 \
            --backend-store-uri "postgresql+psycopg2://${DB_USER}:${DB_PASSWORD}@ksdd2-db:5432/mlflow" \
            --default-artifact-root /mlartifacts \
            --no-serve-artifacts \
            --allowed-hosts "localhost:5000,127.0.0.1:5000" \
            --workers 1 "$@"
        ;;
    trainer)
        cpu_env
        cd /app/model
        exec uvicorn gpu_training_api:app --host 127.0.0.1 --port 8100
        ;;
    *)
        exec "$mode" "$@"
        ;;
esac
