"""Infrastructure-only candidate lab. Never restarts DEV or edits application files.
Runtime state and credentials are outside Git; all listeners are loopback-only.
"""
import hashlib,io,json,os,re,secrets,subprocess as sp,tarfile,time,urllib.request
from pathlib import Path

REPO=Path(__file__).resolve().parents[3]
STATE=REPO.parent/'ZeroDefect_Infra_20261222'
PRIVATE=STATE/'private'
def cmd(*args,data=None):
    return sp.run(list(map(str,args)),input=data,check=True,capture_output=True).stdout
def pod(*args,**kw):return cmd('podman',*args,**kw)
def envfile(name,values):
    p=PRIVATE/name;p.write_text(''.join(f'{k}={v}\n' for k,v in values.items()));p.chmod(0o600);return p
def snapshot():
    files={str(p.relative_to(REPO)):hashlib.sha256(p.read_bytes()).hexdigest() for folder in ['serving','model','containers/app/runtime','infra/local/repro'] for p in (REPO/folder).rglob('*') if p.is_file() and '__pycache__' not in str(p)}
    names=pod('ps','--format','{{.Names}}').decode().splitlines()
    info=json.loads(pod('inspect',*names))
    keep=[{'name':i['Name'],'id':i['Id'],'image':i['Image'],'started':i['State']['StartedAt'],'restart':i['RestartCount']} for i in info]
    (STATE/'baseline.json').write_text(json.dumps({'files':files,'containers':keep},indent=2))
    (STATE/'podman-host.json').write_bytes(pod('info','--format','json'))
def download(name,repo,version):
    folder=PRIVATE/'bin';folder.mkdir(exist_ok=True)
    archive=f'{name}-{version}.linux-amd64.tar.gz';base=f'https://github.com/{repo}/releases/download/v{version}/'
    sums=urllib.request.urlopen(base+'sha256sums.txt',timeout=30).read().decode()
    expected=next(line.split()[0] for line in sums.splitlines() if line.split()[-1].lstrip('*')==archive)
    raw=urllib.request.urlopen(base+archive,timeout=60).read()
    assert hashlib.sha256(raw).hexdigest()==expected
    with tarfile.open(fileobj=io.BytesIO(raw)) as t:
        binary=next(m for m in t.getmembers() if m.name.endswith('/'+name))
        p=folder/name;p.write_bytes(t.extractfile(binary).read());p.chmod(0o755)
    (STATE/(name+'-provenance.json')).write_text(json.dumps({'url':base+archive,'version':version,'archive_sha256':expected,'binary_sha256':hashlib.sha256(p.read_bytes()).hexdigest()},indent=2))
def up():
    STATE.mkdir(exist_ok=True);PRIVATE.mkdir(exist_ok=True);PRIVATE.chmod(0o700)
    assert not (STATE/'baseline.json').exists(),'lab already initialized; inspect, do not overwrite'
    snapshot()
    download('node_exporter','prometheus/node_exporter','1.13.1')
    download('postgres_exporter','prometheus-community/postgres_exporter','0.21.1')
    # Host proc/sys reads require no added mounts, capabilities, socket or privilege.
    text=PRIVATE/'textfile';text.mkdir()
    argv=[str(PRIVATE/'bin/node_exporter'),'--web.listen-address=127.0.0.1:19100','--collector.disable-defaults']
    argv += ['--collector.'+c for c in ['cpu','loadavg','meminfo','stat','time','uname','filesystem','diskstats','netdev','netstat','textfile']]
    argv += ['--collector.textfile.directory='+str(text)]
    with (STATE/'node-exporter.log').open('wb') as log:
        process=sp.Popen(argv,stdout=log,stderr=log,start_new_session=True)
    (PRIVATE/'node.pid').write_text(str(process.pid))
    # Monitoring grants ONLY on the already isolated database.
    password=secrets.token_hex(24)
    sql=f"CREATE ROLE zd_infra_monitor LOGIN PASSWORD '{password}'; GRANT pg_monitor TO zd_infra_monitor; GRANT CONNECT ON DATABASE inference TO zd_infra_monitor; ALTER ROLE zd_infra_monitor SET default_transaction_read_only=on;"
    pod('exec','-i','tx15iso-db','psql','-v','ON_ERROR_STOP=1','-U','tx15','-d','inference',data=sql.encode())
    ip=json.loads(pod('inspect','tx15iso-db'))[0]['NetworkSettings']['Networks']['tx15iso']['IPAddress']
    env=envfile('pg-exporter.env',{'DATA_SOURCE_URI':f'{ip}:5432/inference?sslmode=disable','DATA_SOURCE_USER':'zd_infra_monitor','DATA_SOURCE_PASS':password})
    pod('run','-d','--name','zd-infra-postgres-exporter','--network','tx15iso','--publish','127.0.0.1:19187:9187',
        '--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--env-file',env,
        '-v',f'{PRIVATE}/bin/postgres_exporter:/tools/postgres_exporter:ro','--entrypoint','/tools/postgres_exporter',
        'localhost/ksdd2/repro:api-tx15b-20261222')
    start_stack()

def start_stack():
    text=PRIVATE/'textfile'
    # A separate Prometheus: no existing config/rules/reload/restart.
    config=REPO/'infra/local/operations/prometheus.candidate.yml'
    pod('run','-d','--name','zd-infra-prometheus','--network','host','--read-only','--cap-drop=ALL',
        '-v',f'{config}:/etc/prometheus/prometheus.yml:ro','--tmpfs','/prometheus:rw,mode=1777',
        'docker.io/prom/prometheus:v3.15.1','--config.file=/etc/prometheus/prometheus.yml','--web.listen-address=127.0.0.1:19095','--storage.tsdb.path=/prometheus')
    provisioning=PRIVATE/'grafana';(provisioning/'datasources').mkdir(parents=True);(provisioning/'dashboards').mkdir()
    (provisioning/'datasources/prometheus.yaml').write_text('apiVersion: 1\ndatasources:\n  - name: Infra Candidate\n    uid: infra-candidate\n    type: prometheus\n    access: proxy\n    url: http://127.0.0.1:19095\n    isDefault: true\n')
    (provisioning/'dashboards/provider.yaml').write_text('apiVersion: 1\nproviders:\n  - name: infra-candidate\n    options:\n      path: /dashboards\n')
    gf=envfile('grafana.env',{'GF_SERVER_HTTP_ADDR':'127.0.0.1','GF_SERVER_HTTP_PORT':'13095','GF_SECURITY_ADMIN_USER':'infra','GF_SECURITY_ADMIN_PASSWORD':secrets.token_hex(24),'GF_USERS_ALLOW_SIGN_UP':'false','GF_AUTH_ANONYMOUS_ENABLED':'true','GF_AUTH_ANONYMOUS_ORG_ROLE':'Viewer','GF_ANALYTICS_REPORTING_ENABLED':'false','GF_ANALYTICS_CHECK_FOR_UPDATES':'false','GF_PLUGINS_PREINSTALL_DISABLED':'true'})
    pod('run','-d','--name','zd-infra-grafana','--network','host','--cap-drop=ALL','--env-file',gf,
        '-v',f'{provisioning}:/etc/grafana/provisioning:ro','-v',f'{REPO}/infra/local/operations/dashboards:/dashboards:ro',
        '--tmpfs','/var/lib/grafana:rw,mode=1777','docker.io/grafana/grafana:13.3.0')
    with (STATE/'podman-textfile.log').open('wb') as log:
        p=sp.Popen([os.sys.executable,str(Path(__file__).with_name('podman_textfile.py')),str(text)],stdout=log,stderr=log,start_new_session=True)
    (PRIVATE/'textfile.pid').write_text(str(p.pid))
    with (STATE/'postgres-textfile.log').open('wb') as log:
        p=sp.Popen([os.sys.executable,str(Path(__file__).with_name('postgres_textfile.py')),str(text)],stdout=log,stderr=log,start_new_session=True)
    (PRIVATE/'postgres-textfile.pid').write_text(str(p.pid))
    print('candidate lab started; no DEV service changed')
if __name__=='__main__':
    if os.sys.argv[1:]==['resume']:
        pod('run','-d','--name','zd-infra-postgres-exporter-v2','--network','tx15iso','--publish','127.0.0.1:19187:9187','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--env-file',PRIVATE/'pg-exporter.env','-v',f'{PRIVATE}/bin/postgres_exporter:/tools/postgres_exporter:ro','--entrypoint','/tools/postgres_exporter','localhost/ksdd2/repro:api-tx15b-20261222')
        start_stack()
    else: up()
