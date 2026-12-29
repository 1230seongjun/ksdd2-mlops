#!/bin/sh
# 라인 시뮬레이터를 라인 수(LITE_LINES)만큼 띄운다. 시뮬레이터 코드는 STAGE 와 같다.
set -eu
trap 'kill $(jobs -p) 2>/dev/null; exit 0' TERM INT
[ "${LITE_LINES:-2}" -gt 0 ] || { echo "LITE_LINES=0: 라인을 띄우지 않음"; sleep infinity & wait; }
printf '{"default": {"mode": "auto", "interval": %s, "defect_ratio": %s}}\n' \
    "${LITE_INTERVAL:-10}" "${LITE_DEFECT_RATIO:-0.1}" > /tmp/lines.json
until python -c "import urllib.request; urllib.request.urlopen('$API_URL/ready', timeout=3)" 2>/dev/null; do sleep 2; done
i=0
while [ "$i" -lt "${LITE_LINES:-2}" ]; do
    LINE_NAME="line-$i" SETTINGS_FILE=/tmp/lines.json python /app/lite/simulator.py &
    i=$((i + 1))
done
wait
