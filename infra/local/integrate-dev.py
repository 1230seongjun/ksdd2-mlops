#!/usr/bin/env python3
"""TX29–31 DEV update: preserve containers/volumes, backup DB, recreate with latest images.
Run once after building app/web:tx2931-dev. Never targets Kubernetes.
Rollback: stop replacement, rename it, rename <name>-before-tx2931 back and start.
Private backups contain runtime credentials; never commit .local-dev.
"""
import json
import subprocess
from pathlib import Path
from dev_config import nginx_config

ROOT = Path(__file__).resolve().parents[2]
STATE = ROOT / '.local-dev' / 'tx2931'
STATE.mkdir(parents=True, exist_ok=True)
STATE.chmod(0o700)

def call(*args, **kw):
    p = subprocess.run(['podman', *map(str, args)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, **kw)
    if p.returncode:
        raise RuntimeError(f'podman {args[0]} failed: {p.stderr.decode()[-600:]}')
    return p.stdout

names = ['ksdd2-api', 'tx03-consumer', 'tx03-publisher', 'tx03-model-server', 'ksdd2-trainer', 'ksdd2-web']
pod_id = json.loads(call('pod', 'inspect', 'ksdd2'))['Id']
for name in names:
    info = json.loads(call('inspect', name))[0]
    assert info['Pod'] == pod_id, 'only local DEV pod allowed'
    assert subprocess.run(['podman', 'container', 'exists', name + '-before-tx2931']).returncode != 0, 'already integrated'
    path = STATE / (name + '.inspect.json')
    path.write_text(json.dumps(info)); path.chmod(0o600)
# Refuse to interrupt an active training job.
call('exec', 'ksdd2-trainer', 'python', '-c',
     "from pathlib import Path; import fcntl; f=Path('/app/model/runs/train.lock').open('a'); fcntl.flock(f, fcntl.LOCK_EX|fcntl.LOCK_NB)")
backup = STATE / 'inference-before.sql'
if not backup.exists():
    backup.write_bytes(call('exec', 'ksdd2-db', 'sh', '-c', 'pg_dump -U "$POSTGRES_USER" -d inference'))
backup.chmod(0o600)
assert backup.stat().st_size > 1000
# Preserve Trainer jobs and the actual web routing configuration.
if not (STATE / 'trainer-runs').exists():
    call('cp', 'ksdd2-trainer:/app/model/runs', STATE / 'trainer-runs')
call('cp', 'ksdd2-web:/etc/nginx/conf.d/default.conf', STATE / 'default.conf')
(STATE / 'nginx-latest.conf').write_text(nginx_config((ROOT / 'infra/service/nginx/default.conf.template').read_text()))
owners = call('exec', '--user', '0', 'ksdd2-mlflow', 'find', '/mlartifacts', '-printf', '%U:%G %m %p\n')
if not (STATE / 'mlartifacts-owners.txt').exists():
    (STATE / 'mlartifacts-owners.txt').write_bytes(owners)
# Only the known DEV artifact volume; ownership changes preserve all content/modes.
call('exec', '--user', '0', 'ksdd2-mlflow', 'chown', '-R', '10001:10001', '/mlartifacts')
call('exec', 'ksdd2-trainer', 'python', '-c',
     "from pathlib import Path; p=Path('/mlartifacts/.tx2931-write-check'); p.write_text('ok'); p.unlink()")
# Existing DB receives only additive constraint migration. New DBs use schema.sql.
sql = (ROOT / 'infra/mlops/db/027_incident_recovery.sql').read_bytes()
call('exec', '-i', 'ksdd2-db', 'sh', '-c', 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d inference', input=sql)
for name in names:
    old = name + '-before-tx2931'
    call('stop', name)
    call('rename', name, old)
    image = 'localhost/ksdd2/' + ('web' if name == 'ksdd2-web' else 'app') + ':tx2931-dev'
    info = json.loads((STATE / (name + '.inspect.json')).read_text())
    envfile = STATE / (name + '.env')
    envfile.write_text('\n'.join(info['Config']['Env']) + '\n'); envfile.chmod(0o600)
    args = ['create', '--pod', 'ksdd2', '--name', name, '--env-file', str(envfile),
            '--workdir', info['Config']['WorkingDir'], '--user', info['Config']['User'], '--restart', 'unless-stopped']
    for mount in info['Mounts']:
        source = mount['Name'] if mount['Type'] == 'volume' else mount['Source']
        args += ['-v', source + ':' + mount['Destination'] + (':rw' if mount['RW'] else ':ro')]
    command_args = info['Args'][:]
    if command_args and command_args[0] == info['Path']:
        command_args = command_args[1:]
    args += ['--entrypoint', json.dumps([info['Path']]), image, *command_args]
    call(*args)
    if name == 'ksdd2-trainer':
        call('cp', str(STATE / 'trainer-runs') + '/.', name + ':/app/model/runs/')
    if name == 'ksdd2-web':
        call('cp', STATE / 'nginx-latest.conf', name + ':/etc/nginx/conf.d/default.conf')
    call('start', name)
    print('updated', name, flush=True)
print('DEV integration complete; original containers and all volumes preserved')
