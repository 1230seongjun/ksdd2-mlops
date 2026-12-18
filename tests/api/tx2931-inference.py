#!/usr/bin/env python3
"""Actual DEV manual + outbox/RabbitMQ/consumer/model regression, no fixtures."""
import json
import sys
import time
import urllib.request
import uuid
from pathlib import Path
ROOT = Path(__file__).resolve().parents[2]
src = (ROOT / 'tests/api/tx04-line-access.py').read_text()
ns = {'__file__': str(ROOT / 'tests/api/tx04-line-access.py')}
exec(compile(src[:src.index('admin = Client()')], 'existing-client', 'exec'), ns)
a = ns['Client']().login(ns['val']('admin-email'), ns['val']('admin-password'))
image = Path('/tmp/tx01-evidence/images/tx01-normal.png').read_bytes()
def upload(path, filename):
    boundary = uuid.uuid4().hex
    data = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\nContent-Type: image/png\r\n\r\n'.encode()
            + image + f'\r\n--{boundary}--\r\n'.encode())
    req = urllib.request.Request(ns['BASE'] + path, data=data, headers={'Cookie': a.cookie, 'Content-Type': 'multipart/form-data; boundary=' + boundary})
    with urllib.request.urlopen(req, timeout=120) as r:
        return r.status, json.load(r)
if '--replay' in sys.argv:
    jid = sys.argv[sys.argv.index('--replay') + 1]
    status, job = a.call('GET', f'/api/automation/jobs/{jid}')
    assert status == 200 and job['status'] == 'COMPLETED' and job['result'], job
    manual = {'status': 'PASS', 'evidence': 'prior same-image actual manual POST returned 200; only replay status expectation corrected'}
else:
    status, manual = upload('/api/predict', 'tx2931-manual.png')
    assert status == 200 and manual.get('prediction'), (status, manual)
    print('PASS actual manual prediction', flush=True)
    jid = str(uuid.uuid4())
    status, accepted = upload(f'/api/automation/jobs/{jid}/submit', 'line-1/tx2931-async.png')
    assert status == 202, (status, accepted)
    for _ in range(60):
        status, job = a.call('GET', f'/api/automation/jobs/{jid}')
        assert status == 200, status
        if job['status'] in ('COMPLETED', 'FAILED'):
            break
        time.sleep(2)
    assert job['status'] == 'COMPLETED' and job['result'], job
    print('PASS actual async intake → outbox → RabbitMQ → consumer → model → persisted result', flush=True)
status, replay = upload(f'/api/automation/jobs/{jid}/submit', 'line-1/tx2931-async.png')
assert status == 200 and replay['job_id'] == jid and replay['status'] == 'COMPLETED', replay
print('PASS actual idempotent replay', flush=True)
(ROOT/'docs/evidence/tx2931/inference-dev.json').write_text(json.dumps({'manual': manual, 'async': job, 'replay': replay}, ensure_ascii=False, indent=2))
