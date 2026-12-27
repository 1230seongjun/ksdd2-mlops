// OPS 통합 관제 (관리자 상시 표시용). 상태 판정은 ops-state.js 한 곳에서 하고 여기서는 그리기만 한다. 쓰기 요청 없음.
// 색: 정상은 무채색(종합 정상만 초록), 노랑 = 주의, 빨강 = 장애. 제품 불량은 상태색을 쓰지 않고 글자와 숫자로 적는다.
// 상시 표시 화면이라 이동 링크 · 팝업을 두지 않는다. 누를 것은 전체 화면과 현재 이슈 더 보기(전체 화면에서는 없음)뿐이다. 공용 검사 셀 그림은 noc.js 의 것을 그대로 쓴다.
// 못 읽은 값은 0 이 아니라 '확인 불가', 조회가 실패하면 마지막 값에 '이전 값'을 붙인다. 사용자 · 계정 정보는 표시하지 않는다.
(() => {
  const P = window.ZeroDefectMonitorPanels, V = window.ZeroDefectInfraView, S = window.ZeroDefectOpsState;
  if (!P?.register || !V || !S) return;
  const {h, svgEl, k8sOn, firingAlerts, STATE_TEXT} = P.kit, {issues, num, secs, since} = V, NO = '확인 불가', M = window.ZeroDefectMotion;
  const clock = (t, sec = true) => new Date(t).toLocaleTimeString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false, hour: '2-digit', minute: '2-digit', ...(sec ? {second: '2-digit'} : {})});
  const span = s => s == null ? NO : s < 60 ? `${Math.round(s)}초` : s < 3600 ? `${Math.floor(s / 60)}분` : s < 86400 ? `${Math.floor(s / 3600)}시간 ${Math.floor(s % 3600 / 60)}분` : `${Math.floor(s / 86400)}일 ${Math.floor(s % 86400 / 3600)}시간`;
  const ageOf = iso => (Date.now() - Date.parse(iso)) / 1000;
  const empty = o => h('p', {className: 'mp-empty', textContent: STATE_TEXT[o._state === 'failed' ? 'failed' : 'loading']});
  const old = (o, k) => ['failed', 'stale'].includes(o._states?.[k]);
  const judge = (d, o) => S.judge(d, {states: o._states, errors: o._errors, at: o._at}, issues(d));
  const headline = (x, sep) => x.what.toLowerCase().startsWith(x.where.toLowerCase()) ? x.what : `${x.where}${sep}${x.what}`;
  const JUDGE = ['overview', 'incidents', 'k8s', 'lines', 'ops'];
  const roll = (node, key, text) => M?.count ? M.count(node, `ops.${key}`, text) : Object.assign(node, {textContent: text});
  const meter = (key, ratio) => { if (ratio == null || !Number.isFinite(ratio)) return ''; const i = h('i'); M?.fill ? M.fill(i, `ops.bar.${key}`, ratio) : i.style.transform = `scaleX(${ratio})`; return h('span', {className: 'ops-bar', 'aria-hidden': 'true'}, i); };
  const lineName = code => String(code || '라인 미확인').replace(/^line-/, 'Line-');

  P.register('ops.status', {title: '종합 상태', needs: JUDGE,
    draw(root, d, o) {
      const r = judge(d, o), L = r.lines, w = d.ops?.pending, F = firingAlerts(d), k = d.overview?.pipeline?.status === 'ok' ? d.overview.pipeline.kpis : null;
      const gone = ['expired', 'offline', 'loading'].includes(r.state), v = (key, text) => [text, gone || old(o, key) ? '이전 값' : ''].filter(Boolean).join(' · ');
      const top = r.problems.find(x => x.sev === 'fault') || r.problems[0];
      const why = r.state === 'expired' ? '다시 로그인해야 최신 상태를 볼 수 있습니다' : r.state === 'offline' ? `${r.confirmed ? '마지막으로 확인한 상태는 장애 · ' : ''}서버 응답 없음`
        : r.state === 'loading' ? '첫 조회 중' : r.state === 'idle' ? '검사 시스템 정상 · 모든 라인 계획 정지' : top ? `${headline(top, ' ')}${r.problems.length > 1 ? ` 외 ${r.problems.length - 1}건` : ''}`
        : r.blind.length ? `최신이 아님: ${r.blind.join(', ')}` : '예정 라인 수신과 검사 처리 정상';
      // 네 조회가 모두 성공했을 때의 시각 중 가장 오래된 것. 하나라도 못 받았으면 받은 것 중 마지막
      const times = ['overview', 'lines', 'incidents', 'ops'].map(key => o._at?.[key]).filter(Boolean), base = times.length === 4 ? Math.min(...times) : r.link.at;
      // hue = 아래 추세 그래프와 같은 색 (같은 지표를 색으로 잇는다). 상태색(state)이 있으면 그것이 먼저다
      const kpi = (label, value, sub, state, hue, tip, ratio) => h('div', {className: 'ops-kpi', 'data-state': state || null, 'data-hue': hue || null, title: tip || ''}, h('span', {textContent: label}), roll(h('strong'), `kpi.${label}`, value), meter(label, ratio), h('small', {textContent: sub}));
      const alerts = F.known ? F.list.length : null;
      return h('div', {className: 'ops-top'},
        h('div', {className: 'ops-state', 'data-state': r.tone, 'data-overall': r.state, role: 'status'}, h('span', {}, '종합 상태 ', h('b', {className: 'ops-env', textContent: r.env || '환경 확인 중'}), h('time', {textContent: base ? `마지막 성공 ${clock(base)}` : '조회 전'})), h('strong', {textContent: r.title}), h('small', {textContent: why})),
        kpi('활성 경보', alerts == null ? NO : `${alerts}건`, alerts == null ? '경보 조회 안 됨' : v('overview', F.list.length ? `심각 ${F.critical} · 경고 ${F.warning}` : ''), F.critical ? 'fault' : F.list.length ? 'warn' : ''),
        kpi('라인 수신', L.known ? `${L.receiving.length} / ${L.planned.length}` : NO, L.known ? v('lines', [L.unknown.length ? `계획 미확인 ${L.unknown.length}` : '', L.stopped.length ? `계획 정지 ${L.stopped.length}` : ''].filter(Boolean).join(' · ')) : '생산라인 조회 안 됨', L.allLost ? 'fault' : L.lost.length ? 'warn' : '', L.known && L.planned.length && L.receiving.length === L.planned.length ? 'good' : '', '수신 중인 라인 / 가동 예정 라인', L.known && L.planned.length ? L.receiving.length / L.planned.length : null),
        kpi('판정 대기', w ? `${num(w.total, 0)}건` : NO, w ? v('ops', w.oldest_at ? `최장 ${span(ageOf(w.oldest_at))}` : '밀린 판정 없음') : '조회 안 됨', '', w?.total ? 'wait' : ''),
        kpi('큐 대기', k?.queue_ready == null ? NO : `${num(k.queue_ready, 0)}건`, k?.queue_ready == null ? '큐 지표 없음' : v('overview', k.queue_unacked ? `처리 중 ${num(k.queue_unacked, 0)}건` : ''), '', 'queue'),
        kpi('검사 소요 시간', !k ? NO : k.e2e_p95_seconds == null ? '완료 없음' : secs(k.e2e_p95_seconds), k ? v('overview', '') : '처리 지표 없음', '', 'time', `접수부터 완료까지 · 최근 ${k?.window_minutes ?? 5}분 검사의 95%가 이 시간 안에 끝남 (p95)`));
    }});

  // ---------------------------------------------------------------- ② 현재 이슈: 확인된 시스템 문제만. 제품 불량은 넣지 않는다
  P.register('ops.focus', {title: '현재 이슈', needs: JUDGE,
    draw(root, d, o) {
      const r = judge(d, o), F = firingAlerts(d), full = document.documentElement.hasAttribute('data-ops-full'), MAX = 3, max = !full && o.open ? Infinity : MAX, gone = ['expired', 'offline'].includes(r.state);
      // 경보 건수는 인프라 화면의 활성 경보와 같은 원천이다. 가동 계획 미확인 같은 OPS 판정 사유는 여기에 더하지 않는다
      const sum = r.state === 'loading' ? '확인 중' : `이슈 ${r.problems.length}건 · 활성 경보 ${F.known && !old(o, 'overview') ? `${F.list.length}건` : NO}`;
      const miss = gone ? `최신 상태를 확인할 수 없습니다.${r.problems.length ? ' 아래는 마지막으로 확인한 이슈입니다.' : ''}` : r.blind.length ? `조회가 최신이 아님: ${r.blind.join(', ')}` : '';
      const when = x => x.kind === '라인' && !x.plan && x.heartbeat != null ? `상태 보고는 ${x.heartbeat ? '정상' : '끊김'}` : '';
      return h('div', {}, h('p', {className: 'ops-count', textContent: sum}), miss ? h('p', {className: 'ops-clear', 'data-state': 'warn', textContent: miss}) : '',
        r.problems.length ? h('ul', {className: 'ops-issues', 'data-open': String(!full && !!o.open)}, r.problems.slice(0, max).map(x => h('li', {'data-state': x.sev}, h('b', {textContent: x.sev === 'fault' ? '장애' : x.sev === 'warn' ? '주의' : '정보'}), h('strong', {textContent: headline(x, ' · ')}),
          h('span', {textContent: [x.at ? `${clock(x.at, false)}부터 ${span(ageOf(x.at))}` : '발생 시각 미확인', x.now, when(x), x.guess ? `추정: ${x.guess}` : ''].filter(Boolean).join(' · ')}))))
          : miss || r.state === 'loading' ? '' : h('p', {className: 'ops-clear', textContent: '확인할 이슈 없음'}),
        full ? r.problems.length > max ? h('p', {className: 'ops-more', textContent: `전체 ${r.problems.length}건 중 ${r.problems.length - max}건 더 있음`}) : ''
          : r.problems.length > MAX ? h('button', {type: 'button', className: 'ops-more iv-fold-more', 'data-anchor': 'issues.toggle', 'aria-expanded': String(!!o.open), textContent: o.open ? '접기' : `외 ${r.problems.length - MAX}건 더 보기`, onclick: () => o._set({open: !o.open})}) : '');
    }});

  const SUPPLY = {receiving: ['', '수신 중'], starting: ['', '수신 시작'], waiting_input: ['', '투입 대기'], lost: ['warn', '수신 끊김'], planned_stop: ['off', '계획 정지'], unknown: ['unknown', NO]};
  P.register('ops.lines', {title: '생산라인 · 공용 검사 셀', needs: ['lines'],
    draw(root, d, o) {
      if (!d.lines) return empty(o);
      const w = d.lines.window_minutes, L = S.lines(d), fig = (line, name, value, hue) => h('span', {'data-hue': hue || null}, h('small', {textContent: name}), roll(h('b'), `${line}.${name}`, value));
      if (!old(o, 'lines')) o.onLost?.(L.lost.map(l => l.line).sort());
      return h('div', {}, h('p', {className: 'ops-window', textContent: `최근 ${w}분 기준`}),
        h('ul', {className: 'ops-tiles'}, L.all.map(l => {
          const s = l.supply_state || 'unknown', [tone, text] = SUPPLY[s] || SUPPLY.unknown, n = l.processed;
          const why = s === 'unknown' ? (l.plan ? '상태 보고 없음' : '계획 미확인') : s === 'lost' ? (l.heartbeat_fresh ? '상태 보고는 정상' : '상태 보고도 끊김') : l.failed ? `처리 실패 ${l.failed}건 · ${d.lines.failed_hours}시간` : '';
          return h('li', {}, h('div', {className: 'ops-tile', 'data-line': l.line, style: `--lane:${o.lane?.(l.line) || 'var(--muted)'}`, 'data-supply': s, 'data-state': s === 'lost' && L.allLost ? 'fault' : tone || null},
            h('span', {className: 'ops-tile-top'}, h('b', {className: 'ops-lane', textContent: l.name || l.line}), h('strong', {}, h('i'), old(o, 'lines') ? `${text} (이전)` : text)),
            h('span', {className: 'ops-figs'}, fig(l.line, '검사', n == null ? NO : `${n}건`, n ? 'done' : ''), fig(l.line, '불량', n ? `${l.defects}건` : '—', l.defects ? 'bad' : ''), fig(l.line, '불량률', n ? `${(100 * l.defects / n).toFixed(l.defects && l.defects / n < .1 ? 1 : 0)}%` : '—', l.defects ? 'bad' : '')),
            why ? h('small', {textContent: why}) : '')); })));
    }});

  const ORDER = [['intake', '접수 API'], ['outbox', 'DB · Outbox'], ['publisher', 'Publisher'], ['queue', 'RabbitMQ'], ['consumer', 'Consumer'], ['model', 'Model Server'], ['result', '결과 저장']];
  P.register('ops.flow', {title: '검사 셀 상태', needs: JUDGE,
    draw(root, d, o) {
      const r = judge(d, o), gone = ['expired', 'offline'].includes(r.state), stop = ORDER.find(([id]) => r.blocked[id] === 'fault'), slow = ORDER.find(([id]) => r.blocked[id] === 'warn');
      const waiting = (d.lines?.lines || []).reduce((n, l) => n + (l.waiting || 0), 0);
      // 막힌 단계가 검사 앞(접수 · 큐)이면 셀 전체, 모델 · 처리면 두 장비, 저장이면 결과 쪽만 흐리게 한다. 조회 실패는 멈춤으로 그리지 않는다
      o.onCut?.(gone ? 'blind' : !stop ? '' : ['consumer', 'model'].includes(stop[0]) ? 'inspect' : stop[0] === 'result' ? 'result' : 'all', r.blocked.model, gone || !stop ? '' : ['consumer', 'model'].includes(stop[0]) ? 'model' : stop[0] === 'result' ? 'result' : 'lines');
      // 평소에는 아무 문구도 두지 않는다. 멈춤 · 지연 · 연결 끊김일 때만 이유를 적는다
      const text = gone ? '새 기록을 받지 못해 화면을 멈췄습니다. 설비 정지를 뜻하지 않습니다.' : stop ? `${stop[1]} 단계에서 멈춤 · 완료를 기다리는 검사 ${waiting}건` : slow ? `${slow[1]} 단계 확인 필요` : '';
      return h('p', {className: 'ops-caption', 'data-state': stop ? 'fault' : text ? 'warn' : null, hidden: !text, textContent: text});
    }});

  P.register('ops.trend', {title: '최근 1시간 추세', needs: ['trend', 'metrics'], fluid: true,
    draw(root, d, o) {
      const t = d.trend, ok = t?.status === 'ok' && t.points, pts = ok ? t.points.map(p => ({...p, at: p.at * 1000})) : [], W = root.clientWidth || 1200, cols = W > 900 ? 4 : W > 480 ? 2 : 1, w = Math.round((W - (cols - 1) * 20) / cols);
      const one = (title, unit, xs, series, none) => h('div', {className: 'ops-chart'}, h('div', {className: 'noc-chart-head'}, h('b', {textContent: title}), series.length > 1 ? h('div', {className: 'noc-legend'}, series.map(s => h('span', {className: s.cls}, h('i'), s.label))) : ''),
        series.some(s => xs.filter(p => p[s.field] != null).length > 1) ? o.chart(xs, series, {unit, w, h: 110}) : h('p', {className: 'noc-note', textContent: none}));
      const none = ok ? '미수집' : !t ? o._states?.trend === 'failed' ? '조회 실패' : '확인 중' : '추세 조회 실패';
      // 불량률은 검사 기록(5분 구간, 전체 라인)에서 계산한다. 검사가 없던 구간은 0% 가 아니라 빈칸이고, 5분이 다 차지 않은 처음 · 마지막 구간은 뺀다
      const m = d.metrics, step = (m?.trend.bucket_minutes || 5) * 6e4, rates = [];
      if (m) { const by = new Map(); for (const p of m.trend.points) { const at = Date.parse(p.at), x = by.get(at) || {total: 0, defect: 0}; x.total += p.total; x.defect += p.defect; by.set(at, x); }
        const end = Math.floor(Date.parse(m.generated_at) / step) * step; for (let at = end - m.trend.minutes * 6e4 + step; at < end; at += step) { const x = by.get(at); rates.push({at, rate: x?.total ? 100 * x.defect / x.total : null}); } }
      return h('div', {className: 'ops-charts'}, one('처리량', '건/분', pts, [{field: 'intake', label: '접수', cls: 's1', area: true}, {field: 'done', label: '완료', cls: 's2'}], none), one('불량률 · 5분 구간', '%', rates, [{field: 'rate', label: '불량률', cls: 's-bad', area: true}], m ? '검사 없음' : o._states?.metrics === 'failed' ? '조회 실패' : '확인 중'),
        one('큐 대기', '건', pts, [{field: 'queue', label: '큐 대기', cls: 's-queue', area: true}], none), one(`검사 소요 시간${t?.goal_seconds == null ? '' : ` · 목표 ${secs(t.goal_seconds)}`}`, '초', pts, [{field: 'e2e', label: '검사 소요 시간', cls: 's-time', area: true}], none));
    }});

  // ---------------------------------------------------------------- 인프라 요약 4항목. 기준은 infra-hub.js 카드와 같다 (상세 수치는 인프라 모니터링에만)
  P.register('ops.infra', {title: '인프라 운영 상태', needs: ['overview', 'k8s', 'resources'],
    draw(root, d, o) {
      const dev = d.overview?.environment === 'dev-podman', K = d.k8s, gap = k => o._states?.[k] === 'failed' ? '조회 실패' : d[k] ? '미수집' : '확인 중', late = (k, text) => [text, old(o, k) ? '이전 값' : ''].filter(Boolean).join(' · ');
      const cell = (name, value, sub, state, ratio) => h('li', {'data-state': state || null}, h('span', {textContent: name}), roll(h('b'), `infra.${name}`, value), meter(name, ratio), h('small', {textContent: sub}));
      const core = (d.overview?.prometheus?.targets || []).filter(t => /defectcatch-api|inspection-consumer|inspection-publisher|model-server|rabbitmq/.test(t.job || '')), up = core.filter(t => t.health === 'up').length, down = core.filter(t => t.health === 'down');
      const nodes = K?.nodes || [], ready = nodes.filter(n => n.ready).length, ws = (K?.workloads || []).filter(w => w.desired), want = ws.reduce((n, w) => n + w.desired, 0), have = ws.reduce((n, w) => n + Math.min(w.ready ?? 0, w.desired), 0), dead = ws.filter(w => !w.ready);
      const s = d.resources?.storage, pvc = s?.pvc?.status === 'ok' ? s.pvc.pvcs || [] : [], fs = s?.filesystem?.status === 'ok' ? s.filesystem.filesystems || [] : [];
      const vol = (pvc.length ? pvc.map(x => ({name: `볼륨 ${x.name}`, used: x.used_bytes, all: x.capacity_bytes})) : fs.map(x => ({name: 'API 파일시스템', used: x.used_bytes, all: x.total_bytes}))).filter(x => x.used != null && x.all).sort((a, b) => b.used / b.all - a.used / a.all)[0], q = vol && vol.used / vol.all;
      const kube = (name, value, sub, state, ratio) => dev ? cell(name, '해당 없음', '', 'none') : k8sOn(K) ? cell(name, value, late('k8s', sub), state, ratio) : cell(name, K ? '조회 실패' : gap('k8s'), K?.reason || 'Kubernetes', 'unknown');
      return h('ul', {className: 'ops-infra'},
        core.length ? cell('핵심 검사 서비스', `${up} / ${core.length} 응답`, late('overview', down.length ? `응답 없음: ${[...new Set(down.map(t => t.job))].join(', ')}` : up < core.length ? '일부 확인 전' : ''), down.length ? 'warn' : up < core.length ? 'unknown' : 'good', up / core.length) : cell('핵심 검사 서비스', gap('overview'), '', 'unknown'),
        kube('Kubernetes 노드', `${ready} / ${nodes.length} Ready`, ready < nodes.length ? `응답 없음: ${nodes.filter(n => !n.ready).map(n => n.name.split('.')[0]).join(', ')}` : '', ready < nodes.length ? 'warn' : 'good', ready / nodes.length),
        kube('서비스 · 파드', `${have} / ${want} Ready`, have < want ? `미준비: ${ws.filter(w => (w.ready ?? 0) < w.desired).map(w => w.name).join(', ')}` : `서비스 ${ws.length}개`, dead.length || have < want ? 'warn' : 'good', have / want),
        vol ? cell('저장소', `${(q * 100).toFixed(q < .1 ? 1 : 0)}% 사용`, late('resources', vol.name), q > .9 ? 'fault' : q > .8 ? 'warn' : 'good', q) : cell('저장소', gap('resources'), '사용량', 'unknown'));
    }});

  const RUN = {queued: '대기', running: '진행 중', stopping: '중지 중', succeeded: '성공', failed: '실패', skipped: '건너뜀', cancelled: '중지', busy: '서버 사용 중'}, MODEL = {anomaly: '이상 탐지', classifier: '결함 분류'};
  const ROLL = {canary: '카나리 시험 중', promoted: '승격', aborted: '승격 취소', rolled_back: '되돌림'};
  P.register('ops.events', {title: '최근 운영 이벤트', needs: ['recent', 'ops', 'lines', 'retrain'],
    draw(root, d, o) {
      const ev = [], add = (from, to, open, text, st) => { if (from) ev.push({at: Date.parse(to || from), from, to, open, text, st}); };
      for (const i of d.recent?.incidents || []) add(i.started_at, i.resolved_at, !i.resolved_at, `${i.title}${i.suspected?.[0] ? ` · 추정: ${i.suspected[0].replace(/\s*\(추정\)$/, '')}` : ''}`, i.severity === 'critical' ? 'fault' : 'warn');
      for (const g of d.ops?.gaps || []) add(g.since, g.until, false, `${lineName(g.line)} 수신 공백`, 'warn');
      for (const l of S.lines(d).lost) add(l.last_received || l.last_seen, null, true, `${l.name || l.line} 수신 끊김`, 'warn');
      for (const r of d.retrain?.rollouts || []) add(r.finished_at || r.started_at, null, false, `모델 ${ROLL[r.status] || r.status}`, '');
      ev.sort((a, b) => b.open - a.open || b.at - a.at);
      const day = t => Date.now() - Date.parse(t) > 72e6 ? `${new Date(t).toLocaleDateString('ko-KR', {timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric'})} ` : '';
      return h('div', {}, ['recent', 'ops'].some(k => old(o, k)) ? h('p', {className: 'noc-note', 'data-state': 'warn', textContent: '일부 기록을 읽지 못해 빠진 이벤트가 있을 수 있습니다.'}) : '',
        ev.length ? h('ul', {className: 'ops-events'}, ev.slice(0, 4).map(e => h('li', {'data-state': e.open ? e.st : e.to ? 'done' : null}, h('time', {textContent: `${day(e.from)}${clock(e.from, false)}`}), h('span', {textContent: e.text, title: e.text}), h('b', {textContent: e.open ? `진행 중 · ${span(ageOf(e.from))}` : e.to ? `해소 · ${span((Date.parse(e.to) - Date.parse(e.from)) / 1000)}` : ''}))))
          : h('p', {className: 'noc-note', textContent: o._state === 'loading' ? '불러오는 중' : o._state === 'failed' ? '이벤트를 읽지 못했습니다.' : '최근 이벤트 없음'}));
    }});

  // 카나리 배포 중과 끝난 뒤 DONE_SHOW 초 동안 '승격 · 롤백' 자리에 그린다. 위 = 정답을 아는 검증 사진 비교(시험을 시작할 수 있었던 근거), 아래 = 라인 검사가 운영 서버와 카나리 1대로 나뉘는 모습과 검사 수.
  // 값은 서버가 저장 · 계산한 것(retrain_canary.compare)을 그대로 쓴다. 라인 사진에는 정답이 없어 불량 비율 · 검사 시간은 넣지 않는다
  const DONE_SHOW = 1800, STEPS = ['검증', '시험', '결정', '반영'];
  function canary(r, R, stale, ms) {
    const done = r.status !== 'canary', out = r.status === 'aborted';
    const c = R.canary_live || r.result || {}, held = r.result?.holdout || c.holdout || {}, min = R.settings?.min_samples || 0, passed = r.status === 'promoted' || r.result?.verdict === 'passed', forced = !!r.result?.forced;
    const start = Date.parse(r.started_at), end = Date.parse(r.decide_at), left = (end - Date.now()) / 1000;
    const changed = [['detector', 'Detector'], ['classifier', 'Classifier']].filter(([k]) => r[`${k}_to`] && r[`${k}_to`] !== r[`${k}_from`]);
    const vers = side => changed.map(([k, name]) => `${name} v${r[`${k}_${side}`] ?? '?'}`).join(' · ');
    // 두 모델이 다 바뀌면 검사 수가 적은 쪽이 판단을 정하므로 적은 쪽을 보인다
    const count = side => { const n = changed.map(([k]) => c.models?.[k]?.[side]?.samples).filter(x => x != null); return n.length ? Math.min(...n) : 0; };
    // 반영 확인: 새 버전이 모델 서버에 올라왔는지. 조회 한 번에 서버 1대만 답하므로 대수는 적지 않는다
    const seen = changed.map(([k]) => ms?.find(x => x.key === (k === 'detector' ? 'anomaly' : k))?.serving_version), age = done ? ageOf(r.finished_at) : 0;
    const applied = seen.some(x => x == null) ? NO : changed.every(([k], i) => seen[i] === r[`${k}_to`]) ? '적용 확인' : age < 300 ? '적용 중' : '확인 필요';
    // 지금 단계(0~3). 취소는 관리자가 결정에서 멈춘 것과 시험에서 기준 미달인 것을 나눈다
    const at = r.status === 'promoted' ? 4 : passed ? 2 : 1;
    const steps = h('ol', {className: 'ops-canary-steps'}, ...STEPS.map((name, i) => h('li', {'data-step': i < at ? 'done' : i === at ? (out ? 'stop' : 'now') : 'todo', textContent: name})));
    const lane = (side, name, ver) => { const n = count(side), need = !passed && n < min;
      return h('div', {className: 'ops-canary-lane', 'data-lane': side}, h('span', {}, h('b', {textContent: name}), h('small', {textContent: ver})),
        h('span', {}, h('b', {textContent: `${num(n, 0)}건`}), h('small', {textContent: need ? `${num(min, 0)}건 필요` : '검사 수 충분'}))); };
    const marks = [['detector', 'missed', '놓친 불량'], ['detector', 'false_alarms', '잘못 본 정상'], ['classifier', 'wrong_type', '틀린 유형']].filter(([k, f]) => held[k]?.canary?.[f] != null)
      .map(([k, f, name]) => h('span', {}, h('small', {textContent: name}), h('b', {textContent: `${held[k].stable[f]} → ${held[k].canary[f]}장`})));
    const moving = R.traffic_1m > 0, wire = (d, on) => svgEl('path', {d, class: 'ops-wire', 'data-on': String(on), style: `animation-delay:-${Date.now() % 900}ms`});   // 다시 그려도 흐름이 끊겨 보이지 않게 시각에 맞춘다
    if (done) return h('li', {className: 'ops-canary', 'data-state': out || applied === '확인 필요' ? 'warn' : 'good'}, h('span', {textContent: '카나리 배포'}), h('b', {textContent: out ? '반영 안 함' : '운영 반영 완료'}),
      h('small', {textContent: [since(r.finished_at), stale ? '이전 값' : ''].filter(Boolean).join(' · ')}), steps,
      h('div', {className: 'ops-canary-map'}, h('small', {textContent: '라인 검사'}), svgEl('svg', {viewBox: '0 0 40 80', preserveAspectRatio: 'none', 'aria-hidden': 'true'}, wire('M0 40 H40', moving)),
        h('div', {}, h('div', {className: 'ops-canary-lane', 'data-lane': 'all'}, h('span', {}, h('b', {textContent: '운영 서버'}), h('small', {textContent: vers(out ? 'from' : 'to')})),
          h('span', {title: out ? '' : '모델 서버가 새 버전을 올렸는지 확인한 결과입니다. 한 번에 1대씩 확인합니다.'}, h('b', {textContent: out ? '그대로' : applied}), h('small', {textContent: out ? '변경 없음' : `이전 ${changed.map(([k]) => `v${r[`${k}_from`] ?? '?'}`).join(' · ')}`}))))),
      out && r.reason ? h('small', {className: 'ops-canary-why', textContent: r.reason, title: r.reason}) : '');
    return h('li', {className: 'ops-canary', 'data-state': forced ? 'warn' : passed ? 'good' : 'model'}, h('span', {textContent: '카나리 배포'}), h('b', {textContent: passed ? '운영 반영 대기' : left > 0 ? '시험 중' : '판단 중'}),
      h('small', {textContent: [forced ? '강제 시험' : '', passed ? '관리자 결정' : left > 0 ? `판단까지 ${span(left)}` : '', stale ? '이전 값' : ''].filter(Boolean).join(' · ')}), steps,
      marks.length ? h('div', {className: 'ops-canary-marks', title: '학습에 쓰지 않은, 정답을 아는 사진을 두 모델이 똑같이 판정한 결과 (운영 → 새 모델)'}, h('small', {textContent: '검증 사진 (운영 → 새 모델)'}), ...marks) : '',
      h('div', {className: 'ops-canary-map'}, h('small', {textContent: '라인 검사'}), svgEl('svg', {viewBox: '0 0 40 80', preserveAspectRatio: 'none', 'aria-hidden': 'true'}, wire('M0 40 C22 40 14 20 40 20', moving), wire('M0 40 C22 40 14 60 40 60', moving && !passed)),
        h('div', {}, lane('stable', '운영 서버', vers('from')), lane('canary', '카나리 1대', passed ? '시험 끝' : vers('to')))),
      passed ? '' : meter('canary', (Date.now() - start) / (end - start)));
  }

  P.register('ops.ml', {title: '모델 · 운영 상태', needs: ['training', 'trainingJobs', 'retrain', 'automation', 'k8s'],
    draw(root, d, o) {
      if (k8sOn(d.k8s) && !o.k8s) queueMicrotask(() => o._set({k8s: true}));
      const ms = d.training?.models?.status === 'ok' ? d.training.models.models || [] : null, gap = k => o._states?.[k] === 'loading' ? '확인 중' : NO;
      const cell = (name, text, sub, state) => h('li', {'data-state': state || null}, h('span', {textContent: name}), h('b', {textContent: text}), sub ? h('small', {textContent: sub}) : '');
      const model = (name, key) => { const m = ms?.find(x => x.key === key), v = m?.aliases?.champion?.version ?? m?.serving_version, trial = roll?.status === 'canary' && m?.serving_version === roll[`${key === 'anomaly' ? 'detector' : key}_to`], off = m?.serving_in_sync === false && !trial;   // 시험 중에는 카나리 서버가 답한 새 버전을 불일치로 적지 않는다
        return m ? cell(name, v != null ? `v${v}` : '운영 모델 없음', off ? `서버에 적재된 버전 v${m.serving_version ?? '?'}` : v != null ? '운영 모델' : '', off ? 'warn' : v != null ? 'model' : '') : cell(name, gap('training')); };
      const jobs = Array.isArray(d.trainingJobs) ? [...d.trainingJobs].sort((a, b) => Date.parse(b.finished_at || b.started_at) - Date.parse(a.finished_at || a.started_at)) : null, job = jobs?.[0];
      const roll = d.retrain?.rollouts && [...d.retrain.rollouts].sort((a, b) => Date.parse(b.finished_at || b.started_at) - Date.parse(a.finished_at || a.started_at))[0];
      const A = d.automation, hist = A?.history || [], fails = hist.filter(x => /fail|error/i.test(x.state || x.status || '')).length;
      return h('ul', {className: 'ops-ml'}, model('Detector', 'anomaly'), model('Classifier', 'classifier'),
        job ? cell('재학습 작업', RUN[job.status] || job.status, `${MODEL[job.model] || job.model} · ${since(job.finished_at || job.started_at)}`, job.status === 'failed' ? 'warn' : job.status === 'succeeded' ? 'good' : '') : cell('재학습 작업', jobs ? '기록 없음' : gap('trainingJobs')),
        roll && (roll.status === 'canary' || (['promoted', 'aborted'].includes(roll.status) && ageOf(roll.finished_at) < DONE_SHOW)) ? canary(roll, d.retrain, old(o, 'retrain'), ms) : roll ? cell('승격 · 롤백', ROLL[roll.status] || roll.status, since(roll.finished_at || roll.started_at), roll.status === 'aborted' ? 'warn' : '') : cell('승격 · 롤백', d.retrain?.rollouts ? '기록 없음' : d.retrain ? '이 환경에 없음' : gap('retrain')),
        A ? cell('자동화 실패', `${fails}건`, `최근 실행 ${hist.length}건 중`, fails ? 'warn' : '') : cell('자동화 실패', k8sOn(d.k8s) ? gap('automation') : '이 환경에 없음'));
    }});
})();
