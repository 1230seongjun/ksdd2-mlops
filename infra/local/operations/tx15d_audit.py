"""Read-only preservation and final candidate verification. No app regression runs."""
import hashlib,json,subprocess as sp,time
from pathlib import Path
import tx15d_setup as s
from tx15d_verify import get,query
def run():
    report={};b=json.loads((s.ROOT/'baseline.json').read_text())
    report['changed_protected_files']=[p for p,h in b['files'].items() if not (s.REPO/p).exists() or hashlib.sha256((s.REPO/p).read_bytes()).hexdigest()!=h]
    current={i['Name']:i for i in json.loads(s.pod('inspect',*[i['name'] for i in b['containers']]))}
    report['preexisting_container_drift']=[i['name'] for i in b['containers'] if any([current[i['name']]['Id']!=i['id'],current[i['name']]['Image']!=i['image'],current[i['name']]['State']['StartedAt']!=i['started'],current[i['name']]['RestartCount']!=i['restart']])]
    code='import urllib.request,json;print(json.dumps({k:json.load(urllib.request.urlopen("http://127.0.0.1:9090/api/v1/"+k)) for k in ("targets","rules","alertmanagers")}))'
    dev=json.loads(s.pod('exec','ksdd2-mlflow','python','-c',code));(s.ROOT/'dev-final-readonly.json').write_text(json.dumps(dev,indent=2))
    report['dev_targets']=[{'job':t['labels']['job'],'health':t['health']} for t in dev['targets']['data']['activeTargets']]
    report['dev_rule_count']=sum(len(g['rules']) for g in dev['rules']['data']['groups']);report['dev_active_alertmanagers']=len(dev['alertmanagers']['data']['activeAlertmanagers'])
    report['git_index_empty']=sp.run(['git','diff','--cached','--quiet'],cwd=s.REPO).returncode==0
    report['legacy_infra_diff_empty']=sp.run(['git','diff','--quiet','--','infra/service/monitoring','deploy'],cwd=s.REPO).returncode==0
    report['candidate_targets']=[{'job':t['labels']['job'],'health':t['health'],'lastError':t['lastError']} for t in get(19095,'/api/v1/targets')['data']['activeTargets']]
    report['rule_health']=[{'name':r['name'],'health':r['health']} for g in get(19095,'/api/v1/rules')['data']['groups'] for r in g['rules']]
    dashboard=get(13095,'/api/dashboards/uid/zd-alerting-candidate')['dashboard'];report['grafana_uid']=dashboard['uid'];report['grafana_queries']=[]
    for p in dashboard['panels']:
        for t in p.get('targets',[]):report['grafana_queries'].append({'title':p['title'],'expr':t['expr'],'series':len(query(t['expr']))})
    report['observations']={q:query(q) for q in ['count({__name__=~".+"})','100*(1-avg(rate(node_cpu_seconds_total{mode="idle"}[5m])))','100*node_memory_MemAvailable_bytes/node_memory_MemTotal_bytes','sum(zd_infra_pg_client_connections)/max(pg_settings_max_connections)','sum(alertmanager_notifications_failed_total)','sum(prometheus_notifications_errors_total)','time()-zd_infra_podman_collection_timestamp_seconds','time()-zd_infra_pg_supplement_timestamp_seconds','count(zd_infra_podman_memory_limit_bytes)','ALERTS{alertstate="firing"}']}
    logs=[]
    commands=[['podman','run','--rm','--network','none','--entrypoint','/bin/promtool','-v',str(s.OPS)+':/work:ro','-v',str(s.OPS)+':/prometheus:ro','-w','/work','docker.io/prom/prometheus:v3.15.1']]
    base=commands[0]
    for command in [base+['check','config','/work/prometheus.candidate.yml'],base+['test','rules','alerts.tests.yml','tests-original/test.yml'],[str(s.PRIVATE/'bin/amtool'),'check-config',str(s.OPS/'alertmanager.candidate.yml')]]:
        r=sp.run(command,stdout=sp.PIPE,stderr=sp.STDOUT,text=True);logs.append({'command':command,'exit_code':r.returncode,'output':r.stdout})
    report['static']=logs
    (s.ROOT/'static-verification.json').write_text(json.dumps(logs,indent=2))
    report['passed']=not report['changed_protected_files'] and not report['preexisting_container_drift'] and report['git_index_empty'] and report['legacy_infra_diff_empty'] and report['dev_rule_count']==9 and len(report['dev_targets'])==7 and all(t['health']=='up' for t in report['dev_targets']+report['candidate_targets']) and all(r['health']=='ok' for r in report['rule_health']) and all(r['exit_code']==0 for r in logs)
    report['observed_at']=time.time();(s.ROOT/'final-audit.json').write_text(json.dumps(report,ensure_ascii=False,indent=2));print(json.dumps({k:report[k] for k in ['passed','changed_protected_files','preexisting_container_drift','dev_rule_count','grafana_uid']},indent=2));assert report['passed']
if __name__=='__main__':run()
