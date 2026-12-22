"""Explicit candidate-only rollback. Keeps evidence, dashboard files and AM state."""
import argparse,os,signal
import tx15d_setup as s
def rollback():
    backup=s.PRIVATE/'prometheus.before.yml'
    assert backup.is_file()
    # In-place write preserves the existing bind mount inode.
    (s.OPS/'prometheus.candidate.yml').write_bytes(backup.read_bytes())
    s.pod('kill','--signal','HUP','zd-infra-prometheus')
    for name,marker in [('alertmanager',str(s.PRIVATE/'bin/alertmanager')),('receiver',str(s.OPS/'tx15d_receiver.py'))]:
        pid=int((s.PRIVATE/(name+'.pid')).read_text())
        try:cmd=open(f'/proc/{pid}/cmdline','rb').read()
        except FileNotFoundError:continue
        assert marker.encode() in cmd, 'PID identity mismatch: refusing to stop'
        os.kill(pid,signal.SIGTERM)
if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--apply',action='store_true');a=p.parse_args()
    if a.apply:rollback()
    else:print('Dry run: restore candidate Prometheus pre-TX15d configuration, HUP candidate, stop only new AM/receiver. Add --apply to execute. No files/volumes/images removed.')
