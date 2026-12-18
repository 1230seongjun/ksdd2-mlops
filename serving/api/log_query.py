"""TX23 로그 조회: Alloy 가 수집한 서비스 로그를 Loki HTTP API 로 읽는다 (관리자 API 전용).

Loki 를 Grafana 데이터 소스로 열지 않은 이유: Grafana auth proxy 가 모든 콘솔 사용자를 Viewer 로 가입시키고,
Grafana OSS 는 데이터 소스별 권한이 없어 작업자도 전체 로그를 조회할 수 있게 된다 (보안 담당 전달 사항).
"""
import json
import os
import re
import time
import urllib.parse
import urllib.request

LOKI_URL = os.getenv("LOKI_URL", "http://127.0.0.1:3100").rstrip("/")
LEVELS = ("error", "warning", "info", "debug", "critical", "fatal")
NAME = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")


def _get(path, **params):
    url = f"{LOKI_URL}{path}?{urllib.parse.urlencode(params)}"
    with urllib.request.urlopen(url, timeout=5) as response:
        body = json.loads(response.read())
    if body.get("status") != "success":
        raise RuntimeError("loki error")
    return body["data"]


def _selector(service, level):
    parts = ['service=~".+"']
    if service:
        parts.append(f'service="{service}"')
    if level:
        parts.append(f'level="{level}"')
    return "{" + ", ".join(parts) + "}"


def _line_filter(text):
    """사용자 검색어 → LogQL 문자열 필터 (대소문자 무시 정규식, 특수문자는 이스케이프)."""
    if not text:
        return ""
    escaped = re.escape(text[:100]).replace("\\", "\\\\").replace('"', '\\"')
    return f' |~ "(?i){escaped}"'


def query(service=None, level=None, text=None, minutes=15, limit=200, until=None):
    """until = 창의 끝 (epoch 초, 기본 지금). Incident 상세 · 이후 LLM 분석이 발생 시각 기준으로 같은 함수를 쓴다."""
    if service and not NAME.fullmatch(service):
        raise ValueError("service")
    if level and level not in LEVELS:
        raise ValueError("level")
    minutes, limit = max(1, min(int(minutes), 24 * 60)), max(1, min(int(limit), 500))
    end = int(until * 10**9) if until else time.time_ns()
    start = end - minutes * 60 * 10**9
    try:
        services = _get("/loki/api/v1/label/service/values", start=start, end=end)
    except Exception as exc:
        return {"status": "unavailable", "reason": f"Loki 연결 실패 ({type(exc).__name__})"}
    selector = _selector(service, level)
    streams = _get("/loki/api/v1/query_range", query=selector + _line_filter(text), start=start, end=end,
                   limit=limit, direction="backward")["result"]
    entries = []
    for stream in streams:
        labels = stream["stream"]
        for ts, line in stream["values"]:
            entries.append({"ts": int(ts) // 10**6, "service": labels.get("service"), "level": labels.get("level"),
                            "container": labels.get("container"), "line": line[:2000]})
    entries.sort(key=lambda e: e["ts"], reverse=True)
    counts = _get("/loki/api/v1/query", query=f'sum by (service, level) (count_over_time({selector}{_line_filter(text)}[{minutes}m]))',
                  time=end)["result"]
    return {"status": "ok", "source": "loki (Alloy · journald)", "services": sorted(services), "levels": list(LEVELS),
            "window_minutes": minutes, "entries": entries[:limit], "truncated": len(entries) >= limit,
            "counts": [{"service": c["metric"].get("service"), "level": c["metric"].get("level"), "count": int(float(c["value"][1]))}
                       for c in counts]}
