import json
import os
import random
import signal
import socket
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

API_URL = os.environ.get("API_URL", "http://api:8000")
DATASET = Path(os.environ.get("DATASET_DIR", "/opt/ksdd2/dataset"))
SETTINGS = Path(os.environ.get("SETTINGS_FILE", "/etc/line/lines.json"))
LINE = socket.gethostname()
NORMAL = "정상"


def load_images():
    folders = {}
    for folder in sorted(DATASET.iterdir()):
        if folder.is_dir():
            files = sorted(p for p in folder.iterdir() if p.suffix.lower() in (".png", ".jpg", ".jpeg"))
            if files:
                folders[folder.name] = files
    return folders


def load_settings():
    data = json.loads(SETTINGS.read_text(encoding="utf-8"))
    settings = dict(data.get("default", {}))
    settings.update(data.get(LINE, {}))
    return settings


def login():
    body = json.dumps({"email": os.environ["LINE_EMAIL"], "password": os.environ["LINE_PASSWORD"]}).encode()
    request = urllib.request.Request(f"{API_URL}/auth/login", data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.headers["Set-Cookie"].split(";", 1)[0]


def choose_image(folders, settings):
    defect_folders = [name for name in folders if name != NORMAL]
    if random.random() >= float(settings.get("defect_ratio", 0.1)):
        folder = NORMAL
    else:
        weights = settings.get("weights", {})
        folder = random.choices(defect_folders, [float(weights.get(name, 1)) for name in defect_folders])[0]
    return random.choice(folders[folder])


def is_stopped(cookie):
    request = urllib.request.Request(f"{API_URL}/lines/{LINE}/state", headers={"Cookie": cookie})
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)["stopped"]


def predict(cookie, path):
    boundary = uuid.uuid4().hex
    content_type = "image/png" if path.suffix.lower() == ".png" else "image/jpeg"
    head = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{LINE}/{path.name}"\r\n'
        f"Content-Type: {content_type}\r\n\r\n"
    ).encode()
    body = head + path.read_bytes() + f"\r\n--{boundary}--\r\n".encode()
    headers = {"Content-Type": f"multipart/form-data; boundary={boundary}", "Cookie": cookie}
    request = urllib.request.Request(f"{API_URL}/predict", data=body, headers=headers)
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.load(response)


def main():
    signal.signal(signal.SIGTERM, lambda signum, frame: sys.exit(0))
    folders = load_images()
    print(f"[{LINE}] " + ", ".join(f"{name}={len(files)}" for name, files in folders.items()), flush=True)
    cookie = None
    stopped = False
    while True:
        settings = load_settings()
        started = time.monotonic()
        try:
            if cookie is None:
                cookie = login()
            if is_stopped(cookie) != stopped:
                stopped = not stopped
                print(f"[{LINE}] {'stopped' if stopped else 'resumed'}", flush=True)
            if not stopped:
                path = choose_image(folders, settings)
                result = predict(cookie, path)
                print(f"[{LINE}] {path.parent.name}/{path.name} -> {result['prediction']} {result.get('defect_type') or ''}", flush=True)
        except urllib.error.HTTPError as error:
            if error.code == 401:
                cookie = None
            print(f"[{LINE}] HTTP {error.code} {error.read()[:200].decode(errors='replace')}", flush=True)
            if error.code == 503:
                time.sleep(10)
        except OSError as error:
            print(f"[{LINE}] {error}", flush=True)
            time.sleep(5)
        time.sleep(max(0.0, float(settings.get("interval", 2)) - (time.monotonic() - started)))


if __name__ == "__main__":
    main()
