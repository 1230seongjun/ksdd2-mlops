"""장애 주입 서비스 (deploy/features/chaos). 쿠버네티스 쓰기 권한은 이 파드만 갖고 api 는 요청을 전달만 한다.

실행: uvicorn chaos_console:app --port 8200
로그인은 api 가 넘긴 세션 쿠키로 여기서 다시 확인한다 (관리자만).
기록은 장애 이력(incidents, source = 'chaos')에 장애 하나당 한 줄로 남긴다. 실행 상태는 impact.chaos 에 둔다.
"""
import json
import logging
import os
import threading
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, HTTPException
from pydantic import BaseModel, Field

import db
from chaos_engine import (BUNDLES, CAPACITY_PER_SECOND, DEFECT_RATIOS, FAULTS, HOLD_SECONDS, INTERVAL_SECONDS, LINE_PER_SECOND, SURGE_MAX, SURGE_RATE,
                          SURGE_SECONDS, Engine, Kube, Refused, iso, reason_of)
from deps import require_admin

logging.basicConfig(format="%(asctime)s %(levelname)s %(name)s: %(message)s")


class Store:
    @staticmethod
    def _impact(r):
        stage = FAULTS[r["fault"]]["stage"]
        state = {k: v for k, v in r.items() if k not in ("id", "dirty")}
        return json.dumps({"stages": [stage] if stage else [], "chaos": state}, ensure_ascii=False)

    @staticmethod
    def _event(conn, r, kind, detail, at):
        conn.execute("INSERT INTO incident_events (incident_id, kind, actor, detail, at) VALUES (%s, %s, %s, %s, to_timestamp(%s))",
                     (r["id"], kind, r["actor"], json.dumps({**detail, "by": "chaos"}, ensure_ascii=False), at))

    def insert(self, r):
        spec = FAULTS[r["fault"]]
        target = {"tab": "monitor", "view": "infra", "type": "node" if r["fault"] == "kubelet" else "pod", "id": r["target"]}
        facts = [f"관리자가 장애 주입 콘솔에서 실행: {spec['label']} (대상 {r['target']})", f"예상 영향: {spec['impact']}" + (f" ({r['rate']}배)" if r.get("rate") else ""), f"기대 복구: {spec['recovery']}"]
        with db.connect_db() as conn:
            row = conn.execute(
                "INSERT INTO incidents (fingerprint, source, rules, severity, title, target, stage, impact, started_at, detected_at, facts) "
                "VALUES (%s, 'chaos', %s, 'warning', %s, %s, %s, %s, to_timestamp(%s), to_timestamp(%s), %s) RETURNING id",
                (f"chaos:{r['run']}:{r['fault']}", ["ChaosInjection"], f"[장애 주입] {spec['label']}", json.dumps(target), spec["stage"],
                 self._impact(r), r["injected_at"], r["injected_at"], json.dumps(facts, ensure_ascii=False))).fetchone()
            self._event(conn, {**r, "id": row[0]}, "opened", {"reason": f"장애 주입: {spec['label']}"}, r["injected_at"])
        return row[0]

    def update(self, r):
        with db.connect_db() as conn:
            conn.execute("UPDATE incidents SET impact = %s, last_seen_at = now(), detected_at = COALESCE(to_timestamp(%s), detected_at) WHERE id = %s",
                         (self._impact(r), r["detected_at"], r["id"]))

    def finish(self, r):
        with db.connect_db() as conn:
            done = conn.execute("UPDATE incidents SET status = 'resolved', resolved_at = to_timestamp(%s) WHERE id = %s AND status <> 'resolved' RETURNING id",
                                (r["recovered_at"], r["id"])).fetchone()
            if done:
                self._event(conn, r, "resolved", {"reason": r["note"] or "복구 확인"}, r["recovered_at"])

    def detect(self, r):
        """기존 감시가 처음 잡은 시각: 이 기록에 붙은 파드 변화(incidents.py) 또는 같은 단계 · 대상의 다른 장애 기록. 없으면 None.
        불량 증가는 시스템 장애가 아니므로 그 라인(또는 전체 라인)의 불량률 경보로 본다."""
        with db.connect_db() as conn:
            return conn.execute(
                "SELECT extract(epoch FROM min(at))::float8 FROM ("
                " SELECT at FROM incident_events WHERE incident_id = %(id)s AND kind = 'change' AND at >= to_timestamp(%(at)s)"
                " UNION ALL"
                " SELECT detected_at FROM incidents WHERE source NOT IN ('chaos', 'business') AND detected_at >= to_timestamp(%(at)s)"
                "    AND (stage = %(stage)s::text OR target->>'id' = %(target)s)"
                " UNION ALL"
                " SELECT started_at FROM incidents WHERE %(fault)s::text = 'defect' AND source = 'business' AND started_at >= to_timestamp(%(at)s)"
                "    AND impact->>'metric' = 'defect' AND impact->>'line' IN (%(target)s, 'all')) AS seen",
                {"id": r["id"], "at": r["injected_at"], "stage": FAULTS[r["fault"]]["stage"], "target": r["target"], "fault": r["fault"]}).fetchone()[0]

    def lines(self):
        with db.connect_db() as conn:
            rows = conn.execute("SELECT code, name FROM production_lines WHERE is_active ORDER BY length(code), code").fetchall()
        return [{"code": code, "name": name} for code, name in rows]

    def load_open(self):
        with db.connect_db() as conn:
            rows = conn.execute("SELECT id, impact->'chaos' FROM incidents WHERE source = 'chaos' AND status <> 'resolved' ORDER BY id").fetchall()
        return [{**state, "id": id_, "dirty": False} for id_, state in rows]

    def recent(self, limit=20):
        with db.connect_db() as conn:
            rows = conn.execute("SELECT id, impact->'chaos' FROM incidents WHERE source = 'chaos' ORDER BY id DESC LIMIT %s", (limit,)).fetchall()
        return [{**state, "id": id_} for id_, state in rows]


store = Store()
engine: Engine | None = None


@asynccontextmanager
async def lifespan(_app):
    global engine
    engine = Engine(Kube(os.environ["KUBERNETES_SERVICE_HOST"], os.getenv("KUBERNETES_SERVICE_PORT", "443")), store)
    threading.Thread(target=engine.loop, name="chaos", daemon=True).start()
    yield


app = FastAPI(title="chaos-console", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


class RunRequest(BaseModel):
    faults: list[str] = Field(min_length=1, max_length=len(FAULTS))
    hold_seconds: int
    interval_seconds: int
    confirm: str = Field(max_length=20)
    line: str | None = Field(default=None, max_length=20)   # 특정 라인 불량 증가에만 쓴다
    defect_ratio: float | None = None
    rate: int = SURGE_RATE   # 처리량 급증의 전송 속도 배수


def _surge():
    """슬라이더 범위와 예상치 계산에 쓰는 값. 라인 대수를 못 읽어도 화면은 나오게 한다 (None = 화면이 등록된 라인 수로 계산)."""
    try:
        lines = engine.kube.line_count()
    except Exception:
        lines = None
    return {"default": SURGE_RATE, "max": SURGE_MAX, "seconds": SURGE_SECONDS, "lines": lines, "per_line": LINE_PER_SECOND, "capacity": CAPACITY_PER_SECOND}


def _status():
    live = {r["id"]: r for r in list(engine.records)}   # DB 에 아직 못 쓴 최신 상태가 우선
    history = [{"id": r["id"], "label": FAULTS[r["fault"]]["label"] + (f" ({r['target']})" if r["fault"] == "defect" else f" ({r['rate']}배)" if r.get("rate") else ""), "phase": r["phase"], "note": r["note"], "injected_at": iso(r["injected_at"]),
                "detected_at": iso(r["detected_at"]), "recovered_at": iso(r["recovered_at"]),
                "restore_at": iso(r["restore_at"]) if not r["restored_at"] else None, "watching": r["id"] in live}
               for r in (live.get(x["id"], x) for x in store.recent()) if r["fault"] in FAULTS]
    state = engine.snapshot()
    return {"enabled": True, "namespace": engine.kube.namespace, "bundles": BUNDLES, "hold_seconds": HOLD_SECONDS, "interval_seconds": INTERVAL_SECONDS,
            "lines": store.lines(), "defect_ratios": DEFECT_RATIOS, "surge": _surge(),
            "faults": [{"id": k, **{f: v[f] for f in ("label", "impact", "recovery")}} for k, v in engine.faults().items()],
            **state, "next_at": iso(state["next_at"]), "errors": [{**e, "at": iso(e["at"])} for e in state["errors"]], "history": history}


@app.get("/health")
def health():
    return {"ok": True}


@app.get("/status")
def status(user: tuple[int, str] = Depends(require_admin)):
    return _status()


@app.post("/runs", status_code=202)
def start(body: RunRequest, user: tuple[int, str] = Depends(require_admin)):
    try:
        engine.start(body.faults, body.hold_seconds, body.interval_seconds, body.confirm, user[0], body.line, body.defect_ratio, body.rate)
    except Refused as exc:
        raise HTTPException(409, str(exc)) from None
    except Exception as exc:
        raise HTTPException(502, f"사전 점검 실패: {reason_of(exc)}") from None
    return _status()


@app.post("/restore", status_code=202)
def restore(user: tuple[int, str] = Depends(require_admin)):
    engine.restore()
    return _status()
