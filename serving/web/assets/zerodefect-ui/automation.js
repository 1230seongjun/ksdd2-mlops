// 실제 환경은 관리자 전용 Kubernetes 조회만 사용한다. 로컬 Runner는 임시 파일만 변경한다.
(() => {
  const panel = document.getElementById('panel-automation');
  const menu = document.querySelector('[data-tab="automation"]');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  const tabs = ['노드 관리', '통합 점검', '고가용성 관리', '실행 이력'];
  const steps = ['대상 확인', 'CRI-O 확인', 'kubelet 시작', 'Heartbeat 갱신', 'Ready 확인'];
  const clock = () => new Date().toLocaleTimeString('ko-KR', {hour12:false});
  const h = (tag, cls, ...children) => {
    const e = document.createElement(tag);
    e.className = cls;
    e.append(...children);
    return e;
  };
  const box = (...items) => h('div', 'card', ...items);
  const row = (k, v) => h('div', 'op-row op-item', k, h('b', '', v));
  const note = text => h('p', 'op-note', text);
  const title = text => { const n = h('h3', '', text); n.setAttribute('aria-level', '2'); return n; };
  const status = ready => h('span', 'op-pill '+(ready ? 'op-ok' : 'op-error'), ready ? '● Ready' : '● NotReady');
  let tab = 0, selected, nodes, updated, error, busy, generation = 0;
  const logs = [], checked = new Set();

  function button(label, action, primary = false) {
    const b = h('button', primary ? 'op-action' : '', label);
    b.type = 'button';
    b.disabled = !!busy;
    b.onclick = action;
    return b;
  }
  function resetDemo() {
    nodes = ['worker-04','worker-01','worker-02','worker-03','control','control-02','control-03','gpu-01'].map((name,i) => ({
      name:'zd-'+name+(i === 7 ? '' : '.novalocal'), ready:i !== 0,
      internal_ip:'192.168.0.'+[101,75,32,37,85,7,20,5][i],
      roles:i >= 4 && i <= 6 ? ['control-plane'] : [], kubelet:'v1.33.13'
    }));
    checked.clear();
    logs.length = 0;
    selected = nodes[0].name;
    updated = clock();
    tab = 0;
    render();
  }
  const control = n => n.roles.some(r => ['control-plane','master'].includes(r));
  const worker = n => !control(n) && /^zd-worker-0[1-4]\.novalocal$/.test(n.name);
  const count = list => list.filter(n => n.ready).length + ' / ' + list.length;
  function record(task, target, result, detail) {
    logs.unshift({time:clock(), task, target, result, detail});
    logs.length = Math.min(logs.length, 50);
  }
  async function runDemo(n) {
    if (!local || busy || n !== nodes[0] || n.ready || !checked.has(n.name)) return;
    if (!window.confirm('로컬 Ansible Runner로 Worker-04 복구를 시연할까요? 실제 노드는 변경되지 않습니다.')) return;
    const id = generation;
    busy = 'Ansible Runner';
    render();
    try {
      const response = await fetch('/api/automation/demo/recover', {
        method:'POST', credentials:'same-origin', headers:{'X-ZD-Demo':'worker04'}
      });
      const data = await response.json();
      if (id !== generation) return;
      if (!response.ok || data.demo !== true || data.status !== 'successful' ||
          !Array.isArray(data.tasks) || data.tasks.length !== 5) {
        throw new Error(data.detail || 'Runner 결과를 확인할 수 없습니다.');
      }
      n.ready = true;
      record('Ansible Runner', n.name, '모의 복구 성공 · '+data.seconds+'초', data.tasks.join(' → '));
    } catch (err) {
      if (id !== generation) return;
      record('Ansible Runner', n.name, '실패', err.message);
      window.alert('복구 실패 · '+err.message);
    } finally {
      if (id === generation) {
        busy = '';
        updated = clock();
        render();
      }
    }
  }
  async function simulate(n) {
    if (!local || busy || !worker(n) || !checked.has(n.name) || n.ready || n !== nodes[0]) return;
    if (!window.confirm(n.name+'의 kubelet 복구를 연습할까요? 실제 서버 변경은 없습니다.')) return;
    const id = generation;
    for (const step of steps) {
      busy = step;
      render();
      await new Promise(resolve => setTimeout(resolve, 750));
      if (generation !== id) return;
    }
    n.ready = true;
    busy = '';
    updated = clock();
    record('모의 복구', n.name, 'Ready 복귀', steps.join(' → '));
    render();
  }

  const stage = location.hostname === 'stage.zerodefect.bond';
  const endpoint = '/api/automation/worker04';
  let job, timer;
  const running = () => ['pending','running'].includes(job?.state);
  async function session(action, target) {
    const id = generation;
    clearTimeout(timer);
    const version = ++session.version;
    let opts = {cache:'no-store'};
    if (action) {
      opts = {...opts, method:'POST', headers:{'X-ZD-Session':job.session,'X-ZD-Node':target}};
      job = {target, state:'pending', message:'요청 중'};
      render();
    }
    try {
      const res = await fetch(endpoint+(action ? '/nodes/'+action : ''), opts);
      const data = await res.json();
      if (id !== generation || version !== session.version) return;
      if (!res.ok) throw new Error(data.detail || '세션 미연결');
      const finished = running() && !['pending','running'].includes(data.state);
      job = data;
      if (finished) poll.refresh();
    } catch (e) {
      if (id !== generation || version !== session.version) return;
      job = {state:'offline', message:action ? '요청 결과 확인 필요 · '+e.message : '실행기 미연결 · 조회 전용'};
    }
    render();
    timer = setTimeout(()=>session(), running()?2000:10000);
  }
  session.version = 0;
  function jobInfo(j = job || {}) {
    const card = h('section','op-note');
    const healthy = j.state === 'inspected' && j.message?.endsWith('kubelet active');
    const [label, tone] = ({
      armed:['실행 준비 완료','op-ok'], pending:['요청 접수',''],
      running:['실행 중',''], done:['복구 성공','op-ok'],
      inspected:healthy ? ['점검 완료','op-ok'] : ['점검 결과 확인','op-error'],
      failed:['실행 실패','op-error'], expired:['세션 만료','op-error'],
      offline:['연결 확인 필요','op-error']
    })[j.state] || ['조회 중',''];
    card.append(h('div','op-row',h('b','',j.action==='recover'?'kubelet 복구':j.action==='inspect'?'상태 점검':'Ansible Runner'),h('span','op-pill '+tone,label)));
    if (j.state === 'armed') {
      card.append(h('p','',j.mode==='service'?'관리자 요청 대기 중 · 한 번에 한 건씩 실행합니다.':'이번 세션은 관리자 전체가 한 번만 사용할 수 있습니다.'));
      return card;
    }
    if (j.target || j.at) card.append(row('대상 노드',j.target || 'zd-worker-04.novalocal'));
    if (healthy || j.state === 'done') {
      card.append(row('kubelet 상태','정상 작동 중'));
      if (healthy) card.append(row('서비스 변경','없음'));
      else card.append(row('Heartbeat','갱신 확인'),row('복구 시점 노드 상태','Ready'));
    } else if (j.message) card.append(h('p','',j.message));
    if (j.seconds) card.append(row('소요 시간',j.seconds+'초'));
    if (j.actor) card.append(row('요청자','관리자 ID '+j.actor));
    if (j.at) card.append(row('요청 시각 (KST)',new Date(Number(j.at)*1000).toLocaleString('ko-KR',
      {timeZone:'Asia/Seoul',hour12:false})));
    return card;
  }
  function nodeView() {
    if (!nodes.length) return box('조회된 노드가 없습니다.');
    const pick = nodes.find(n => n.name === selected) || (stage && nodes.find(n=>n.name==='zd-worker-04.novalocal')) || nodes.find(n => !n.ready) || nodes[0];
    const table = h('table','', h('thead','',h('tr','',...['노드','내부 IP','상태','역할'].map(t => h('th','',t)))));
    const body = h('tbody','');
    for (const n of nodes) {
      const select = button(n.name.replace(/\.novalocal$/, ''), () => { selected = n.name; render(); });
      body.append(h('tr', n === pick ? 'op-selected' : '', h('td','',select), h('td','',n.internal_ip || '—'),
        h('td','',status(n.ready)), h('td','',control(n) ? 'Control Plane' : n.name === 'zd-gpu-01' ? 'GPU' : 'Worker')));
    }
    table.append(body);
    const detail = box(title(pick.name), status(pick.ready), row('kubelet 버전', pick.kubelet || '미수집'));
    if (stage && (worker(pick) || ['zd-control.novalocal','zd-control-02.novalocal','zd-control-03.novalocal','zd-gpu-01'].includes(pick.name))) {
      const recent = job?.history?.find(e=>(e.target || 'zd-worker-04.novalocal')===pick.name);
      if (!worker(pick)) detail.append(note('점검 전용 · 이 노드는 웹 복구 대상에서 제외됩니다.'));
      if (job?.target && job.target!==pick.name)
        detail.append(note(job.target+' 작업 처리 후 다음 요청을 받습니다.'));
      else detail.append(jobInfo());
      if (job?.state === 'armed') {
        if (job.protocol!=='nodes-v1') detail.append(note('실행기 연결 대기 · 조회 전용'));
        else if (pick.ready || !worker(pick)) detail.append(button('kubelet 상태 점검',()=>session('inspect',pick.name),true));
        else detail.append(button('kubelet 복구 실행',()=>{
          if (window.confirm('Stage와 Prod 공유 클러스터의 '+pick.name+'에서 중지된 kubelet을 시작합니다. 실행할까요?')) session('recover',pick.name);
        },true));
        if (recent) detail.append(title('최근 실행'),jobInfo(recent),button('전체 이력 보기',()=>{tab=3;render();}));
      }
    } else if (!local) detail.append(note('조회 전용 · 실제 서비스 점검 및 복구는 비활성화되어 있습니다.'));
    else if (!worker(pick)) detail.append(note('조회 전용 노드입니다.'));
    else if (!checked.has(pick.name)) detail.append(note('서비스 상태를 먼저 확인하세요.'), button('모의 사전 점검', () => {
      checked.add(pick.name);
      updated = clock();
      record('모의 사전 점검', pick.name, pick.ready ? '정상' : 'kubelet 중지', 'SSH 연결 · CRI-O active');
      render();
    }, true));
    else {
      detail.append(row('SSH','연결됨'),row('CRI-O','active'),row('kubelet',pick.ready ? 'active' : 'inactive'));
      if (busy) {
        const bar = h('progress','');
        bar.max = steps.length;
        if (steps.includes(busy)) bar.value = steps.indexOf(busy)+1;
        detail.append(note(busy+' 진행 중'),bar);
      } else if (!pick.ready) detail.append(note('Runner는 로컬 임시 파일로 복구를 검증합니다. 실제 노드는 변경되지 않습니다.'),
        button('Ansible Runner 시연',()=>runDemo(pick),true),
        button('모의 복구 실행',()=>simulate(pick)));
      else detail.append(note('정상 · 복구가 필요하지 않습니다.'),button('실행 이력 보기',()=>{tab=3;render();}));
    }
    return h('div','op-grid',box(title('클러스터 노드'),table),detail);
  }

  function checks(ha) {
    const cp = nodes.filter(control);
    if (stage) {
      const a=job?.audit;
      const view=box(title(tabs[tab]),row(ha?'현재 Control Plane Ready':'현재 전체 Ready',count(ha?cp:nodes)));
      if (ha) for (const n of cp) view.append(row(n.name,status(n.ready)));
      if (!a?.at) {view.append(note('저장된 Ansible 점검 결과가 없습니다.'));return view;}
      view.append(note('마지막 성공 기록 · '+new Date(Number(a.at)*1000).toLocaleString('ko-KR',{timeZone:'Asia/Seoul'})+' KST · 실시간 상태와 다를 수 있습니다.'));
      const names={'HAProxy':'HAProxy 백엔드','LB API readyz':'API 준비 상태','Control Plane':'제어 노드','Worker':'워커 노드','GPU':'GPU 노드','Inventory matches cluster':'인벤토리 일치','cilium':'Cilium','cilium-envoy':'Cilium Envoy','etcd voters':'etcd 투표 멤버','etcd endpoints':'etcd 엔드포인트','etcd alarms clear':'etcd 경보 없음'};
      for (const k of a.checks) if (Object.hasOwn(names,k) && (!ha || /^(HAProxy|LB |etcd |Control Plane)/.test(k)))
        view.append(row(names[k],h('span','op-pill op-ok','통과')));
      return view;
    }
    const items = ha ? [['Control Plane Ready',cp.length ? count(cp) : '미확인'],
      ['HAProxy 백엔드','3/3 UP'],['etcd 정상 멤버','3/3'],['etcd 과반수','2대'],['etcd 경보','없음']]
      : [['전체 Ready',count(nodes)],['Cilium','8/8 실행 중'],['최대 디스크 사용률','53%'],['API 인증서 잔여 기간','312일']];
    const view = box(title(tabs[tab]),...items.map(([k,v],i)=>row(k,!local && i ? '미연동' : v)));
    if (ha) for (const n of cp) view.append(row(n.name,status(n.ready)));
    if (local) view.append(note('모의 점검 · 실제 인프라에 접속하지 않습니다.'),button('모의 점검 실행',()=>{
      updated = clock();
      record(tabs[tab],ha?'Control Plane':'전체 노드',items[0].join(' '),items.map(a=>a.join(' ')).join(' · '));
      tab=3;
      render();
    },true));
    else view.append(note('Kubernetes Ready 상태만 조회합니다. HAProxy와 etcd 상태는 별도 점검이 필요합니다.'));
    return view;
  }

  let archive;
  function logTable() {
    if (!Array.isArray(job?.history)) return box(title('실행 이력'), jobInfo());
    const key = JSON.stringify([job.before, job.history[0], job.state, job.target]);
    if (archive?.key === key) return archive.view;
    if (archive && archive.area.scrollTop > 0) {
      archive.alert.hidden = false;
      return archive.view;
    }
    const count = h('span','op-count');
    const alert = button('최신 기록 다시 보기',()=>{archive=null;render();});
    alert.hidden = true;
    const body = h('tbody','');
    const table = h('table','op-log',h('thead','',h('tr','',
      ...['요청 시각 (KST)','대상 노드','작업','결과','상세 내용','소요 시간','요청자'].map(s=>h('th','',s)))),body);
    const area = h('div','op-scroll',table);
    area.tabIndex=0;
    const foot = h('div','op-foot');
    const view = box(h('div','op-row',title('실행 이력'),alert,count),area,foot);
    if (running()) view.append(note((job.target || '')+' 작업 진행 중'));
    const current = archive = {view,area,alert,key};
    let cursor=job.before, total=0, loading=false;
    const time = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Seoul',dateStyle:'short',timeStyle:'medium'});
    function append(rows) {
      for (const e of rows) {
        const name=e.target || 'zd-worker-04.novalocal';
        const role=name.includes('worker')?'Worker':name.includes('gpu')?'GPU':'Control Plane';
        const done=e.state==='done', ok=e.state==='inspected' && e.message?.endsWith('kubelet active');
        const label=done?'복구 성공':ok?(e.action==='recover'?'변경 없음':'점검 완료'):e.state==='failed'?'실행 실패':'확인 필요';
        const date=new Date(Number(e.at)*1000);
        const [day,clock]=isNaN(date)?['—','']:time.format(date).split(' ');
        const td=(...v)=>h('td','',...v);
        body.append(h('tr','',td(h('b','',clock),h('small','',day)),
          td(h('b','',name.replace(/\.novalocal$/,'')),h('small','',role)),
          td(e.action==='recover'?'kubelet 복구':'상태 점검'),
          td(h('span','op-pill '+(done?'op-restored':ok?'op-ok':'op-error'),'● '+label)),
          h('td','op-desc',done?'kubelet 정상 · Heartbeat 갱신 · Ready':ok?'kubelet 정상 · 서비스 변경 없음':e.message || '—'),
          td(e.seconds?e.seconds+'초':'—'),td('관리자 ID '+(e.actor || '—'))));
      }
      total+=rows.length;
      const more=Number(cursor)>0;
      count.textContent='최신순  ·  '+total+'건'+(more?' 표시 중':'');
      foot.replaceChildren(more?button('이전 기록 더 보기',load):!cursor?'이전 기록 조회를 위해 Runner 업데이트가 필요합니다.':total?'모든 기록을 불러왔습니다.':'아직 실행 기록이 없습니다.');
    }
    async function load() {
      if(loading || !(Number(cursor)>0) || archive!==current) return;
      loading=true;
      foot.textContent='이전 기록 불러오는 중…';
      try {
        for(let i=0;i<24;i++){
          if(current!==archive) return;
          const res=await fetch(endpoint+'/history/page?before='+encodeURIComponent(cursor),
            {method:'POST',cache:'no-store',credentials:'same-origin'});
          const data=await res.json();
          if(!res.ok) throw Error();
          if(data.waiting){await new Promise(resolve=>setTimeout(resolve,900));continue;}
          if(!Array.isArray(data.rows) || !(Number(data.before)<Number(cursor))) throw Error();
          cursor=data.before;
          append(data.rows);
          loading=false;
          return;
        }
        throw Error();
      } catch {
        foot.replaceChildren('이전 기록을 불러오지 못했습니다. ',button('다시 시도',()=>{loading=false;load();}));
      }
    }
    area.onscroll=()=>{if(area.scrollHeight-area.scrollTop-area.clientHeight<250) load();};
    append(job.history);
    return view;
  }
  function historyView() {
    const view = box(title('실행 이력'),note(local ? '이번 화면의 모의 기록입니다. 화면을 떠나면 초기화됩니다.' : '실제 실행 이력 저장소는 아직 연결되지 않았습니다.'));
    if (stage) return logTable();
    for (const l of logs) view.append(h('details','op-item',h('summary','',[l.time,l.task,l.target,l.result].join('　')),h('p','',l.detail)));
    if (local && !logs.length) view.append('아직 실행한 작업이 없습니다.');
    return view;
  }

  function render() {
    const head = h('div','op-row',h('b','',local ? 'DEV · 모의 데이터 전용' : stage ? 'STAGE · 노드 운영 관리' : 'Kubernetes · 조회 전용'),
      button(local?'시나리오 초기화':'새로고침',()=>local ? resetDemo() : poll.refresh()));
    if (!nodes) return panel.replaceChildren(head, note(error || '노드 상태를 조회하고 있습니다.'));
    const bad = nodes.filter(n=>!n.ready).length;
    const stats = [['전체 노드',nodes.length],['Ready',nodes.length-bad],['NotReady',bad],
      ['HA 최근 점검',local?'정상 (모의)':stage&&job?.audit?.at?'기록 있음':'미연동'],['실행 중',busy||running()?1:0],[local?'최근 확인':'최근 조회',updated]];
    const summary = h('div','card op-summary',...stats.map(([k,v])=>h('div','',k,h('strong','',String(v)))));
    const nav = h('div','op-tabs',...tabs.map((label,i)=>{
      const b = button(label,()=>{tab=i;render();});
      b.setAttribute('aria-pressed',String(i===tab));
      return b;
    }));
    if (tab!==3) archive=null;
    const old=archive?.area, y=old?.scrollTop, x=old?.scrollLeft;
    panel.replaceChildren(head,summary,nav,tab===0 ? nodeView() : tab===3 ? historyView() : checks(tab===2));
    if(old && old===archive?.area){old.scrollTop=y;old.scrollLeft=x;}
  }
  function unavailable() {
    nodes = null;
    error = 'Kubernetes 조회 불가 · 연결 상태와 관리자 권한을 확인하세요.';
    render();
  }
  const poll = ZeroDefectQuery.poll({
    interval:()=>15000,
    read:signal=>ZeroDefectQuery.json('/api/monitoring/kubernetes',{signal}),
    success(data) {
      if (data?.status !== 'ok' || !Array.isArray(data.nodes) ||
          !data.nodes.every(n=>typeof n?.name==='string' && typeof n.ready==='boolean' && Array.isArray(n.roles))) return unavailable();
      nodes = data.nodes;
      updated = clock();
      render();
    },
    failure:unavailable
  });
  function sync() {
    archive=null;
    generation++;
    clearTimeout(timer);
    job = null;
    poll.reset();
    selected = nodes = error = busy = null;
    tab = 0;
    panel.replaceChildren();
    if (panel.closest('[hidden]') || menu.hidden) return;
    if (local) resetDemo();
    else { render(); poll.start(); if (stage) session(); }
  }
  const observer = new MutationObserver(sync);
  for (let e=panel;e;e=e.parentElement) observer.observe(e,{attributes:true,attributeFilter:['hidden']});
  observer.observe(menu,{attributes:true,attributeFilter:['hidden']});
  sync();
})();
