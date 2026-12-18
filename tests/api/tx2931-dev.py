#!/usr/bin/env python3
"""DEV HTTP regression + actual Trainer start; no mock metrics, no model registration."""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
source = (ROOT / 'tests/api/tx04-line-access.py').read_text()
ns = {'__file__': str(ROOT / 'tests/api/tx04-line-access.py')}
exec(compile(source[:source.index('admin = Client()')], 'existing-client', 'exec'), ns)
a = ns['Client']().login(ns['val']('admin-email'), ns['val']('admin-password'))
results = []
def check(n, ok):
    results.append({'name': n, 'status': 'PASS' if ok else 'FAIL'})
    print(results[-1]['status'], n, flush=True)
for endpoint in ['lines', 'inference/history', 'training/overview', 'monitoring/overview', 'monitoring/resilience', 'monitoring/quality', 'monitoring/incidents']:
    status, body = a.call('GET', '/api/' + endpoint)
    check('admin GET ' + endpoint, status == 200)
    if endpoint == 'monitoring/quality' and status == 200:
        (ROOT / 'docs/evidence/tx2931/quality-dev.json').write_text(json.dumps(body, ensure_ascii=False, indent=2))
worker = json.loads((ROOT / '.local-dev/tx04/worker.json').read_text())
w = ns['Client']().login(worker['email'], worker['password'])
for endpoint in ['monitoring/quality', 'monitoring/resilience', 'monitoring/incidents']:
    status, _ = w.call('GET', '/api/' + endpoint)
    check('worker denied ' + endpoint, status == 403)
status, records = a.call('GET', '/api/monitoring/incidents')
if records and records.get('incidents'):
    iid = records['incidents'][0]['id']
    status, detail = a.call('GET', f'/api/monitoring/incidents/{iid}')
    check('incident detail exposes recovery plan', status == 200 and 'recovery' in detail)
    status, _ = a.call('POST', f'/api/monitoring/incidents/{iid}/recovery', {'runbook': 'recover-expired', 'confirm': False})
    check('unconfirmed recovery rejected', status == 422)
    status, _ = w.call('POST', f'/api/monitoring/incidents/{iid}/recovery', {'runbook': 'recover-expired', 'confirm': True})
    check('worker recovery denied', status == 403)
if '--train' in sys.argv:
    status, job = a.call('POST', '/api/training/jobs', {'model': 'anomaly', 'fold': None, 'register_model': False})
    check('actual latest Trainer job accepted', status in (200, 202))
    if status in (200, 202):
        (ROOT / '.local-dev/tx2931/training-start.json').write_text(json.dumps(job))
        print(json.dumps(job))
(ROOT / 'docs/evidence/tx2931/dev-regression.json').write_text(json.dumps(results, indent=2))
sys.exit(any(r['status'] == 'FAIL' for r in results))
