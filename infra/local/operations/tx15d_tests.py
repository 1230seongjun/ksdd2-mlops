"""Generate deterministic promtool cases from the exact candidate rules."""
import json
from pathlib import Path
P=Path(__file__).resolve().parent
rules={r['alert']:r for r in json.loads((P/'alerts.candidate.yml').read_text())['groups'][0]['rules']}
tests=[]
def case(name,series,labels=None,at='20m',fires=True):
    rule=rules[name]
    expected=[] if not fires else [{'exp_labels':dict(rule['labels'],**(labels or {})),'exp_annotations':rule['annotations']}]
    tests.append({'name':name+': '+('fires' if fires else 'silent')+' '+at,'interval':'15s','input_series':[{'series':s,'values':v} for s,v in series], 'alert_rule_test':[{'eval_time':at,'alertname':name,'exp_alerts':expected}]})
case('ScrapeTargetDown',[('up{job="example",instance="one"}','0x100')],{'job':'example','instance':'one'})
case('ModelNotReady',[('defectcatch_model_ready{set="champion"}','0x100')],at='2m',fires=False)
case('ModelNotReady',[('defectcatch_model_ready{set="champion"}','0x100')])
case('InferErrorRateHigh',[('defectcatch_infer_requests_total{status_code="500"}','0+1x100'),('defectcatch_infer_requests_total{status_code="200"}','0+1x100')])
case('InferErrorRateHigh',[('defectcatch_infer_requests_total{status_code="500"}','0x100')],fires=False)
case('InferErrorRateHigh',[('defectcatch_infer_requests_total{status_code="500"}','0+0.01x100')],fires=False)
case('ApiErrorRateHigh',[('zerodefect_http_requests_total{scope="api",status_class="5xx"}','0+1x100'),('zerodefect_http_requests_total{scope="api",status_class="2xx"}','0+5x100')])
case('ConsumerInferTimeouts',[('zerodefect_consumer_infer_calls_total{result="timeout"}','0+1x100')])
case('InstrumentationMissing',[('up{job="model-server"}','1x100')])
case('MemoryPressure',[('node_memory_MemAvailable_bytes','4x100'),('node_memory_MemTotal_bytes','100x100')])
case('DiskSpaceLow',[('node_filesystem_avail_bytes{fstype="ext4",mountpoint="/"}','100x100'),('node_filesystem_size_bytes{fstype="ext4",mountpoint="/"}','10000x100')],{'fstype':'ext4','mountpoint':'/'})
case('ContainerNotRunning',[('zd_infra_podman_running{name="tx15iso-model-b",id="old"}','0x100')],{'name':'tx15iso-model-b','id':'old'})
case('ContainerNotRunning',[('zd_infra_podman_running{name="backup-stopped",id="old"}','0x100')],fires=False)
case('ContainerRestarting',[('zd_infra_podman_restart_count{name="tx15iso-model-b",id="old"}','0x40 1x60')],{'name':'tx15iso-model-b','id':'old'},at='12m')
case('ContainerRestarting',[('zd_infra_podman_restart_count{name="tx15iso-model-b",id="new"}','0x100')],fires=False)
case('ContainerOOMKilled',[('zd_infra_podman_last_termination_oom{name="tx15iso-model-b",id="old"}','1x100')],{'name':'tx15iso-model-b','id':'old'})
case('ContainerCollectorStale',[('zd_infra_podman_collection_success','0x100')])
case('PostgreSQLDown',[('pg_up{instance="db"}','0x100')],{'instance':'db'})
case('PostgreSQLConnectionSaturation',[('zd_infra_pg_client_connections','81x100'),('pg_settings_max_connections','100x100')])
case('PostgreSQLLockWaiting',[('zd_infra_pg_waiting_locks','1x100')])
case('PostgreSQLLongTransaction',[('zd_infra_pg_oldest_transaction_seconds','61x100')])
case('PostgreSQLDeadlock',[('pg_stat_database_deadlocks','0+1x100')])
case('MetricsMissing',[('up{job="host-and-podman-candidate",instance="one"}','1x100')],{'job':'host-and-podman-candidate','instance':'one'})
case('MetricsMissing',[('up{job="host-and-podman-candidate",instance="one"}','0x100')],fires=False)
case('CollectorDataStale',[('zd_infra_pg_supplement_success','0x100')])
case('AlertmanagerDown',[('up{job="alertmanager-candidate"}','0x100')],{'job':'alertmanager-candidate'})
case('AlertDeliveryFailed',[('alertmanager_notifications_failed_total','0+1x100')])
case('PrometheusAlertDeliveryFailed',[('prometheus_notifications_errors_total','0+1x100')])
case('FilesystemExhaustionRisk',[('node_filesystem_avail_bytes{fstype="ext4"}','100000-1x100')],fires=False)
(P/'alerts.tests.yml').write_text(json.dumps({'rule_files':['alerts.candidate.yml'],'evaluation_interval':'15s','tests':tests},indent=2)+'\n')
print(len(tests),'cases generated')
