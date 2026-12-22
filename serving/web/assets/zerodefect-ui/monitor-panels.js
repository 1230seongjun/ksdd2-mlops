// 모니터링 패널 공통 모듈: 지정한 DOM 컨테이너에 패널 하나를 독립적으로 그린다 (모니터링 화면 · LLM 화면 등에서 같이 쓴다).
//
//   const panel = ZeroDefectMonitorPanels.render('production.quality-trend', container, {line: 'line-1', trendMinutes: 180});
//   panel.update({line: 'all'});      // 외부 옵션 변경 (라인 · 조회 기간 · 강조 대상)
//   panel.snapshot();                 // 지금 그려진 데이터 스냅샷 (LLM 설명이 같은 시점 값을 쓰도록)
//   panel.anchor('outcome.defect');   // 이 패널 안의 data-anchor 요소 (번호 표시 · 강조 위치)
//   panel.unmount();                  // 조회 · 이벤트 · 관찰자 정리
//
// 데이터: 기존 조회 API만 (GET /api/lines, /api/lines/metrics). 같은 조건의 패널끼리는 조회 하나를 나눠 쓰고(구독 수 기준),
// 화면에 보이지 않는 패널(숨김 · 화면 밖)은 구독을 끊는다. 조회 결과를 바꾸는 요청(쓰기)은 하지 않는다.
// 상태값: loading(최초) · ok · stale(마지막 성공이 주기 3배 넘음) · failed(조회 실패, 이전 값 유지) · uncollected(값 없음 ≠ 0)
window.ZeroDefectMonitorPanels = (() => {
  const Q = window.ZeroDefectQuery;
  const LINE_COLORS = ['var(--blue)', 'var(--error-ink)', 'var(--untyped-ink)', 'var(--normal-ink)', 'var(--muted)'];
  const fmtTime = t => new Date(t).toLocaleTimeString('ko-KR', {timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hour12: false});
  const fmtAgo = sec => sec == null ? '—' : sec < 90 ? `${Math.round(sec)}초` : sec < 5400 ? `${Math.round(sec / 60)}분` : sec < 172800 ? `${Math.round(sec / 3600)}시간` : `${Math.round(sec / 86400)}일`;
  const pct = (n, d, digits = 1) => d ? `${(100 * n / d).toFixed(digits)}%` : '—';
  const h = (tag, props = {}, ...kids) => { const e = document.createElement(tag); for (const [k, v] of Object.entries(props)) { if (v == null) continue; if (k in e && !k.startsWith('data') && k !== 'role') e[k] = v; else e.setAttribute(k, v); } e.append(...kids.flat().filter(x => x != null && x !== '')); return e; };
  const svgEl = (tag, attrs = {}) => { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };

  // ---------------------------------------------------------------- 공유 스냅샷 (조건별 조회 1개, 구독 수로 시작 · 정지)
  const SOURCES = {
    lines: {url: () => '/api/lines', interval: 10000},
    metrics: {url: o => `/api/lines/metrics?${new URLSearchParams({...(o.line && o.line !== 'all' ? {line: o.line} : {}), trend_minutes: String(o.trendMinutes || 60)})}`, interval: 15000},
  };
  const feeds = new Map();
  function feed(kind, opts) {
    const url = SOURCES[kind].url(opts), key = `${kind} ${url}`;
    let f = feeds.get(key);
    if (!f) {
      f = {key, url, interval: SOURCES[kind].interval, subs: new Set(), state: 'loading', data: null, at: null, error: null};
      f.poll = Q.poll({interval: () => f.interval, resume: true, read: signal => Q.json(url, {signal}),
        success(body) { f.data = body; f.at = Date.now(); f.state = 'ok'; f.error = null; for (const s of f.subs) s(); },
        failure(e) { f.state = 'failed'; f.error = e?.message || '조회 실패'; for (const s of f.subs) s(); }});
      feeds.set(key, f);
    }
    return f;
  }
  function subscribe(kind, opts, fn) {
    const f = feed(kind, opts), target = fn;
    fn = () => target();   // 구독마다 다른 함수 (같은 패널이 옛 · 새 구독을 잠시 같이 가질 때 Set 에서 섞이지 않게)
    f.subs.add(fn); if (f.subs.size === 1) f.poll.start();
    if (f.data || f.state === 'failed') queueMicrotask(fn);
    // 구독이 없으면 조회만 멈추고 마지막 값은 둔다 (라인을 바꿨다 돌아와도 빈 화면 없이 이전 값 + 상태 표시). 조건 수는 라인 × 기간이라 작다
    return {f, off() { f.subs.delete(fn); if (!f.subs.size) f.poll.stop(); }};
  }
  const stateOf = f => !f ? 'loading' : f.state === 'ok' && f.at && Date.now() - f.at > 3 * f.interval ? 'stale' : f.state;
  const STATE_TEXT = {loading: '불러오는 중', ok: '수집됨', stale: '오래된 데이터', failed: '조회 실패 · 마지막 값', uncollected: '미수집'};

  // ---------------------------------------------------------------- 패널 정의 (needs = 쓰는 조회, draw = 그리기)
  const PANELS = {};
  const scopeLines = (lines, line) => (lines?.lines || []).filter(l => !line || line === 'all' || l.line === line);

  // 생산 KPI: 같은 /api/lines 응답 하나로 계산 (검사 · 불량률 = 최근 N분, 판정 대기 = 최근 24시간)
  PANELS['production.kpi'] = {
    title: '생산 현황', needs: ['lines', 'metrics'],
    draw(root, {lines, metrics}, o) {
      const ls = scopeLines(lines, o.line), w = lines?.window_minutes ?? 10;
      const sum = k => ls.reduce((n, l) => n + (l[k] || 0), 0);
      const processed = sum('processed'), defects = sum('defects'), reviews = sum('reviews');
      const pend = (metrics?.pending || []).filter(p => !o.line || o.line === 'all' || p.line === o.line);
      const oldest = pend.map(p => p.oldest_at).filter(Boolean).sort()[0];
      const running = ls.filter(l => l.state === 'running').length, beat = ls.filter(l => l.heartbeat_fresh).length;
      const beatKnown = ls.some(l => 'heartbeat_at' in l);
      const cell = (anchor, label, value, sub, tone = '') => h('div', {className: 'mp-kpi', 'data-anchor': anchor, 'data-tone': tone},
        h('span', {className: 'mp-kpi-label', textContent: label}), h('strong', {textContent: value}), h('small', {textContent: sub}));
      return h('div', {className: 'mp-kpis'},
        cell('kpi.processed', `검사 · ${w}분`, lines ? `${processed}건` : '—', lines ? `불량 ${defects}건 · 정상·판정 대기 포함` : STATE_TEXT[o._state]),
        cell('kpi.defect-rate', `불량률 · ${w}분`, lines ? (processed ? pct(defects, processed) : '처리 없음') : '—', '확정 불량 ÷ 수신 전체 (판정 대기 포함)', defects ? 'fault' : ''),
        cell('kpi.pending', '판정 대기 · 24시간', lines ? `${reviews}건` : '—', oldest ? `최장 대기 ${fmtAgo((Date.now() - Date.parse(oldest)) / 1000)} (전체 대기 기준)` : '미분류 + 재검토', reviews ? 'warn' : ''),
        cell('kpi.intake', '수신 · 상태 보고', lines ? `${running} / ${ls.length}` : '—', beatKnown ? `상태 보고 ${beat}/${ls.length} · 90초 이내` : '상태 보고 미수집', running ? 'ok' : ''));
    },
    snapshot: ({lines, metrics}, o) => ({lines: scopeLines(lines, o.line).map(({line, processed, defects, reviews, state, heartbeat_fresh, effective_mode}) => ({line, processed, defects, reviews, state, heartbeat_fresh, effective_mode})), pending: metrics?.pending}),
  };

  // 라인별 불량률 추세: /api/lines/metrics trend (구간별 정상 · 불량 · 판정 대기 건수). 불량률 = 불량 ÷ 구간 전체
  PANELS['production.quality-trend'] = {
    title: '라인별 불량률 추세', needs: ['metrics'],
    draw(root, {metrics}, o) {
      const pts = metrics?.trend?.points || [];
      if (!metrics) return h('p', {className: 'mp-empty', textContent: STATE_TEXT[o._state]});
      const byLine = new Map();
      for (const p of pts) { if (!byLine.has(p.line)) byLine.set(p.line, []); byLine.get(p.line).push(p); }
      const lines = [...byLine.keys()].sort((a, b) => a.length - b.length || a.localeCompare(b));
      const bucket = metrics.trend.bucket_minutes * 60000, end = Math.floor(Date.parse(metrics.generated_at) / bucket) * bucket, start = end - metrics.trend.minutes * 60000 + bucket;
      const W = 640, H = 200, L = 40, R = 12, T = 10, B = 26, iw = W - L - R, ih = H - T - B;
      const rates = pts.filter(p => p.total).map(p => p.defect / p.total);
      const max = Math.max(0.2, Math.ceil(Math.max(0, ...rates) * 5) / 5);   // 20% 단위 → 눈금 4칸이 5 · 10 · 15 · 25% 의 정수 간격
      const x = t => L + iw * (t - start) / Math.max(1, end - start), y = r => T + ih * (1 - r / max);
      const svg = svgEl('svg', {viewBox: `0 0 ${W} ${H}`, class: 'mp-chart', role: 'img', 'aria-label': `라인별 불량률 추세 · 최근 ${metrics.trend.minutes}분 · ${metrics.trend.bucket_minutes}분 구간`});
      for (let i = 0; i <= 4; i++) {
        const yy = T + ih * i / 4; svg.append(svgEl('line', {x1: L, x2: W - R, y1: yy, y2: yy, class: i === 4 ? 'mp-axis' : 'mp-grid'}));
        const tx = svgEl('text', {x: L - 6, y: yy + 3, 'text-anchor': 'end'}); tx.textContent = `${Math.round(100 * max * (1 - i / 4))}%`; svg.append(tx);
      }
      for (const [i, t] of [[0, start], [1, (start + end) / 2], [2, end]]) { const tx = svgEl('text', {x: x(t), y: H - 6, 'text-anchor': ['start', 'middle', 'end'][i]}); tx.textContent = fmtTime(t); svg.append(tx); }
      const legend = h('div', {className: 'mp-legend'});
      lines.forEach((ln, i) => {
        const c = LINE_COLORS[i % LINE_COLORS.length], series = byLine.get(ln).filter(p => p.total);
        const mark = o.line && o.line !== 'all' && o.line !== ln;
        const g = svgEl('g', {'data-anchor': `chart.quality.${ln}`, opacity: mark ? '.3' : '1'});
        if (series.length > 1) g.append(svgEl('polyline', {points: series.map(p => `${x(Date.parse(p.at))},${y(p.defect / p.total)}`).join(' '), fill: 'none', stroke: c, 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke'}));
        series.forEach((p, j) => {
          const dot = svgEl('circle', {cx: x(Date.parse(p.at)), cy: y(p.defect / p.total), r: 3, fill: c, 'data-anchor': j === series.length - 1 ? `chart.quality.${ln}.last` : `chart.quality.${ln}.${p.at}`});
          const tt = svgEl('title'); tt.textContent = `${ln} · ${fmtTime(p.at)} · 불량 ${p.defect}/${p.total}건 (${pct(p.defect, p.total)}) · 판정 대기 ${p.pending}건`; dot.append(tt); g.append(dot);
        });
        svg.append(g);
        legend.append(h('span', {}, h('i', {style: `background:${c}`}), `${ln} ${series.length ? '' : '(기록 없음)'}`));
      });
      const lastAll = lines.flatMap(ln => byLine.get(ln).slice(-1)).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
      if (lastAll) svg.querySelector(`[data-anchor="chart.quality.${lastAll.line}.last"]`)?.setAttribute('data-anchor-alt', 'chart.quality.last');
      if (!pts.length) { const tx = svgEl('text', {x: W / 2, y: H / 2, 'text-anchor': 'middle'}); tx.textContent = '이 기간에 검사 기록 없음'; svg.append(tx); }
      return h('div', {}, legend, svg, h('p', {className: 'mp-note', textContent: `불량 ÷ 구간 검사 전체 (판정 대기 포함) · ${metrics.trend.bucket_minutes}분 구간 · 검사 없는 구간은 점 없음`}));
    },
    snapshot: ({metrics}) => metrics ? {trend: metrics.trend} : null,
  };

  // 판정 대기: 미분류(2차 분류 결과 없음) · 재검토(분류는 됐으나 위치 · 유형 불확실) 사유와 최장 대기
  PANELS['production.pending'] = {
    title: '판정 대기', needs: ['metrics'],
    draw(root, {metrics}, o) {
      if (!metrics) return h('p', {className: 'mp-empty', textContent: STATE_TEXT[o._state]});
      const ps = (metrics.pending || []).filter(p => !o.line || o.line === 'all' || p.line === o.line);
      const u = ps.reduce((n, p) => n + p.untyped, 0), r = ps.reduce((n, p) => n + p.review, 0), d = ps.reduce((n, p) => n + p.last_24h, 0);
      const oldest = ps.map(p => p.oldest_at).filter(Boolean).sort()[0];
      const total = u + r;
      const bar = h('div', {className: 'mp-bar', role: 'img', 'aria-label': `미분류 ${u}건 · 재검토 ${r}건`},
        h('span', {className: 'mp-bar-untyped', style: `width:${total ? 100 * u / total : 0}%`}), h('span', {className: 'mp-bar-review', style: `width:${total ? 100 * r / total : 0}%`}));
      const row = (anchor, k, v, note) => h('div', {className: 'mp-row', 'data-anchor': anchor}, h('span', {textContent: k}), h('b', {textContent: v}), note ? h('small', {textContent: note}) : '');
      return h('div', {},
        h('div', {className: 'mp-total', 'data-anchor': 'pending.total'}, h('strong', {textContent: `${total}건`}), h('small', {textContent: `전체 대기 · 그중 최근 24시간 ${d}건`})),
        bar,
        row('pending.untyped', '미분류', `${u}건`, '이상 후보인데 2차 분류 결과 없음 (분류 실패 · 모델 없음)'),
        row('pending.review', '재검토', `${r}건`, '분류는 됐으나 결함 위치 없음 · 유형 미확정'),
        row('pending.oldest', '최장 대기', oldest ? fmtAgo((Date.now() - Date.parse(oldest)) / 1000) : '없음', oldest ? `${new Date(oldest).toLocaleString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false})}부터` : ''),
        h('p', {className: 'mp-note', textContent: '작업자 최종 판정 전 상태 · 정상/불량 결과와 합산하지 않음 · 판정은 이미지 검사 화면에서'}));
    },
    snapshot: ({metrics}, o) => metrics ? {pending: (metrics.pending || []).filter(p => !o.line || o.line === 'all' || p.line === o.line)} : null,
  };

  // ---------------------------------------------------------------- 마운트
  let seq = 0;
  function render(key, container, options = {}) {
    const def = PANELS[key];
    if (!def) throw new Error(`알 수 없는 패널: ${key}`);
    const id = `zp-${++seq}`;
    let opts = {line: 'all', trendMinutes: 60, ...options}, subs = [], visible = false, alive = true, lastSig = '';
    const root = h('section', {className: 'mp-panel', 'data-panel': key, 'aria-labelledby': `${id}-t`});
    const status = h('small', {className: 'mp-status', role: 'status'});
    const head = h('div', {className: 'mp-head'}, h('h4', {id: `${id}-t`, textContent: options.title || def.title}), status);
    const tools = h('div', {className: 'mp-tools'});
    const body = h('div', {className: 'mp-body'});
    if (key === 'production.quality-trend') {
      for (const [m, t] of [[60, '60분'], [180, '3시간']]) tools.append(h('button', {type: 'button', className: 'mp-seg', 'data-minutes': String(m), textContent: t, onclick: () => update({trendMinutes: m})}));
    }
    root.append(head, tools, body); container.append(root);
    const data = () => Object.fromEntries(subs.map(s => [s.kind, s.sub.f.data]));
    const state = () => { const st = subs.map(s => stateOf(s.sub.f)); return st.includes('failed') ? 'failed' : st.includes('loading') ? 'loading' : st.includes('stale') ? 'stale' : 'ok'; };
    function draw() {
      if (!alive) return;
      const d = data(), st = state();
      const at = Math.max(0, ...subs.map(s => s.sub.f.at || 0));
      status.textContent = `${STATE_TEXT[st]}${at ? ` · ${fmtTime(at)} 기준` : ''}`; status.dataset.state = st;
      root.dataset.state = st;
      for (const b of tools.querySelectorAll('[data-minutes]')) b.setAttribute('aria-pressed', String(Number(b.dataset.minutes) === opts.trendMinutes));
      // 같은 데이터 · 옵션이면 다시 만들지 않는다
      const sig = JSON.stringify([opts.line, opts.trendMinutes, st, subs.map(s => s.sub.f.at)]);
      if (sig === lastSig) return; lastSig = sig;
      body.replaceChildren(def.draw(body, d, {...opts, _state: st}));
      if (opts.highlight) anchor(opts.highlight)?.setAttribute('data-highlight', 'true');
    }
    function connect() { const old = subs; subs = def.needs.map(kind => ({kind, sub: subscribe(kind, opts, draw)})); for (const s of old) s.sub.off(); lastSig = ''; draw(); }   // 새 구독 먼저, 옛 구독은 뒤에 끊는다
    function disconnect() { for (const s of subs) s.sub.off(); subs = []; }
    // 보일 때만 구독 (숨김 탭 · 접힌 영역 · 화면 밖이면 조회를 멈춘다)
    const io = new IntersectionObserver(([e]) => { const v = e.isIntersecting; if (v === visible) return; visible = v; v ? connect() : disconnect(); }, {rootMargin: '200px 0px'});
    io.observe(root);   // rootMargin: 바로 아래 패널은 스크롤 전에 미리 읽는다
    function update(next = {}) {
      const before = def.needs.map(k => SOURCES[k].url(opts)).join();
      opts = {...opts, ...next};
      const after = def.needs.map(k => SOURCES[k].url(opts)).join();
      if (before !== after && visible) connect(); else { lastSig = ''; draw(); }
    }
    function anchor(name) { return root.querySelector(`[data-anchor="${CSS.escape(name)}"], [data-anchor-alt="${CSS.escape(name)}"]`); }
    function unmount() { alive = false; io.disconnect(); disconnect(); root.remove(); }
    return {key, root, update, anchor, unmount,
      anchors: () => [...root.querySelectorAll('[data-anchor]')].map(e => e.getAttribute('data-anchor')),
      snapshot: () => ({panel: key, options: {line: opts.line, trendMinutes: opts.trendMinutes}, state: state(),
        fetched_at: new Date(Math.max(0, ...subs.map(s => s.sub.f.at || 0)) || Date.now()).toISOString(),
        sources: subs.map(s => s.sub.f.url), data: def.snapshot ? def.snapshot(data(), opts) : null})};
  }
  // 패널 밖 화면(공정도 단계 지표 등)이 같은 스냅샷을 쓰도록 조회만 구독한다: {off(), data(), state()}
  function watch(kind, opts, fn) { const s = subscribe(kind, opts, () => fn(s.f.data, stateOf(s.f))); return {off: s.off, data: () => s.f.data, state: () => stateOf(s.f)}; }
  return {render, watch, keys: () => Object.keys(PANELS), _feeds: () => [...feeds.values()].map(f => ({url: f.url, subscribers: f.subs.size}))};
})();
