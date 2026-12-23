// 인프라 모니터링 6구역 상세 패널 (infra-hub.js 의 팝업 안. 요약 · 노드 · 서비스와 파드 · 검사 파이프라인 · 저장소와 네트워크 · 장애와 이벤트).
// monitor-panels.js 의 공유 조회를 그대로 쓴다: 보이는 구역만 조회하고, 같은 주소는 한 번만 읽는다. 쓰기 요청 없음.
// 값 규칙: 못 읽은 값은 '미수집' (0 으로 채우거나 합계에 넣지 않는다). 관측한 영향과 추정한 영향은 칸을 나눈다.
(() => {
  const P = window.ZeroDefectMonitorPanels;
  if (!P?.register) return;
  const {h, k8sOn, bytes, bps, fmtAgo, fmtTime, STAGE_ST, STATE_TEXT} = P.kit;
  const NA = '미수집';
  const STATE = {ok: '정상', warn: '확인 필요', fault: '장애', neutral: NA, off: '해당 없음'};
  // 구역 · 공정 단계 아이콘 (24px 선). 항상 글자와 함께 쓴다
  const GLYPH = {sum: 'M3 12h4l3-7 4 14 3-7h4', node: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z', svc: 'm12 3 8 4.5v9L12 21l-8-4.5v-9ZM4 7.5l8 4.5 8-4.5M12 12v9', pipe: 'M3 3h7v7H3zM14 14h7v7h-7zM6.5 10v7.5H14M10 6.5h7.5V14',
    store: 'M4 6c0-4 16-4 16 0s-16 4-16 0v12c0 4 16 4 16 0V6M4 12c0 4 16 4 16 0', incident: 'M4 5h16v16H4zM8 3v4M16 3v4M4 10h16M8 14h8M8 17h5', alert: 'M12 4 2.5 20h19ZM12 10v4M12 17h.01',
    intake: 'm8 7-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14', outbox: 'M4 6c0-4 16-4 16 0s-16 4-16 0v12c0 4 16 4 16 0V6M4 12c0 4 16 4 16 0', publisher: 'M21 3 3 10.5l7 3.5 3.5 7ZM10 14 21 3', queue: 'M4 4h16v4H4zM4 10h16v4H4zM4 16h16v4H4z', consumer: 'm12 3 8 4.5v9L12 21l-8-4.5v-9ZM4 7.5l8 4.5 8-4.5M12 12v9',
    result: 'M5 3h11l3 3v15H5zM8 3v5h7V3M8 13h8v8H8z', model: 'M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4'};
  const glyph = name => P.kit.svgEl('svg', {class: 'zd-glyph', viewBox: '0 0 24 24', 'aria-hidden': 'true'}, P.kit.svgEl('path', {d: GLYPH[name]}));
  const pill = (state, text) => h('span', {className: 'noc-pill', 'data-state': state}, h('i'), text || STATE[state]);
  const num = (v, d = 1) => v == null ? NA : Number(v).toFixed(Number.isInteger(v) ? 0 : d);
  const secs = v => v == null ? NA : v < 1 ? `${Math.round(v * 1000)} ms` : `${v < 10 ? v.toFixed(1) : Math.round(v)}초`;
  const ratio = (a, b) => a != null && b ? a / b : null;
  const pct = v => v == null ? NA : `${(v * 100).toFixed(v < .1 ? 1 : 0)}%`;
  const since = iso => { const t = Date.parse(iso); return Number.isFinite(t) ? `${fmtAgo(Math.max(0, (Date.now() - t) / 1000))} 전` : '시각 미확인'; };
  const table = (label, heads, rows) => h('div', {className: 'iv-scroll', tabIndex: 0, role: 'region', 'aria-label': label}, h('table', {className: 'iv-table'},
    h('thead', {}, h('tr', {}, heads.map(x => h('th', {scope: 'col', textContent: x})))),
    h('tbody', {}, rows.map(r => h('tr', {'data-state': r.state || null}, r.cells.map((c, i) => h(i ? 'td' : 'th', i ? {} : {scope: 'row'}, c ?? NA)))))));
  const two = (main, sub, cls = '') => h('span', {className: `iv-two ${cls}`}, h('b', {textContent: main}), sub ? h('small', {textContent: sub}) : '');
  const note = (text, warn) => h('p', {className: 'noc-note', 'data-state': warn ? 'warn' : null, textContent: text});
  const noK8s = d => d.k8s ? (d.overview?.environment === 'dev-podman' || /Podman/.test(d.k8s.reason || '')
    ? 'DEV는 Podman 환경이라 Kubernetes 노드 · 파드가 없습니다.' : `Kubernetes를 읽지 못했습니다${d.k8s.reason ? ` · ${d.k8s.reason}` : ''}`) : null;
  const waiting = o => h('p', {className: 'mp-empty', textContent: STATE_TEXT[o._state === 'ok' ? 'loading' : o._state]});

  // ---------------------------------------------------------------- 현재 이슈 (인프라 요약 · OPS 공용)
  // now = 관측한 사실, guess = 서버가 추정이라고 표시한 값 또는 배치로 계산한 추정. 근거가 없으면 비워 둔다
  function issues(d) {
    const out = [], ov = d.overview, open = d.incidents?.incidents || [], covered = new Set(open.flatMap(i => i.rules || []));
    const stage = id => ov?.pipeline?.stages?.find(s => s.id === id)?.label || id;
    for (const i of open) out.push({sev: i.severity === 'critical' ? 'fault' : 'warn', what: i.title, where: i.stage_label || i.target?.id || '대상 미확인', at: i.started_at,
      now: i.facts?.[0] || '관측 사실 기록 없음', guess: i.impact?.stages?.length ? `뒤 단계 영향 가능: ${i.impact.stages.map(stage).join(', ')}` : i.suspected?.[0] || '', incident: String(i.id), kind: '장애 기록', acked: !!i.acknowledged_at});
    for (const a of ov?.prometheus?.alerts || []) if (a.state === 'firing' && !covered.has(a.name || a.labels?.alertname))
      out.push({sev: (a.severity || a.labels?.severity) === 'critical' ? 'fault' : (a.severity || a.labels?.severity) === 'info' ? 'neutral' : 'warn', what: a.name || a.labels?.alertname || '이름 없는 경보',
        where: a.labels?.component || a.labels?.service || a.labels?.job || a.labels?.stage || '대상 미확인', at: a.active_at, now: a.summary || a.description || '경보 조건 충족', guess: '', tab: 'incident', kind: '경보'});
    if (k8sOn(d.k8s)) {
      const k = d.k8s;
      for (const n of k.nodes || []) if (!n.ready || n.pressure?.length) {
        const only = soleOn(k, n.name);
        out.push({sev: n.ready ? 'warn' : 'fault', what: n.ready ? `노드 압박: ${n.pressure.join(', ')}` : '노드 응답 없음', where: n.name, at: n.ready_since, now: n.ready ? 'Ready 상태는 유지' : n.ready_message || 'Ready 조건이 True가 아님',
          guess: only.length ? `이 노드에만 있는 서비스: ${only.join(', ')}` : '', tab: 'node', kind: '노드'});
      }
      for (const w of k.workloads || []) if (w.desired && (w.ready ?? 0) < w.desired) {
        const bad = podsOf(k, w).filter(p => !p.all_ready), why = [...new Set(bad.map(p => p.reason || p.containers?.find(c => c.reason)?.reason || p.unschedulable_reason).filter(Boolean))];
        out.push({sev: w.ready ? 'warn' : 'fault', what: w.ready ? '준비된 복제본 부족' : '준비된 파드 없음', where: w.name, now: `준비 ${w.ready ?? 0} / ${w.desired}${why.length ? ` · ${why.join(', ')}` : ''}`, guess: '', tab: 'svc', kind: '서비스'});
      }
    }
    const order = {fault: 0, warn: 1, neutral: 2};
    return out.sort((a, b) => order[a.sev] - order[b.sev] || (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
  }
  const podsOf = (k, w) => (k.pods || []).filter(p => p.phase !== 'Succeeded' && w.labels && Object.keys(w.labels).length && Object.entries(w.labels).every(([a, b]) => p.labels?.[a] === b));
  const readyNodes = (k, w) => [...new Set(podsOf(k, w).filter(p => p.all_ready && p.node).map(p => p.node))];
  // 준비된 파드가 모두 이 노드에 있는 워크로드 (배치로 계산한 추정: 노드가 멈추면 다시 뜰 때까지 중단)
  const soleOn = (k, node) => (k.workloads || []).filter(w => { const ns = readyNodes(k, w); return ns.length === 1 && ns[0] === node; }).map(w => w.name);
  // 판단에 필요한 두 조회(파이프라인 · 장애 기록) 중 하나라도 못 읽었으면 '문제 없음'이라고 하지 않는다
  const blind = (d, o) => [['overview', '파이프라인 · 경보', d.overview?.prometheus?.source?.status !== 'ok'], ['incidents', '장애 기록', !d.incidents], ['k8s', 'Kubernetes', d.k8s && !['ok', 'partial', 'disconnected'].includes(d.k8s.status)]]
    .filter(([k, , bad]) => bad || ['failed', 'stale'].includes(o._states?.[k])).map(([, name]) => name);

  // 평소에는 한 줄(건수 + 가장 급한 것 하나)로 접어 두고, 누르면 아래로 펼친다. 조회 실패 안내는 접혀 있어도 보인다
  const SEV = {fault: '심각', warn: '경고', neutral: '정보'};
  // 장애 기록 · 경보가 없어도 서버가 장애 · 지연으로 판정한 검사 단계. 이미 기록 · 경보로 보이는 단계는 다시 세지 않는다 (경고 경보뿐인데 단계는 장애면 보인다).
  // '지표 없음'은 멈췄다는 근거가 아니라 넣지 않는다. OPS 는 ops-state.js 가 단계를 따로 판정하므로 공용 issues() 에 섞지 않는다
  function stoppedStages(d) {
    const recorded = new Set((d.incidents?.incidents || []).map(i => i.stage)), critical = new Set((d.overview?.prometheus?.alerts || []).filter(a => (a.severity || a.labels?.severity) === 'critical').map(a => a.name || a.labels?.alertname));
    return (d.overview?.pipeline?.stages || []).flatMap(s => {
      const failed = s.status === 'failed', ts = s.targets || [], down = ts.length > 0 && ts.every(t => t.health === 'down'), pending = !down && ts.length > 0 && !ts.some(t => t.health === 'up');   // pending: 켜진 직후라 첫 수집 전
      if (!failed && s.status !== 'delayed' || pending || recorded.has(s.id) || s.alerts?.length && (!failed || s.alerts.some(a => critical.has(a)))) return [];
      return [{sev: failed ? 'fault' : 'warn', where: s.label, what: down ? '응답 없음' : failed ? '단계 이상' : '처리 지연', now: down ? '지표를 읽지 못함' : s.reasons?.[0] || '', guess: '', tab: 'pipe', kind: '단계'}];
    });
  }
  P.register('infra.focus', {title: '현재 이슈', needs: ['overview', 'incidents', 'k8s'],
    draw(root, d, o) {
      if (o._state === 'loading' && !d.overview) return waiting(o);
      const rank = Object.keys(SEV), list = [...issues(d), ...stoppedStages(d)].sort((a, b) => rank.indexOf(a.sev) - rank.indexOf(b.sev)), miss = blind(d, o), open = !!o.open && list.length > 0, toggle = () => o._set({open: !open});
      const head = root.parentElement.querySelector('.mp-head'); head.onclick = list.length ? toggle : null; head.dataset.fold = String(list.length > 0);   // 제목을 눌러도 펼쳐진다
      return h('div', {},
        list.length ? h('button', {type: 'button', className: 'iv-fold', 'data-anchor': 'issues.toggle', 'aria-expanded': String(open), onclick: toggle},
          h('span', {className: 'iv-fold-count'}, Object.keys(SEV).map(s => [s, list.filter(x => x.sev === s).length]).filter(([, n]) => n).map(([s, n]) => pill(s, `${SEV[s]} ${n}건`))),
          h('span', {className: 'iv-fold-top', textContent: open ? '' : `${list[0].where} · ${list[0].what}`}),
          h('span', {className: 'iv-fold-more', textContent: open ? '접기' : '펼치기'})) : '',
        miss.length ? note(`${miss.join(' · ')} 조회가 최신이 아닙니다. 보이는 이슈가 전부가 아닐 수 있습니다.`, true) : '',
        open ? h('ul', {className: 'iv-issues'}, list.map(x => h('li', {'data-state': x.sev},
          pill(x.sev, SEV[x.sev]),
          h('div', {className: 'iv-issue-main'}, h('b', {textContent: `${x.where} · ${x.what}`}), h('span', {textContent: x.now}), x.guess ? h('small', {textContent: `추정: ${x.guess}`}) : ''),
          h('small', {className: 'iv-issue-meta', textContent: [x.kind, x.at ? since(x.at) : '', x.kind === '장애 기록' ? (x.acked ? '확인함' : '미확인') : ''].filter(Boolean).join(' · ')}),
          h('button', {type: 'button', className: 'noc-link', textContent: '상세', 'aria-label': `${x.where} ${x.what} 상세`, onclick: () => o.onGo?.(x)}))))
          : list.length || miss.length ? '' : h('p', {className: 'iv-clear'}, pill('ok', '이슈 없음'), h('small', {textContent: ` 장애 기록 · 경보 · 검사 단계${k8sOn(d.k8s) ? ' · 노드 · 파드' : ''} 기준`})));
    }});

  // ---------------------------------------------------------------- 노드
  P.register('infra.nodes', {title: '노드', needs: ['k8s', 'resources', 'overview', 'resilience'],
    draw(root, d, o) {
      if (!d.k8s && o._state === 'loading') return waiting(o);
      if (!k8sOn(d.k8s)) return h('div', {}, note(noK8s(d) || 'Kubernetes 조회 실패', o._states?.k8s === 'failed'), targets(d));
      const k = d.k8s, use = d.resources?.usage?.nodes || {}, net = d.resources?.traffic?.nodes || {}, lost = new Map((d.resilience?.n_minus_1?.scenarios || []).map(s => [s.name.replace(/ 장애$/, ''), s]));
      const rows = (k.nodes || []).map(n => { const u = use[n.name], c = ratio(u?.cpu_cores, n.allocatable_cpu_cores), m = ratio(u?.memory_bytes, n.allocatable_memory_bytes), sole = soleOn(k, n.name), fit = lost.get(n.name)?.fits, t = net[n.name];
        const st = !n.ready ? 'fault' : n.pressure?.length || n.unschedulable ? 'warn' : 'ok';
        return {state: st, cells: [two(n.name, (n.roles || []).join(', ')), pill(st, !n.ready ? '응답 없음' : n.pressure?.length ? n.pressure.join(', ') : n.unschedulable ? '배치 중지' : 'Ready'),
          two(pct(c), u ? `${num(u.cpu_cores)} / ${num(n.allocatable_cpu_cores)} 코어` : ''), two(pct(m), u ? `${bytes(u.memory_bytes)} / ${bytes(n.allocatable_memory_bytes)}` : ''),
          String((k.pods || []).filter(p => p.node === n.name && p.phase === 'Running').length), t ? two(`↓ ${bps(t.rx_bps)}`, `↑ ${bps(t.tx_bps)}`) : NA,
          two(sole.length ? `중단: ${sole.join(', ')}` : '단독 배치 서비스 없음', fit ? `다른 노드로 옮길 요청량 ${fit.cpu && fit.memory ? '수용 가능' : '부족'}` : '')]}; });
      return h('div', {}, table('노드 목록', ['노드', '상태', 'CPU 사용', '메모리 사용', `파드 (${k.namespace || '조회 범위'})`, '네트워크', '이 노드를 잃으면 (추정)'], rows),
        note(`Ready는 kubelet 응답 상태이며 서비스 가용성과 다릅니다. 추정 칸은 지금 파드 배치와 자원 요청량으로 계산했고, 다른 네임스페이스의 파드는 빠져 있습니다.${d.resources?.usage?.status === 'ok' ? '' : ` 사용량 미수집${d.resources?.usage?.reason ? ` · ${d.resources.usage.reason}` : ''}.`}`));
    }});
  // Kubernetes 가 없는 환경: Prometheus 수집 대상(프로세스) 목록
  function targets(d) {
    const pr = d.overview?.prometheus, xs = pr?.targets || [];
    if (!xs.length) return note('Prometheus 수집 대상도 확인하지 못했습니다.', true);
    const by = name => Object.fromEntries((pr.vectors?.[name] || []).map(v => [v.labels.job, v.value])), cpu = by('process_cpu_cores'), mem = by('process_memory_bytes');
    return table('수집 대상 목록', ['컨테이너 (수집 대상)', '응답', '프로세스 CPU', '프로세스 메모리', '마지막 수집'], xs.map(t => ({state: t.health === 'up' ? 'ok' : 'fault', cells: [t.job, pill(t.health === 'up' ? 'ok' : t.health === 'down' ? 'fault' : 'neutral', t.health === 'up' ? '응답' : t.health === 'down' ? `응답 없음` : '확인 전'),
      cpu[t.job] == null ? NA : `${num(cpu[t.job] * 1000, 0)}m`, mem[t.job] == null ? NA : bytes(mem[t.job]), t.last_scrape ? since(t.last_scrape) : NA]})));
  }

  // ---------------------------------------------------------------- 서비스 · 파드
  P.register('infra.workloads', {title: '서비스와 파드', needs: ['k8s', 'overview'],
    draw(root, d, o) {
      if (!d.k8s && o._state === 'loading') return waiting(o);
      if (!k8sOn(d.k8s)) return note(noK8s(d) || 'Kubernetes 조회 실패', o._states?.k8s === 'failed');
      const k = d.k8s, has = (sel, labels) => sel && Object.keys(sel).length && Object.entries(sel).every(([a, b]) => labels?.[a] === b);
      const rows = (k.workloads || []).map(w => { const ps = podsOf(k, w), ns = readyNodes(k, w), svc = (k.services || []).filter(s => has(s.selector, w.labels)), pdb = (k.pdbs || []).find(p => has(p.selector, w.labels)), hpa = (k.hpa || []).find(x => x.target === w.name);
        const restarts = ps.length ? ps.reduce((n, p) => n + (p.restarts || 0), 0) : null, last = ps.flatMap(p => p.containers || []).filter(c => c.last_terminated_at).sort((a, b) => Date.parse(b.last_terminated_at) - Date.parse(a.last_terminated_at))[0];
        const st = w.desired === 0 ? 'off' : !(w.ready > 0) ? 'fault' : w.ready < w.desired ? 'warn' : 'ok';
        return {st, state: st, cells: [two(w.name, w.description || w.kind), pill(st, w.desired === 0 ? '0개로 설정' : `${w.ready ?? 0} / ${w.desired ?? '?'}`),
          svc.length ? two(svc.map(s => `${s.ready_endpoints} / ${(s.endpoints || []).length}`).join(' · '), svc.map(s => s.name).join(', '), svc.some(s => !s.ready_endpoints) && w.desired ? 'bad' : '') : 'Service 없음',
          ns.length ? two(`${ns.length}대`, ns.join(', ')) : '없음', pdb ? two(`동시 중단 ${pdb.disruptions_allowed ?? '?'}개 허용`, pdb.name) : '없음', hpa ? `${hpa.current ?? '?'} (${hpa.min}~${hpa.max})` : '고정',
          restarts == null ? NA : two(`${restarts}회`, last ? `${last.last_terminated_reason || '종료'} · ${since(last.last_terminated_at)}` : '')]}; }).sort((a, b) => 'fault warn ok off'.indexOf(a.st) - 'fault warn ok off'.indexOf(b.st));
      return h('div', {}, table('서비스와 파드 목록', ['서비스', '준비된 파드', '연결 가능 (Endpoint)', '준비된 파드의 노드', 'PDB', '자동 확장', '누적 재시작'], rows),
        note('PDB는 노드 점검 같은 계획된 중단만 막습니다. 노드 장애를 견디는지는 준비된 파드가 몇 대의 노드에 나뉘어 있는지로 봅니다.'));
    }});

  // 구성 요소별 핵심 지표. 수집 경로가 없는 값은 gap 에 모아 '수집 필요'로 보인다 (0 이나 정상으로 바꾸지 않는다)
  P.register('infra.components', {title: '구성 요소별 핵심 지표', needs: ['overview', 'k8s', 'resources', 'alertRules'],
    draw(root, d, o) {
      if (!d.overview) return waiting(o);
      const pr = d.overview.prometheus || {}, v = pr.values || {}, K = k8sOn(d.k8s) ? d.k8s : null, m = id => d.overview.pipeline?.stages?.find(s => s.id === id)?.metrics || {};
      const job = re => { const xs = (pr.targets || []).filter(t => re.test(t.job)); return !xs.length ? 'neutral' : xs.every(t => t.health === 'up') ? 'ok' : 'fault'; };
      const wl = re => { const w = K?.workloads?.find(x => re.test(x.name)); return w ? (w.desired === 0 ? 'off' : !(w.ready > 0) ? 'fault' : w.ready < w.desired ? 'warn' : 'ok') : 'neutral'; };
      const perMin = x => x == null ? NA : `${num(x)}건/분`, p95 = (rate, x) => rate === 0 ? '요청 없음' : secs(x), states = m('consumer').consumer_states;
      const nodes = K?.nodes || [], up = (pr.targets || []).filter(t => t.health === 'up').length, mq = pr.vectors?.rabbitmq_memory_bytes?.[0]?.value, db = v.db_snapshot_up;
      const list = [
        ['API', job(/defectcatch-api/), [['요청', perMin(v.api_per_min)], ['서버 오류', v.api_per_min === 0 ? '요청 없음' : pct(v.api_5xx_ratio)], ['응답 p95', p95(v.api_per_min, v.api_p95_seconds)], ['처리 중', num(v.api_in_progress, 0)]], ''],
        ['DB 기록 · Outbox', STAGE_ST[d.overview.pipeline?.stages?.find(s => s.id === 'outbox')?.status] || 'neutral', [['미전송', num(v.outbox_unpublished, 0)], ['최장 미전송', v.outbox_oldest_seconds === 0 ? '없음' : secs(v.outbox_oldest_seconds)]], ''],
        ['Publisher', job(/publisher/), [['발행', perMin(v.published_per_min)]], '발행 실패 수'],
        ['RabbitMQ', job(/rabbitmq/), [['대기', num(v.rabbitmq_ready, 0)], ['처리 중', num(v.rabbitmq_unacked, 0)], ['메모리', bytes(mq)]], ''],
        ['Consumer', job(/consumer/), [['완료', perMin(v.throughput_per_min)], ['오류', perMin(v.consumer_errors_per_min)], ['처리 p95', v.throughput_per_min === 0 ? '처리 없음' : secs(v.process_p95_seconds)], ['상태', states ? Object.entries(states).filter(([, n]) => n).map(([k, n]) => `${({idle: '대기', busy: '처리 중', connecting: '연결 중', waiting_model: '모델 대기'})[k] || k} ${n}`).join(', ') || '없음' : NA]], ''],
        ['Model Server', job(/model-server/), [['모델', v.model_ready == null ? NA : v.model_ready ? '적재됨' : '적재 안 됨'], ['라인 추론', perMin(v.infer_per_min)], ['추론 p95', p95(v.infer_per_min, v.infer_p95_seconds)], ['오류', v.infer_per_min === 0 ? '요청 없음' : pct(v.infer_5xx_ratio)]], 'GPU 사용률'],
        ['PostgreSQL', db == null ? wl(/^zd-pg|postgres/) : db ? 'ok' : 'fault', [['조회', db == null ? NA : db ? '성공' : '실패'], ['디스크', v.db_disk_percent == null ? NA : `${num(v.db_disk_percent, 0)}%`]], '연결 수 · Lock · 복제 지연'],
        ['SeaweedFS', 'neutral', [], '상태 · 용량 (이 화면의 조회 범위 밖)'],
        ['Kubernetes', !K ? (noK8s(d)?.startsWith('DEV') ? 'off' : 'neutral') : nodes.every(n => n.ready) ? 'ok' : 'fault', K ? [['Ready 노드', `${nodes.filter(n => n.ready).length} / ${nodes.length}`], ['최근 1시간 재시작', num(v.pod_restarts_1h, 0)]] : [], K ? 'etcd · API Server 지연' : ''],
        ['VM · 호스트', 'neutral', [['메모리 최고', v.node_memory_percent == null ? NA : `${num(v.node_memory_percent, 0)}%`], ['디스크 최고', v.node_disk_percent == null ? NA : `${num(v.node_disk_percent, 0)}%`]], v.node_memory_percent == null ? 'CPU · 메모리 · 디스크 입출력' : ''],
        ['Prometheus', pr.source?.status === 'ok' ? 'ok' : 'fault', [['수집 대상', `${up} / ${(pr.targets || []).length} 응답`], ['경보 규칙', num(pr.alert_rules, 0)], ['Alertmanager', d.alertRules?.alertmanagers == null ? NA : d.alertRules.alertmanagers.active ? `${d.alertRules.alertmanagers.active}대 연결` : '미연동']], '저장 용량'],
        ['Grafana', wl(/grafana/), [], '응답 · 로그인 실패']];
      return h('div', {}, h('div', {className: 'iv-comps'}, list.map(([name, st, ms, gap]) => h('section', {'data-state': st}, h('div', {className: 'iv-comp-head'}, h('h5', {'aria-level': '3', textContent: name}), pill(st, st === 'neutral' ? '상태 미수집' : null)),
        ms.length ? h('dl', {}, ms.map(([k, x]) => h('div', {}, h('dt', {textContent: k}), h('dd', {className: x === NA ? 'na' : '', textContent: x})))) : '', gap ? h('small', {textContent: `수집 필요: ${gap}`}) : ''))),
        note(`상태는 Prometheus 응답 여부${K ? '와 준비된 파드 수' : ''}, 단계 판단은 서버 규칙 기준입니다. 비율과 p95는 최근 5분 값입니다.`));
    }});

  // ---------------------------------------------------------------- 저장소 · 네트워크
  P.register('infra.storage', {title: '저장소', needs: ['k8s', 'resources', 'overview'],
    draw(root, d, o) {
      if (!d.resources) return waiting(o);
      const st = d.resources.storage || {}, fs = st.filesystem?.status === 'ok' ? st.filesystem.filesystems || [] : [], used = new Map((st.pvc?.pvcs || []).map(p => [p.name, p])), K = k8sOn(d.k8s) ? d.k8s : null;
      return h('div', {},
        K ? table('볼륨 목록', ['볼륨 (PVC)', '상태', '할당', '실제 사용', '접근 방식', '저장소 종류', '쓰는 파드'], (K.pvcs || []).map(p => { const u = used.get(p.name), r = ratio(u?.used_bytes, u?.capacity_bytes), pods = (K.pods || []).filter(x => x.pvcs?.includes(p.name));
          return {cells: [p.name, pill(p.phase === 'Bound' ? 'ok' : 'warn', p.phase === 'Bound' ? '연결됨' : p.phase), p.capacity || p.requested || NA, u ? two(pct(r), `${bytes(u.used_bytes)} / ${bytes(u.capacity_bytes)}`) : NA,
            (p.access_modes || []).map(a => ({ReadWriteOnce: '한 노드', ReadWriteMany: '여러 노드', ReadOnlyMany: '여러 노드 읽기'})[a] || a).join(', '), p.storage_class, pods.length ? pods.map(x => x.name).join(', ') : '없음']}; })) : note(noK8s(d) || 'PVC 목록을 읽지 못했습니다.'),
        fs.length ? table('파일시스템', ['파일시스템 (API가 보는 경로)', '사용률', '사용 / 전체'], fs.map(f => ({cells: [f.mounts.join(', '), pct(f.used_ratio), `${bytes(f.used_bytes)} / ${bytes(f.total_bytes)}`]}))) : note(`파일시스템 사용량 미수집${st.filesystem?.reason ? ` · ${st.filesystem.reason}` : ''}`),
        K && st.pvc?.status !== 'ok' ? note(`실제 사용량 미수집${st.pvc?.reason ? ` · ${st.pvc.reason}` : ''}. 할당 용량을 사용량으로 대신 쓰지 않습니다.`) : '');
    }});
  P.register('infra.network', {title: '네트워크', needs: ['resources', 'k8s'],
    draw(root, d, o) {
      if (!d.resources) return waiting(o);
      const r = d.resources, ifs = r.pod_network?.status === 'ok' ? r.pod_network.interfaces || [] : [], nodes = Object.entries(r.traffic?.nodes || {}), hb = r.hubble?.status === 'ok' ? r.hubble : null;
      return h('div', {},
        nodes.length ? table('노드 트래픽', ['노드', '수신', '송신'], nodes.map(([n, t]) => ({cells: [n, bps(t.rx_bps), bps(t.tx_bps)]}))) : '',
        ifs.length ? table('네트워크 인터페이스', ['인터페이스', '구분', '수신', '송신'], ifs.map(i => ({cells: [i.interface, i.scope === 'external' ? '외부' : '내부', bps(i.rx_bps), bps(i.tx_bps)]}))) : '',
        hb ? table('서비스 사이 통신', ['보낸 곳', '받는 곳', '결과', '초당'], [...(hb.drops || []).map(x => ({state: 'warn', cells: [x.source, x.destination, pill('warn', `차단 · ${x.reason}`), num(x.rate)]})), ...(hb.flows || []).map(x => ({cells: [x.source, x.destination, x.verdict === 'FORWARDED' ? '전달' : x.verdict, num(x.rate)]}))]) : '',
        !nodes.length && !ifs.length ? note(`트래픽 미수집${r.traffic?.reason ? ` · ${r.traffic.reason}` : ''}`) : '', hb ? '' : note('서비스 사이 통신(Hubble)은 수집하지 않습니다. 전송량이 0이어도 연결 장애라는 뜻은 아닙니다.'));
    }});

  // ---------------------------------------------------------------- 이벤트 · 수집 범위
  P.register('infra.events', {title: '최근 이벤트', needs: ['k8s', 'resilience', 'recent', 'overview'],
    draw(root, d, o) {
      const ev = [];
      for (const i of d.recent?.incidents || []) { ev.push({at: Date.parse(i.started_at), st: i.severity === 'critical' ? 'fault' : 'warn', kind: '장애 발생', text: i.title, inc: i.id}); if (i.resolved_at) ev.push({at: Date.parse(i.resolved_at), st: 'ok', kind: '장애 해소', text: i.title, inc: i.id}); }
      for (const c of d.resilience?.changes || []) ev.push({at: c.at * 1000, st: c.failure ? 'warn' : 'ok', kind: ({node: '노드', pod: '파드', endpoints: '연결', target: '수집 대상'})[c.kind] || c.kind, text: `${c.object}: ${c.from ?? '없음'} → ${c.to ?? '없음'}`});
      for (const e of k8sOn(d.k8s) ? d.k8s.events || [] : []) ev.push({at: Date.parse(e.last_seen), st: e.type === 'Warning' ? 'warn' : 'neutral', kind: 'Kubernetes', text: `${e.object} · ${e.reason}${e.count > 1 ? ` ${e.count}회` : ''} · ${e.message}`});
      if (!ev.length) return o._state === 'loading' ? waiting(o) : note(o._state === 'failed' ? '이벤트를 읽지 못했습니다.' : '최근 이벤트가 없습니다.', o._state === 'failed');
      ev.sort((a, b) => (b.at || 0) - (a.at || 0));
      return h('div', {}, table('최근 이벤트', ['시각', '구분', '내용', ''], ev.slice(0, o.limit || 30).map(e => ({cells: [Number.isFinite(e.at) ? new Date(e.at).toLocaleString('ko-KR', {timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false}) : '시각 미확인', pill(e.st, e.kind), e.text,
        e.inc ? h('button', {type: 'button', className: 'noc-link', textContent: '상세', 'aria-label': `${e.text} 상세`, onclick: () => o.onGo?.({incident: String(e.inc)})}) : '']}))),
        note('노드 · 파드 · 연결 변화 기록은 서버를 재시작하면 비워집니다.'));
    }});
  P.register('infra.coverage', {title: '수집 범위', needs: ['overview', 'k8s', 'resources', 'incidents', 'alertRules'],
    draw(root, d, o) {
      const at = k => o._at?.[k] ? `${fmtTime(o._at[k])} 성공` : '성공 기록 없음', bad = k => o._states?.[k] === 'failed';
      const src = (name, scope, key, ok, reason) => ({cells: [name, scope, pill(bad(key) ? 'fault' : ok ? 'ok' : d[key] ? 'neutral' : 'neutral', bad(key) ? '조회 실패' : ok ? '수집 중' : d[key] ? '수집 안 함' : '확인 중'), at(key), reason || '']});
      const u = d.resources || {}, K = k8sOn(d.k8s);
      return h('div', {}, table('수집 범위', ['출처', '보는 것', '상태', '마지막 조회', '수집하지 않는 이유 · 한계'], [
        src('Prometheus', '검사 처리 지표 · 경보', 'overview', d.overview?.prometheus?.source?.status === 'ok', d.overview?.prometheus?.source?.reason),
        src('Kubernetes', K ? `노드 전체 · ${d.k8s.namespace || ''} 네임스페이스의 파드 · 이벤트` : '노드 · 파드 · 이벤트', 'k8s', K, K ? (Object.keys(d.k8s.errors || {}).length ? `일부 실패: ${Object.keys(d.k8s.errors).join(', ')}` : '다른 네임스페이스 · Traefik · Argo CD는 보이지 않음') : d.k8s?.reason),
        src('Metrics API', '노드 · 파드 CPU · 메모리', 'resources', u.usage?.status === 'ok', u.usage?.reason), src('볼륨 사용량', 'PVC 실제 사용', 'resources', u.storage?.pvc?.status === 'ok', u.storage?.pvc?.reason),
        src('노드 트래픽', '노드 수신 · 송신', 'resources', u.traffic?.status === 'ok', u.traffic?.reason), src('Hubble', '서비스 사이 통신', 'resources', u.hubble?.status === 'ok', u.hubble?.reason),
        src('장애 기록', '발생 · 확인 · 해소', 'incidents', !!d.incidents, d.incidents?.sync?.last_error ? `동기화 실패 · ${d.incidents.sync.last_error}` : ''), src('경보 규칙', '규칙 · Alertmanager 연결', 'alertRules', d.alertRules?.source?.status === 'ok', '운영자에게 전달됐는지는 수집하지 않음')]));
    }});
  window.ZeroDefectInfraView = {glyph, issues, blind, pill, num, secs, pct, since, table, two, note, readyNodes, NA};
})();
