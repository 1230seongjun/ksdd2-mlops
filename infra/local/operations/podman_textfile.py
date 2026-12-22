"""Read-only rootless Podman CLI -> node_exporter textfile collector.
Never reads ENV/mount secrets or exposes a Podman socket. No unsupported I/O zeros.
"""
import json,os,subprocess as sp,sys,time
from pathlib import Path
OUT=Path(sys.argv[1])/'podman.prom'
def command(*args):return sp.check_output(['podman',*args],timeout=20)
while True:
    lines=[]
    try:
        containers=json.loads(command('ps','-a','--format','json'))
        names=[c['Names'][0] if isinstance(c['Names'],list) else c['Names'] for c in containers]
        names=[n for n in names if n.startswith(('ksdd2-','tx03-','tx15iso-','zd-infra-','tx15c-'))]
        infos=json.loads(command('inspect',*names)) if names else []
        for i in infos:
            labels='name='+json.dumps(i['Name'])+',id='+json.dumps(i['Id'][:12])
            values={'running':int(i['State']['Running']),'restart_count':i['RestartCount']}
            if 'OOMKilled' in i['State']:values['last_termination_oom']=int(i['State']['OOMKilled'])
            # zero CPU quota / memory limit means unlimited: omit utilization denominator.
            limit=i.get('HostConfig',{}).get('Memory',0)
            if limit>0:values['memory_limit_bytes']=limit
            quota=i.get('HostConfig',{}).get('CpuQuota',0);period=i.get('HostConfig',{}).get('CpuPeriod',0)
            if quota>0 and period>0:values['cpu_limit_cores']=quota/period
            for k,v in values.items():lines.append(f'zd_infra_podman_{k}{{{labels}}} {v}')
        raw=command('stats','--no-stream','--format','{{json .}}',*[i['Name'] for i in infos if i['State']['Running']])
        stats=[json.loads(line) for line in raw.decode().splitlines() if line.strip()]
        byname={i['Name']:i for i in infos}
        for s in stats:
            i=byname.get(s['Name'])
            if not i:continue
            labels='name='+json.dumps(i['Name'])+',id='+json.dumps(i['Id'][:12])
            lines += [f'zd_infra_podman_cpu_seconds_total{{{labels}}} {s["CPUNano"]/1e9}',f'zd_infra_podman_memory_usage_bytes{{{labels}}} {s["MemUsage"]}']
        success=1
    except Exception:
        lines=[];success=0
    lines += [f'zd_infra_podman_collection_success {success}',f'zd_infra_podman_collection_timestamp_seconds {time.time()}']
    typed=[];seen=set()
    for line in lines:
        name=line.split('{',1)[0].split()[0]
        if name not in seen:
            kind='counter' if name.endswith('cpu_seconds_total') else 'gauge'
            typed += [f'# HELP {name} Read-only Podman measurement; name and unit define scope.',f'# TYPE {name} {kind}'];seen.add(name)
        typed.append(line)
    temp=OUT.with_suffix('.tmp');temp.write_text('\n'.join(typed)+'\n');os.replace(temp,OUT)
    time.sleep(15)
