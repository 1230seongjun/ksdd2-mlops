#!/usr/bin/env python3
"""Opt-in TX03 services on the existing DEV Pod. Never runs migrations or deletes volumes.
Usage: python infra/local/async-dev.py --state PRIVATE_BACKUP_DIR up|lines|stop-lines
Requires backup/restore verification before up; preserves the prior API container.
"""
import argparse
import json
import os
from pathlib import Path
import secrets
import subprocess
import time
from dev_config import nginx_config

ROOT = Path(__file__).resolve().parents[2]
IMAGE = 'localhost/ksdd2/app:tx03-82ce5f0'

def cmd(*args, capture=False):
    return subprocess.run(['podman', *map(str,args)], check=True, text=True,
                          stdout=subprocess.PIPE if capture else subprocess.DEVNULL).stdout

def exists(name):
    return subprocess.run(['podman','container','exists',name], stdout=subprocess.DEVNULL).returncode == 0

def envfile(state, name, values):
    path=state/name
    path.write_text(''.join(f'{k}={v}\n' for k,v in values.items()))
    path.chmod(0o600)
    return path

def wait(test, seconds=180):
    for _ in range(seconds//3):
        if test(): return
        time.sleep(3)
    raise RuntimeError('readiness failed; later services were not started')

def http_ready(port, path='/ready'):
    code=f'import urllib.request; urllib.request.urlopen("http://127.0.0.1:{port}{path}",timeout=2)'
    return subprocess.run(['podman','exec','ksdd2-mlflow','python','-c',code],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0

def run(name, env, *args, image=IMAGE, mounts=True):
    if exists(name):
        cmd('start',name)
        return
    options=['run','-d','--pod','ksdd2','--name',name,'--env-file',env]
    if mounts:
        options+=['-v','ksdd2-inference-images:/data/inference','-v','ksdd2-mlartifacts:/mlartifacts','-v','ksdd2-assets:/opt/ksdd2:ro']
    cmd(*options,image,*args)

p=argparse.ArgumentParser();p.add_argument('--state',type=Path,required=True);p.add_argument('action',choices=['up','lines','stop-lines']);a=p.parse_args();state=a.state.resolve();state.mkdir(parents=True,exist_ok=True);state.chmod(0o700)
if a.action=='stop-lines':
    for n in ('tx03-line-0','tx03-line-1'):
        if exists(n): cmd('stop',n)
    print('simulators stopped');raise SystemExit
if a.action=='up':
    if not (state/'restore-ok').exists(): raise RuntimeError('backup restore marker missing')
    before='ksdd2-api-tx03-before' if exists('ksdd2-api-tx03-before') else 'ksdd2-api'
    info=json.loads(cmd('inspect',before,capture=True))[0]
    values=dict(x.split('=',1) for x in info['Config']['Env'])
    if values.get('INFERENCE_DB_HOST')!='127.0.0.1': raise RuntimeError('not a local DEV DB')
    cmd('exec','-w','/app/api','ksdd2-api','python','-c',
        'import db; c=db.connect_db(); assert c.execute("SELECT count(*) FROM information_schema.columns WHERE table_name=\'users\' AND column_name=\'is_active\'").fetchone()[0], "Apply reviewed 022 migration after backup first"; c.close()')
    base={k:v for k,v in values.items() if k.startswith('INFERENCE_DB_') or k in ('MLFLOW_TRACKING_URI','GPU_TRAINING_URL','GPU_TRAINING_TOKEN','ADMIN_EMAIL','ADMIN_PASSWORD')}
    if base.get('MLFLOW_TRACKING_URI')!='http://127.0.0.1:5000': raise RuntimeError('nonlocal MLflow refused')
    base.update(INFERENCE_IMAGE_STORE='local',INFERENCE_IMAGE_DIR='/data/inference',INSPECTION_STORAGE_DIR='/data/inference/jobs',OMP_NUM_THREADS='2',MKL_NUM_THREADS='2')
    rabbitpath=state/'rabbit.env'
    if not rabbitpath.exists(): envfile(state,'rabbit.env',{'RABBITMQ_DEFAULT_USER':'tx03dev','RABBITMQ_DEFAULT_PASS':secrets.token_hex(24)})
    rabbit=dict(x.split('=',1) for x in rabbitpath.read_text().splitlines())
    base['RABBITMQ_URL']=f'amqp://tx03dev:{rabbit["RABBITMQ_DEFAULT_PASS"]}@127.0.0.1:5672/%2F'
    env=envfile(state,'services.env',base)
    run('tx03-rabbitmq',rabbitpath,image='docker.io/library/rabbitmq:4.4.2-management-alpine',mounts=False)
    wait(lambda:subprocess.run(['podman','exec','tx03-rabbitmq','rabbitmq-diagnostics','-q','ping'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0)
    run('tx03-model-server',env,'sh','-c',"sed 's/--port 8000/--port 8001/' /app/local/start-model.sh | sh")
    wait(lambda:http_ready(8001),300)
    remote=envfile(state,'remote.env',{**base,'MODEL_SERVER_URL':'http://127.0.0.1:8001'})
    if not exists('ksdd2-api-tx03-before'):
        cmd('stop','ksdd2-api');cmd('rename','ksdd2-api','ksdd2-api-tx03-before')
    run('ksdd2-api',remote,'/app/local/start-api.sh')
    wait(lambda:http_ready(8000,'/health'))
    run('tx03-consumer',remote,'/app/local/start-consumer.sh')
    run('tx03-publisher',env,'python','-u','/app/api/outbox_publisher.py')
    # Preserve the existing upstream for auth/history; match STAGE model routing only.
    nginx=(ROOT/'infra/service/nginx/default.conf.template').read_text()
    config=state/'nginx-async.conf';config.write_text(nginx_config(nginx))
    cmd('cp',config,'ksdd2-web:/etc/nginx/conf.d/default.conf');cmd('exec','ksdd2-web','nginx','-t');cmd('exec','ksdd2-web','nginx','-s','reload')
    cmd('cp',str(ROOT/'serving/web')+'/.','ksdd2-web:/usr/share/nginx/html/')
    print('DEV services started; verify connections before starting lines')
else:
    for name in ('ksdd2-api','tx03-rabbitmq','tx03-consumer','tx03-publisher'):
        if cmd('inspect',name,'--format','{{.State.Running}}',capture=True).strip()!='true':
            raise RuntimeError(f'{name} is not running; simulators were not started')
    if not http_ready(8001): raise RuntimeError('model server not ready')
    base=dict(x.split('=',1) for x in (state/'services.env').read_text().splitlines())
    env=envfile(state,'lines.env',{'LINE_EMAIL':base['ADMIN_EMAIL'],'LINE_PASSWORD':base['ADMIN_PASSWORD'],'API_URL':'http://127.0.0.1:8000','LINE_ASYNC':'true','DATASET_DIR':'/opt/ksdd2/dataset','SETTINGS_FILE':'/etc/line/lines.json'})
    settings=state/'lines.json';settings.write_text(json.dumps({'default':{'interval':60,'defect_ratio':0.1,'weights':{}}}))
    for i in range(2):
        name=f'tx03-line-{i}'
        if exists(name): cmd('start',name);continue
        cmd('run','-d','--pod','ksdd2','--name',name,'--uts','private','--hostname',f'line-{i}','--env-file',env,'-v','ksdd2-assets:/opt/ksdd2:ro','-v',f'{ROOT}/deploy/base/line-simulator/simulator.py:/etc/line/simulator.py:ro','-v',f'{settings}:/etc/line/lines.json:ro',IMAGE,'python','-u','/etc/line/simulator.py')
    print('line-0 and line-1 started at 60-second intervals; stop-lines after first completed pair')
