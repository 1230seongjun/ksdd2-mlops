"""TX15-c normal SIGTERM validation on NEW test containers only; no fault injection.
New DB/vhost/volume isolate the job from existing consumers/publishers.
"""
import concurrent.futures,io,json,subprocess as sp,time
from pathlib import Path
from lab import STATE,PRIVATE,pod,envfile

IMAGE='localhost/ksdd2/repro:api-tx15b-20261222'
MODEL='localhost/ksdd2/repro:model-tx15b-20261222'
def start(name,image,env,args,mounts=()):
    options=['run','-d','--name',name,'--pod','tx15iso','--stop-timeout','45','--env-file',str(env)]
    for m in mounts:options+=['-v',m]
    pod(*options,image,*args)
def save_logs(name,filename):
    p=sp.run(['podman','logs',name],capture_output=True,check=True)
    (STATE/filename).write_bytes(p.stdout+p.stderr)

def ready(port,container='tx15c-model'):
    code=f'import urllib.request;urllib.request.urlopen("http://127.0.0.1:{port}/ready",timeout=2)'
    for _ in range(90):
        if sp.run(['podman','exec',container,'python','-c',code],capture_output=True).returncode==0:return
        time.sleep(1)
    raise RuntimeError('candidate readiness timeout')
def setup():
    assert sp.run(['podman','container','exists','tx15c-model'],capture_output=True).returncode!=0
    sql=pod('exec','tx15iso-db','pg_dump','-U','tx15','-d','inference','--schema-only','--no-owner','--no-privileges')
    pod('exec','tx15iso-db','createdb','-U','tx15','tx15c')
    pod('exec','-i','tx15iso-db','psql','-v','ON_ERROR_STOP=1','-U','tx15','-d','tx15c',data=sql)
    pod('exec','tx15iso-rabbit','rabbitmqctl','add_vhost','tx15c')
    pod('exec','tx15iso-rabbit','rabbitmqctl','set_permissions','-p','tx15c','tx15','.*','.*','.*')
    base=dict(x.split('=',1) for x in (STATE.parent/'ZeroDefect_TX15_20261222/private/services.env').read_text().splitlines())
    base.update(INFERENCE_DB_NAME='tx15c',RABBITMQ_URL=base['RABBITMQ_URL'].rsplit('/',1)[0]+'/tx15c',MODEL_SERVER_URL='http://127.0.0.1:8015',CONSUMER_METRICS_PORT='9115',PUBLISHER_METRICS_PORT='9116',MODEL_PORT='8015')
    env=envfile('tx15c.env',base)
    pod('volume','create','tx15c-images')
    pod('run','--rm','--network','none','--user','0','--entrypoint','chown','-v','tx15c-images:/target',IMAGE,'10001:10001','/target')
    mounts=['tx15c-images:/data/inference','tx15iso-artifacts:/mlartifacts:ro','tx15iso-assets:/opt/ksdd2:ro']
    seed='import os,db;from auth import hash_password;\nwith db.connect_db() as c:c.execute("INSERT INTO users(email,password_hash,role) VALUES (%s,%s,\'admin\')",(os.environ["ADMIN_EMAIL"],hash_password(os.environ["ADMIN_PASSWORD"])))'
    pod('run','--rm','--pod','tx15iso','--env-file',env,'-e','PYTHONPATH=/app/api',IMAGE,'python','-c',seed)
    modelenv=envfile('tx15c-model.env',{k:v for k,v in base.items() if k!='MODEL_SERVER_URL'})
    # No sed pipe, no owner script edits. exec gives the existing Uvicorn process PID 1.
    start('tx15c-model',MODEL,modelenv,['sh','-ec','. /app/local/cpu-env.sh; cd /app/api; exec uvicorn model_server:app --host 0.0.0.0 --port "${MODEL_PORT:-8000}" --timeout-graceful-shutdown 25 --no-access-log'],mounts)
    ready(8015)
    start('tx15c-api',IMAGE,env,['sh','-ec','. /app/local/cpu-env.sh;cd /app/api;exec uvicorn main:app --host 0.0.0.0 --port 8016 --no-access-log'],mounts)
    start('tx15c-consumer','localhost/ksdd2/repro:consumer-tx15b-20261222',env,['/app/local/start-consumer.sh'],mounts)
    start('tx15c-publisher',IMAGE,env,['python','-u','/app/api/outbox_publisher.py'],mounts)
    # Submit a synthetic image through the real API; no test handler/stub delays.
    code='''import io,json,os,time,uuid,urllib.request
from PIL import Image
u='http://127.0.0.1:8016'
for _ in range(60):
 try:
  urllib.request.urlopen(u+'/health',timeout=1);break
 except Exception:time.sleep(1)
r=urllib.request.urlopen(urllib.request.Request(u+'/auth/login',data=json.dumps({'email':os.environ['ADMIN_EMAIL'],'password':os.environ['ADMIN_PASSWORD']}).encode(),headers={'Content-Type':'application/json'}));cookie=r.headers['Set-Cookie'].split(';')[0]
b=io.BytesIO();Image.new('RGB',(184,597),(150,100,80)).save(b,'PNG');job=str(uuid.uuid4());boundary=uuid.uuid4().hex
data=(f'--{boundary}\\r\\nContent-Disposition: form-data; name="file"; filename="tx15c-synthetic.png"\\r\\nContent-Type: image/png\\r\\n\\r\\n'.encode()+b.getvalue()+f'\\r\\n--{boundary}--\\r\\n'.encode())
r=urllib.request.urlopen(urllib.request.Request(u+'/automation/jobs/'+job+'/submit',data=data,headers={'Cookie':cookie,'Content-Type':'multipart/form-data; boundary='+boundary}));assert r.status==202
print(job)
'''
    submitted=pod('exec','-i','--env-file',env,'tx15c-api','python','-',data=code.encode()).decode().strip()
    (STATE/'tx15c-job.txt').write_text(submitted)
    poll='''import time,urllib.request
for _ in range(300):
 s=urllib.request.urlopen('http://127.0.0.1:8015/metrics').read().decode()
 if 'defectcatch_infer_in_progress 1.0' in s:print('in_flight=1',flush=True);break
 time.sleep(.02)
else:raise RuntimeError('no active request observed; do not claim drain PASS')'''
    # Polling begins after submit: normally inference is still running. If not, fail honestly.
    active=pod('exec','tx15c-model','python','-c',poll).decode().strip()
    pid1=pod('exec','tx15c-model','sh','-c','tr "\\000" " " < /proc/1/cmdline').decode()
    start_at=time.monotonic();pod('stop','--time','45','tx15c-model');elapsed=time.monotonic()-start_at
    info=json.loads(pod('inspect','tx15c-model'))[0]
    save_logs('tx15c-model','tx15c-shutdown.log')
    for _ in range(30):
        status=pod('exec','tx15iso-db','psql','-U','tx15','-d','tx15c','-Atc',f"SELECT status FROM inspection_jobs WHERE job_id='{submitted}'").decode().strip()
        if status in ('COMPLETED','FAILED'):break
        time.sleep(1)
    query=f"SELECT j.status,j.attempt_count,(SELECT count(*) FROM inference_requests WHERE id=j.job_id)+(SELECT count(*) FROM inference_review_queue WHERE request_id=j.job_id),o.published_at IS NOT NULL FROM inspection_jobs j JOIN inspection_outbox o USING(job_id) WHERE j.job_id='{submitted}'"
    row=pod('exec','tx15iso-db','psql','-U','tx15','-d','tx15c','-Atc',query).decode().strip()
    queues=pod('exec','tx15iso-rabbit','rabbitmqctl','list_queues','-p','tx15c','name','messages_ready','messages_unacknowledged').decode()
    out={'pid1':pid1,'active_observed':active,'stop_timeout':info['Config']['StopTimeout'],'uvicorn_timeout':25,'elapsed_seconds':elapsed,'exit_code':info['State']['ExitCode'],'oom_killed':info['State']['OOMKilled'],'job_result':row,'queues':queues,'logs':'tx15c-shutdown.log','kubernetes_rolling_update':'NOT VERIFIED'}
    (STATE/'tx15c-result.json').write_text(json.dumps(out,indent=2))
    assert 'uvicorn' in pid1 and info['State']['ExitCode']==0 and elapsed<45
    assert row=='COMPLETED|1|1|t',row
    print(json.dumps(out,indent=2))
def consumer_case():
    import ast
    # Reuse the exact synthetic submission from setup(), not an application stub.
    tree=ast.parse(Path(__file__).read_text())
    body=next(n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name=='setup')
    code=next(ast.literal_eval(n.value) for n in body.body if isinstance(n,ast.Assign) and any(isinstance(t,ast.Name) and t.id=='code' for t in n.targets))
    name='tx15c-model-consumer-case'
    mounts=['tx15c-images:/data/inference','tx15iso-artifacts:/mlartifacts:ro','tx15iso-assets:/opt/ksdd2:ro']
    start(name,MODEL,PRIVATE/'tx15c-model.env',['sh','-ec','. /app/local/cpu-env.sh;cd /app/api;exec uvicorn model_server:app --host 0.0.0.0 --port 8015 --timeout-graceful-shutdown 25 --no-access-log'],mounts)
    ready(8015,name)
    job=pod('exec','-i','--env-file',PRIVATE/'tx15c.env','tx15c-api','python','-',data=code.encode()).decode().strip()
    poll="import time,urllib.request\nfor _ in range(300):\n s=urllib.request.urlopen('http://127.0.0.1:8015/metrics').read().decode()\n if 'defectcatch_infer_in_progress 1.0' in s:print('in_flight=1');break\n time.sleep(.02)\nelse:raise RuntimeError('active request not observed')"
    active=pod('exec',name,'python','-c',poll).decode().strip()
    pid1=pod('exec','tx15c-consumer','sh','-c','tr "\\000" " " < /proc/1/cmdline').decode()
    started=time.monotonic();pod('stop','--time','45','tx15c-consumer');elapsed=time.monotonic()-started
    info=json.loads(pod('inspect','tx15c-consumer'))[0]
    row=pod('exec','tx15iso-db','psql','-U','tx15','-d','tx15c','-Atc',f"SELECT status,attempt_count,(SELECT count(*) FROM inference_requests WHERE id=j.job_id)+(SELECT count(*) FROM inference_review_queue WHERE request_id=j.job_id) FROM inspection_jobs j WHERE job_id='{job}'").decode().strip()
    queues=pod('exec','tx15iso-rabbit','rabbitmqctl','list_queues','-p','tx15c','name','messages_ready','messages_unacknowledged').decode()
    save_logs('tx15c-consumer','tx15c-consumer-shutdown.log')
    result={'active_observed':active,'pid1':pid1,'exit_code':info['State']['ExitCode'],'elapsed_seconds':elapsed,'job_result':row,'queues':queues}
    (STATE/'tx15c-consumer-result.json').write_text(json.dumps(result,indent=2))
    assert info['State']['ExitCode']==0 and row=='COMPLETED|1|1',result
    print(json.dumps(result,indent=2))
if __name__=='__main__':setup()
