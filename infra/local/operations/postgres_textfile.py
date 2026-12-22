"""Engine-only supplements not exposed as waiting-lock gauges by stock exporter.
Read-only system-catalog SQL using only the isolated pg_monitor account.
"""
import os,subprocess as sp,sys,time
from pathlib import Path
OUT=Path(sys.argv[1])/'postgres-supplement.prom'
SQL="SELECT (SELECT count(*) FROM pg_locks WHERE NOT granted), count(*) FILTER (WHERE backend_type='client backend'), count(*) FILTER (WHERE state='active' AND wait_event_type IS NOT NULL), COALESCE(max(EXTRACT(epoch FROM now()-xact_start)) FILTER (WHERE pid<>pg_backend_pid()),0) FROM pg_stat_activity"
while True:
    lines=[]
    try:
        raw=sp.check_output(['podman','exec','tx15iso-db','psql','-U','zd_infra_monitor','-d','inference','-Atc',SQL],timeout=10)
        for name,val in zip(('waiting_locks','client_connections','active_waiting_sessions','oldest_transaction_seconds'),raw.decode().strip().split('|')):
            lines.append(f'zd_infra_pg_{name}{{database_instance="tx15iso",environment="isolated"}} {float(val)}')
        success=1
    except Exception:success=0
    lines += [f'zd_infra_pg_supplement_success {success}',f'zd_infra_pg_supplement_timestamp_seconds {time.time()}']
    typed=[]
    for line in lines:
        name=line.split('{',1)[0].split()[0]
        typed += [f'# HELP {name} Isolated PostgreSQL engine system-catalog measurement.',f'# TYPE {name} gauge',line]
    temp=OUT.with_suffix('.tmp');temp.write_text('\n'.join(typed)+'\n');os.replace(temp,OUT)
    time.sleep(15)
