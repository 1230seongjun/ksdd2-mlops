"""Read-only audit of actual sources, candidate queries and unchanged baseline."""
import hashlib,json,time,urllib.parse,urllib.request
from pathlib import Path
from lab import STATE,REPO,pod
def get(url):
    with urllib.request.urlopen(url,timeout=10) as r:return json.load(r)
def main():
    checks=[]
    def check(n,c,detail=None):checks.append({'name':n,'result':'PASS' if c else 'FAIL','detail':detail})
    before=json.loads((STATE/'baseline.json').read_text())
    changed=[p for p,h in before['files'].items() if not (REPO/p).exists() or hashlib.sha256((REPO/p).read_bytes()).hexdigest()!=h]
    check('all application, runtime scripts and TX15 repro bytes unchanged',not changed,changed)
    current={i['Name']:i for i in json.loads(pod('inspect',*[i['name'] for i in before['containers']]))}
    drift=[i['name'] for i in before['containers'] if any([current[i['name']]['Id']!=i['id'],current[i['name']]['Image']!=i['image'],current[i['name']]['State']['StartedAt']!=i['started'],current[i['name']]['RestartCount']!=i['restart']])]
    check('all preexisting running containers unchanged; no restart',not drift,drift)
    target=get('http://127.0.0.1:19095/api/v1/targets')['data']['activeTargets']
    check('all candidate targets UP',len(target)==3 and all(t['health']=='up' for t in target),[{k:t.get(k) for k in ('health','lastScrape','scrapeInterval','lastError')} for t in target])
    queries=json.loads((REPO/'infra/local/operations/dashboards/infrastructure-candidate.json').read_text())
    results=[]
    for panel in queries['panels']:
        for q in panel.get('targets',[]):
            result=get('http://127.0.0.1:19095/api/v1/query?'+urllib.parse.urlencode({'query':q['expr']}))
            vals=result.get('data',{}).get('result',[])
            results.append({'title':panel['title'],'promql':q['expr'],'status':result['status'],'series':len(vals),'sample':vals[:2]})
            check('PromQL parses: '+panel['title'],result['status']=='success')
            # Unlimited limits and zero-activity cache ratio must remain No data/NaN.
            if 'limited only' not in panel['title'] and 'activity only' not in panel['title']:
                check('collected series: '+panel['title'],bool(vals),len(vals))
    def scalar(q):
        a=get('http://127.0.0.1:19095/api/v1/query?'+urllib.parse.urlencode({'query':q}))['data']['result']
        return float(a[0]['value'][1]) if a else None
    check('isolated PostgreSQL exporter pg_up=1',scalar('pg_up')==1)
    check('rootless Podman adapter successful',scalar('zd_infra_podman_collection_success')==1)
    age=scalar('time()-zd_infra_podman_collection_timestamp_seconds')
    check('podman measurement age below 60s',age is not None and age<60,age)
    check('PG monitoring supplemental SQL successful',scalar('zd_infra_pg_supplement_success')==1)
    mem=next(int(l.split()[1])*1024 for l in Path('/proc/meminfo').read_text().splitlines() if l.startswith('MemTotal:'))
    check('node MemTotal equals Linux /proc/meminfo',scalar('node_memory_MemTotal_bytes')==mem,mem)
    gf=get('http://127.0.0.1:13095/api/dashboards/uid/zd-infra-candidate')
    check('candidate dashboard provisioned',gf['dashboard']['uid']=='zd-infra-candidate',len(gf['dashboard']['panels']))
    dev=json.loads((STATE/'dev-prometheus-readonly.json').read_text())
    check('existing DEV scrape targets healthy',all(t['health']=='up' for t in dev['targets']['data']['activeTargets']),[{ 'job':t['labels']['job'],'health':t['health']} for t in dev['targets']['data']['activeTargets']])
    check('index unchanged and empty',__import__('subprocess').run(['git','diff','--cached','--quiet'],cwd=REPO).returncode==0)
    cardinality=scalar('count({__name__=~".+"})')
    report={'tests':checks,'pass':sum(t['result']=='PASS' for t in checks),'fail':sum(t['result']=='FAIL' for t in checks),'queries':results,'candidate_cardinality':cardinality,'observed_at':time.time()}
    (STATE/'verification.json').write_text(json.dumps(report,ensure_ascii=False,indent=2))
    print(json.dumps({'pass':report['pass'],'fail':report['fail'],'failed':[t for t in checks if t['result']=='FAIL'],'cardinality':cardinality},ensure_ascii=False,indent=2))
    raise SystemExit(bool(report['fail']))
if __name__=='__main__':main()
