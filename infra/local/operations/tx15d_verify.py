"""Synthetic-only alert delivery tests; never stops or modifies DEV services."""
import datetime as dt,json,time,urllib.request,urllib.parse,os,signal
import tx15d_setup as setup
R=setup.ROOT
results=[]
def get(port,path,body=None,method=None):
    req=urllib.request.Request(f'http://127.0.0.1:{port}'+path,data=None if body is None else json.dumps(body).encode(),headers={'Content-Type':'application/json'},method=method)
    with urllib.request.urlopen(req,timeout=6) as r:
        raw=r.read()
        try:return json.loads(raw)
        except ValueError:return raw.decode()
def save(): (R/'flow-verification.json').write_text(json.dumps(results,indent=2,ensure_ascii=False))
def check(name,ok,detail=None):
    results.append({'check':name,'pass':bool(ok),'time':time.time(),'detail':detail});save();print(name, bool(ok),flush=True)
    if not ok:raise AssertionError(name)
def wait(fn,seconds=55):
    end=time.monotonic()+seconds
    while time.monotonic()<end:
        try:
            value=fn()
            if value:return value
        except (OSError,ValueError):pass
        time.sleep(0.5)
    raise TimeoutError(getattr(fn,'__name__','condition'))
def control(**kwargs):return get(19391,'/control',kwargs)
def alerts(name=None):
    a=get(19095,'/api/v1/alerts')['data']['alerts']
    return [x for x in a if name is None or x['labels']['alertname']==name]
def events(name,status=None,accepted=True,since=0):
    return [e for e in get(19391,'/events') if e['received_at']>=since and e['accepted']==accepted and any(a['labels'].get('alertname')==name and (status is None or a['status']==status) for a in e['payload']['alerts'])]
def am(name):return [a for a in get(19393,'/api/v2/alerts') if a['labels']['alertname']==name]
def query(expr):return get(19095,'/api/v1/query?'+urllib.parse.urlencode({'query':expr}))['data']['result']
def signal_case(case,value):control(signals={case:value})
def cycle(case):
    start=time.time();name='Validation'+case.title();signal_case(case,1)
    wait(lambda:events(name,'firing',since=start));check(case+' firing webhook accepted',True)
    signal_case(case,0);wait(lambda:events(name,'resolved',since=start));check(case+' resolved webhook accepted',True)
def run():
    control(signals={k:0 for k in ('transition','group','duplicate','parent','child','silence','delivery')},receiver_fail=False)
    wait(lambda:len(get(19095,'/api/v1/targets')['data']['activeTargets'])==9)
    targets=wait(lambda:(t if all(x['health']=='up' for x in t) else None) if (t:=get(19095,'/api/v1/targets')['data']['activeTargets']) else None)
    (R/'targets.json').write_text(json.dumps(targets,indent=2));check('9 candidate scrape targets UP',True)
    discovery=get(19095,'/api/v1/alertmanagers');(R/'discovery.json').write_text(json.dumps(discovery,indent=2));check('Prometheus discovered Alertmanager',len(discovery['data']['activeAlertmanagers'])==1)
    check('AM healthy',get(19393,'/-/healthy').strip()=='OK');check('AM ready',get(19393,'/-/ready').strip()=='OK')
    time.sleep(3);check('normal synthetic signals no alert',not [a for a in alerts() if a['labels']['alertname'].startswith('Validation')])
    start=time.time();signal_case('transition',1)
    pending=wait(lambda:[a for a in alerts('ValidationTransition') if a['state']=='pending'],12);check('Pending observed',True,pending)
    firing=wait(lambda:[a for a in alerts('ValidationTransition') if a['state']=='firing']);check('Firing observed',True,firing)
    check('AM received transition',bool(wait(lambda:am('ValidationTransition'))))
    event=wait(lambda:events('ValidationTransition','firing',since=start));check('Webhook firing HTTP200',True,event[-1])
    signal_case('transition',0);resolved=wait(lambda:events('ValidationTransition','resolved',since=start));check('Resolved HTTP200',True,resolved[-1])
    start=time.time();signal_case('group',1)
    grouped=wait(lambda:[e for e in events('ValidationGroup','firing',since=start) if len([a for a in e['payload']['alerts'] if a['labels']['alertname']=='ValidationGroup'])==2]);check('Grouping two entities one payload',True,grouped[-1]);signal_case('group',0)
    wait(lambda:events('ValidationGroup','resolved',since=start))
    start=time.time();signal_case('duplicate',1);wait(lambda:events('ValidationDuplicate','firing',since=start))
    count=len(events('ValidationDuplicate','firing',since=start));time.sleep(10)
    check('Dedup repeated evaluations within repeat interval',len(events('ValidationDuplicate','firing',since=start))==count,{'window_seconds':10,'accepted_count':count,'repeat_interval_seconds':30})
    signal_case('duplicate',0);wait(lambda:events('ValidationDuplicate','resolved',since=start))
    start=time.time();control(signals={'parent':1,'child':1})
    inhibited=wait(lambda:[a for a in am('ValidationChild') if a['status']['inhibitedBy']]);wait(lambda:events('ValidationParent','firing',since=start))
    time.sleep(4);check('Causal synthetic inhibition',not events('ValidationChild','firing',since=start),inhibited)
    signal_case('parent',0);wait(lambda:events('ValidationChild','firing',since=start));check('Inhibition released after parent resolved',True)
    signal_case('child',0);wait(lambda:events('ValidationChild','resolved',since=start))
    now=dt.datetime.now(dt.timezone.utc)
    sil=get(19393,'/api/v2/silences',{'matchers':[{'name':'alertname','value':'ValidationSilence','isRegex':False},{'name':'environment','value':'synthetic','isRegex':False}],'startsAt':(now-dt.timedelta(seconds=2)).isoformat(),'endsAt':(now+dt.timedelta(minutes=3)).isoformat(),'createdBy':'tx15d-local','comment':'isolated synthetic validation only'})
    start=time.time();signal_case('silence',1);active=wait(lambda:[a for a in am('ValidationSilence') if sil['silenceID'] in a['status']['silencedBy']]);time.sleep(4)
    check('Silence suppresses delivery',not events('ValidationSilence','firing',since=start),active)
    get(19393,'/api/v2/silence/'+sil['silenceID'],method='DELETE');wait(lambda:events('ValidationSilence','firing',since=start));check('Silence expiry releases notification',True)
    signal_case('silence',0);wait(lambda:events('ValidationSilence','resolved',since=start))
    start=time.time();control(signals={'delivery':1},receiver_fail=True)
    failed=wait(lambda:events('ValidationDelivery','firing',accepted=False,since=start));check('Receiver 503 observed, not delivered',not events('ValidationDelivery','firing',since=start),failed[-1])
    counters=wait(lambda:[v for v in query('alertmanager_notifications_failed_total') if float(v['value'][1])>0]);check('AM failed notification counter observable',True,counters)
    check('Firing does not imply delivered',bool(alerts('ValidationDelivery')) and not events('ValidationDelivery','firing',since=start))
    control(receiver_fail=False);wait(lambda:events('ValidationDelivery','firing',since=start),90);check('Receiver recovered retry delivered',True)
    signal_case('delivery',0);wait(lambda:events('ValidationDelivery','resolved',since=start));check('Recovered alert resolved delivered',True)
    # Only the new isolated native Alertmanager process is stopped; no containers.
    pid=int((setup.PRIVATE/'alertmanager.pid').read_text());cmd=open(f'/proc/{pid}/cmdline','rb').read();assert str(setup.PRIVATE/'bin/alertmanager').encode() in cmd
    os.kill(pid,signal.SIGTERM)
    try:
        wait(lambda:[a for a in alerts('AlertmanagerDown') if a['state']=='firing'],55)
        check('AM outage visible in candidate Prometheus',True,alerts('AlertmanagerDown'))
        errors=wait(lambda:[v for v in query('prometheus_notifications_errors_total') if float(v['value'][1])>0],55);check('Prometheus to AM errors observable',True,errors)
    finally:setup.start_am()
    wait(lambda:get(19393,'/-/ready').strip()=='OK');wait(lambda:not alerts('AlertmanagerDown'),55);check('AM recovered, down alert clears',True)
    (R/'rules-runtime.json').write_text(json.dumps(get(19095,'/api/v1/rules'),indent=2))
    (R/'am-status.json').write_text(json.dumps(get(19393,'/api/v2/status'),indent=2))
    check('Synthetic-only verification completed',True)
if __name__=='__main__':
    try:run()
    except Exception as e:
        results.append({'check':'execution error','pass':False,'error':repr(e),'time':time.time()});save();raise
    finally:control(signals={k:0 for k in ('transition','group','duplicate','parent','child','silence','delivery')},receiver_fail=False)
