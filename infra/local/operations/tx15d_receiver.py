"""Loopback-only infra test receiver/metric fixture. NOT a product API.
Webhook attempts and successful deliveries are recorded separately.
Only fixed, read-only isolated metrics endpoints may be proxied.
"""
import json,os,subprocess as sp,threading,time
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from pathlib import Path

ROOT=Path(__file__).resolve().parents[3].parent/'ZeroDefect_Infra_20261222/tx15d'
ROOT.mkdir(exist_ok=True)
LOCK=threading.Lock()
CASES=('transition','group','duplicate','parent','child','silence','delivery')
signals={k:0 for k in CASES};fail=False
attempts={};accepted={}
PORTS={'api':8000,'model':8001,'consumer':9101,'publisher':9102}
class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):pass
    def reply(self,code,body,ctype='application/json'):
        data=body.encode() if isinstance(body,str) else json.dumps(body).encode()
        self.send_response(code);self.send_header('Content-Type',ctype);self.send_header('Content-Length',str(len(data)));self.end_headers();self.wfile.write(data)
    def do_GET(self):
        if self.path=='/health':return self.reply(200,{'status':'ready'})
        if self.path=='/events':
            with LOCK:
                p=ROOT/'webhook-attempts.jsonl';rows=[json.loads(s) for s in p.read_text().splitlines()] if p.exists() else []
            return self.reply(200,rows)
        if self.path=='/metrics':
            lines=[]
            with LOCK:
                for case,value in signals.items():
                    for entity in (('a','b') if case=='group' else ('one',)):
                        lines.append(f'tx15d_test_signal{{case="{case}",entity="{entity}"}} {value}')
                for route in ('default','critical','warning','info'):
                    for name,values in [('attempts',attempts),('accepted',accepted)]:
                        lines.append(f'tx15d_webhook_{name}_total{{receiver="{route}"}} {values.get(route,0)}')
            return self.reply(200,'\n'.join(lines)+'\n','text/plain; version=0.0.4')
        if self.path.startswith('/proxy/'):
            component=self.path.removeprefix('/proxy/')
            if component not in PORTS:return self.reply(404,{})
            code=f'import urllib.request,sys;sys.stdout.buffer.write(urllib.request.urlopen("http://127.0.0.1:{PORTS[component]}/metrics",timeout=3).read())'
            try:
                data=sp.check_output(['podman','exec','tx15iso-mlflow','python','-c',code],timeout=5)
                return self.reply(200,data.decode(),'text/plain; version=0.0.4')
            except Exception:return self.reply(503,{'status':'isolated metrics unavailable'})
        self.reply(404,{})
    def do_POST(self):
        global fail
        size=int(self.headers.get('Content-Length',0))
        if size>1048576:return self.reply(413,{})
        try:body=json.loads(self.rfile.read(size) or '{}')
        except ValueError:return self.reply(400,{})
        if self.path=='/control':
            with LOCK:
                for case,value in body.get('signals',{}).items():
                    if case not in signals:return self.reply(400,{})
                    signals[case]=int(bool(value))
                if 'receiver_fail' in body:fail=bool(body['receiver_fail'])
            return self.reply(200,{'ok':True})
        if self.path.startswith('/webhook/'):
            receiver=self.path.rsplit('/',1)[-1]
            if receiver not in ('default','critical','warning','info'):return self.reply(404,{})
            with LOCK:
                status=503 if fail else 200
                attempts[receiver]=attempts.get(receiver,0)+1
                if status==200:accepted[receiver]=accepted.get(receiver,0)+1
                event={'received_at':time.time(),'receiver':receiver,'http_status':status,'accepted':status==200,'payload':body}
                with (ROOT/'webhook-attempts.jsonl').open('a') as f:f.write(json.dumps(event)+'\n')
            return self.reply(status,{'accepted':status==200})
        self.reply(404,{})
if __name__=='__main__':ThreadingHTTPServer(('127.0.0.1',19391),Handler).serve_forever()
