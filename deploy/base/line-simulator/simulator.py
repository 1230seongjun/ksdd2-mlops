"""생산라인 시뮬레이터 (TX03). 라인 이름 = 호스트 이름(line-0 …), 이미지를 검사 API 로 보낸다.

입력 모드 (lines.json 의 mode, default · 라인 이름 항목으로 라인별 지정. 없으면 auto = 기존 동작):
  auto    데이터셋에서 interval 초마다 한 장 (정상 ≈ 1 - defect_ratio, 결함은 weights 비율)
  direct  사용자가 LINE_INPUT_DIR/incoming/<라인>/ 에 넣은 이미지만 보낸다. 없으면 아무 요청도 하지 않고 기다린다
  hybrid  직접 투입 이미지를 먼저 보내고, 없을 때만 auto 주기대로 데이터셋 이미지를 보낸다
direct · hybrid 는 비동기 접수(async)와 LINE_INPUT_DIR 이 있을 때만 켜진다. 아니면 auto 로 동작한다.

자동 공급 데이터셋 (lines.json 의 dataset_dir, {line} 은 라인 이름으로 바뀐다. 예: /opt/ksdd2/line-datasets/{line}):
  지정하지 않으면(없음 · null) 기존 공용 데이터셋 DATASET_DIR 을 쓴다.
  지정했는데 폴더가 없거나 비었거나, 불량 비율에 필요한 정상 · 결함 이미지가 없으면 자동 공급만 멈추고 이유를 남긴다.
  공용 데이터셋으로 바꿔 보내지 않으며, 직접 투입은 계속된다. 고치면 다음 공급 때 다시 시작한다.
  폴더 내용 변경은 DATASET_RESCAN_SECONDS 안에, dataset_dir 변경은 다음 공급 때 반영된다.

직접 투입 파일 상태 (같은 파일시스템 안에서 rename 으로만 옮긴다. 원본을 지우거나 고치지 않는다):
  incoming/<라인>/<이름>              투입 대기. 크기 · 수정 시각이 두 번 연속 같고 settle 초가 지나야 가져간다
  processing/<라인>/<job_id>/<이름>   확보됨. 폴더 이름이 작업 ID 라 재시도 · 재시작해도 같은 ID 로 보낸다
  submitted/<라인>/<job_id>/<이름>    서버가 접수를 수락함 (추론 완료가 아님. 결과는 검사 이력에서 같은 ID 로 확인)
  failed/<라인>/<job_id>/<이름>       영구 오류 또는 서버에 없음이 확인된 접수 실패 (job.json 의 reason)
  state/<라인>/status.json            시뮬레이터 상태 (모드 · 대기 수 · 마지막 접수 · 마지막 오류)
접수됐는지 알 수 없으면(시간 초과 · 연결 끊김 · 5xx) 실패로 보지 않고 processing 에 둔 채
작업 상태를 다시 조회한 뒤 같은 작업 ID 로 보낸다 (서버가 같은 ID · 같은 입력을 한 번만 등록한다).
"""
import hashlib
import json
import math
import os
import random
import re
import signal
import socket
import sys
import time
import urllib.error
import urllib.request
import uuid
from io import BytesIO
from pathlib import Path

try:
    from PIL import Image   # 앱 이미지에 있음. 없으면 이미지 확인은 서버에 맡긴다
except ImportError:
    Image = None

API_URL = os.environ.get("API_URL", "http://api:8000")
DATASET = Path(os.environ.get("DATASET_DIR", "/opt/ksdd2/dataset"))
SETTINGS = Path(os.environ.get("SETTINGS_FILE", "/etc/line/lines.json"))
INPUT_DIR = os.environ.get("LINE_INPUT_DIR", "")   # 직접 투입 폴더 (없으면 auto 만)
LINE = os.environ.get("LINE_NAME") or socket.gethostname()
ASYNC = os.environ.get("LINE_ASYNC", "false") == "true"   # true: 접수만 하고 검사는 Consumer 가 한다
HEARTBEAT_SECONDS = float(os.environ.get("LINE_HEARTBEAT_SECONDS", "30"))   # 상태 보고 주기 (서버는 90초 안의 보고만 현재 값으로 본다)
STARTED_AT = time.strftime("%Y-%m-%dT%H:%M:%S%z")   # 프로세스 시작 시각 (보고에 포함)
NORMAL = "정상"
IMAGE_EXT = (".png", ".jpg", ".jpeg")
MAX_FILE_SIZE = 5 * 1024 * 1024   # 접수 API 와 같은 제한 (serving/api/routes/jobs.py, run_inference.py)
IMAGE_SIZE = (184, 597)
DATASET_RESCAN_SECONDS = 30   # 자동 공급 데이터셋 폴더를 다시 읽는 주기
COPY_GRACE = 30   # 읽히지 않는 이미지는 이 시간(초) 동안은 복사 중일 수 있어 기다린다
DEFAULTS = {
    "mode": "auto", "interval": 2,           # interval = 자동 공급 주기 (기존 키)
    "scan_interval_seconds": 2,               # 직접 투입 폴더 확인 주기
    "min_submit_interval_seconds": 2,         # 직접 투입 이미지 사이 최소 간격
    "settle_seconds": 2,                      # 마지막 수정 후 이 시간이 지나야 쓰기 끝으로 본다
    "max_retries": 5,                         # 일시 오류 재시도 횟수 (넘으면 서버에 작업이 있는지 확인 후 결정)
    "max_pending_jobs": 10,                   # 이 라인의 미완료 검사가 이만큼이면 직접 투입을 잠시 멈춘다 (0 = 끔)
    "submit_timeout_seconds": 60,
}


def log(message):
    print(f"[{LINE}] {message}", flush=True)


class DatasetError(Exception):
    """자동 공급을 할 수 없는 데이터셋 · 비율 설정. 직접 투입에는 영향이 없다"""


def dataset_path(settings):
    """이 라인의 자동 공급 폴더. 지정하지 않았을 때만 공용 데이터셋(DATASET_DIR)"""
    value = settings.get("dataset_dir")
    if value is None:
        return DATASET
    if not isinstance(value, str) or not value.strip():
        raise DatasetError(f"dataset_dir 값이 잘못됨: {value!r}")
    if "{line}" in value and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", LINE):
        raise DatasetError(f"라인 이름을 경로에 쓸 수 없음: {LINE!r}")   # 경로 이탈 방지
    path = Path(value.replace("{line}", LINE))
    if re.search(r"[{}]", str(path)) or not path.is_absolute() or ".." in path.parts:
        raise DatasetError(f"dataset_dir 은 절대 경로여야 하고 {{line}} 만 바꿀 수 있음: {value!r}")
    return path


def load_images(root):
    try:
        if not root.is_dir():
            raise DatasetError(f"데이터셋 폴더 없음: {root}")
        folders = {}
        for folder in sorted(root.iterdir()):
            if folder.is_dir() and not folder.name.startswith("."):
                files = sorted(p for p in folder.iterdir() if p.suffix.lower() in IMAGE_EXT and not ignored(p.name))
                if files:
                    folders[folder.name] = files
    except OSError as error:
        raise DatasetError(f"데이터셋 읽기 실패: {error}") from None
    if not folders:
        raise DatasetError(f"데이터셋에 이미지 없음: {root}")
    return folders


def load_settings(previous=None):
    try:
        data = json.loads(SETTINGS.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        if previous is None:
            raise
        log(f"설정 읽기 실패, 이전 설정 유지: {error}")   # 편집 중인 파일 등
        return previous
    settings = dict(DEFAULTS)
    settings.update(data.get("default", {}))
    settings.update(data.get(LINE, {}))
    return settings


def login():
    body = json.dumps({"email": os.environ["LINE_EMAIL"], "password": os.environ["LINE_PASSWORD"]}).encode()
    request = urllib.request.Request(f"{API_URL}/auth/login", data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.headers["Set-Cookie"].split(";", 1)[0]


def number(value, name):
    try:
        result = float(value)
    except (TypeError, ValueError):
        result = math.nan
    if isinstance(value, bool) or not math.isfinite(result) or result < 0:
        raise DatasetError(f"{name} 값이 잘못됨: {value!r}")
    return result


def choose_image(folders, settings):
    """비율대로 한 장. 필요한 쪽(정상 · 결함)의 이미지가 없으면 다른 쪽으로 채우지 않는다 (불량 비율이 달라지므로)"""
    ratio = number(settings.get("defect_ratio", 0.1), "defect_ratio")
    if ratio > 1:
        raise DatasetError(f"defect_ratio 값이 잘못됨: {ratio} (0~1)")
    weights = settings.get("weights") or {}
    if not isinstance(weights, dict):
        raise DatasetError("weights 는 {결함 유형: 비율} 이어야 함")
    weights = {name: number(value, f"weights[{name}]") for name, value in weights.items()}
    defects = {name: weights.get(name, 1.0) for name in folders if name != NORMAL}
    if ratio < 1 and NORMAL not in folders:
        raise DatasetError(f"정상 이미지 없음 (defect_ratio {ratio})")
    if ratio > 0 and not sum(defects.values()):
        raise DatasetError(f"보낼 결함 이미지 없음 (defect_ratio {ratio}, 유형 {list(defects) or '없음'}, weights 확인)")
    folder = NORMAL if random.random() >= ratio else random.choices(list(defects), list(defects.values()))[0]
    return random.choice(folders[folder])


class AutoFeed:
    """자동 공급 이미지. 폴더 목록을 잠시 기억하고, 문제가 있으면 error 에 이유를 남긴다."""

    def __init__(self):
        self.root = self.folders = self.error = None
        self.loaded_at = 0.0
        self.summary = None

    def pick(self, settings):
        """(경로, 내용). 내용까지 읽어 두어 재시도 중에 파일이 바뀌거나 없어져도 같은 작업 ID 로 같은 이미지를 보낸다"""
        try:
            root = dataset_path(settings)
            if self.folders is None or root != self.root or time.monotonic() - self.loaded_at >= DATASET_RESCAN_SECONDS:
                self.folders = None
                self.folders, self.root, self.loaded_at = load_images(root), root, time.monotonic()
                summary = f"자동 공급 데이터셋 {root}: " + ", ".join(f"{name}={len(files)}" for name, files in self.folders.items())
                if summary != self.summary:
                    self.summary = summary
                    log(summary)
            path = choose_image(self.folders, settings)
            try:
                data = path.read_bytes()
            except OSError as error:
                self.folders = None   # 목록이 오래됨: 다음 공급 때 다시 읽는다
                raise DatasetError(f"이미지 읽기 실패: {error}") from None
        except DatasetError as error:
            if str(error) != self.error:
                self.error = str(error)
                log(f"자동 공급 멈춤: {error}")
            return None
        if self.error:
            self.error = None
            log("자동 공급 재개")
        return path, data


def get_json(cookie, path, timeout=10):
    request = urllib.request.Request(f"{API_URL}{path}", headers={"Cookie": cookie})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.load(response)


def line_state(cookie):
    """{"stopped", "boost"}. boost = 장애 주입이 잠시 올린 값 {"rate": 전송 속도 배수, "defect_ratio": 불량 비율}. 끝나면 서버가 빼고 준다"""
    return get_json(cookie, f"/lines/{LINE}/state")


def send(cookie, path, job_id=None, data=None, timeout=60):
    url = f"{API_URL}/automation/jobs/{job_id}/submit" if job_id else f"{API_URL}/predict"
    data = path.read_bytes() if data is None else data
    boundary = uuid.uuid4().hex
    content_type = "image/png" if data[:8] == b"\x89PNG\r\n\x1a\n" else "image/jpeg"
    # 라인은 파일명이 아니라 이 시뮬레이터의 라인 이름으로 정한다. 헤더를 깨는 문자만 바꾼다
    name = re.sub(r'["\\\r\n/]', "_", path.name)
    head = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{LINE}/{name}"\r\n'
        f"Content-Type: {content_type}\r\n\r\n"
    ).encode()
    body = head + data + f"\r\n--{boundary}--\r\n".encode()
    headers = {"Content-Type": f"multipart/form-data; boundary={boundary}", "Cookie": cookie}
    request = urllib.request.Request(url, data=body, headers=headers)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.load(response)


class Api:
    """로그인 쿠키 · 라인 정지 여부를 들고 있는다. 요청은 보낼 이미지가 있을 때만 한다."""

    def __init__(self):
        self.cookie = None
        self.stopped = False
        self.boost = {}
        self.checked = -1e9
        self.beat_at, self.beat_off, self.beat_missing = -1e9, False, False

    def session(self):
        if self.cookie is None:
            self.cookie = login()
        return self.cookie

    def line_stopped(self, max_age=0.0):
        if time.monotonic() - self.checked >= max_age:
            state = line_state(self.session())
            stopped, boost = state["stopped"], state.get("boost") or {}
            self.checked = time.monotonic()
            if boost != self.boost:
                self.boost = boost
                log(f"장애 주입 값 적용: {boost}" if boost else "장애 주입 값 끝남: 설정값으로 돌아감")
            if stopped != self.stopped:
                self.stopped = stopped
                log("stopped" if stopped else "resumed")
        return self.stopped

    def heartbeat(self, configured, effective):
        """상태 보고 (POST /api/lines/<라인>/heartbeat, 30초마다). 서버가 지원하지 않으면(405 · 503) 끈다. 실패해도 검사는 계속.
        404 는 아직 등록 · 배정되지 않은 라인일 수 있어 끄지 않는다 (배정되면 재시작 없이 보고가 시작된다)"""
        if self.beat_off or time.monotonic() - self.beat_at < HEARTBEAT_SECONDS:
            return
        self.beat_at = time.monotonic()
        body = json.dumps({"configured_mode": configured if configured in ("auto", "direct", "hybrid") else None,
                           "effective_mode": effective, "started_at": STARTED_AT}).encode()
        try:
            request = urllib.request.Request(f"{API_URL}/lines/{LINE}/heartbeat", data=body, method="POST",
                                             headers={"Content-Type": "application/json", "Cookie": self.session()})
            urllib.request.urlopen(request, timeout=10).close()
            self.beat_missing = False
        except urllib.error.HTTPError as error:
            if error.code == 401:
                self.cookie = None
            elif error.code == 404:
                if not self.beat_missing:
                    self.beat_missing = True
                    log("상태 보고 대기 (HTTP 404: 라인 등록 · 배정 확인 필요)")
            elif error.code in (405, 503):
                self.beat_off = True
                log(f"상태 보고 끔 (HTTP {error.code}: 서버 미지원)")
        except OSError as error:
            log(f"상태 보고 실패: {error}")

    def job(self, job_id):
        """서버의 작업 상태. 없으면 None"""
        try:
            return get_json(self.session(), f"/automation/jobs/{job_id}")
        except urllib.error.HTTPError as error:
            if error.code == 404:
                return None
            raise

    def waiting(self):
        """이 라인의 끝나지 않은 비동기 검사 수 (모르면 None)"""
        try:
            lines = get_json(self.session(), "/lines")["lines"]
        except (OSError, ValueError, KeyError):
            return None
        return next((line.get("waiting") or 0 for line in lines if line.get("line") == LINE), None)


def write_json(path, value):
    """임시 파일에 쓰고 fsync 뒤 rename: 중간에 멈춰도 이전 내용이나 새 내용 둘 중 하나만 남는다"""
    temp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    with open(temp, "w", encoding="utf-8") as file:
        json.dump(value, file, ensure_ascii=False, indent=1, default=str)
        file.flush()
        os.fsync(file.fileno())
    os.replace(temp, path)


def ignored(name):
    """복사 중 임시 파일 · 숨김 파일 · Windows 가 붙이는 Zone.Identifier 는 보지 않는다"""
    lower = name.lower()
    return (name.startswith((".", "~")) or ":" in name
            or lower.endswith((".part", ".partial", ".tmp", ".crdownload", ".download", ".!ut")))


def check_image(data):
    """접수 API 와 같은 조건. 맞으면 None, 아니면 이유. 이미지를 바꾸지 않는다"""
    if not data:
        return "빈 파일"
    if len(data) > MAX_FILE_SIZE:
        return f"파일 크기 초과 ({len(data)} bytes > 5 MiB)"
    if Image is None:
        return None
    try:
        with Image.open(BytesIO(data)) as image:
            kind, size = image.format, image.size
            image.verify()
        with Image.open(BytesIO(data)) as image:
            image.load()   # verify 는 잘린 JPEG 를 못 잡는다
    except Exception:   # 손상 · 잘린 파일 · 이미지가 아닌 파일 (PIL 은 여러 종류의 예외를 낸다)
        return "이미지를 읽을 수 없음 (손상되었거나 복사가 끝나지 않음)"
    if kind not in ("JPEG", "PNG"):
        return f"지원하지 않는 이미지 형식 {kind} (JPEG · PNG 만)"
    if size != IMAGE_SIZE:
        return f"이미지 크기 {size[0]}x{size[1]} (필요 {IMAGE_SIZE[0]}x{IMAGE_SIZE[1]})"
    return None


class Inbox:
    """직접 투입 폴더 하나(이 라인)를 맡는다. 확보 · 접수 · 재시도 · 재시작 복구."""

    def __init__(self, root):
        self.root = Path(root)
        self.dirs = {name: self.root / name / LINE for name in ("incoming", "processing", "submitted", "failed", "state")}
        for path in self.dirs.values():
            path.mkdir(parents=True, exist_ok=True)
        self.seen = {}          # 이름 → (크기, 수정 시각): 두 번 연속 같아야 쓰기가 끝났다고 본다
        self.jobs = {}          # 확보했지만 아직 결론이 안 난 작업 (job_id → 정보)
        self.last_submit = -1e9
        self.notice = None      # 같은 대기 사유를 반복해서 찍지 않게
        self.status = {"line": LINE, "last_submit": None, "last_error": None, "submitted": 0, "failed": 0}
        self.status_written = (None, 0.0)
        self.recover()

    # ---- 재시작 복구: processing 에 남은 작업은 접수됐는지 모르므로 먼저 서버에 조회한다
    def recover(self):
        for job_dir in sorted(self.dirs["processing"].iterdir()):
            try:
                job_id = str(uuid.UUID(job_dir.name))
            except ValueError:
                continue
            images = [p for p in job_dir.iterdir() if p.is_file() and p.name != "job.json" and not p.name.startswith(".")]
            if not images:
                if not any(job_dir.iterdir()):
                    job_dir.rmdir()   # 폴더만 만들고 파일을 옮기기 전에 멈춘 경우
                continue
            job = self.read_job(job_dir, job_id, images[0])
            job.update(uncertain=True, next_try=0.0)
            self.jobs[job_id] = job
            log(f"복구: {job['name']} 작업 {job_id} (서버 상태 확인 후 같은 ID 로 처리)")

    def read_job(self, job_dir, job_id, image):
        try:
            job = json.loads((job_dir / "job.json").read_text(encoding="utf-8"))
            if job.get("job_id") != job_id:
                raise ValueError("job id mismatch")
        except (OSError, ValueError):   # 없거나 깨졌으면 폴더 이름과 이미지로 다시 만든다
            job = {"job_id": job_id, "line": LINE, "name": image.name, "attempts": 0,
                   "claimed_at": time.strftime("%Y-%m-%dT%H:%M:%S%z")}
        job["dir"] = job_dir
        return job

    def save(self, job):
        write_json(job["dir"] / "job.json", {k: v for k, v in job.items() if k not in ("dir", "next_try", "data")})

    # ---- 투입 폴더 확인
    def ready_files(self, settings):
        now, ready, current = time.time(), [], {}
        with os.scandir(self.dirs["incoming"]) as entries:
            for entry in entries:
                if ignored(entry.name) or not entry.is_file(follow_symlinks=False):
                    continue   # 폴더 · 링크는 건드리지 않는다 (경로 이탈 방지)
                stat = entry.stat(follow_symlinks=False)
                key = (stat.st_size, stat.st_mtime_ns)
                current[entry.name] = key
                age = now - stat.st_mtime
                # 빈 파일은 복사가 막 시작된 것일 수 있어 COPY_GRACE 동안 기다린 뒤 (계속 비어 있으면) 실패로 옮긴다
                if self.seen.get(entry.name) == key and age >= float(settings["settle_seconds"]) and (stat.st_size or age >= COPY_GRACE):
                    ready.append((stat.st_mtime_ns, entry.name, age))
        self.seen = current
        return sorted(ready)   # 먼저 넣은 파일부터

    def claim(self, name):
        """incoming → processing/<job_id>/ 로 rename. 다른 프로세스가 먼저 가져갔으면 None"""
        job_id = str(uuid.uuid4())   # 투입 한 번 = 작업 하나. 같은 이미지를 다시 넣어도 새 작업이다
        job_dir = self.dirs["processing"] / job_id
        job_dir.mkdir()
        try:
            os.rename(self.dirs["incoming"] / name, job_dir / name)
        except FileNotFoundError:
            job_dir.rmdir()
            return None
        except OSError:
            job_dir.rmdir()
            raise
        data = (job_dir / name).read_bytes()
        job = {"job_id": job_id, "line": LINE, "name": name, "size": len(data),
               "sha256": hashlib.sha256(data).hexdigest(), "attempts": 0, "uncertain": False,
               "claimed_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "dir": job_dir, "next_try": 0.0}
        self.save(job)
        return job

    def finish(self, job, state, **fields):
        job.update(fields, status=state, finished_at=time.strftime("%Y-%m-%dT%H:%M:%S%z"))
        self.save(job)
        target = self.dirs[state] / job["job_id"]
        os.rename(job["dir"], target)   # 폴더째 옮긴다 (이미지 + job.json)
        self.jobs.pop(job["job_id"], None)
        self.status[state] += 1
        if state == "failed":
            self.status["last_error"] = {"job_id": job["job_id"], "name": job["name"], "reason": fields.get("reason")}
        log(f"{job['name']} -> {'접수 ' + job['job_id'] if state == 'submitted' else '실패 ' + str(fields.get('reason'))}")

    # ---- 한 번 확인: 'sent' 접수 요청을 보냄 · 'pending' 보낼 것이 있지만 기다림 · 'idle' 없음
    def step(self, api, settings):
        now = time.monotonic()
        if self.jobs:   # 결론 안 난 작업이 있으면 새 파일을 가져가지 않는다 (라인당 동시 1건)
            job = next(iter(self.jobs.values()))
            if job["next_try"] > now:
                return "pending"
            return self.attempt(api, job, settings)
        files = self.ready_files(settings)
        if not files:
            return "pending" if self.seen else "idle"
        if now - self.last_submit < float(settings["min_submit_interval_seconds"]):
            return "pending"
        if api.line_stopped(max_age=5):
            self.wait_notice("라인 정지 중: 직접 투입 이미지를 보내지 않고 둔다")
            return "pending"
        limit = int(settings["max_pending_jobs"])
        if limit > 0:
            waiting = api.waiting()
            if waiting is not None and waiting >= limit:
                self.wait_notice(f"미완료 검사 {waiting}건 ≥ {limit}: 직접 투입 잠시 멈춤")
                return "pending"
        for _, name, age in files:
            if Path(name).suffix.lower() in IMAGE_EXT and age < COPY_GRACE:
                try:
                    problem = check_image((self.dirs["incoming"] / name).read_bytes())
                except OSError:
                    continue
                if problem and problem.startswith("이미지를 읽을 수 없음"):
                    continue   # 아직 복사 중일 수 있다. COPY_GRACE 가 지나도 같으면 실패로 옮긴다
            job = self.claim(name)
            if job is None:
                continue
            if Path(name).suffix.lower() not in IMAGE_EXT:
                self.finish(job, "failed", reason="지원하지 않는 파일 (png · jpg · jpeg 만)")
                continue
            problem = check_image((job["dir"] / name).read_bytes())
            if problem:
                self.finish(job, "failed", reason=problem)   # 서버에 보내지 않는다
                continue
            self.jobs[job["job_id"]] = job
            return self.attempt(api, job, settings)
        return "idle"

    def wait_notice(self, text):
        if self.notice != text:
            self.notice = text
            log(text)

    def attempt(self, api, job, settings):
        self.notice = None
        job_id, path = job["job_id"], job["dir"] / job["name"]
        try:
            if job.get("uncertain"):   # 지난번 결과를 모른다: 서버에 이미 있으면 다시 보내지 않는다
                found = api.job(job_id)
                if found is not None:
                    self.finish(job, "submitted", server_status=found["status"], confirmed_by="status")
                    return "sent"
                job["uncertain"] = False
            data = path.read_bytes()
            digest = hashlib.sha256(data).hexdigest()
            if job.get("sha256") and digest != job["sha256"]:   # 같은 작업 ID 에 다른 내용을 보내지 않는다
                self.finish(job, "failed", reason="확보한 뒤 파일 내용이 바뀜")
                return "idle"
            job.update(sha256=digest, size=len(data))
            job["attempts"] = job.get("attempts", 0) + 1
            self.last_submit = time.monotonic()
            result = send(api.session(), path, job_id, data, timeout=float(settings["submit_timeout_seconds"]))
            self.status["last_submit"] = {"job_id": job_id, "name": job["name"], "at": time.strftime("%Y-%m-%dT%H:%M:%S%z")}
            self.finish(job, "submitted", server_status=result.get("status"))
            return "sent"
        except urllib.error.HTTPError as error:
            detail = error.read()[:200].decode(errors="replace")
            if error.code == 401:
                api.cookie = None
            permanent = error.code in (400, 403, 404, 413, 415, 422) or (error.code == 409 and not error.headers.get("Retry-After"))
            if permanent:   # 다시 보내도 같은 결과 (이미지 · 권한 · 작업 ID 충돌)
                self.finish(job, "failed", reason=f"HTTP {error.code} {detail}")
                return "sent"
            job["uncertain"] = job.get("uncertain") or error.code >= 500   # 5xx 는 등록 뒤에 났을 수도 있다
            self.retry(api, job, settings, f"HTTP {error.code} {detail}", error.headers.get("Retry-After"))
        except (OSError, ValueError) as error:
            refused = isinstance(getattr(error, "reason", error), ConnectionRefusedError)
            job["uncertain"] = job.get("uncertain") or not refused   # 연결 거부 = 서버가 받지 않음이 확실
            self.retry(api, job, settings, f"{type(error).__name__}: {error}")
        return "sent"

    def retry(self, api, job, settings, reason, retry_after=None):
        job["last_error"] = reason
        self.status["last_error"] = {"job_id": job["job_id"], "name": job["name"], "reason": reason}
        if job["attempts"] >= int(settings["max_retries"]):
            try:   # 재시도를 다 썼다: 서버에 있으면 접수, 없음이 확인되면 실패, 조회도 안 되면 계속 둔다
                found = api.job(job["job_id"])
            except (OSError, ValueError):
                found = False
            if found:
                self.finish(job, "submitted", server_status=found["status"], confirmed_by="status")
                return
            if found is None:
                self.finish(job, "failed", reason=f"재시도 {job['attempts']}회 실패, 서버에 작업 없음 확인: {reason}")
                return
            job["uncertain"] = True
        delay = min(60.0, 2.0 ** min(job["attempts"], 6))
        if retry_after and retry_after.isdigit():
            delay = max(delay, float(retry_after))
        job["next_try"] = time.monotonic() + delay
        self.save(job)
        log(f"{job['name']} 작업 {job['job_id']} 재시도 {job['attempts']}회 · {delay:.0f}초 뒤 ({reason}{', 접수 여부 확인 필요' if job.get('uncertain') else ''})")

    def write_status(self, mode, next_auto_in, auto_error=None):
        status = dict(self.status, mode=mode, incoming=len(self.seen), processing=len(self.jobs),
                      waiting_reason=self.notice, auto_error=auto_error,
                      next_auto_in_seconds=None if next_auto_in is None else max(0, round(next_auto_in)))
        key = json.dumps({k: v for k, v in status.items() if k != "next_auto_in_seconds"}, sort_keys=True, default=str)
        if key == self.status_written[0] and time.monotonic() - self.status_written[1] < 30:
            return
        status["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        try:
            write_json(self.dirs["state"] / "status.json", status)
            self.status_written = (key, time.monotonic())
        except OSError as error:
            log(f"상태 파일 쓰기 실패: {error}")


def effective_mode(settings, inbox):
    mode = str(settings.get("mode", "auto")).lower()
    if mode not in ("auto", "direct", "hybrid"):
        return "auto"
    if mode != "auto" and (inbox is None or not settings.get("async", ASYNC)):
        return "auto"   # 직접 투입은 비동기 접수 API 와 투입 폴더가 있어야 한다
    return mode


def main():
    signal.signal(signal.SIGTERM, lambda signum, frame: sys.exit(0))
    settings = load_settings()
    inbox = Inbox(INPUT_DIR) if INPUT_DIR else None
    api = Api()
    feed = AutoFeed()
    job = None   # 자동 공급에서 접수 중인 (작업 ID, 경로, 내용). 실패하면 같은 ID 로 다시 보내서 빠지거나 두 번 검사되지 않게 한다
    next_auto = time.monotonic()
    mode = None
    while True:
        settings = load_settings(settings)
        if effective_mode(settings, inbox) != mode:
            mode = effective_mode(settings, inbox)
            log(f"입력 모드 {mode} (자동 공급 {settings['interval']}초"
                + (f", 투입 폴더 확인 {settings['scan_interval_seconds']}초)" if mode != "auto" else ")"))
        api.heartbeat(str(settings.get("mode", "auto")).lower(), mode)
        direct = "idle"
        if mode in ("direct", "hybrid"):
            try:
                direct = inbox.step(api, settings)
            except urllib.error.HTTPError as error:
                if error.code == 401:
                    api.cookie = None
                log(f"HTTP {error.code} (직접 투입)")
                direct = "pending"
            except OSError as error:
                log(f"직접 투입 확인 실패: {error}")
                direct = "pending"
        # 직접 투입이 우선: 보낼 것이 남아 있으면 자동 공급은 기다린다. 늦어진 자동 공급은 한 번만 보내고 주기를 다시 센다
        if mode != "direct" and direct == "idle" and time.monotonic() >= next_auto:
            started = time.monotonic()
            next_auto = started + float(settings["interval"])
            try:
                stopped = api.line_stopped(1.0 if api.boost.get("rate") else 0.0)   # 빠르게 보낼 때는 상태를 1초에 한 번만 묻는다
                next_auto = started + float(settings["interval"]) / api.boost.get("rate", 1)
                feed_settings = {**settings, **{k: v for k, v in api.boost.items() if k == "defect_ratio"}}
                if stopped:
                    pass
                elif settings.get("async", ASYNC):
                    if job is None:
                        image = feed.pick(feed_settings)
                        job = image and (uuid.uuid4(), *image)
                    if job:
                        send(api.session(), job[1], job[0], job[2], timeout=float(settings["submit_timeout_seconds"]))
                        log(f"{job[1].parent.name}/{job[1].name} -> 접수 {job[0]}")
                        job = None
                elif image := feed.pick(feed_settings):
                    path, data = image
                    result = send(api.session(), path, data=data, timeout=float(settings["submit_timeout_seconds"]))
                    log(f"{path.parent.name}/{path.name} -> {result['prediction']} {result.get('defect_type') or ''}")
            except urllib.error.HTTPError as error:
                if error.code == 401:
                    api.cookie = None
                if error.code in (400, 413, 415, 422):
                    job = None   # 이미지가 잘못된 것이라 다시 보내도 같다
                log(f"HTTP {error.code} {error.read()[:200].decode(errors='replace')}")
                if error.code == 503:
                    time.sleep(10)
            except OSError as error:
                log(str(error))
                time.sleep(5)
        if inbox is not None and mode != "auto":
            inbox.write_status(mode, None if mode == "direct" else next_auto - time.monotonic(),
                               None if mode == "direct" else feed.error)
        wait = next_auto - time.monotonic() if mode == "auto" else float(settings["scan_interval_seconds"])
        if mode == "hybrid" and direct == "idle":
            wait = min(wait, next_auto - time.monotonic())
        if inbox is not None:   # 투입 폴더가 있으면 auto 에서도 설정을 자주 읽어 모드 변경을 바로 반영한다 (요청은 없음)
            wait = min(wait, float(settings["scan_interval_seconds"]))
        time.sleep(max(0.05, wait))


if __name__ == "__main__":
    main()
