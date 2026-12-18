"""가상 현장 장비 (라인 1호기): 센서 · 컨베이어 · 카메라를 흉내 내고, 찍은 사진을 api 로 보낸다.

화면(panel.html)에서 값을 바꾸거나 장애를 넣으면 실제 공장처럼 감지 → 경고(WARN) → 정지(STOP)가 일어난다.
  - 사진은 데이터셋 폴더(DATASET_DIR)의 KSDD2 사진에 조명 · 렌즈 · 진동 효과를 입혀 보낸다
  - 서버로 못 보내면 장비 안에 보관했다가(store-and-forward) 연결되면 같은 작업 ID 로 다시 보낸다 (두 번 검사되지 않음)
  - STOP 은 원인이 없어져도 저절로 풀리지 않는다. 화면의 재가동을 눌러야 한다 (자동 재기동 금지)
화면은 인증이 없으므로 서비스로 열지 않고 kubectl port-forward 로만 연다.

환경변수: API_URL, LINE_NAME, LINE_ASYNC, DATASET_DIR, LINE_EMAIL, LINE_PASSWORD, PORT, BUFFER_MAX
표준 라이브러리 + Pillow · numpy (app 이미지에 이미 있음). 외부 접속 없음.
"""
import io
import json
import os
import random
import signal
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from collections import deque
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
from PIL import Image, ImageEnhance, ImageFilter, ImageStat

API_URL = os.environ.get("API_URL", "http://api:8000").rstrip("/")
LINE = os.environ.get("LINE_NAME", "line-1")
ASYNC = os.environ.get("LINE_ASYNC", "false") == "true"
DATASET = Path(os.environ.get("DATASET_DIR", "/opt/ksdd2/dataset"))
PORT = int(os.environ.get("PORT", "8090"))
BUFFER_MAX = int(os.environ.get("BUFFER_MAX", "60"))
PANEL = Path(__file__).with_name("panel.html")
NORMAL = "정상"
DEFECT_RATIO = 0.1

# 기준값: 경고(WARN) / 정지(STOP)
TEMP_WARN, TEMP_STOP = 35.0, 45.0
HUM_WARN = 70.0
VIB_WARN, VIB_STOP = 2.8, 7.1          # ISO 10816 중형 기계 기준을 본뜬 값 (mm/s)
BRIGHT_WARN, SHARP_WARN = 0.75, 0.6    # 사진 자가 점검: 정상 대비 밝기 · 선명도 비율
CAM_FAIL_STOP = 3                      # 촬영 연속 실패 → 검사 없이 생산하지 않도록 정지
MISSED_STOP = 3                        # 출구 카운터 대비 촬영 누락 → 정지
RESULT_LATE = 30                       # 판정이 이 시간(초) 넘게 안 오면 경고

lock = threading.RLock()
S = {
    "temp_set": 24.0, "hum_set": 48.0, "temp": 24.0, "hum": 48.0,
    "dial": 1.2, "wear": 0.0, "lux": 100.0, "haze": 0.0, "speed": 1.0,
    "faults": {k: False for k in ("bearing", "fan", "vent", "light", "lens", "cable", "prox", "network")},
    "estop": False, "latch": "", "power": True, "remote_stop": False, "defect_next": False,
    "cam_fail": 0, "missed": 0, "produced": 0, "captured": 0, "sent": 0, "ng": 0,
    "bright": 1.0, "sharp": 1.0, "server": "연결 확인 중", "login_error": "",
}
events = deque(maxlen=60)
shots = deque(maxlen=5)        # 최근 촬영 (화면 미리보기)
outbox = deque()               # 아직 서버로 못 보낸 사진 (보관함)
pending = {}                   # 비동기: 접수했지만 판정을 아직 못 받은 작업
shot_seq = 0
DATASET_COUNT = 0


def now():
    return datetime.now().strftime("%H:%M:%S")


def log(msg):
    events.appendleft({"t": now(), "m": msg})
    print(f"[{LINE}] {msg}", flush=True)


def vibration():
    """다이얼 값 + 베어링 마모. 컨베이어를 감속하면 진동도 줄어든다 (0.5배속이면 75%)."""
    return round((S["dial"] + S["wear"]) * (0.5 + 0.5 * S["speed"]), 1)


def warnings():
    w = []
    if S["temp"] > TEMP_WARN:
        w.append(f"공정 온도 {S['temp']:.1f}℃ (경고 {TEMP_WARN:.0f}℃)")
    if S["hum"] > HUM_WARN:
        w.append(f"습도 {S['hum']:.0f}% (경고 {HUM_WARN:.0f}%)")
    if VIB_WARN < vibration() <= VIB_STOP:
        w.append(f"모터 진동 {vibration():.1f} mm/s (경고 {VIB_WARN})")
    if S["bright"] < BRIGHT_WARN:
        w.append(f"사진 밝기가 정상의 {S['bright'] * 100:.0f}% (조명 점검)")
    if S["sharp"] < SHARP_WARN:
        w.append(f"사진 선명도가 정상의 {S['sharp'] * 100:.0f}% (렌즈 · 진동 점검)")
    if outbox:
        w.append(f"서버로 못 보낸 사진 {len(outbox)}건 보관 중 (최대 {BUFFER_MAX})")
    late = [p for p in pending.values() if time.time() - p["sent_at"] > RESULT_LATE]
    if late:
        w.append(f"판정 지연 {len(late)}건 ({RESULT_LATE}초 넘게 결과 없음)")
    if S["login_error"]:
        w.append(S["login_error"])
    return w


def stop(reason):
    if not S["latch"]:
        S["latch"] = reason
        log(f"정지: {reason}")


def state():
    if not S["power"]:
        return "OFF"
    if S["latch"] or S["remote_stop"]:
        return "STOP"
    return "WARN" if warnings() else "RUN"


def reset_blockers():
    b = []
    if S["estop"]:
        b.append("비상정지 버튼을 먼저 해제하세요")
    if vibration() > VIB_STOP:
        b.append(f"진동을 {VIB_STOP} mm/s 아래로 낮추세요")
    if S["temp"] > TEMP_STOP:
        b.append(f"온도가 {TEMP_STOP:.0f}℃ 아래로 내려가야 합니다")
    if S["faults"]["cable"]:
        b.append("카메라 케이블을 복구하세요")
    if S["faults"]["prox"]:
        b.append("근접 센서를 교체하세요")
    if len(outbox) >= BUFFER_MAX:
        b.append("서버 연결을 복구해 보관함을 비우세요")
    return b


# ---------- 사진 ----------
def load_images():
    folders = {}
    if DATASET.is_dir():
        for folder in sorted(DATASET.iterdir()):
            if folder.is_dir():
                files = sorted(p for p in folder.iterdir() if p.suffix.lower() in (".png", ".jpg", ".jpeg"))
                if files:
                    folders[folder.name] = files
    return folders


def edge_energy(img):
    """윤곽 세기 ÷ 평균 밝기: 어두워지기만 한 사진은 선명도가 떨어진 것으로 보지 않는다."""
    gray = img.convert("L")
    return (ImageStat.Stat(gray.filter(ImageFilter.FIND_EDGES)).mean[0] + 1e-6) / (ImageStat.Stat(gray).mean[0] + 1)


def take_photo(path, lux, haze, vib):
    """원본 사진에 조명 · 렌즈 오염 · 진동 흔들림을 입히고, 정상 대비 밝기 · 선명도 비율을 잰다."""
    original = Image.open(path)
    original.load()
    img = original.convert("RGB") if original.mode not in ("L", "RGB") else original.copy()
    if lux < 100:
        img = ImageEnhance.Brightness(img).enhance(max(0.05, lux / 100))
    if haze > 0:
        blurred = img.filter(ImageFilter.GaussianBlur(0.8 + 3.2 * haze))
        fog = Image.new(img.mode, img.size, 210 if img.mode == "L" else (210, 210, 210))
        img = Image.blend(blurred, fog, 0.4 * haze)
    if vib > VIB_WARN:
        r = int(min(8, (vib - VIB_WARN) * 1.6)) + 1
        a = np.asarray(img, dtype=np.float32)
        a = sum(np.roll(a, s, axis=0) for s in range(-r, r + 1)) / (2 * r + 1)
        img = Image.fromarray(a.clip(0, 255).astype(np.uint8), img.mode)
    base = original.convert("L")
    bright = (ImageStat.Stat(img.convert("L")).mean[0] + 1) / (ImageStat.Stat(base).mean[0] + 1)
    sharp = edge_energy(img) / edge_energy(base)
    buf = io.BytesIO()
    img.save(buf, "PNG")
    thumb = img.copy()
    thumb.thumbnail((120, 300))
    tb = io.BytesIO()
    thumb.save(tb, "PNG")
    return buf.getvalue(), tb.getvalue(), bright, min(1.0, sharp)


# ---------- 장비 동작 ----------
def sim_loop(folders):
    global shot_seq
    last_sample = 0.0
    next_item = 0.0
    while True:
        time.sleep(0.2)
        with lock:
            t = time.monotonic()
            if t - last_sample >= 2.0:   # DHT22 는 2초마다 측정
                last_sample = t
                sample_sensors()
            if not S["power"]:
                continue
            st0 = state()
            if vibration() > VIB_STOP:
                stop(f"모터 진동 {vibration():.1f} mm/s (정지 기준 {VIB_STOP})")
            if S["temp"] > TEMP_STOP:
                stop(f"과열 {S['temp']:.1f}℃ (정지 기준 {TEMP_STOP:.0f}℃)")
            if len(outbox) >= BUFFER_MAX:
                stop(f"보관함이 가득 참 ({BUFFER_MAX}건): 더 찍으면 검사 기록을 잃음")
            running = state() in ("RUN", "WARN")
            if st0 != state() and state() in ("RUN", "WARN") and st0 in ("RUN", "WARN"):
                log("정상 가동" if state() == "RUN" else "경고: " + ", ".join(warnings()))
            if not running:
                next_item = t + 2.2 / S["speed"]
                continue
            if t < next_item:
                continue
            next_item = t + 2.2 / S["speed"]
            S["produced"] += 1
            if S["faults"]["prox"]:      # 센서가 제품을 못 알아봐서 촬영 신호가 없음
                S["missed"] += 1
                log(f"출구 카운터 {S['produced']}개인데 촬영 누락 {S['missed']}개")
                if S["missed"] >= MISSED_STOP:
                    stop(f"근접 센서 이상: 검사 안 된 제품 {S['missed']}개 통과 → 격리 필요")
                continue
            if S["faults"]["cable"]:
                S["cam_fail"] += 1
                log(f"촬영 실패 {S['cam_fail']}회 (카메라 응답 없음)")
                if S["cam_fail"] >= CAM_FAIL_STOP:
                    stop(f"카메라 {CAM_FAIL_STOP}회 연속 촬영 실패: 검사 없이 생산하지 않음")
                continue
            S["cam_fail"] = 0
            if not folders:
                continue
            defect = S["defect_next"] or random.random() < DEFECT_RATIO
            S["defect_next"] = False
            names = [n for n in folders if n != NORMAL] if defect else [NORMAL]
            names = [n for n in names if n in folders] or list(folders)
            truth = random.choice(names)
            path = random.choice(folders[truth])
            lux, haze, vib = S["lux"], S["haze"], vibration()
        # 사진 처리는 잠금 밖에서 (느릴 수 있음)
        try:
            data, thumb, bright, sharp = take_photo(path, lux, haze, vib)
        except Exception as e:   # 깨진 파일 등
            log(f"사진 처리 실패: {path.name} ({e})")
            continue
        with lock:
            shot_seq += 1
            S["captured"] += 1
            S["bright"] = round(0.6 * S["bright"] + 0.4 * bright, 3)
            S["sharp"] = round(0.6 * S["sharp"] + 0.4 * sharp, 3)
            job = {"id": str(uuid.uuid4()), "seq": shot_seq, "file": f"{LINE}/{path.name}", "data": data,
                   "truth": truth, "taken": now()}
            outbox.append(job)
            shots.appendleft({"seq": shot_seq, "truth": truth, "taken": job["taken"], "thumb": thumb,
                              "status": "보관" if S["faults"]["network"] else "전송 중", "prediction": None, "score": None})


def sample_sensors():
    f = S["faults"]
    if f["fan"]:
        S["temp"] = min(55.0, S["temp"] + 0.6)
    else:
        S["temp"] += max(-0.8, min(0.8, S["temp_set"] - S["temp"]))
    if f["vent"]:
        S["hum"] = min(95.0, S["hum"] + 1.5)
    else:
        S["hum"] += max(-3.0, min(3.0, S["hum_set"] - S["hum"]))
    S["temp"] = round(S["temp"] + random.uniform(-0.1, 0.1), 1)
    S["hum"] = round(S["hum"] + random.uniform(-0.4, 0.4), 1)
    if f["bearing"]:
        S["wear"] = round(min(9.0, S["wear"] + 0.25), 2)
    if f["light"]:
        S["lux"] = max(25.0, S["lux"] - 3.0)
    if f["lens"]:
        S["haze"] = min(1.0, round(S["haze"] + 0.05, 2))


# ---------- 서버 통신 ----------
cookie = None


def http(method, path, body=None, headers=None, auth=True, timeout=20):
    global cookie
    h = dict(headers or {})
    if auth:
        if cookie is None:
            login()
        h["Cookie"] = cookie
    req = urllib.request.Request(API_URL + path, data=body, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        if e.code == 401 and auth:
            cookie = None
        raise


def login():
    global cookie
    body = json.dumps({"email": os.environ.get("LINE_EMAIL", ""), "password": os.environ.get("LINE_PASSWORD", "")}).encode()
    req = urllib.request.Request(API_URL + "/auth/login", data=body, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            cookie = r.headers["Set-Cookie"].split(";", 1)[0]
            S["login_error"] = ""
    except urllib.error.HTTPError as e:
        S["login_error"] = f"서버 로그인 실패 (HTTP {e.code}): 라인 계정 확인"
        raise


def multipart(filename, data):
    boundary = uuid.uuid4().hex
    head = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\n"
            "Content-Type: image/png\r\n\r\n").encode()
    return head + data + f"\r\n--{boundary}--\r\n".encode(), {"Content-Type": f"multipart/form-data; boundary={boundary}"}


def set_shot(seq, **kw):
    for s in shots:
        if s["seq"] == seq:
            s.update(kw)


def apply_result(job, result):
    if not result:
        return
    pred = result.get("prediction")
    score = result.get("anomaly_score")
    if score is None:
        score = (result.get("detector") or {}).get("anomaly_score")
    with lock:
        if pred == "defect":
            S["ng"] += 1
        set_shot(job["seq"], prediction=pred, score=score, status="판정 완료")
        if pred == "defect" and job["truth"] == NORMAL:
            log(f"정상 제품이 불량으로 판정됨 (사진 {job['seq']}, 점수 {score:.2f})" if score is not None
                else f"정상 제품이 불량으로 판정됨 (사진 {job['seq']})")


def send_loop():
    was_down = False
    while True:
        with lock:
            job = outbox[0] if outbox else None
            down = S["faults"]["network"] or not S["power"]
        if down:
            if not was_down and S["power"]:
                log("서버 연결 끊김: 찍은 사진을 장비에 보관합니다")
            was_down = True
            with lock:
                S["server"] = "끊김 (보관 중)"
            time.sleep(0.5)
            continue
        if was_down:
            was_down = False
            with lock:
                n = len(outbox)
            if n:
                log(f"전송 재개: 보관한 사진 {n}건 다시 보냄 (같은 작업 ID 라 두 번 검사되지 않음)")
        if job is None:
            time.sleep(0.2)
            continue
        try:
            body, headers = multipart(job["file"], job["data"])
            if ASYNC:
                _, result = http("POST", f"/automation/jobs/{job['id']}/submit", body, headers)
                with lock:
                    pending[job["id"]] = {"job": job, "sent_at": time.time()}
                    set_shot(job["seq"], status="판정 대기")
                if result.get("status") == "COMPLETED":
                    finish(job["id"], result.get("result"))
            else:
                _, result = http("POST", "/predict", body, headers, timeout=60)
                apply_result(job, result)
            with lock:
                if outbox and outbox[0] is job:
                    outbox.popleft()
                S["sent"] += 1
                S["server"] = "연결됨"
        except urllib.error.HTTPError as e:
            msg = e.read()[:160].decode(errors="replace")
            with lock:
                S["server"] = f"오류 HTTP {e.code}"
                if e.code in (400, 413, 415, 422):   # 사진이 잘못됨: 다시 보내도 같다
                    if outbox and outbox[0] is job:
                        outbox.popleft()
                    set_shot(job["seq"], status=f"거부 {e.code}")
            log(f"전송 실패 HTTP {e.code}: {msg}")
            time.sleep(5 if e.code >= 500 or e.code == 401 else 1)
        except (OSError, ValueError) as e:
            with lock:
                S["server"] = "응답 없음 (보관 중)"
            log(f"서버 응답 없음: {e}")
            time.sleep(3)


def finish(job_id, result):
    with lock:
        p = pending.pop(job_id, None)
    if p:
        apply_result(p["job"], result)


def poll_loop():
    """비동기 판정 결과와 서버의 라인 정지 지시(라인 모니터 화면)를 주기적으로 확인한다."""
    while True:
        time.sleep(2)
        with lock:
            if S["faults"]["network"] or not S["power"]:
                continue
            ids = list(pending)[:20]
        for job_id in ids:
            try:
                _, r = http("GET", f"/automation/jobs/{job_id}")
                if r.get("status") in ("COMPLETED", "FAILED"):
                    finish(job_id, r.get("result"))
            except (urllib.error.HTTPError, OSError, ValueError):
                pass
        try:
            _, r = http("GET", f"/lines/{LINE}/state")
            with lock:
                if bool(r.get("stopped")) != S["remote_stop"]:
                    S["remote_stop"] = bool(r.get("stopped"))
                    log("라인 모니터에서 원격 정지" if S["remote_stop"] else "라인 모니터에서 원격 정지 해제")
        except (urllib.error.HTTPError, OSError, ValueError):
            pass


def rogue_send():
    """인증 없는 장비가 사진을 보내는 상황. 서버가 거부(401)해야 정상."""
    body, headers = multipart(f"{LINE}/rogue.png", b"\x89PNG\r\n\x1a\n")
    headers["Cookie"] = "session=forged-device"
    path = f"/automation/jobs/{uuid.uuid4()}/submit" if ASYNC else "/predict"
    try:
        code, _ = http("POST", path, body, headers, auth=False, timeout=10)
        log(f"[보안] 위조 장비 전송이 통과됨 (HTTP {code}) → 즉시 점검 필요")
    except urllib.error.HTTPError as e:
        log(f"[보안] 위조 장비 전송 차단됨 (HTTP {e.code})" if e.code in (401, 403)
            else f"[보안] 위조 장비 전송 실패 (HTTP {e.code})")
    except OSError as e:
        log(f"[보안] 위조 장비 전송 실패: {e}")


def power_blip():
    with lock:
        S["power"] = False
        log("순간 정전: 제어기 전원 꺼짐")
    time.sleep(5)
    with lock:
        S["power"] = True
        S["latch"] = ""
        stop("정전 후 재기동 대기 (전원이 돌아와도 저절로 돌지 않음)")


# ---------- 화면 ----------
FAULT_NAMES = {"bearing": "베어링 마모", "fan": "냉각팬 고장", "vent": "환기 고장", "light": "조명 열화",
               "lens": "렌즈 오염", "cable": "카메라 케이블 단선", "prox": "근접 센서 고장", "network": "네트워크 단절"}


def control(req):
    a = req.get("action")
    v = req.get("value")
    with lock:
        if a == "temp":
            S["temp_set"] = float(v)
        elif a == "hum":
            S["hum_set"] = float(v)
        elif a == "dial":
            S["dial"] = max(0.0, min(10.0, float(v)))
        elif a == "speed":
            S["speed"] = max(0.5, min(2.0, float(v)))
        elif a == "fault" and v in S["faults"]:
            on = bool(req.get("on"))
            S["faults"][v] = on
            log(f"장애 넣음: {FAULT_NAMES[v]}" if on else f"장애 해소: {FAULT_NAMES[v]}")
            if not on and v == "bearing":
                S["wear"] = 0.0
            if not on and v == "light":
                S["lux"] = 100.0
            if not on and v == "lens":
                S["haze"] = 0.0
            if not on and v == "prox":
                S["missed"] = 0
            if v in ("light", "lens") and not on:
                S["bright"], S["sharp"] = 1.0, 1.0
        elif a == "estop":
            S["estop"] = not S["estop"]
            if S["estop"]:
                stop("비상정지 버튼")
            else:
                log("비상정지 버튼 해제 (재가동 대기)")
        elif a == "reset":
            b = reset_blockers()
            if b:
                return {"ok": False, "why": b}
            if S["latch"]:
                log(f"작업자 재가동 (원인: {S['latch']})")
            S["latch"], S["cam_fail"], S["missed"] = "", 0, 0
        elif a == "defect":
            S["defect_next"] = True
            log("다음 제품에 불량품 투입 (시연용)")
        elif a == "power":
            threading.Thread(target=power_blip, daemon=True).start()
        elif a == "rogue":
            threading.Thread(target=rogue_send, daemon=True).start()
        else:
            return {"ok": False, "why": ["알 수 없는 조작"]}
    return {"ok": True}


def snapshot():
    with lock:
        return {
            "line": LINE, "async": ASYNC, "images": DATASET_COUNT, "state": state(), "latch": S["latch"], "remote_stop": S["remote_stop"],
            "warnings": warnings(), "blockers": reset_blockers() if S["latch"] else [],
            "temp": S["temp"], "hum": S["hum"], "temp_set": S["temp_set"], "hum_set": S["hum_set"],
            "vib": vibration(), "dial": S["dial"], "wear": S["wear"], "lux": S["lux"], "haze": S["haze"],
            "speed": S["speed"], "faults": S["faults"], "estop": S["estop"], "power": S["power"],
            "bright": S["bright"], "sharp": S["sharp"], "server": S["server"],
            "counts": {k: S[k] for k in ("produced", "captured", "sent", "ng", "missed", "cam_fail")},
            "outbox": len(outbox), "outbox_max": BUFFER_MAX, "pending": len(pending),
            "shots": [{k: s[k] for k in ("seq", "truth", "taken", "status", "prediction", "score")} for s in shots],
            "events": list(events)[:25],
        }


def metrics():
    s = snapshot()
    code = {"RUN": 0, "WARN": 1, "STOP": 2, "OFF": 3}[s["state"]]
    rows = [("zd_device_state", "0=RUN 1=WARN 2=STOP 3=OFF", code),
            ("zd_device_temperature_celsius", "공정 온도", s["temp"]), ("zd_device_humidity_percent", "습도", s["hum"]),
            ("zd_device_vibration_mm_s", "모터 진동", s["vib"]), ("zd_device_outbox", "보관 중인 사진", s["outbox"]),
            ("zd_device_pending_results", "판정 대기", s["pending"]),
            ("zd_device_image_brightness_ratio", "정상 대비 밝기", s["bright"]),
            ("zd_device_image_sharpness_ratio", "정상 대비 선명도", s["sharp"])]
    out = []
    for name, help_, val in rows:
        out += [f"# HELP {name} {help_}", f"# TYPE {name} gauge", f'{name}{{line="{LINE}"}} {val}']
    for k, v in s["counts"].items():
        out += [f"# TYPE zd_device_{k}_total counter", f'zd_device_{k}_total{{line="{LINE}"}} {v}']
    return "\n".join(out) + "\n"


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, code, body, ctype):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        p = self.path.split("?", 1)[0]
        if p == "/":
            self.reply(200, PANEL.read_bytes(), "text/html; charset=utf-8")
        elif p == "/api/state":
            self.reply(200, json.dumps(snapshot(), ensure_ascii=False).encode(), "application/json")
        elif p.startswith("/shots/") and p.endswith(".png"):
            with lock:
                hit = next((s["thumb"] for s in shots if f"/shots/{s['seq']}.png" == p), None)
            self.reply(200, hit, "image/png") if hit else self.reply(404, b"", "text/plain")
        elif p == "/metrics":
            self.reply(200, metrics().encode(), "text/plain; version=0.0.4")
        elif p == "/healthz":
            self.reply(200, b"ok", "text/plain")
        else:
            self.reply(404, b"not found", "text/plain")

    def do_POST(self):
        if self.path != "/api/control":
            return self.reply(404, b"", "text/plain")
        try:
            n = int(self.headers.get("Content-Length", "0"))
            req = json.loads(self.rfile.read(min(n, 4096)) or b"{}")
            res = control(req)
        except (ValueError, TypeError) as e:
            res = {"ok": False, "why": [str(e)]}
        self.reply(200, json.dumps(res, ensure_ascii=False).encode(), "application/json")


def main():
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    global DATASET_COUNT
    folders = load_images()
    DATASET_COUNT = sum(len(v) for v in folders.values())
    print(f"[{LINE}] 사진 폴더: " + (", ".join(f"{k}={len(v)}" for k, v in folders.items()) or "없음"), flush=True)
    log(f"장비 시작: {LINE} ({'비동기 접수' if ASYNC else '즉시 검사'}) → {API_URL}")
    for target in (lambda: sim_loop(folders), send_loop, poll_loop):
        threading.Thread(target=target, daemon=True).start()
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
