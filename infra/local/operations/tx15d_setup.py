"""TX15-d: configure ONLY the existing infra candidate Prometheus by SIGHUP.
No DEV service restarts, DB calls, application edits or external receivers.
"""
import hashlib,io,json,os,shutil,signal,subprocess as sp,tarfile,time,urllib.request
from pathlib import Path

REPO=Path(__file__).resolve().parents[3];OPS=Path(__file__).resolve().parent
ROOT=REPO.parent/'ZeroDefect_Infra_20261222/tx15d';PRIVATE=ROOT/'private'
VERSION='0.35.1'
def pod(*args):return sp.check_output(['podman',*map(str,args)])
def write(name,value):(OPS/name).write_text(json.dumps(value,ensure_ascii=False,indent=2)+'\n')
def rules():
    catalog=[];out=[]
    def add(name,expr,hold,severity,component,impact,check,risks,environment='dev-validation',threshold='잠정 검증 기준',service=None):
        labels={'environment':environment,'severity':severity,'service':service or component,'component':component,'policy':'candidate'}
        annotations={'summary':impact,'operator_check':check,'limitations':risks,'threshold_basis':threshold,'resolution':'해당 PromQL 조건이 더 이상 성립하지 않음'}
        rule={'alert':name,'expr':expr,'for':hold,'labels':labels,'annotations':annotations};out.append(rule)
        catalog.append({**rule,'evaluation_interval':'15s','status':'enabled in candidate only'})
    add('ScrapeTargetDown','up{job!~"tx15d-synthetic|alertmanager-candidate"} == 0','1m','critical','observability','수집 endpoint 응답 실패','lastError·원본 endpoint·방화벽 확인','host 자체 장애를 단정하지 않음; AM 전용 경보와 중복 제외',threshold='기존 DEV 동명 9개 중 해당 규칙을 1개 재사용; DEV 미변경')
    add('InferErrorRateHigh','sum(increase(defectcatch_infer_requests_total{status_code=~"5.."}[10m])) / sum(increase(defectcatch_infer_requests_total[10m])) > 0.2 and on() sum(increase(defectcatch_infer_requests_total[10m])) >= 5','5m','warning','model-server','추론 응답 오류 증가','/infer 응답 코드·Consumer 로그 확인','무트래픽/저표본은 발화하지 않음',threshold='기존 TX15 후보: 10분 >=5건·5xx >20%, 잠정',environment='isolated')
    add('ModelNotReady','min(defectcatch_model_ready{set="champion"}) == 0','3m','critical','model-server','운영 모델 준비 안 됨','모델 적재 상태·URI·MLflow 확인','3분 이내 정상 적재/교체는 허용',environment='isolated')
    add('ConsumerInferTimeouts','sum(increase(zerodefect_consumer_infer_calls_total{result="timeout"}[10m])) >= 2','0m','warning','consumer','모델 호출 timeout 반복','호출 20초·처리 지연과 lease 확인','작업 최종 실패 수와 다름',environment='isolated')
    add('ApiErrorRateHigh','sum(increase(zerodefect_http_requests_total{scope="api",status_class="5xx"}[10m])) / sum(increase(zerodefect_http_requests_total{scope="api"}[10m])) > 0.05 and on() sum(increase(zerodefect_http_requests_total{scope="api"}[10m])) >= 20','5m','warning','api','API 서버 오류율 증가','probe 제외 HTTP 5xx·로그 확인','10분 20건 미만은 보류; 저빈도 감지 지연',environment='isolated',threshold='기존 TX15 후보 >5%, >=20건; 잠정')
    add('InstrumentationMissing','max(up{job="model-server"}) == 1 and on() absent(defectcatch_model_ready{set="champion"})','10m','info','model-server','응답 중인 모델 target의 계측 부재','이미지/계측 버전과 scrape 원문 확인','target 자체 실패는 ScrapeTargetDown',environment='isolated')
    add('CPUHigh','100 * (1-avg(rate(node_cpu_seconds_total{mode="idle"}[5m]))) > 90','15m','warning','host','host non-idle CPU 지속 상승','load/core·I/O wait·container rate 대조','CPU 상승만으로 서비스 장애 아님',threshold='16 logical CPU 정상 관측 대비 90%/15m 검증용; 운영 baseline 부족')
    add('MemoryPressure','100 * node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes < 5','10m','warning','host','Linux VM available memory 부족','cache reclaim·swap·cgroup·OOM 로그 확인','Windows 전체 메모리가 아님',threshold='available <5%/10m 잠정, 단기 관측만으로 운영 확정 안 함')
    add('DiskSpaceLow','node_filesystem_avail_bytes{fstype="ext4"} / node_filesystem_size_bytes{fstype="ext4"} < 0.1 and node_filesystem_avail_bytes{fstype="ext4"} < 10737418240','10m','warning','host','업무 Linux filesystem 여유 부족','mount/device·잔여 bytes·증가 추세 확인','bind mount 중복 집계 금지',threshold='<10% AND <10GiB/10m 검증용')
    add('FilesystemExhaustionRisk','predict_linear(node_filesystem_avail_bytes{fstype="ext4"}[6h],86400) < 0 and deriv(node_filesystem_avail_bytes{fstype="ext4"}[6h]) < 0 and count_over_time(node_filesystem_avail_bytes{fstype="ext4"}[6h]) >= 1400','30m','info','host','24시간 이내 filesystem 고갈 추정','선형 예측의 workload 변화·실제 사용 경로 확인','6시간/1400 관측 미만은 보류, 예측 오차 큼',threshold='6h 충분한 표본 후 24h 선형 예측; 미보정 잠정값')
    scope='name=~"tx15iso-(api-b-final|model-b|consumer-b|publisher|db|rabbit)|zd-infra-postgres-exporter-v2"'
    add('ContainerNotRunning',f'zd_infra_podman_running{{{scope}}} == 0','1m','critical','container','격리 expected-running 컨테이너 정지','현재 ID·정상 정비·종료 코드 확인','전체 stopped/backups를 경보화하지 않음',environment='isolated',threshold='명시적 expected-running allowlist')
    add('ContainerRestarting',f'changes(zd_infra_podman_restart_count{{{scope}}}[10m]) > 0','1m','warning','container','현재 ID의 자동 재시작 변화','ID 재생성·정비와 구분','새 ID 생성은 restart 증가가 아님',environment='isolated')
    add('ContainerOOMKilled',f'zd_infra_podman_last_termination_oom{{{scope}}} == 1','0m','critical','container','마지막 종료가 OOM','cgroup limit·종료 로그 확인','역사적 누적 Counter 아님, 다음 종료로 덮이면 미탐',environment='isolated')
    # No configured memory limits currently produce a denominator series.
    # Keep saturation as a design-only proposal, not an enabled rule.
    add('ContainerCollectorStale','time()-zd_infra_podman_collection_timestamp_seconds > 60 or zd_infra_podman_collection_success == 0','1m','warning','observability','Podman 보조 수집 실패/지연','helper PID·권한·실제 sample 시각 확인','Node exporter up와 별도',threshold='15s loop 대비 60s+for1m')
    add('PostgreSQLDown','pg_up == 0','1m','critical','postgresql','격리 PostgreSQL 연결 실패','exporter up와 pg_up·인증/연결 경로 분리','exporter 미수집은 ScrapeTargetDown',environment='isolated')
    add('PostgreSQLConnectionSaturation','sum(zd_infra_pg_client_connections) / max(pg_settings_max_connections) > 0.8','5m','warning','postgresql','DB connection capacity 접근','max/예약 connection/active·idle 확인','일반 사용자 여유는 예약 연결 제외 필요',environment='isolated',threshold='max=100 관측, 현재 낮은 사용량; >80%/5m 잠정')
    add('PostgreSQLLockWaiting','zd_infra_pg_waiting_locks > 0','2m','warning','postgresql','granted되지 않은 lock 대기 지속','대기/보유 세션·xact age 조회','짧은 정상 lock은 for로 제외',environment='isolated')
    add('PostgreSQLLongTransaction','zd_infra_pg_oldest_transaction_seconds > 60','2m','warning','postgresql','오래된 transaction 지속','idle-in-transaction·서비스 요구사항 확인','정상 배치/backup일 수 있음',environment='isolated',threshold='>60s/2m은 검증용; 업무별 SLA 미확정')
    add('PostgreSQLDeadlock','sum(increase(pg_stat_database_deadlocks[10m])) > 0','0m','warning','postgresql','DB deadlock 사건 발생','DB 로그·실패한 transaction 재시도 확인','증가량, 현재 lock 보유 수와 다름',environment='isolated')
    add('MetricsMissing','(up{job="host-and-podman-candidate"} == 1) unless on(job,instance) node_memory_MemTotal_bytes','5m','info','observability','host exporter 응답 중 핵심 metric 부재','collector 설정·원본 확인','미수집과 실제 0 구분')
    add('CollectorDataStale','time()-zd_infra_pg_supplement_timestamp_seconds > 60 or zd_infra_pg_supplement_success == 0','1m','warning','observability','PG 보조 수집 지연/실패','권한·helper·카탈로그 query 확인','Podman collector와 다른 경로만 감시',environment='isolated')
    add('AlertmanagerDown','up{job="alertmanager-candidate"} == 0','10s','critical','alerting','후보 Alertmanager 수집 실패','health·ready·Prometheus delivery errors 확인','단일 AM 중단 시 자기 경보도 전달 불가')
    add('AlertDeliveryFailed','sum(increase(alertmanager_notifications_failed_total[5m])) > 0','0m','warning','alerting','로컬 receiver 전달 실패','webhook HTTP 상태·retry·accepted payload 확인','Firing과 전달 성공은 다름')
    add('PrometheusAlertDeliveryFailed','sum(increase(prometheus_notifications_errors_total[5m])) > 0','0m','warning','alerting','Prometheus→Alertmanager 전송 실패','AM endpoint·queue·errors 확인','AM→receiver 실패와 구분')
    write('alerts.candidate.yml',{'groups':[{'name':'tx15d-supported','interval':'15s','rules':out}]})
    write('alerts.catalog.json',catalog)
    synthetic=[]
    for case in ('transition','group','duplicate','parent','child','silence','delivery'):
        name='Validation'+case.title();labels={'environment':'synthetic','severity':'critical' if case=='parent' else 'warning','service':'infra-validation','component':'test','synthetic':'true','cause_id':'tx15d-demo'}
        synthetic.append({'alert':name,'expr':f'tx15d_test_signal{{case="{case}"}} > 0','for':'8s' if case=='transition' else '0s','labels':labels,'annotations':{'summary':'TX15-d synthetic validation, not a service incident'}})
    write('alerts.synthetic.yml',{'groups':[{'name':'tx15d-synthetic','interval':'1s','rules':synthetic}]})
    receivers=[{'name':'local-'+k,'webhook_configs':[{'url':'http://127.0.0.1:19391/webhook/'+k,'send_resolved':True,'timeout':'3s'}]} for k in ('default','critical','warning','info')]
    write('alertmanager.candidate.yml',{'global':{'resolve_timeout':'30s'},'route':{'receiver':'local-default','group_by':['environment','service','component','alertname'],'group_wait':'2s','group_interval':'3s','repeat_interval':'30s','routes':[{'matchers':['severity="'+k+'"'],'receiver':'local-'+k} for k in ('critical','warning','info')]},'receivers':receivers,'inhibit_rules':[{'source_matchers':['alertname="ValidationParent"','environment="synthetic"'],'target_matchers':['alertname="ValidationChild"','environment="synthetic"'],'equal':['environment','service','cause_id']}]})
def setup():
    ROOT.mkdir(exist_ok=True);PRIVATE.mkdir(exist_ok=True);PRIVATE.chmod(0o700)
    assert not (ROOT/'baseline.json').exists(),'already initialized; use explicit documented recovery'
    files={str(p.relative_to(REPO)):hashlib.sha256(p.read_bytes()).hexdigest() for folder in ('serving','model','containers/app/runtime','infra/local/repro','infra/service/monitoring','deploy') for p in (REPO/folder).rglob('*') if p.is_file() and '__pycache__' not in str(p)}
    names=pod('ps','--format','{{.Names}}').decode().splitlines();containers=json.loads(pod('inspect',*names))
    (ROOT/'baseline.json').write_text(json.dumps({'files':files,'containers':[{'name':i['Name'],'id':i['Id'],'image':i['Image'],'started':i['State']['StartedAt'],'restart':i['RestartCount']} for i in containers]},indent=2))
    config=OPS/'prometheus.candidate.yml';(PRIVATE/'prometheus.before.yml').write_bytes(config.read_bytes())
    original=Path('/tmp/claude-1000/s/847044087231/scratchpad/tx15b/rules')
    dest=OPS/'tests-original';dest.mkdir(exist_ok=True)
    for f in ('candidate.yml','test.yml'):
        if not (dest/f).exists():shutil.copy2(original/f,dest/f)
    rules()
    archive=f'alertmanager-{VERSION}.linux-amd64.tar.gz';base=f'https://github.com/prometheus/alertmanager/releases/download/v{VERSION}/'
    sums=urllib.request.urlopen(base+'sha256sums.txt').read().decode();expected=next(s.split()[0] for s in sums.splitlines() if s.split()[-1].lstrip('*')==archive)
    raw=urllib.request.urlopen(base+archive,timeout=60).read();assert hashlib.sha256(raw).hexdigest()==expected
    (PRIVATE/'bin').mkdir();(PRIVATE/'alertmanager-data').mkdir()
    with tarfile.open(fileobj=io.BytesIO(raw)) as tar:
        for name in ('alertmanager','amtool'):
            p=PRIVATE/'bin'/name;p.write_bytes(tar.extractfile(next(m for m in tar.getmembers() if m.name.endswith('/'+name))).read());p.chmod(0o755)
    (ROOT/'version.json').write_text(json.dumps({'alertmanager':VERSION,'source':base+archive,'sha256':expected,'prometheus':'v3.15.1'},indent=2))
    start_processes()
def start_processes():
    with (ROOT/'receiver.log').open('ab') as log:p=sp.Popen([os.sys.executable,str(OPS/'tx15d_receiver.py')],stdout=log,stderr=log,start_new_session=True)
    (PRIVATE/'receiver.pid').write_text(str(p.pid))
    start_am()
def start_am():
    argv=[str(PRIVATE/'bin/alertmanager'),'--config.file='+str(OPS/'alertmanager.candidate.yml'),'--storage.path='+str(PRIVATE/'alertmanager-data'),'--data.retention=24h','--web.listen-address=127.0.0.1:19393','--web.external-url=http://127.0.0.1:19393','--cluster.listen-address=']
    with (ROOT/'alertmanager.log').open('ab') as log:p=sp.Popen(argv,stdout=log,stderr=log,start_new_session=True)
    (PRIVATE/'alertmanager.pid').write_text(str(p.pid))
def connect():
    # Candidate has a read-only rootfs, but its existing /prometheus tmpfs is writable.
    for name in ('alerts.candidate.yml','alerts.synthetic.yml'):pod('cp',OPS/name,'zd-infra-prometheus:/prometheus/'+name)
    config={'global':{'scrape_interval':'15s','evaluation_interval':'15s'},'rule_files':['/prometheus/alerts.candidate.yml','/prometheus/alerts.synthetic.yml'],'alerting':{'alertmanagers':[{'static_configs':[{'targets':['127.0.0.1:19393']}],'timeout':'3s'}]}}
    config['scrape_configs']=[{'job_name':'host-and-podman-candidate','static_configs':[{'targets':['127.0.0.1:19100'],'labels':{'environment':'dev-validation','layer':'host'}}]},{'job_name':'postgres-engine-candidate','static_configs':[{'targets':['127.0.0.1:19187'],'labels':{'environment':'isolated','layer':'database'}}]},{'job_name':'prometheus-candidate','static_configs':[{'targets':['127.0.0.1:19095']}]}]
    for name,path,port in [('alertmanager-candidate','/metrics',19393),('tx15d-synthetic','/metrics',19391)]:config['scrape_configs'].append({'job_name':name,'scrape_interval':'1s','metrics_path':path,'static_configs':[{'targets':[f'127.0.0.1:{port}']}]})
    for job,component in [('defectcatch-api','api'),('model-server','model'),('inspection-consumer','consumer'),('inspection-publisher','publisher')]:config['scrape_configs'].append({'job_name':job,'metrics_path':'/proxy/'+component,'static_configs':[{'targets':['127.0.0.1:19391'],'labels':{'environment':'isolated','component':component}}]})
    (OPS/'prometheus.candidate.yml').write_text(json.dumps(config,ensure_ascii=False,indent=2)+'\n')
    pod('kill','--signal','HUP','zd-infra-prometheus')
if __name__=='__main__':setup()
