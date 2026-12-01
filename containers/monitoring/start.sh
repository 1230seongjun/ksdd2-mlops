#!/bin/sh
set -eu

mode="${1:-grafana}"
[ "$#" -gt 0 ] && shift

case "$mode" in
    grafana)
        exec /run.sh "$@"
        ;;
    prometheus)
        exec /usr/local/bin/prometheus \
            --config.file=/etc/prometheus/config/prometheus.yml \
            --storage.tsdb.path=/prometheus \
            --web.listen-address=127.0.0.1:9090 "$@"
        ;;
    *)
        echo "지원하지 않는 실행 모드: $mode" >&2
        exit 2
        ;;
esac
