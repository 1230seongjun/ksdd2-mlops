// 인프라 모니터링 메인: 왼쪽 우선 확인할 문제 · 실행 환경, 오른쪽 관측 카드 5개 + 상세 팝업. 카드는 공통 패널(monitor-panels.js)의 조회를 나눠 쓰고 새 조회 주소를 만들지 않는다.
// 팝업 내용은 noc.js 가 넘긴 기존 구역 패널 그대로다. 닫혀 있으면 크기가 0 이라 그 패널의 조회도 멈춘다.
// 값 규칙은 infra-view.js 와 같다: 못 읽은 값은 '미수집' · '조회 실패'이고 0 이 아니다. 이력이 없으면 추세를 그리지 않는다.
(() => {
  const P = window.ZeroDefectMonitorPanels, V = window.ZeroDefectInfraView;
  if (!P?.register || !V) return;
  const {h, svgEl: svg, k8sOn, bytes, bps, fmtTime, STAGE_ST} = P.kit, {num, secs, pct, glyph, NA} = V;
  const AREAS = [['node', '노드', ['k8s', 'overview']], ['svc', '서비스 · 파드', ['k8s', 'overview']],
    ['pipe', '검사 파이프라인', ['overview']], ['store', '저장소 · 네트워크', ['resources', 'k8s', 'overview']], ['incident', '장애 · 이벤트', ['incidents', 'recent', 'overview', 'k8s']]];
  // 서버 observability.py 의 WAIT_LIMIT (alert-rules.yml PipelineWaitTooLong) 와 같은 값. 바꿀 때 함께 바꾼다
  const WAIT_LIMIT = 60;
  const DEV = d => d.overview?.environment === 'dev-podman';
  const lead = (value, sub, tone, of) => h('div', {className: 'hub-lead', 'data-state': tone || null}, h('strong', {}, value, of ? h('small', {textContent: ` / ${of}`}) : ''), h('span', {textContent: sub}));
  const metric = (label, value, sub, tone) => h('div', {'data-state': tone || null}, h('dt', {textContent: label}), h('dd', {className: value === NA || value === '조회 실패' ? 'na' : '', textContent: value}), sub ? h('small', {textContent: sub}) : '');
  const viz = (...xs) => h('div', {className: 'hub-viz'}, ...xs);
  const pair = (a, b) => h('p', {className: 'hub-pair'}, h('span', {textContent: a}), h('span', {textContent: b}));
  const small = text => h('p', {className: 'hub-note', textContent: text});
  const bad = (o, k) => o._states?.[k] === 'failed';
  // 아직 값이 없을 때: 첫 조회 중과 실패를 구분한다
  const none = (o, k, sub) => bad(o, k) ? lead('조회 실패', sub, 'neutral') : lead('확인 중', sub, 'neutral');
  const bar = (parts, label) => h('div', {className: 'hub-bar', role: 'img', 'aria-label': label}, parts.filter(([, r]) => r > 0).map(([tone, r]) => { const i = h('i', {'data-state': tone}); i.style.width = `${Math.min(100, r * 100)}%`; return i; }));

  const CARD = {
    node(d, o) {
      if (DEV(d)) { const v = d.overview.prometheus?.values || {};
        return h('div', {}, lead('해당 없음', 'DEV · Podman 환경, Kubernetes 노드 없음', 'neutral'), viz(h('dl', {className: 'hub-metrics'}, metric('호스트 메모리', v.node_memory_percent == null ? NA : `${num(v.node_memory_percent, 0)}%`), metric('호스트 디스크', v.node_disk_percent == null ? NA : `${num(v.node_disk_percent, 0)}%`)))); }
      if (!d.k8s) return h('div', {}, none(o, 'k8s', '응답 노드 · Kubernetes'));
      if (!k8sOn(d.k8s)) return h('div', {}, lead('조회 실패', `Kubernetes${d.k8s.reason ? ` · ${d.k8s.reason}` : ''}`, 'neutral'));
      const xs = d.k8s.nodes || [], role = n => (n.roles || []).includes('control-plane') ? 'Control' : /gpu/i.test([n.name, ...(n.roles || [])].join(' ')) ? 'GPU' : 'Worker', seen = {}, up = xs.filter(n => n.ready).length;
      const tiles = xs.map(n => { const r = role(n), i = seen[r] = (seen[r] || 0) + 1, st = !n.ready ? 'fault' : n.pressure?.length || n.unschedulable ? 'warn' : null;
        return h('li', {'data-state': st, title: `${n.name} · ${!n.ready ? '응답 없음' : n.pressure?.length ? n.pressure.join(', ') : n.unschedulable ? '배치 중지' : 'Ready'}`}, `${r[0]}${i}`); });
      return h('div', {}, lead(String(up), '응답 노드 · Kubernetes', up < xs.length ? 'fault' : '', String(xs.length)),
        viz(h('ul', {className: 'hub-nodes', 'aria-label': `노드 ${xs.length}대 중 ${up}대 응답`}, tiles)));
    },
    svc(d, o) {
      if (DEV(d) || d.overview && !d.k8s && !bad(o, 'k8s')) {
        const ts = d.overview.prometheus?.targets || [], up = ts.filter(t => t.health === 'up').length, down = ts.filter(t => t.health === 'down');
        if (!ts.length) return h('div', {}, lead('미수집', '수집 대상 응답 · Prometheus', 'neutral'));
        return h('div', {}, lead(String(up), '응답 대상 · Prometheus 수집 기준', down.length ? 'fault' : '', String(ts.length)),
          viz(bar([['ok', up / ts.length], ['fault', down.length / ts.length]], `수집 대상 ${ts.length}개 중 ${up}개 응답`), small(down.length ? `응답 없음: ${down.map(t => t.job).join(', ')}` : DEV(d) ? 'Podman 환경이라 파드 목록은 없음' : '파드 목록 확인 중')));
      }
      if (!k8sOn(d.k8s)) return h('div', {}, bad(o, 'k8s') || d.k8s ? lead('조회 실패', 'Ready 파드 · Kubernetes', 'neutral') : none(o, 'overview', 'Ready 파드'));
      const ws = (d.k8s.workloads || []).filter(w => w.desired), want = ws.reduce((n, w) => n + w.desired, 0), ready = ws.reduce((n, w) => n + Math.min(w.ready ?? 0, w.desired), 0), dead = ws.filter(w => !w.ready), part = ws.filter(w => w.ready && w.ready < w.desired);
      return h('div', {}, lead(String(ready), `Ready 파드 · ${d.k8s.namespace || '조회 범위'}`, dead.length ? 'fault' : part.length ? 'warn' : '', String(want)),
        viz(want ? bar([['ok', ready / want], [dead.length ? 'fault' : 'warn', (want - ready) / want]], `파드 ${want}개 중 ${ready}개 Ready`) : '', dead.length || part.length ? small(`미준비: ${[...dead, ...part].map(w => w.name).join(', ')}`) : ''));
    },
    pipe(d, o) {
      const p = d.overview?.pipeline, k = p?.kpis;
      if (!d.overview) return h('div', {}, none(o, 'overview', '큐 대기 · RabbitMQ'));
      if (p?.status !== 'ok') return h('div', {}, lead('미수집', `파이프라인 지표${p?.reason ? ` · ${p.reason}` : ''}`, 'neutral'));
      const st = id => STAGE_ST[p.stages.find(s => s.id === id)?.status] || 'neutral', tone = {warn: 'warn', fault: 'fault'}[st('queue')] || (k.oldest_wait_seconds > WAIT_LIMIT ? 'warn' : ''), SAY = {ok: '정상', warn: '지연', fault: '장애', neutral: NA, off: NA};
      const steps = [['intake', 'API'], ['outbox', 'DB'], ['publisher', '발행'], ['queue', '큐'], ['consumer', '처리'], ['result', '저장']], pairSt = ['consumer', 'model'].map(st), off = pairSt.find(s => s === 'fault') || pairSt.find(s => s === 'warn');
      return h('div', {}, lead(k.queue_ready == null ? NA : `${num(k.queue_ready, 0)}건`, `큐 대기 · 처리 중 ${num(k.queue_unacked, 0)} · 최장 ${k.oldest_wait_seconds === 0 ? '없음' : secs(k.oldest_wait_seconds)}${k.oldest_wait_seconds > WAIT_LIMIT ? ` · 기준 ${WAIT_LIMIT}초 초과` : ''}`, k.queue_ready == null ? 'neutral' : tone),
        viz(h('ol', {className: 'hub-steps'}, steps.map(([id, name]) => h('li', {'data-state': st(id), title: `${name}: ${SAY[st(id)]}`, 'aria-label': `${name} ${SAY[st(id)]}`, textContent: name}))),
          off || st('model') === 'neutral' ? h('p', {className: 'hub-note', 'data-state': off || null, textContent: off ? `${st('model') === off ? 'Model Server' : 'Consumer'} ${SAY[off]}` : 'Model Server 지표 미수집'}) : ''));
    },
    store(d, o) {
      const r = d.resources, s = r?.storage;
      if (!r) return h('div', {}, none(o, 'resources', '저장소 사용률'));
      const pvc = s?.pvc?.status === 'ok' ? s.pvc.pvcs || [] : [], fs = s?.filesystem?.status === 'ok' ? s.filesystem.filesystems || [] : [];
      const vol = [...pvc.map(x => ({name: `볼륨 ${x.name}`, used: x.used_bytes, all: x.capacity_bytes})), ...(pvc.length ? [] : fs.map(x => ({name: 'API 컨테이너 파일시스템', used: x.used_bytes, all: x.total_bytes})))].filter(x => x.used != null && x.all).sort((a, b) => b.used / b.all - a.used / a.all);
      const top = vol[0], q = top && top.used / top.all, tone = q > .9 ? 'fault' : q > .8 ? 'warn' : '';   // noc.js resourceBase('storage') 와 같은 기준
      const nets = [...Object.values(r.traffic?.nodes || {}), ...(r.traffic?.nodes ? [] : (r.pod_network?.interfaces || []).filter(i => i.scope === 'external'))].filter(x => x.rx_bps != null && x.tx_bps != null), sum = f => nets.reduce((n, x) => n + x[f], 0);
      return h('div', {}, top ? lead(pct(q), `${top.name}${vol.length > 1 ? ` · ${vol.length}개 중 최고` : ''}${tone ? ` · 기준 ${tone === 'fault' ? 90 : 80}% 초과` : ''}`, tone) : lead('미수집', '저장소 사용량', 'neutral'),
        viz(top ? h('div', {className: 'hub-limit'}, bar([[tone || 'ok', q]], `${top.name} 사용률 ${pct(q)}, 기준 80% · 90%`), h('i', {style: 'left:80%', title: '기준 80%'}), h('i', {style: 'left:90%', title: '기준 90%'})) : '', small(nets.length ? `네트워크 ↓ ${bps(sum('rx_bps'))} · ↑ ${bps(sum('tx_bps'))}` : '네트워크 트래픽 미수집')));
    },
    incident(d, o) {
      const open = d.incidents?.incidents, recent = d.recent?.incidents;
      if (!open) return h('div', {}, none(o, 'incidents', '활성 장애 · 장애 기록 기준'));
      const tone = open.some(i => i.severity === 'critical') ? 'fault' : open.length ? 'warn' : '';
      return h('div', {}, lead(`${open.length}건`, `활성 장애${open.length ? ` · 심각 ${open.filter(i => i.severity === 'critical').length} · 경고 ${open.filter(i => i.severity !== 'critical').length}` : ' · 장애 기록 기준'}`, tone),
        viz(...timeline(open, recent, o)));
    },
  };
  // 최근 24시간을 1시간 칸으로 나눠 장애가 열려 있던 시간을 칠한다. 조회가 최근 5건까지라 24시간을 다 못 덮으면 그 앞 칸은 '기록 범위 밖'
  function timeline(open, recent, o) {
    if (!recent) return [small(bad(o, 'recent') ? '이력 조회 실패' : '이력 확인 중')];
    const now = Date.now(), H = 36e5, from = now - 24 * H, all = [...new Map([...open, ...recent].map(i => [i.id, i])).values()], span = i => [Date.parse(i.started_at), i.resolved_at ? Date.parse(i.resolved_at) : now];
    const limit = recent.length >= 5 ? Math.min(...recent.map(i => Date.parse(i.started_at))) : 0, cut = limit > from;
    const cells = Array.from({length: 24}, (_, n) => { const a = from + n * H, b = a + H, hit = all.filter(i => { const [s, e] = span(i); return s < b && e >= a; });
      return h('i', {'data-state': hit.some(i => i.severity === 'critical') ? 'fault' : hit.length ? 'warn' : cut && b <= limit ? 'out' : null, title: `${fmtTime(a)}~${fmtTime(b)} · ${hit.length ? hit.map(i => i.title).join(', ') : cut && b <= limit ? '기록 범위 밖' : '장애 기록 없음'}`}); });
    const n = all.filter(i => span(i)[1] >= from).length;
    return [h('div', {className: 'hub-strip', role: 'img', 'aria-label': `최근 24시간 장애 ${n}건${cut ? ' (최근 5건까지만 조회)' : ''}`}, cells), pair(cut ? '최근 5건 기록 범위' : `최근 24시간 장애 ${n}건`, '지금')];
  }
  for (const [k, title, needs] of AREAS) P.register(`hub.${k}`, {title, needs, draw: (root, d, o) => CARD[k](d, o)});

  // areas = {구역: [기존 패널 노드]}, summary = 왼쪽 열, coverage = 왼쪽 열 아래(좁으면 맨 아래). onShow(구역|null) = 팝업이 그 구역을 열었거나 닫혔다
  function build({areas, summary, coverage, onShow}) {
    const panels = {}, openers = {}, boxes = {}, badges = {};
    const title = h('h3', {id: 'iv-detail-title', 'aria-level': '2', tabIndex: -1}), where = h('small', {textContent: '인프라 모니터링'}), close = h('button', {type: 'button', className: 'secondary', textContent: '닫기', onclick: () => hide()});
    const dialog = h('dialog', {className: 'noc-detail iv-dialog', id: 'iv-detail', 'aria-labelledby': 'iv-detail-title'}, h('div', {className: 'noc-d-head'}, h('div', {}, where, title), close),
      h('div', {className: 'iv-dialog-body'}, AREAS.map(([k]) => (panels[k] = h('div', {className: 'iv-area', id: `iv-area-${k}`, hidden: true}, ...areas[k])))));
    const cards = h('div', {className: 'iv-hub'}, AREAS.map(([k, name]) => {
      const box = h('div', {className: 'hub-body'});
      boxes[k] = box; badges[k] = h('span', {className: 'hub-badge', hidden: true});
      P.render(`hub.${k}`, box);
      openers[k] = h('button', {type: 'button', className: 'hub-open', 'data-area': k, 'aria-haspopup': 'dialog', 'aria-label': `${name} 상세 보기`, onclick: () => show(k)}, h('span', {textContent: '상세 →'}));
      return h('article', {className: 'hub-card', 'data-card': k}, glyph(k), box, h('div', {className: 'hub-side'}, badges[k], openers[k]));
    }));
    // 카드 강조: 카드 안에 실제로 표시된 값의 상태 중 가장 심한 것을 카드 테두리 · 글자로 올린다. 지난 24시간 띠(과거)와 미수집은 세지 않는다. 자리는 바꾸지 않는다
    function mark() {
      for (const [k] of AREAS) {
        const xs = [...boxes[k].querySelectorAll('.mp-body [data-state]')].filter(e => !e.closest('.hub-strip')).map(e => e.dataset.state), level = xs.includes('fault') ? 'fault' : xs.includes('warn') ? 'warn' : '', card = boxes[k].parentElement;
        if ((card.dataset.level || '') === level) continue;
        if (level) card.dataset.level = level; else delete card.dataset.level;
        badges[k].hidden = !level; badges[k].textContent = level === 'fault' ? '장애' : level ? '주의' : '';
      }
    }
    const watcher = new MutationObserver(mark); for (const [k] of AREAS) watcher.observe(boxes[k], {childList: true, subtree: true, attributes: true, attributeFilter: ['data-state']}); mark();
    let area = null, from = null;
    function show(k) {
      if (!panels[k]) return;
      if (!dialog.open) from = openers[k];
      area = k; title.textContent = AREAS.find(x => x[0] === k)[1];
      for (const [key] of AREAS) panels[key].hidden = key !== k;
      if (!dialog.open) { dialog.showModal(); close.focus(); } else title.focus();
      dialog.scrollTop = 0; onShow?.(k);
    }
    function hide(back = true) { if (!dialog.open) return; dialog.close(); if (!back) from = null; }
    // ESC · 닫기 · 바깥 누르기 모두 close 이벤트로 모인다. 초점은 연 카드로 돌려준다
    dialog.addEventListener('close', () => { area = null; from?.focus({preventScroll: true}); from = null; onShow?.(null); });
    dialog.addEventListener('click', e => { if (e.target !== dialog) return; const r = dialog.getBoundingClientRect(); if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) hide(); });
    const node = h('section', {className: 'iv-main', 'aria-label': '인프라 상태'}, h('div', {className: 'iv-board'}, h('div', {id: 'iv-summary'}, ...summary), cards, h('div', {id: 'iv-coverage'}, coverage)), dialog);
    return {node, show, hide, area: () => area};
  }
  window.ZeroDefectInfraHub = {build};
})();
