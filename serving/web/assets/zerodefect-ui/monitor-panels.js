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
  const svgEl = (tag, attrs = {}, ...kids) => { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); e.append(...kids); return e; };

  // 데이터 약속(docs/monitoring-panel-contract.md 2.2) 항목: 값이 없으면(null) 0 으로 채우지 않고 missing 으로 둔다
  // source: collected(실측) · missing(미수집 · 호출 없음) · stale(오래된 값) · error(조회 실패, 마지막 값 유지) · example(예시)
  const item = (value, unit, source, observedAt, period, extra) => ({value: value ?? null, unit, source: value == null && source === 'collected' ? 'missing' : source,
    observed_at: observedAt || null, period, ...(extra || {})});

  // ---------------------------------------------------------------- 공유 스냅샷 (조건별 조회 1개, 구독 수로 시작 · 정지)
  const SOURCES = {
    lines: {url: () => '/api/lines', interval: 10000},
    metrics: {url: o => `/api/lines/metrics?${new URLSearchParams({...(o.line && o.line !== 'all' ? {line: o.line} : {}), trend_minutes: String(o.trendMinutes || 60)})}`, interval: 15000},
    metricsDay: {url: () => '/api/lines/metrics?trend_minutes=1440', interval: 60000},   // 이전 24시간 평균 (생산라인 보기)
    // 인프라 (관리자 API). noc.js 의 같은 주소 조회와 하나를 나눠 쓴다 (poll() 참조)
    overview: {url: () => '/api/monitoring/overview', interval: 10000},
    incidents: {url: () => '/api/monitoring/incidents?status=open', interval: 15000},
    recent: {url: () => '/api/monitoring/incidents?limit=5', interval: 30000},
    incident: {url: o => o.incident ? `/api/monitoring/incidents/${encodeURIComponent(o.incident)}` : null, interval: 30000},
    resources: {url: () => '/api/monitoring/resources', interval: 15000},
    k8s: {url: () => '/api/monitoring/kubernetes', interval: 15000},
    models: {url: () => '/api/models', interval: 30000},
    alertRules: {url: () => '/api/monitoring/alert-rules', interval: 30000},
    resilience: {url: () => '/api/monitoring/resilience', interval: 15000},
    // OPS 통합 관제 (재학습 · 승격 · 자동화). worker04 는 Kubernetes 환경에서만 있는 API 라 아닌 곳에서는 부르지 않는다
    retrain: {url: () => '/api/retrain/overview', interval: 30000},
    training: {url: () => '/api/training/overview', interval: 60000},
    trainingJobs: {url: () => '/api/training/jobs', interval: 30000},
    ops: {url: () => '/api/monitoring/ops', interval: 5000},
    trend: {url: () => '/api/monitoring/trend', interval: 30000},
    automation: {url: o => o.k8s ? '/api/automation/worker04' : null, interval: 30000},
  };
  const feeds = new Map();
  function feed(kind, opts) { return feedUrl(SOURCES[kind].url(opts), SOURCES[kind].interval); }
  function feedUrl(url, interval) {
    const key = url || 'none';
    let f = feeds.get(key);
    if (!url) { f ||= {key, url, interval, subs: new Set(), state: 'uncollected', data: null, at: null, error: null, poll: {start() {}, stop() {}, refresh() {}}}; feeds.set(key, f); return f; }
    if (!f) {
      f = {key, url, interval, subs: new Set(), state: 'loading', data: null, at: null, error: null};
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
  // 화면 코드(noc.js)용: ZeroDefectQuery.poll 과 같은 모양 {start, stop, refresh, reset}. 같은 주소면 패널과 조회 하나를 나눠 쓴다
  function poll({url, interval, success, failure}) {
    const f = feedUrl(url, interval);
    let on = null, seen = 0;
    const fn = () => { if (f.state === 'failed') failure?.(f.error); else if (f.at && f.at !== seen) { seen = f.at; success?.(f.data); } };
    return {start() { if (on) return; on = fn; f.subs.add(on); if (f.subs.size === 1) f.poll.start(); if (f.data) queueMicrotask(fn); },
      stop() { if (!on) return; f.subs.delete(on); on = null; if (!f.subs.size) f.poll.stop(); },
      refresh() { f.poll.refresh?.(); }, reset() { seen = 0; }};
  }
  const stateOf = f => !f ? 'loading' : f.state === 'ok' && f.at && Date.now() - f.at > 3 * f.interval ? 'stale' : f.state;
  const STATE_TEXT = {loading: '불러오는 중', ok: '수집됨', stale: '오래된 데이터', failed: '조회 실패 · 마지막 값', uncollected: '미수집'};

  // ---------------------------------------------------------------- 패널 정의 (needs = 쓰는 조회, draw = 그리기)
  const PANELS = {};
  // 관련 화면 링크: 검사 이력 탭이 있고(권한) 부르는 쪽이 links:false 를 주지 않았을 때만. 조회 조건(라인 · 기간 · 상태)을 그대로 넘긴다
  const histLink = (o, text, q) => o.links === false || document.querySelector('[data-tab="history"]')?.hidden !== false ? ''
    : h('button', {type: 'button', className: 'mp-link', textContent: `${text} →`, onclick: () => openHistory(q)});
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
      // compact: 생산라인 화면 제목 줄용 짧은 보조 문구 (전체 설명은 title). 다른 화면은 기존 문구 그대로
      const cell = (anchor, label, value, sub, tone = '', short = sub) => h('div', {className: 'mp-kpi', 'data-anchor': anchor, 'data-tone': tone, title: `${label} · ${sub}`},
        h('span', {className: 'mp-kpi-label', textContent: label}), h('strong', {textContent: value}), h('small', {textContent: o.compact ? short : sub}));
      return h('div', {className: 'mp-kpis'},
        cell('kpi.processed', `검사 · ${w}분`, lines ? `${processed}건` : '—', lines ? `불량 ${defects}건 · 정상·판정 대기 포함` : STATE_TEXT[o._state], '', lines ? `불량 ${defects}건` : STATE_TEXT[o._state]),
        cell('kpi.defect-rate', `불량률 · ${w}분`, lines ? (processed ? pct(defects, processed) : '처리 없음') : '—', '확정 불량 ÷ 수신 전체 (판정 대기 포함)', defects ? 'fault' : '', '불량 ÷ 수신 전체'),
        cell('kpi.pending', '판정 대기 · 24시간', lines ? `${reviews}건` : '—', oldest ? `최장 대기 ${fmtAgo((Date.now() - Date.parse(oldest)) / 1000)} (전체 대기 기준)` : '미분류 + 재검토', reviews ? 'warn' : '', oldest ? `최장 ${fmtAgo((Date.now() - Date.parse(oldest)) / 1000)}` : '미분류 + 재검토'),
        cell('kpi.intake', o.compact ? `최근 수신 라인 · ${w}분` : '수신 · 상태 보고', lines ? `${running} / ${ls.length}` : '—', beatKnown ? `상태 보고 ${beat}/${ls.length} · 90초 이내` : '상태 보고 미수집', running ? 'ok' : '', beatKnown ? `상태 보고 ${beat}/${ls.length} · 90초` : '상태 보고 미수집'));
    },
    items({lines}, o, src) {
      const ls = scopeLines(lines, o.line), w = lines?.window_minutes ?? 10, sum = k => ls.reduce((n, l) => n + (l[k] || 0), 0);
      const at = src.at('lines'), s = src('lines');
      return {
        'kpi.processed': item(lines && sum('processed'), '건', s, at, `${w}m`),
        'kpi.defect-rate': item(lines && sum('processed') ? sum('defects') / sum('processed') : null, 'ratio', lines && !sum('processed') ? 'missing' : s, at, `${w}m`),
        'kpi.pending': item(lines && sum('reviews'), '건', s, at, '24h'),
        'kpi.intake': item(lines && ls.filter(l => l.state === 'running').length, '라인', s, at, `${w}m`),
        'kpi.heartbeat': item(lines && ls.some(l => 'heartbeat_at' in l) ? ls.filter(l => l.heartbeat_fresh).length : null, '라인', lines && !ls.some(l => 'heartbeat_at' in l) ? 'missing' : s, at, '90s'),
      };
    },
    snapshot: ({lines, metrics}, o) => ({lines: scopeLines(lines, o.line).map(({line, processed, defects, reviews, state, heartbeat_fresh, effective_mode}) => ({line, processed, defects, reviews, state, heartbeat_fresh, effective_mode})), pending: metrics?.pending}),
  };

  // 라인별 불량률 추세: /api/lines/metrics trend (구간별 정상 · 불량 · 판정 대기 건수). 불량률 = 불량 ÷ 구간 전체
  // 좌표 기준 (TX03 최종): 서버는 created_at >= generated_at - minutes 인 기록을 floor(epoch / bucket) 구간으로 묶는다
  // → 첫 구간 시작 = floor((generated_at - minutes) / bucket), 마지막 = floor(generated_at / bucket). 둘 다 plot 안쪽 끝에 놓인다
  // (이전: start = end - minutes + bucket 으로 한 구간 늦게 잡아 첫 구간 점이 Y축 · 카드 왼쪽 밖(x < 0)에 그려졌다)
  const trendDomain = m => {
    const bucket = m.trend.bucket_minutes * 60000, gen = Date.parse(m.generated_at);
    return {bucket, start: Math.floor((gen - m.trend.minutes * 60000) / bucket) * bucket, end: Math.floor(gen / bucket) * bucket};
  };
  // 연속 구간끼리만 잇는다: 검사 0건 구간은 응답에 없다(=결측) → 0% 로 채우거나 결측을 건너 선을 잇지 않는다
  const trendSegments = (series, bucket) => {
    const out = []; let cur = [];
    for (const p of series) { if (cur.length && p.t - cur[cur.length - 1].t > bucket + 1000) { out.push(cur); cur = []; } cur.push(p); }
    if (cur.length) out.push(cur);
    return out;
  };
  PANELS['production.quality-trend'] = {
    title: '라인별 불량률 추세', needs: ['metrics'], fluid: true,   // fluid: 컨테이너 폭이 바뀌면 같은 데이터로 다시 그린다 (글자 · 점 크기 고정)
    draw(root, {metrics}, o) {
      if (!metrics) return h('p', {className: 'mp-empty', textContent: STATE_TEXT[o._state]});
      let {bucket, start, end} = trendDomain(metrics);
      let all = metrics.trend?.points || [];
      // whole: 시간이 다 차지 않은 처음 · 마지막 구간을 뺀다 (검사 1건으로 0% · 100% 가 되는 점)
      if (o.whole) { all = all.filter(p => { const t = Date.parse(p.at); return t > start && t < end; }); start += bucket; end -= bucket; }
      // 조회 계약 밖 표본(시계 오차 등)은 그리지 않고 개수만 알린다 — 축 밖으로 밀어 넣거나 끝에 붙이지 않는다
      const pts = all.filter(p => { const t = Date.parse(p.at); return t >= start && t <= end; }), outside = all.length - pts.length;
      const byLine = new Map();
      for (const p of pts) { if (!byLine.has(p.line)) byLine.set(p.line, []); byLine.get(p.line).push({...p, t: Date.parse(p.at)}); }
      for (const arr of byLine.values()) arr.sort((a, b) => a.t - b.t);
      const lines = [...byLine.keys()].sort((a, b) => a.length - b.length || a.localeCompare(b));
      // viewBox = 실제 표시 폭 (확대 · 축소 없이 1:1) → 넓은 카드에서 축 글자가 커지거나 좁은 화면에서 작아지지 않는다
      const W = Math.round(Math.min(1600, Math.max(200, root.clientWidth || 640))), H = W < 480 ? 180 : 210;
      const L = 40, R = 14, T = 12, B = 24, PX = 10, r = 3;   // PX: 첫 · 마지막 구간 점(반지름 r)이 Y축 선과 라벨에 닿지 않는 안쪽 여백
      const x0 = L + PX, x1 = W - R - PX, yTop = T + r, yBot = H - B;
      const rates = pts.filter(p => p.total).map(p => p.defect / p.total);
      const max = Math.max(0.2, Math.ceil(Math.max(0, ...rates) * 5) / 5);   // 20% 단위 → 눈금 4칸이 5 · 10 · 15 · 25% 의 정수 간격 (100% 상한 = 1)
      const x = t => end > start ? x0 + (x1 - x0) * (t - start) / (end - start) : (x0 + x1) / 2;
      const y = v => yTop + (yBot - yTop) * (1 - v / max);
      const svg = svgEl('svg', {viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'mp-chart', role: 'img', 'data-plot': `${x0},${yTop},${x1},${yBot}`,
        'aria-label': `라인별 불량률 추세 · 최근 ${metrics.trend.minutes}분 · ${metrics.trend.bucket_minutes}분 구간`});
      for (let i = 0; i <= 4; i++) {
        const yy = yTop + (yBot - yTop) * i / 4; svg.append(svgEl('line', {x1: L, x2: W - R, y1: yy, y2: yy, class: i === 4 ? 'mp-axis' : 'mp-grid'}));
        const tx = svgEl('text', {x: L - 6, y: yy + 3.5, 'text-anchor': 'end'}); tx.textContent = `${Math.round(100 * max * (1 - i / 4))}%`; svg.append(tx);
      }
      svg.append(svgEl('line', {x1: L, x2: L, y1: T, y2: yBot, class: 'mp-axis'}));
      for (const [i, t] of [[0, start], [1, (start + end) / 2], [2, end]]) { const tx = svgEl('text', {x: x(t), y: H - 6, 'text-anchor': ['start', 'middle', 'end'][i]}); tx.textContent = fmtTime(t); svg.append(tx); }
      const legend = h('div', {className: 'mp-legend'}), nameOf = ln => o.names?.[ln] || ln;   // names: 화면에 보일 라인 이름 (없으면 코드)
      lines.forEach((ln, i) => {
        const c = LINE_COLORS[i % LINE_COLORS.length], series = byLine.get(ln).filter(p => p.total);
        const mark = o.line && o.line !== 'all' && o.line !== ln;
        const g = svgEl('g', {'data-anchor': `chart.quality.${ln}`, opacity: mark ? '.3' : '1'});
        for (const seg of trendSegments(series, bucket)) if (seg.length > 1)
          g.append(svgEl('polyline', {points: seg.map(p => `${x(p.t).toFixed(1)},${y(p.defect / p.total).toFixed(1)}`).join(' '), fill: 'none', stroke: c, 'stroke-width': 2, 'stroke-linejoin': 'round', class: 'mp-series'}));
        series.forEach((p, j) => {
          const dot = svgEl('circle', {cx: x(p.t).toFixed(1), cy: y(p.defect / p.total).toFixed(1), r, fill: c, 'data-anchor': j === series.length - 1 ? `chart.quality.${ln}.last` : `chart.quality.${ln}.${p.at}`});
          const tt = svgEl('title'); tt.textContent = `${nameOf(ln)} · ${fmtTime(p.at)} · 불량 ${p.defect}/${p.total}건 (${pct(p.defect, p.total)}) · 판정 대기 ${p.pending}건`; dot.append(tt); g.append(dot);
        });
        svg.append(g);
        legend.append(h('span', {}, h('i', {style: `background:${c}`}), `${nameOf(ln)} ${series.length ? '' : '(기록 없음)'}`));
      });
      const lastAll = lines.flatMap(ln => byLine.get(ln).slice(-1)).sort((a, b) => b.t - a.t)[0];
      if (lastAll) svg.querySelector(`[data-anchor="chart.quality.${lastAll.line}.last"]`)?.setAttribute('data-anchor-alt', 'chart.quality.last');
      if (!pts.length) { const tx = svgEl('text', {x: W / 2, y: yTop + (yBot - yTop) * .375 + 4, 'text-anchor': 'middle'}); tx.textContent = '이 기간에 검사 기록 없음'; svg.append(tx); }
      if (outside) legend.append(h('span', {className: 'mp-legend-note', textContent: `조회 기간 밖 구간 ${outside}개 제외`}));
      return h('div', {}, legend, svg, h('p', {className: 'mp-note', textContent: `불량 ÷ 구간 검사 전체 (판정 대기 포함) · ${metrics.trend.bucket_minutes}분 구간 · 검사 없는 구간은 점 · 선 없음 (0%와 구분) · 처음 · 마지막 구간은 일부 시간만 포함`}),
        histLink(o, `이 기간 검사 이력 · ${o.line && o.line !== 'all' ? nameOf(o.line) : '전체 허용 라인'} · 최근 ${metrics.trend.minutes >= 60 ? metrics.trend.minutes / 60 + '시간' : metrics.trend.minutes + '분'}`, {line: o.line, minutes: metrics.trend.minutes}));
    },
    items({metrics}, o, src) {
      const out = {}, s = src('metrics'), last = new Map();
      for (const p of metrics?.trend?.points || []) if (p.total && (o.line === 'all' || !o.line || p.line === o.line)) last.set(p.line, p);
      for (const [ln, p] of last) out[`chart.quality.${ln}.last`] = item(p.defect / p.total, 'ratio', s, p.at, `${metrics.trend.bucket_minutes}m`, {defect: p.defect, total: p.total, pending: p.pending});
      if (metrics && !last.size) out['chart.quality'] = item(null, 'ratio', 'missing', metrics.generated_at, `${metrics.trend.minutes}m`);
      return out;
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
        h('p', {className: 'mp-note', textContent: '정상/불량 결과와 합산하지 않음 · 판정은 이미지 검사 화면에서'}),
        histLink(o, `판정 대기 목록 (검사 이력 · 미분류 · 재검토)`, {line: o.line, state: 'pending'}));
    },
    items({metrics}, o, src) {
      const ps = (metrics?.pending || []).filter(p => !o.line || o.line === 'all' || p.line === o.line), s = src('metrics'), at = metrics?.generated_at;
      const oldest = ps.map(p => p.oldest_at).filter(Boolean).sort()[0];
      return {
        'pending.total': item(metrics && ps.reduce((n, p) => n + p.untyped + p.review, 0), '건', s, at, 'all'),
        'pending.untyped': item(metrics && ps.reduce((n, p) => n + p.untyped, 0), '건', s, at, 'all'),
        'pending.review': item(metrics && ps.reduce((n, p) => n + p.review, 0), '건', s, at, 'all'),
        'pending.oldest': item(oldest ? Math.round((Date.parse(at) - Date.parse(oldest)) / 1000) : null, 's', metrics && !oldest ? 'missing' : s, at, 'all'),
      };
    },
    snapshot: ({metrics}, o) => metrics ? {pending: (metrics.pending || []).filter(p => !o.line || o.line === 'all' || p.line === o.line)} : null,
  };

  // ================================================================ 인프라 (관리자)
  // 상태 5종: ok(정상) · warn(경고 · 영향) · fault(장애) · neutral(미수집 · 미확인). 색과 함께 기호(● ▲ ◆ ○)와 글자를 같이 쓴다
  // 상태 어휘 (V5): 색과 함께 기호 · 글자로 구분한다. off = 연동 자체가 없음, na = 이 환경에 해당 없음, stale = 값이 오래됨
  const SYM = {ok: '●', warn: '▲', fault: '◆', neutral: '○', off: '⊘', na: '—', stale: '◔'};
  const ST_TEXT = {ok: '정상', warn: '주의', fault: '장애', neutral: '미수집', off: '미연동', na: '해당 없음', stale: '데이터 지연'};
  const worst = list => list.includes('fault') ? 'fault' : list.includes('warn') ? 'warn' : list.includes('stale') ? 'stale' : list.includes('ok') ? 'ok' : list.length && list.every(x => x === 'na' || x === 'off') ? list[0] : 'neutral';
  // 전체 판단: 장애 · 주의가 없어도 핵심 영역 중 미수집 · 데이터 지연이 있으면 '정상'이라고 단정하지 않는다 (해당 없음 · 미연동은 판단에서 뺀다)
  const overall = list => { const w = worst(list.filter(x => x !== 'na' && x !== 'off')); return w === 'ok' && list.some(x => x === 'neutral' || x === 'stale') ? 'neutral' : w; };
  const STAGE_ST = {normal: 'ok', delayed: 'warn', failed: 'fault', unavailable: 'neutral', disconnected: 'neutral'};   // /monitoring/overview pipeline.stages[].status (noc.js STAGE_STATE 와 같은 값)
  const bytes = b => b == null ? '미수집' : b >= 2 ** 30 ? `${(b / 2 ** 30).toFixed(1)} GiB` : b >= 2 ** 20 ? `${(b / 2 ** 20).toFixed(0)} MiB` : `${Math.round(b / 1024)} KiB`;
  const bps = v => v == null ? '미수집' : v >= 1e6 ? `${(v * 8 / 1e6).toFixed(1)} Mbps` : v >= 1e3 ? `${(v * 8 / 1e3).toFixed(1)} kbps` : `${Math.round(v * 8)} bps`;
  const n0 = v => v == null ? '미수집' : Number.isInteger(v) ? String(v) : v.toFixed(1);
  const fact = (label, value, src, note) => ({label, value: value == null ? '미수집' : value, src: value == null ? 'missing' : src, note});
  const k8sOn = k8s => k8s && !['disconnected', 'unavailable', 'auth_failed'].includes(k8s.status) && Array.isArray(k8s.pods);
  // 영역별 실행 인스턴스 이름 규칙 (K8s Pod app 라벨 · Prometheus component). 근거 없는 1:1 배치는 그리지 않는다
  const AREA_MATCH = {line: /line|simul/i, svc: /^(api|web|defectcatch)/i, pipe: /^(api|web|publisher|outbox|consumer|inspection|rabbit)/i, model: /model/i, store: /db|postgres|pg|cnpg|seaweed|minio/i,
    obs: /prom|grafana|loki|alloy|alert/i, deploy: /mlflow|argo|trainer|tekton|zot/i};
  // 팔각형 8영역 (V5): 서비스 · 파이프라인 · 모델 서빙 · 실행 환경 · 스토리지·DB · 네트워크 · 관측성 · 배포·MLOps.
  // 장애는 여러 영역에 걸치는 상태라 조각에서 빼고 '활성 장애' 패널로 모은다. 예전 키 line · incident 는 선택(area)으로 계속 받는다 (오른쪽 근거만 표시)
  const AREAS = [
    ['svc', '서비스', '서비스'], ['pipe', '검사 파이프라인', '파이프'], ['model', '모델 서빙', '모델'], ['node', '실행 환경', '실행'],
    ['store', '스토리지 · DB', '저장'], ['net', '네트워크', '통신'], ['obs', '관측성', '관측'], ['deploy', '배포 · MLOps', '배포'],
  ];
  const LEGACY_AREAS = [['line', '생산라인 수신'], ['incident', '장애']];
  const CORE = new Set(['svc', 'pipe', 'model', 'store']);
  const areaName = k => (AREAS.find(x => x[0] === k) || LEGACY_AREAS.find(x => x[0] === k))?.[1] || k;
  function instances(d, area) {
    if (k8sOn(d.k8s)) {
      return d.k8s.pods.filter(p => area === 'all' || area === 'node' || AREA_MATCH[area]?.test(p.app || p.name)).map(p => ({
        id: p.name, group: p.app || p.name.replace(/-[a-z0-9]+-[a-z0-9]+$/, ''), kind: 'Pod',
        st: ['running', 'succeeded'].includes(p.health) ? 'ok' : ['crashloop', 'failed'].includes(p.health) ? 'fault' : 'warn',
        lines: [`${p.namespace || ''} · 노드 ${p.node || '미배치'}`, `${p.health} · 재시작 ${p.restarts ?? 0}회${p.last_terminated_reason ? ` · 직전 종료 ${p.last_terminated_reason}` : ''}`]}));
    }
    return (d.overview?.prometheus?.targets || []).filter(t => area === 'all' || AREA_MATCH[area]?.test(t.component || t.job || '')).map(t => ({
      id: `${t.component || t.job}@${t.instance}`, group: t.component || t.job, kind: '수집 대상',
      st: t.health === 'up' ? 'ok' : t.health === 'down' ? 'fault' : 'neutral',
      lines: [`${t.job} · ${t.instance}`, t.health === 'up' ? `수집 정상 · ${t.last_scrape ? fmtTime(t.last_scrape) : ''}` : `수집 실패${t.last_error ? ` · ${t.last_error.slice(0, 90)}` : ''}`]}));
  }
  // 여러 영역이 함께 쓰는 값. 조회가 비었으면 null 로 두고 0 으로 바꾸지 않는다
  function areaContext(d) {
    const ov = d.overview, stages = ov?.pipeline?.status === 'ok' ? ov.pipeline.stages : [];
    const stSt = id => STAGE_ST[stages.find(x => x.id === id)?.status] || 'neutral';
    const ls = d.lines?.lines || [], open = d.incidents?.incidents || [], k8s = d.k8s, res = d.resources;
    const targets = ov?.prometheus?.targets || [], up = targets.filter(t => t.health === 'up').length;
    const fs = res?.storage?.filesystem?.status === 'ok' ? res.storage.filesystem.filesystems || [] : [];
    const maxFs = fs.reduce((m, f) => f.used_ratio != null && f.used_ratio > (m?.used_ratio ?? -1) ? f : m, null);
    const ifs = res?.pod_network?.status === 'ok' ? res.pod_network.interfaces.filter(i => i.scope === 'external') : [];
    const nodes = k8sOn(k8s) ? k8s.nodes || [] : null;
    const wl = name => k8sOn(k8s) ? (k8s.workloads || []).find(w => new RegExp(name, 'i').test(w.name)) : null;
    const hpa = name => k8sOn(k8s) ? (k8s.hpa || []).find(x => new RegExp(name, 'i').test(x.name)) : null;
    const rep = name => { const w = wl(name), x = hpa(name); return w ? `${w.ready ?? 0}/${w.desired ?? 0} Ready${x ? ` · HPA ${x.min}~${x.max}` : ''}` : null; };
    const firing = (ov?.prometheus?.alerts || []).filter(a => a.state === 'firing');
    // 수집 대상(Prometheus up) 건강: 서비스가 응답하는지. 처리 성능(p95 등)과는 다른 관측값이다
    const tgt = re => { const xs = targets.filter(t => re.test(t.job || t.component || '')); return !xs.length ? null : xs.some(t => t.health === 'down') ? 'fault' : xs.every(t => t.health === 'up') ? 'ok' : 'neutral'; };
    const tgtText = re => { const xs = targets.filter(t => re.test(t.job || t.component || '')); return xs.length ? `${xs.filter(t => t.health === 'up').length} / ${xs.length} 응답` : null; };
    // 데이터 지연: 서버 요약이 90초 넘게 오래됐으면 '정상' 대신 데이터 지연으로 낮춘다 (장애 · 주의는 그대로 둔다)
    const age = ov?.generated_at ? (Date.now() - Date.parse(ov.generated_at)) / 1000 : null;
    const fresh = st => age != null && age > 90 && st === 'ok' ? 'stale' : st;
    const podman = !k8sOn(k8s) && ov?.environment === 'dev-podman';
    const met = d.metrics?.stages || {}, intake = stages.find(x => x.id === 'intake')?.metrics || {};
    const champ = (d.models?.models || []).find(m => m.id === 'champion');
    // TX15 Prometheus 요청 지표 (최근 5분 rate). 요청이 0 이면 p95 · 비율은 '요청 없음' (0 으로 만들지 않음), 지표 자체가 없으면 미수집
    const pv = ov?.prometheus?.values || {};
    const ms = x => x == null ? null : x < 1 ? `${Math.round(x * 1000)} ms` : `${x.toFixed(2)} 초`;
    const idle = rate => rate === 0 ? '요청 없음' : null;
    const latency = ov?.prometheus?.latency;
    const reqFact = (label, rate, val, fmt, note) => {
      const key = label.includes('/infer') ? 'infer' : 'api';
      const status = latency?.windows?.[key]?.['5']?.status;
      const unavailable = ov?.prometheus?.source?.status !== 'ok' ? 'Prometheus 수집 실패'
        : age != null && age > 90 ? '데이터 지연'
        : ({scrape_failed: 'Prometheus 수집 실패', stale: '데이터 지연', query_failed: '조회 실패',
          series_absent: '시계열 부재', insufficient_history: '표본 수집 중'})[status];
      return fact(label, unavailable || (rate == null ? null : val != null ? `${fmt(val)}${rate === 0 ? ' · 요청 없음' : ''}` : idle(rate)), 'collected', note);
    };
    const sampleText = key => ['5', '15'].map(w => {
      const v = latency?.windows?.[key]?.[w];
      if (!v) return `${w}분 미수집`;
      const state = ({no_requests: '요청 없음', series_absent: '시계열 부재', scrape_failed: '수집 실패', stale: '데이터 지연', query_failed: '조회 실패', insufficient_history: '표본 수집 중'})[v.status];
      return `${w}분 ${state || ms(v.p95_seconds) || '—'} · ${v.observed_count == null ? '표본 미확인' : `${v.observed_count}건`}${v.insufficient_samples ? ' · 표본 부족(<20)' : ''}`;
    }).join(' / ');
    return {d, ov, stSt, ls, targets, maxFs, ifs, nodes, rep, firing, tgt, tgtText, age, fresh, podman, met, champ, pv, ms, latency, reqFact, sampleText, stages, open, k8s, res, up, intake};
  }
  // 영역별 상태(st)와 근거 값(facts). key 는 선택 · LLM 앵커와 함께 쓰는 식별자라 바꾸지 않는다
  const AREA_MODEL = {
    svc: ({stSt, tgt, tgtText, fresh, pv, ms, reqFact, intake}) => ({st: fresh(worst([tgt(/defectcatch-api|^api/) || 'neutral', stSt('intake') === 'fault' ? 'fault' : 'ok'])),
      facts: [fact('API 응답 (수집 대상)', tgtText(/defectcatch-api|^api/), 'collected', 'Prometheus up'),
        fact('검사 접수 (건/분)', intake.intake_per_min != null ? n0(intake.intake_per_min) : null, 'collected', '최근 5분'),
        fact('접수 거부 (건/분)', intake.rejected_per_min != null ? n0(intake.rejected_per_min) : null, 'collected', '검증 실패 · 과부하 거절'),
        reqFact('API 요청 (건/분)', pv.api_per_min, pv.api_per_min, n0, 'HTTP 요청 · /metrics · /health · /ready 제외 · 최근 5분'),
        reqFact('API 5xx 비율', pv.api_per_min, pv.api_5xx_ratio, x => pct(x, 1, 2), `서버 오류 응답 비율${pv.api_4xx_ratio != null ? ` · 4xx(입력 · 인증 오류) ${pct(pv.api_4xx_ratio, 1)}` : ''} · 검사 판정(정상/불량)과 무관`),
        reqFact('API 응답 지연 p95', pv.api_per_min, pv.api_p95_seconds, ms, '응답 헤더까지 (스트리밍 본문 전송 제외) · 검사 E2E 시간과 다름')]}),
    line: ({d, ls}) => ({st: !d.lines ? 'neutral' : ls.some(l => l.state === 'running') ? (ls.some(l => 'heartbeat_at' in l && l.state === 'running' && !l.heartbeat_fresh) ? 'warn' : 'ok') : 'neutral',
      facts: [fact('최근 수신 라인', d.lines ? `${ls.filter(l => l.state === 'running').length} / ${ls.length}` : null, 'collected', `최근 ${d.lines?.window_minutes ?? 10}분 기록 기준`),
        fact('상태 보고 (90초)', ls.some(l => 'heartbeat_at' in l) ? `${ls.filter(l => l.heartbeat_fresh).length} / ${ls.length}` : null, 'collected', '시뮬레이터 heartbeat'),
        fact('최근 처리', d.lines ? `${ls.reduce((n, l) => n + (l.processed || 0), 0)}건` : null, 'collected', '판정 대기 포함'),
        fact('라인 ↔ Pod 배치', null, 'missing', '라인은 공용 검사 서비스로 보낸다 (라인별 전용 Pod 근거 없음)')]}),
    pipe: ({ov, stSt, rep, stages, k8s}) => ({st: worst(['intake', 'outbox', 'publisher', 'queue', 'consumer', 'result'].map(stSt)),
      // V5.1: Queue · 처리량 · 실패율은 위 KPI · 아래 파이프라인 토폴로지가 보여 준다 → 여기서는 단계 건강 요약과 KPI 에 없는 값만 (중복 제거)
      facts: [fact('단계 상태', stages.length ? `${stages.filter(x => STAGE_ST[x.status] === 'ok').length} / ${stages.length} 정상${stages.filter(x => STAGE_ST[x.status] !== 'ok').length ? ' · ' + stages.filter(x => STAGE_ST[x.status] !== 'ok').map(x => x.label || x.id).join(', ') : ''}` : null, 'collected', '단계별 처리량 · 지연은 아래 파이프라인 토폴로지'),
        fact('Consumer 상태', stages.find(x => x.id === 'consumer')?.metrics?.consumer_states ? Object.entries(stages.find(x => x.id === 'consumer').metrics.consumer_states).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(' · ') || '없음' : null, 'collected', 'zerodefect_consumer_state'),
        fact('Outbox 미전송', ov?.prometheus?.values?.outbox_unpublished != null ? `${n0(ov.prometheus.values.outbox_unpublished)}건` : null, 'collected'),
        fact('API · Consumer Replica', rep('api') || rep('consumer') ? `API ${rep('api') || '미수집'} · Consumer ${rep('consumer') || '미수집'}` : null, 'collected', k8sOn(k8s) ? '' : 'K8s 미연결')]}),
    // 응답(수집 대상 up)과 성능(저장된 추론 기록 p95)은 다른 관측값이다. 하나가 없다고 다른 하나를 미수집으로 보이지 않는다
    model: ({stSt, rep, tgt, tgtText, fresh, podman, met, pv, ms, latency, reqFact, sampleText, k8s}) => ({st: fresh(stSt('model') === 'fault' ? 'fault' : tgt(/model/) || 'neutral'),
      facts: [fact('Model Server 응답 (수집 대상)', tgtText(/model/), 'collected', 'Prometheus up'),
        fact('1차 이상 탐지 p95', met.detector?.p95_ms != null ? `${Math.round(met.detector.p95_ms)} ms · ${met.detector.count}건` : null, 'collected', '저장된 추론 기록 · 최근 10분'),
        fact('2차 결함 분류 p95', met.classifier?.p95_ms != null ? `${Math.round(met.classifier.p95_ms)} ms · ${met.classifier.count}건` : null, 'collected', '이상 후보만 실행'),
        fact('운영 모델 적재', pv.model_ready == null ? null : pv.model_ready ? '적재됨' : '미적재', 'collected', 'defectcatch_model_ready · 서버 응답(up)과 별개'),
        reqFact('라인 추론 요청 /infer (건/분)', pv.infer_per_min, pv.infer_per_min, n0, 'Consumer → 모델 서버 · /predict(화면 검사)와 별도 집계'),
        reqFact('/infer 5xx 비율', pv.infer_per_min, pv.infer_5xx_ratio, x => pct(x, 1, 2), '모델 서버 처리 실패 · AI 불량 판정과 무관'),
        reqFact('/infer 응답 p95 · 추론 처리 시간 p95', pv.infer_per_min, pv.infer_p95_seconds, x => `${ms(x)} · ${ms(pv.inference_p95_seconds) ?? '—'}`, 'Prometheus · 최근 5분 · 락/실행 대기·전후처리 포함 (위 p95 는 DB 모델별 기록 · 최근 10분)'),
        // 표본 비교 행은 API 가 latency(TX15-b 계약)를 줄 때만 — 현재 DEV API 에는 없는 필드라 빈 '미수집' 행을 만들지 않는다
        ...(latency ? [fact('/infer 응답 p95 · 표본 비교', sampleText('infer'), 'collected', '관측 Counter 증가분(첫 scrape 이전 제외) · 15분도 Histogram 보간 오차는 남음'),
          fact('추론 처리 시간 p95 · 표본 비교', sampleText('inference'), 'collected', '기본 5분 유지 · 15분은 저표본 비교용'),
          fact('API 응답 p95 · 표본 비교', sampleText('api'), 'collected', '응답 헤더까지 · 스트리밍 본문 제외')] : []),
        fact('Consumer 모델 호출 실패 (건/분)', pv.infer_call_fail_per_min == null ? null : pv.infer_call_fail_per_min === 0 ? '없음' : `${n0(pv.infer_call_fail_per_min)}${pv.infer_call_timeout_per_min ? ` · 타임아웃 ${n0(pv.infer_call_timeout_per_min)}` : ''}`, 'collected', '호출 시도 기준 (작업 최종 실패와 별개) · 타임아웃 20초'),
        fact('Replica · HPA', podman ? '해당 없음' : rep('model'), 'collected', podman ? 'DEV Podman (Kubernetes 아님)' : k8sOn(k8s) ? '' : 'K8s 미연결'),
        fact('GPU 메모리 · 사용률', null, 'missing', '수집 경로 없음')]}),
    node: ({targets, nodes, fresh, podman, k8s, res, up}) => ({st: nodes ? worst(nodes.map(n => !n.ready ? 'fault' : n.pressure?.length ? 'warn' : 'ok')) : podman ? fresh(targets.length ? (targets.some(t => t.health === 'down') ? 'fault' : 'ok') : 'neutral') : 'neutral',
      facts: nodes ? [fact('Ready 노드', `${nodes.filter(n => n.ready).length} / ${nodes.length}`, 'collected'),
        fact('압박 상태', nodes.filter(n => n.pressure?.length).map(n => `${n.name}: ${n.pressure.join(',')}`).join(' · ') || '없음', 'collected'),
        ...[['CPU 사용량', 'cpu_cores', 'allocatable_cpu_cores'], ['메모리 사용량', 'memory_bytes', 'allocatable_memory_bytes']].map(([label, used, total]) => {
          const each = nodes.map(n => [n.name.split('.')[0], res?.usage?.nodes?.[n.name]?.[used] / n[total]]).filter(([, r]) => Number.isFinite(r)).sort((a, b) => b[1] - a[1]);
          return fact(label, each.length ? `최고 ${pct(each[0][1], 1, 0)}` : null, 'collected', each.length ? each.map(([name, r]) => `${name} ${pct(r, 1, 0)}`).join(' · ') : res?.usage?.reason || '');
        }),
        fact('역할', [...new Set(nodes.flatMap(n => n.roles))].join(', '), 'collected')]
        : podman ? [fact('컨테이너 응답 (수집 대상)', targets.length ? `${up} / ${targets.length}` : null, 'collected', 'Podman 컨테이너 · Prometheus up'),
          fact('Node Ready · Pod · Replica · HPA', '해당 없음', 'collected', 'DEV Podman (Kubernetes 객체 없음)'),
          fact('재시작 · OOM · CrashLoop', null, 'missing', 'Podman 컨테이너 상태 수집 경로 없음'),
          fact('CPU · 메모리', res?.usage?.status === 'ok' ? '자원 화면 참조' : null, 'collected', res?.usage?.reason || '')]
        : [fact('노드', null, 'missing', k8s?.reason || 'K8s API 미연결'), fact('CPU · 메모리', null, 'missing', res?.usage?.reason || '')]}),
    store: ({ov, stSt, maxFs, rep, k8s, res}) => ({st: worst([maxFs ? (maxFs.used_ratio >= .9 ? 'fault' : maxFs.used_ratio >= .8 ? 'warn' : 'ok') : 'neutral', stSt('outbox') === 'neutral' ? 'neutral' : stSt('outbox')]),
      facts: [fact('파일시스템 사용률', maxFs ? `${pct(maxFs.used_ratio, 1)} · ${bytes(maxFs.used_bytes)} / ${bytes(maxFs.total_bytes)}` : null, 'collected', maxFs ? maxFs.mounts.join(', ') : ''),
        fact('PVC 사용량', res?.storage?.pvc?.status === 'ok' ? `${res.storage.pvc.pvcs.length}개` : null, 'collected', res?.storage?.pvc?.reason || 'kubelet_volume_stats'),
        fact('DB 조회', ov?.prometheus?.values?.db_snapshot_up != null ? (ov.prometheus.values.db_snapshot_up ? '정상' : '실패') : null, 'collected'),
        fact('Primary · Replica', rep('pg|postgres|cnpg'), 'collected', k8sOn(k8s) ? '' : 'K8s 미연결')]}),
    net: ({ifs, res}) => ({st: ifs.length ? 'ok' : 'neutral',
      facts: [fact('Pod 네트워크 수신 · 송신', ifs.length ? `${bps(ifs.reduce((n, i) => n + (i.rx_bps || 0), 0))} · ${bps(ifs.reduce((n, i) => n + (i.tx_bps || 0), 0))}` : null, 'collected', res?.pod_network?.source || ''),
        fact('Hubble Flow · Drop', res?.hubble?.status === 'ok' ? '자원 화면 참조' : null, 'collected', res?.hubble?.reason || ''),
        fact('노드 트래픽', res?.traffic?.status === 'ok' ? '자원 화면 참조' : null, 'collected', res?.traffic?.reason || ''),
        fact('이미지 전송 속도', null, 'missing', '별도 측정 없음 (네트워크 합계와 다름)')]}),
    incident: ({d, open}) => ({st: !d.incidents ? 'neutral' : open.some(i => i.severity === 'critical') ? 'fault' : open.length ? 'warn' : 'ok',
      facts: [fact('열린 장애', d.incidents ? `${open.length}건` : null, 'collected', open.length ? open.map(i => i.title).slice(0, 2).join(' · ') : '장애 기록 기준'),
        fact('심각 · 경고', d.incidents ? `${open.filter(i => i.severity === 'critical').length} · ${open.filter(i => i.severity !== 'critical').length}` : null, 'collected')]}),
    obs: ({d, ov, targets, firing, age, fresh, up}) => ({st: fresh(!ov?.prometheus ? 'neutral' : ov.prometheus.source?.status !== 'ok' ? 'fault' : up < targets.length ? 'warn' : 'ok'),
      facts: [fact('수집 대상 정상', targets.length ? `${up} / ${targets.length}` : null, 'collected', 'Prometheus targets'),
        fact('경보 규칙 · 발생', ov?.prometheus?.alert_rules != null ? `${ov.prometheus.alert_rules}개 · ${firing.length}건` : null, 'collected'),
        fact('요약 최신성', age != null ? `${Math.round(age)}초 전` : null, 'collected', '90초 넘으면 데이터 지연'),
        fact('Alertmanager', d.alertRules?.alertmanagers?.active ? `${d.alertRules.alertmanagers.active}대 연결` : d.alertRules?.alertmanagers ? '미연동' : null, d.alertRules?.alertmanagers?.active ? 'collected' : 'missing', d.alertRules?.alertmanagers && !d.alertRules.alertmanagers.active ? '경보는 Prometheus · 앱 알림에서 계산' : '')]}),
    deploy: ({podman, champ}) => ({st: champ ? 'ok' : 'neutral',
      facts: [fact('운영 검사 모델', champ ? `${champ.model_name.replace('models:/', '')} · ${champ.classifier_name.replace('models:/', '')}` : null, 'collected', 'MLflow Registry 별칭 기준'),
        fact('API 수동 검사 모델 적재', champ ? ({ready: '준비됨', loading: '적재 전 · 적재 중', failed: '실패'}[champ.status] || champ.status) : null, 'collected', '수동 검사용 · 비동기 모델 서버와 별개'),
        fact('Argo CD Sync · Health', '미연동', 'missing', podman ? 'DEV Podman 은 Argo CD 배포 대상 아님' : '조회 경로 없음'),
        fact('실행 이미지 버전', null, 'missing', '이미지 태그 수집 경로 없음')]}),
  };
  // 인프라 모니터링(brief)에서 영역마다 보일 박스: [원래 이름, 화면 이름, 짧은 설명, 긴 값 나누기]. 긴 설명은 마우스를 올리면 보인다.
  // 전체 근거(AREA_MODEL)는 그대로 두므로 분석 LLM 의 근거 · 앵커는 바뀌지 않는다
  const topNode = f => f.src === 'missing' ? '노드별 사용률' : `가장 높은 노드 ${f.note.split(' · ')[0].replace(/ \S+$/, '')}`;
  // 값이 길게 이어지는 근거는 [큰 글씨 값, 아래 설명] 으로 나눈다 (undefined 면 원래 값 · 설명)
  const cut = v => { const i = v.indexOf(' · '); return i < 0 ? [v] : [v.slice(0, i), v.slice(i + 3)]; };
  const stageParts = v => { const [count, names] = cut(v); return [count, names && `정상 아님: ${names}`]; };
  const pressureParts = v => { const xs = v.split(' · ').filter(x => x.includes(': ')); return xs.length ? [`${xs.length}대`, xs.map(x => x.replace(/^([^.:]+)[^:]*: /, '$1 ')).join(' · ')] : [v]; };
  const BRIEF = {
    svc: [['API 응답 (수집 대상)', 'API 응답', '응답 중인 서버'], ['API 5xx 비율', '5xx 비율', '최근 5분'], ['API 응답 지연 p95', '응답 지연 p95', '최근 5분']],
    pipe: [['단계 상태', '단계 상태', '접수부터 저장까지', stageParts], ['Consumer 상태', 'Consumer 상태', '검사 작업 처리기'], ['Outbox 미전송', 'Outbox 미전송', '큐로 보내기 전']],
    model: [['운영 모델 적재', '모델 적재', '모델 서버'], ['라인 추론 요청 /infer (건/분)', '분당 추론 요청', '최근 5분'],
      ['/infer 5xx 비율', '5xx 비율', '최근 5분'], ['/infer 응답 p95 · 추론 처리 시간 p95', '응답 · 추론 p95', '최근 5분']],
    node: [['Ready 노드', 'Ready 노드', '클러스터 노드'], ['압박 상태', '압박 상태', '메모리 · 디스크 · PID', pressureParts], ['CPU 사용량', 'CPU 사용률', topNode], ['메모리 사용량', '메모리 사용률', topNode]],
    store: [['파일시스템 사용률', '디스크 사용률', '가장 많이 찬 디스크', cut], ['DB 조회', 'DB 조회', '상태 조회 결과'], ['Primary · Replica', 'Primary · Replica', '준비된 DB']],
    net: [['Pod 네트워크 수신 · 송신', 'Pod 수신 · 송신', '전체 합계']],
    obs: [['수집 대상 정상', '수집 대상', 'Prometheus'], ['경보 규칙 · 발생', '경보 규칙 · 발생', '지금 기준'], ['Alertmanager', 'Alertmanager', '경보 전달']],
    deploy: [['운영 검사 모델', '운영 검사 모델', 'MLflow 기준'], ['API 수동 검사 모델 적재', '수동 검사 모델', 'API 서버']],
  };
  // 노드 조회 실패 · Podman 처럼 이름이 다른 근거만 있을 때는 그 근거를 앞에서 3개까지 그대로 보인다
  function briefFacts(area, facts) {
    const picked = (BRIEF[area] || []).flatMap(([label, title, hint, parts]) => {
      const f = facts.find(x => x.label === label);
      if (!f) return [];
      const [value, detail] = parts && f.src !== 'missing' ? parts(f.value) : [f.value];
      return [{...f, value, title, hint: detail || (typeof hint === 'function' ? hint(f) : hint)}];
    });
    return picked.length ? picked : facts.slice(0, 3).map(f => ({...f, title: f.label, hint: f.note}));
  }
  // 전체 화면(brief)의 문제 영역 박스 설명: 그 영역 상태를 정한 실제 값. 못 읽은 값은 '미수집'
  function briefReason(M, area) {
    const val = (label, k = area) => M[k].facts.find(f => f.label === label)?.value;
    if (M[area].st === 'neutral') return '상태 값 미수집';
    if (M[area].st === 'stale') return `${val('요약 최신성', 'obs')} 값`;
    const pressure = val('압박 상태'), ready = val('Ready 노드');
    return ({svc: () => val('API 응답 (수집 대상)'), pipe: () => val('단계 상태')?.replace(' · ', ' · 정상 아님: '), model: () => val('Model Server 응답 (수집 대상)'),
      node: () => ready ? `Ready 노드 ${ready}${pressure && pressure !== '없음' ? ` · 압박 ${pressureParts(pressure)[0]}` : ''}` : val('컨테이너 응답 (수집 대상)') && `컨테이너 ${val('컨테이너 응답 (수집 대상)')}`,
      store: () => `디스크 ${val('파일시스템 사용률')?.split(' · ')[0]} · Outbox ${val('Outbox 미전송', 'pipe')}`, obs: () => `수집 대상 ${val('수집 대상 정상')}`}[area]?.()) || '상태 값 미수집';
  }
  const areaModel = d => { const c = areaContext(d); return Object.fromEntries(Object.entries(AREA_MODEL).map(([key, build]) => [key, build(c)])); };

  // 활성 경보 집계 (인프라 활성 경보 줄 · OPS 우선 확인이 함께 쓴다). 원천은 overview.prometheus.alerts 하나. 못 읽었으면 known = false 이며 0건이 아니다
  function firingAlerts(d) {
    const prom = d.overview?.prometheus, level = a => a.severity || a.labels?.severity || 'unknown', rank = {critical: 0, warning: 1, info: 2};
    const list = (prom?.alerts || []).filter(a => a.state === 'firing').sort((a, b) => (rank[level(a)] ?? 3) - (rank[level(b)] ?? 3)), n = s => list.filter(a => level(a) === s).length;
    return {known: !!prom && prom.source?.status === 'ok' && prom.alerts != null, list, level, critical: n('critical'), warning: n('warning'), info: n('info'), other: list.filter(a => !(level(a) in rank)).length};
  }

  // NOC-only presentation panels: existing panel item/snapshot/anchor contracts below are unchanged.
  PANELS['infra.alert-health'] = {
    title: '활성 경보', needs: ['overview', 'alertRules'], admin: true,
    draw(root, d, o) {
      const prom = d.overview?.prometheus, active = prom?.alerts;
      const F = firingAlerts(d), firing = F.list;
      const am = d.alertRules?.alertmanagers;
      const LEVEL = {critical: '심각', warning: '경고', info: '정보'};
      const severity = F.level;
      const tone = s => s === 'critical' ? 'fault' : s === 'warning' ? 'warn' : 'neutral';
      const rows = firing.map(a => {
        const start = Date.parse(a.active_at), known = Number.isFinite(start);
        return h('li', {className: 'noc-alert-row', 'data-state': tone(severity(a))},
          h('span', {className: 'noc-alert-level', textContent: LEVEL[severity(a)] || '등급 미확인'}),
          h('div', {className: 'noc-alert-description'}, h('b', {textContent: a.name || a.labels?.alertname || '경보 이름 미확인'}),
            h('small', {textContent: a.summary || a.description || 'Prometheus 조건 평가'})),
          h('span', {textContent: a.labels?.component || a.labels?.service || a.labels?.job || '영향 구성 요소 미확인'}),
          h('span', {}, h('time', {dateTime: known ? new Date(start).toISOString() : '', textContent: known ? `${new Date(start).toLocaleDateString('ko-KR')} ${fmtTime(a.active_at)}` : '발생 시각 미확인'}),
            h('small', {textContent: known ? `${fmtAgo(Math.max(0,(Date.now()-start)/1000))} 경과 · 조건 활성 시작` : '지속 시간 미확인'})),
          h('span', {className: 'noc-alert-level', textContent: '발생 중'}));
      });
      const unavailable = !F.known;
      const serverAge = d.overview?.generated_at ? (Date.now()-Date.parse(d.overview.generated_at))/1000 : null;
      const stale = o._state === 'stale' || (serverAge != null && serverAge > 90);
      const pending = (active || []).filter(a => a.state === 'pending').length;
      const openAlerts = () => document.querySelector('[data-tab="alerts"]:not([hidden])')?.click();
      const doubt = o._state === 'failed' ? (prom ? '조회 실패 · 마지막 성공 값' : '조회 실패') : unavailable ? (o._state === 'loading' ? '불러오는 중' : '경보 미수집') : stale ? '데이터 지연 · 마지막 보고 값' : '';
      const top = firing[0], open = !!root.dataset.open;
      const title = a => a.name || a.labels?.alertname || '경보 이름 미확인';
      const target = a => a.labels?.component || a.labels?.service || a.labels?.job || '영향 구성 요소 미확인';
      // 요약 한 줄: 확인할 수 없으면 '0건'이 아니라 '확인 불가'. 목록 · 전달 상태는 펼쳤을 때만
      return h('div', {className: 'noc-alert-health', 'data-state': unavailable || doubt ? 'warn' : top ? tone(severity(top)) : null},
        h('div', {className: 'noc-alert-summary'},
          ...(unavailable ? [] : [['critical', F.critical], ['warning', F.warning], ['info', F.info], ['unknown', F.other]].filter(([s, n]) => n || s === 'critical' || s === 'warning')
            .map(([s, n]) => h('span', {'data-state': n ? tone(s) : null, textContent: `${LEVEL[s] || '등급 미확인'} ${n}`}))),
          h('b', {className: 'noc-alert-total', textContent: unavailable ? (o._state === 'loading' ? '확인 중' : '확인 불가') : firing.length ? `발생 중 ${firing.length}건` : '발생 중인 경보 없음'}),
          top ? h('span', {className: 'noc-alert-top', textContent: `${title(top)} · ${target(top)}${firing.length > 1 ? ` 외 ${firing.length - 1}건` : ''}`}) : '',
          pending ? h('small', {textContent: `조건 충족 대기 ${pending}`, title: '규칙 조건은 맞지만 지속 시간(for)을 아직 채우지 못한 경보'}) : '',
          doubt ? h('small', {className: 'noc-alert-doubt', textContent: doubt}) : '',
          h('span', {className: 'noc-alert-actions'},
            h('button', {type: 'button', className: 'noc-link', 'aria-expanded': String(open), textContent: open ? '상세 접기' : '상세 보기', onclick: () => { if (open) delete root.dataset.open; else root.dataset.open = '1'; o._set({}); }}),
            document.querySelector('[data-tab="alerts"]:not([hidden])') ? h('button', {type: 'button', className: 'noc-link', textContent: '알림 관리 →', onclick: openAlerts}) : '')),
        open ? h('div', {className: 'noc-alert-detail'},
          rows.length ? h('ul', {className: 'noc-alert-list'}, ...rows) : h('p', {className: 'noc-note', textContent: unavailable ? '경보 상태를 읽지 못했습니다. 경보가 없다는 뜻이 아닙니다.' : '발생 중인 경보 없음'}),
          // 5분 구간 값으로 판단하는 규칙은 정상으로 돌아온 뒤에도 그 구간이 지나야 풀린다 (alert-rules.yml · pipeline_metrics.py)
          firing.some(a => /^(PipelineLatencyHigh|PipelineFailureRateHigh|PredictErrorRateHigh|PredictLatencyHigh)$/.test(title(a))) ? h('p', {className: 'noc-note', textContent: '지연 · 실패율 경보는 최근 5분 값으로 판단합니다. 정상으로 돌아온 뒤에도 최대 약 6분 남을 수 있습니다.'}) : '',
          // 규칙이 발생해도 운영자에게 전달됐다는 뜻은 아니다: 전달 이력 API 가 없어 연결 여부만 보인다. 여기 목록은 규칙 평가 결과라 무음 · 확인 처리와 무관하게 남는다
          h('p', {className: 'noc-delivery-note'}, h('b', {textContent: am == null ? 'Alertmanager 연결 미확인' : am.active ? `Alertmanager ${am.active}대 연결` : 'Alertmanager 미연동'}), ' · 전달 이력 미수집 · 무음 · 확인 처리는 알림 관리에서 봅니다')) : '');
    },
  };
  PANELS['infra.system-resources'] = {
    title: '시스템 리소스', needs: ['resources', 'overview'], admin: true,
    draw(root, d, o) {
      const r = d.resources, fs = r?.storage?.filesystem;
      const files = fs?.status === 'ok' ? fs.filesystems || [] : [];
      const net = r?.pod_network, interfaces = net?.status === 'ok' ? (net.interfaces || []).filter(i => i.scope === 'external') : [];
      const knownNet = interfaces.length && interfaces.every(i => i.rx_bps != null && i.tx_bps != null);
      const row = (name,value,note) => h('div',{},h('dt',{textContent:name}),h('dd',{textContent:value ?? '미수집'}),note ? h('small',{textContent:note}) : '');
      const block = (title, key, ...rows) => h('section',{className:'noc-resource-block'}, h('div',{className:'noc-panel-head'},h('h5', {'aria-level': '3', textContent:title}),
        h('button',{type:'button',className:'noc-link',textContent:'상세 ↗',onclick:()=>o.onDetail?.(key)})),h('dl',{},...rows));
      return h('div',{className:'noc-system-resources'},
        h('p',{className:'noc-note',textContent:'호스트 지표 미연동 · 저장소와 네트워크는 API 컨테이너 기준'}),
        h('div',{className:'noc-resource-grid'},
          block('CPU','nodes',row('호스트 사용률',null),row('평균 부하',null)),
          block('메모리','nodes',row('호스트 사용률',null),row('Swap · 압박 지표',null)),
          block('저장소','storage',...(files.length ? files.map(f=>row(f.mounts?.join(', ') || '파일시스템',f.used_ratio == null ? null : pct(f.used_ratio,1),`${bytes(f.used_bytes)} / ${bytes(f.total_bytes)} 사용`)) : [row('파일시스템',null,fs?.reason)]),row('디스크 입출력',null)),
          block('네트워크','network',row('수신 / 송신',knownNet ? `${bps(interfaces.reduce((s,i)=>s+i.rx_bps,0))} / ${bps(interfaces.reduce((s,i)=>s+i.tx_bps,0))}` : null,'외부 인터페이스 합계'),row('오류 · 유실',null))),
        h('details',{className:'noc-collection-gap'},h('summary',{textContent:'미수집 사유 · 수집 범위'}),
          h('dl',{},row('CPU · 메모리 · 디스크 입출력',null,'호스트 지표(Node Exporter)가 이 API에 연결되지 않음. WSL2 Linux와 Windows 전체 자원은 서로 다른 값.'),
            row('Kubernetes',d.overview?.environment === 'dev-podman' ? '해당 없음' : '상세에서 확인',d.overview?.environment === 'dev-podman' ? 'DEV는 Podman이라 Node · Pod · HPA · PVC 객체가 없음.' : '연결된 API 수집 범위에서만 표시.'),
            row('컨테이너',null,'컨테이너별 CPU · 메모리 · 재시작 · OOM. 프로세스 메모리(RSS)로 대신 표시하지 않음.'),
            row('PostgreSQL 엔진',null,'연결 수 · Lock · 트랜잭션 · DB 크기. 파이프라인의 DB 조회 성공과 다른 지표.'),
            row('배포 이미지 ID · Digest',null,'실행 중인 이미지 정보를 API가 제공하지 않음. 소스 버전으로 대신 표시하지 않음.'))));
    },
  };
  PANELS['infra.overview'] = {
    title: '클러스터 · 실행 환경 상태', needs: ['overview', 'k8s', 'resources', 'incidents', 'lines', 'metrics', 'models', 'alertRules'], admin: true,
    draw(root, d, o) {
      if (!d.overview && o._state !== 'failed') return h('p', {className: 'mp-empty', textContent: STATE_TEXT[o._state]});
      const M = areaModel(d), area = o.area || 'all', env = d.overview?.environment;
      const envText = k8sOn(d.k8s) ? `Kubernetes · ${[...new Set(d.k8s.pods.map(p => p.namespace).filter(Boolean))].join(', ') || 'namespace 미확인'}` : env === 'dev-podman' ? 'DEV · Podman (Kubernetes 아님)' : env || '환경 미확인';
      // 팔각형: 8개 영역 요약 (조각 = 영역, 색 + 기호 + 짧은 이름). 조각 자체가 버튼(키보드 · 포커스)이라 아래 중복 버튼 목록은 없앴다.
      // 선택 테두리: 예전에는 선택 조각의 stroke 를 바꿨는데 뒤에 그려지는 이웃 조각의 흰 stroke(3px)가 공유 변 위를 덮어 테두리가 잘려 보였다(그리는 순서 문제).
      // → 선택 윤곽을 맨 위 별도 경로로, 조각 안쪽으로 조금 들여서(바깥 104→101.5, 안 42→44.5) 그린다. 조각 크기 · 배치는 그대로, viewBox 에 여백 6
      const P2 = (i, r) => [120 + r * Math.cos((-112.5 + i * 45) * Math.PI / 180), 120 + r * Math.sin((-112.5 + i * 45) * Math.PI / 180)].map(v => v.toFixed(1)).join(',');
      const segPath = (i, ro, ri) => `M${P2(i, ro)} L${P2(i + 1, ro)} L${P2(i + 1, ri)} L${P2(i, ri)}Z`;
      // 핵심 영역(서비스 · 파이프라인 · 모델 · 저장)이 미수집이면 전체를 '확인 필요'로, 비핵심(실행 · 통신 · 관측 · 배포) 미수집은 판단에서 빼고 한 줄로만 알린다
      const all = overall(AREAS.map(([k]) => CORE.has(k) || M[k].st !== 'neutral' ? M[k].st : 'na'));
      const oct = svgEl('svg', {viewBox: '-6 -6 252 252', class: 'mp-oct', role: 'group', 'aria-label': `영역 선택 · 전체 ${ST_TEXT[all]}`});
      const pickArea = k => o._set({area: k === area ? 'all' : k});
      const keyNav = (e, i) => {
        const n = AREAS.length, go = j => { e.preventDefault(); root.querySelector(`.mp-oseg[data-area="${AREAS[(j + n) % n][0]}"]`)?.focus(); };
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') go(i + 1); else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') go(i - 1);
        else if (e.key === 'Home') go(0); else if (e.key === 'End') go(n - 1);
        else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickArea(AREAS[i][0]); }
        else if (e.key === 'Escape' && area !== 'all') { e.preventDefault(); o._set({area: 'all'}); }
      };
      AREAS.forEach(([k, n, short], i) => {
        const st = M[k].st, g = svgEl('g', {class: `mp-oseg st-${st}${area === k ? ' sel' : ''}`, 'data-area': k, 'data-anchor': `area.${k}`,
          role: 'button', tabindex: (area === 'all' ? i === 0 : area === k) ? '0' : '-1', 'aria-pressed': String(area === k), 'aria-label': `${n} · ${ST_TEXT[st]}${area === k ? ' · 선택됨, 다시 누르면 전체' : ''}`});
        g.append(svgEl('path', {d: segPath(i, 104, 42)}));
        const ang = (-90 + i * 45) * Math.PI / 180, x = 120 + 73 * Math.cos(ang), y = 120 + 73 * Math.sin(ang);
        const t1 = svgEl('text', {x: x.toFixed(1), y: (y - 1).toFixed(1), 'text-anchor': 'middle', class: 'mp-seg-name'}); t1.textContent = short;
        const t2 = svgEl('text', {x: x.toFixed(1), y: (y + 12).toFixed(1), 'text-anchor': 'middle', class: 'mp-seg-sym'}); t2.textContent = SYM[st];
        g.append(t1, t2); g.addEventListener('keydown', e => keyNav(e, i)); oct.append(g);
      });
      const core = svgEl('g', {class: `mp-oct-core-btn st-${all}`, role: 'button', tabindex: '-1', 'data-area': 'all', 'aria-label': `전체 실행 환경 · ${ST_TEXT[all]}${area === 'all' ? '' : ' — 눌러서 전체 보기'}`});
      core.append(svgEl('circle', {cx: 120, cy: 120, r: 38, class: 'mp-oct-core'}));
      const c1 = svgEl('text', {x: 120, y: 117, 'text-anchor': 'middle', class: 'mp-oct-title'}); c1.textContent = k8sOn(d.k8s) ? 'K8s' : env === 'dev-podman' ? 'DEV' : '—';
      const c2 = svgEl('text', {x: 120, y: 132, 'text-anchor': 'middle', class: 'mp-oct-sub'}); c2.textContent = all === 'neutral' ? '확인 필요' : ST_TEXT[all];
      core.append(c1, c2); core.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); o._set({area: 'all'}); } }); oct.append(core);
      const si = AREAS.findIndex(([k]) => k === area);
      if (si >= 0) oct.append(svgEl('path', {d: segPath(si, 101.5, 44.5), class: 'mp-seg-ring', 'aria-hidden': 'true'}));
      oct.addEventListener('click', e => { const k = e.target.closest?.('[data-area]')?.dataset.area; if (k === 'all') o._set({area: 'all'}); else if (k) pickArea(k); });
      const legend = h('p', {className: 'mp-legend', 'aria-hidden': 'true'}, ...['ok', 'warn', 'fault', 'neutral', 'off', 'na', 'stale'].map(k => h('span', {className: `st-${k}`}, h('b', {textContent: SYM[k]}), ST_TEXT[k])));
      const left = h('div', {className: 'mp-oct-col'}, oct, legend,
        h('p', {className: 'mp-note', textContent: `${envText} · 이 환경만 표시`, title: 'STAGE · PROD 상태는 각 환경의 화면에서 확인합니다 (Argo CD 기준 같은 클러스터의 stage · prod namespace)'}));
      // 오른쪽: 선택 영역의 판단 근거(값 · 출처 · 미수집). 전체일 때는 정상이 아닌 영역만 (팔각형과 같은 내용을 반복하지 않음)
      const name = area === 'all' ? '전체 실행 환경' : areaName(area);
      const notOk = AREAS.filter(([k]) => M[k].st !== 'ok' && M[k].st !== 'na' && (CORE.has(k) || M[k].st !== 'neutral'));
      const minorMissing = AREAS.filter(([k]) => !CORE.has(k) && M[k].st === 'neutral');
      const facts = area === 'all' ? (notOk.length ? notOk.map(([k, n]) => ({label: n, value: `${SYM[M[k].st]} ${ST_TEXT[M[k].st]}`, src: M[k].st === 'neutral' ? 'missing' : 'collected',
          hint: o.brief ? briefReason(M, k) : '',
          note: (f => f ? `${f.label}: ${f.note || f.value}` : '')(M[k].facts.find(f => (f.src === 'missing') === (M[k].st === 'neutral')) || M[k].facts[0])}))
        : o.brief ? [] : [{label: '핵심 영역', value: '모두 정상', src: 'collected', note: '서비스 · 파이프라인 · 모델 · 저장'}])
        : o.brief ? briefFacts(area, M[area].facts) : M[area].facts;
      const part = o.parts || null;   // 필요한 조각만: values(판단 근거) · pods(실행 인스턴스). 없으면 전부
      const insts = ['incident', 'net', 'deploy'].includes(area) || part && !part.includes('pods') ? [] : instances(d, area).filter(x => !part || !o.workload || x.group === o.workload);
      const groups = new Map(); for (const x of insts) { if (!groups.has(x.group)) groups.set(x.group, []); groups.get(x.group).push(x); }
      const pick = insts.find(x => x.id === o.instance);
      const hexPts = Array.from({length: 6}, (_, i) => [18 + 16 * Math.cos((i * 60 - 30) * Math.PI / 180), 20 + 16 * Math.sin((i * 60 - 30) * Math.PI / 180)].map(v => v.toFixed(1)).join(',')).join(' ');
      const hexRows = [...groups].map(([g, xs]) => h('div', {className: 'mp-hexrow'}, h('b', {textContent: g}),
        h('div', {className: 'mp-hexes'}, ...xs.map((x, i) => { const b = h('button', {type: 'button', className: `mp-hex st-${x.st}`, 'aria-pressed': String(x.id === o.instance), 'data-anchor': `instance.${x.id}`,
          'aria-label': `${g} ${i + 1} · ${x.kind} · ${ST_TEXT[x.st]}`, onclick: () => o._set({instance: x.id === o.instance ? null : x.id})});
          const sv2 = svgEl('svg', {viewBox: '0 0 36 40', 'aria-hidden': 'true'}); sv2.append(svgEl('polygon', {points: hexPts}));
          const t = svgEl('text', {x: 18, y: 24, 'text-anchor': 'middle'}); t.textContent = x.st === 'ok' ? i + 1 : SYM[x.st]; sv2.append(t); b.append(sv2); return b; })),
        h('small', {className: `st-${worst(xs.map(x => x.st))}`, textContent: `${xs.filter(x => x.st === 'ok').length}/${xs.length}`})));
      const brief = !!o.brief;
      const factList = !facts.length ? '' : h('dl', {className: `mp-facts${brief ? ' mp-facts-brief' : ''}`, 'data-count': facts.length}, ...facts.map(f => h('div', {'data-src': f.src, 'data-anchor': `fact.${area}.${f.label}`, title: brief && area !== 'all' ? [f.label, f.note].filter(Boolean).join('\n') : ''},
        h('dt', {textContent: f.title || f.label}), h('dd', {textContent: f.value}), h('small', {textContent: brief ? f.hint || '' : [f.src === 'missing' ? '미수집' : '', f.note].filter(Boolean).join(' · ')}))));
      const right = h('div', {className: 'mp-area-col'},
        h('div', {className: 'mp-area-head', 'data-anchor': part ? `area.${area}` : null}, h('h5', {'aria-level': '3', textContent: name}), h('span', {className: `mp-badge st-${area === 'all' ? all : M[area].st}`, textContent: area === 'all' ? `${SYM[all]} ${all === 'neutral' ? '확인 필요' : ST_TEXT[all]}` : `${SYM[M[area].st]} ${ST_TEXT[M[area].st]}`}),
          o.onDetail && area !== 'all' ? h('button', {type: 'button', className: 'mp-link', textContent: '상세 열기 →', onclick: () => o.onDetail(area)}) : ''),
        area === 'all' && minorMissing.length ? h('p', {className: 'mp-note mp-minor', 'data-anchor': 'area.minor-missing'}, `미수집: ${minorMissing.map(([, n]) => n).join(' · ')} · 전체 판단에서 제외`) : '',
        brief ? '' : factList,
        insts.length ? h('div', {className: 'mp-insts'}, h('p', {className: 'mp-sub', textContent: `실행 인스턴스 · ${insts[0].kind === 'Pod' ? 'Kubernetes Pod' : 'Prometheus 수집 대상 (Pod 배치 미수집)'}`}), ...hexRows,
          pick ? h('div', {className: 'mp-inst-detail', role: 'status'}, h('b', {textContent: pick.id}), ...pick.lines.map(t => h('span', {textContent: t}))) : '')
          : part || ['incident', 'net', 'deploy'].includes(area) ? '' : h('p', {className: 'mp-note', textContent: '이 영역의 실행 인스턴스 수집 근거 없음'}),
        brief ? factList : '');
      return part ? right : h('div', {className: 'mp-infra'}, left, right);
    },
    items(d, o, src) {
      const M = areaModel(d), out = {};
      for (const k of [...AREAS.map(x => x[0]), ...LEGACY_AREAS.map(x => x[0])]) { out[`area.${k}`] = item(M[k].st === 'neutral' ? null : M[k].st, 'state', src('overview'), src.at('overview'), 'now');
        for (const f of M[k].facts) out[`fact.${k}.${f.label}`] = item(f.src === 'missing' ? null : f.value, 'text', f.src === 'missing' ? 'missing' : src('overview'), src.at('overview'), 'now',
          {...(f.note ? {note: f.note} : {}), ...(f.src === 'missing' && f.value !== '미수집' ? {status_text: f.value} : {})}); }
      return out;
    },
    snapshot: (d, o) => ({area: o.area || 'all', instance: o.instance || null, environment: d.overview?.environment, k8s: d.k8s?.status || 'connected'}),
  };

  // 장애: 기록(incidents) · 관측 사실 / 원인 추정 / 미확인 · 타임라인(incident_events) · 정상화 확인 값. 원인을 단정하지 않는다
  const EVENT_KO = {opened: '발생', repeated: '반복', escalated: '심각도 상승', acknowledged: '확인', resolved: '조건 해소', reopened: '다시 열림', change: '변화'};
  PANELS['infra.incidents'] = {
    title: '장애 원인 · 영향 · 정상화', needs: ['recent', 'incident', 'overview'], admin: true,
    draw(root, d, o) {
      const list = d.recent?.incidents || [];
      if (!d.recent) return h('p', {className: 'mp-empty', textContent: STATE_TEXT[o._state]});
      if (!list.length) return h('p', {className: 'mp-empty', textContent: '장애 기록 없음 (incidents)'});
      // 활성 장애가 있으면 바로 연다. 없으면 '활성 장애 없음'만 보이고 지난 장애는 접어 둔다 (펼치거나 외부에서 incident 를 고르면 상세)
      const active = list.find(x => x.status !== 'resolved');
      const links = h('p', {className: 'mp-inc-links'},
        h('a', {className: 'mp-link', href: '/grafana/d/pipeline-dashboard', target: '_blank', rel: 'noopener', textContent: 'Grafana 파이프라인 ↗'}),
        // 로그 데이터 소스(Loki)는 Podman 환경의 Grafana 에만 등록되어 있다 (noc.js toolsFor 와 같은 조건)
        d.overview?.environment && d.overview.environment !== 'kubernetes' ? h('a', {className: 'mp-link', href: '/grafana/d/service-logs', target: '_blank', rel: 'noopener', textContent: '서비스 로그 ↗'}) : '',
        o.links !== false && document.querySelector('[data-tab="alerts"]:not([hidden])') ? h('button', {type: 'button', className: 'mp-link', textContent: '알림 관리 →', onclick: () => document.querySelector('[data-tab="alerts"]:not([hidden])')?.click()}) : '');
      if (!o.incident && active) { queueMicrotask(() => o._set({incident: String(active.id)})); return h('p', {className: 'mp-empty', textContent: '불러오는 중'}); }
      if (!o.incident) {
        const det = h('details', {className: 'mp-inc-past'}, h('summary', {textContent: `지난 장애 기록 ${list.length}건 (모두 조건 해소) — 펼쳐서 원인 · 타임라인 보기`}));
        det.addEventListener('toggle', () => { if (det.open) o._set({incident: String(list[0].id)}); });
        return h('div', {className: 'mp-inc'}, h('p', {className: 'mp-inc-none', 'data-anchor': 'incident.active'}, h('span', {className: 'mp-badge st-ok', textContent: `${SYM.ok} 활성 장애 없음`}),
          h('small', {textContent: `장애 기록 기준 · ${fmtTime(d.recent.generated_at || new Date().toISOString())}`})), ...(o.parts ? [] : [det, links]));
      }
      const i = d.incident, kp = d.overview?.pipeline?.kpis;
      const pickBar = h('div', {className: 'mp-inc-pick', role: 'group', 'aria-label': '최근 장애'}, ...list.map(x => h('button', {type: 'button', className: `mp-seg st-${x.status === 'resolved' ? 'ok' : x.severity === 'critical' ? 'fault' : 'warn'}`,
        'aria-pressed': String(String(x.id) === String(o.incident)), textContent: `#${x.id} ${x.title}`, onclick: () => o._set({incident: String(x.id)})})));
      if (!i) return h('div', {}, pickBar, h('p', {className: 'mp-empty', textContent: STATE_TEXT[o._state]}));
      const t = v => v ? new Date(v).toLocaleString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit'}) : '—';
      const listOf = (anchor, title, xs, cls) => h('div', {className: `mp-ev ${cls}`, 'data-anchor': anchor}, h('h6', {'aria-level': '4', textContent: `${title} ${xs?.length || 0}`}),
        xs?.length ? h('ul', {}, ...xs.map(x => h('li', {textContent: x}))) : h('p', {className: 'mp-note', textContent: '없음'}));
      const st = i.status === 'resolved' ? 'ok' : i.severity === 'critical' ? 'fault' : 'warn';
      const evs = (i.events || []).slice().sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      // 이벤트 상세: 원문 JSON 대신 사람이 읽는 요약 (목록은 건수 · 규칙 이름, 심각도는 한국어). 원문은 툴팁(title)에 남긴다
      const DETAIL_KO = {facts: '관측 사실', rules: '규칙', severity: '심각도', stage: '단계', occurrences: '횟수', reason: '사유'};
      const evVal = (k, v) => k === 'severity' ? (v === 'critical' ? '심각' : v === 'warning' ? '경고' : v) : Array.isArray(v) ? (k === 'facts' ? `${v.length}건` : v.join(', ')) : typeof v === 'object' && v ? '…' : v;
      const evText = e => e.kind === 'change' && e.detail?.object ? `${e.detail.object} ${e.detail.from ?? ''} → ${e.detail.to ?? ''}`
        : Object.entries(e.detail || {}).map(([k, v]) => `${DETAIL_KO[k] || k} ${evVal(k, v)}`).join(' · ');
      const closeBtn = !active ? h('button', {type: 'button', className: 'mp-link', textContent: '지난 장애 접기', onclick: () => o._set({incident: null})}) : '';
      const cut = o.parts?.includes('facts');   // 필요한 조각만: 제목 · 관측 사실 · 원인 추정
      return h('div', {className: 'mp-inc'}, cut ? '' : h('div', {className: 'mp-inc-top'}, pickBar, closeBtn),
        h('div', {className: 'mp-inc-head', 'data-anchor': `incident.${i.id}`}, h('span', {className: `mp-badge st-${st}`, textContent: `${SYM[st]} ${i.status === 'resolved' ? '조건 해소' : i.status === 'acknowledged' ? '확인됨' : '열림'} · ${i.severity === 'critical' ? '심각' : '경고'}`}),
          h('b', {textContent: `#${i.id} ${i.title}`}), h('small', {textContent: `${t(i.started_at)} 시작${i.resolved_at ? ` · ${t(i.resolved_at)} 조건 해소` : ''} · ${i.stage_label || i.stage || ''} · 영향 단계 ${(i.impact?.stages || []).join(', ') || '없음'} · 규칙 ${(i.rules || []).join(', ')} · ${i.occurrences}회`})),
        h('div', {className: 'mp-inc-grid'}, listOf('incident.facts', '관측 사실', i.facts, 'facts'), listOf('incident.suspected', '원인 추정 (확정 아님)', i.suspected, 'suspected'), cut ? '' : listOf('incident.unverified', '확인하지 못한 것', i.unverified, 'unverified')),
        cut ? '' : h('div', {className: 'mp-inc-cols'},
          h('ol', {className: 'mp-timeline', 'data-anchor': 'incident.timeline', 'aria-label': '장애 타임라인 (실제 기록 시각)'},
            ...[['시작', i.started_at, 'fault'], ['감지', i.detected_at, 'warn'], ['확인', i.acknowledged_at, 'neutral'], ['조건 해소', i.resolved_at, 'ok']].filter(x => x[1]).map(([k, at, s2]) => ({at, node: h('li', {className: `st-${s2}`}, h('time', {textContent: t(at)}), h('b', {textContent: k}))}))
              .concat(evs.map(e => ({at: e.at, node: h('li', {className: 'st-neutral'}, h('time', {textContent: t(e.at)}), h('b', {textContent: EVENT_KO[e.kind] || e.kind}), h('small', {textContent: evText(e), title: JSON.stringify(e.detail || {})}))})))
              .sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).map(x => x.node)),
          h('div', {className: 'mp-recover', 'data-anchor': 'incident.recovery'}, h('h6', {'aria-level': '4', textContent: '정상화 확인 (지금 값)'}),
            h('p', {className: 'mp-note', textContent: '조건 해소 · Pod 재생성만으로 정상화로 보지 않는다. 처리량 · Queue · 실패율이 돌아왔는지 같이 본다.'}),
            h('dl', {className: 'mp-facts'}, ...[['접수 · 완료 (건/분)', kp ? `${n0(kp.intake_per_min)} · ${n0(kp.throughput_per_min)}` : null], ['Queue Ready', kp ? `${n0(kp.queue_ready)}건` : null],
              ['처리 실패율', kp?.failure_rate != null ? pct(kp.failure_rate, 1) : null], ['E2E p95', kp?.e2e_p95_seconds != null ? `${kp.e2e_p95_seconds.toFixed(1)}초` : null], ['요청 ID 대조', null]]
              .map(([k, v]) => h('div', {'data-src': v == null ? 'missing' : 'collected'}, h('dt', {textContent: k}), h('dd', {textContent: v ?? '미수집'}), h('small', {textContent: v == null ? (k === '요청 ID 대조' ? '자동 대조 없음 · 수동 확인' : '미수집') : `${fmtTime(d.overview.generated_at)} 기준`})))))), cut ? '' : links);
    },
    items(d, o, src) {
      const i = d.incident; if (!i) return {};
      return {[`incident.${i.id}`]: item(i.status, 'state', src('incident'), i.last_seen_at, 'incident', {severity: i.severity, started_at: i.started_at, resolved_at: i.resolved_at}),
        'incident.facts': item(i.facts, 'list', src('incident'), i.last_seen_at, 'incident'), 'incident.suspected': item(i.suspected, 'list', src('incident'), i.last_seen_at, 'incident'),
        'incident.unverified': item(i.unverified, 'list', src('incident'), i.last_seen_at, 'incident')};
    },
    snapshot: (d, o) => ({incident: o.incident || null}),
  };

  // ---------------------------------------------------------------- 마운트
  let seq = 0;
  function render(key, container, options = {}) {
    const def = PANELS[key] || PANELS[ALIAS[key]];
    if (!def) throw new Error(`알 수 없는 패널: ${key}`);
    key = PANELS[key] ? key : ALIAS[key];
    const id = `zp-${++seq}`;
    let drawn = null, opts = {line: 'all', trendMinutes: 60, ...options}, subs = [], visible = false, alive = true, lastSig = '', drawnW = 0;
    const root = h('section', {className: 'mp-panel', 'data-panel': key, 'aria-labelledby': `${id}-t`});
    const status = h('small', {className: 'mp-status', role: 'status'});
    const head = h('div', {className: 'mp-head'}, h('h4', {'aria-level': '2', id: `${id}-t`, textContent: options.title || def.title}), status);
    const tools = h('div', {className: 'mp-tools'});
    const body = h('div', {className: 'mp-body'});
    if (key === 'production.quality-trend') {
      for (const [m, t] of [[60, '60분'], [180, '3시간']]) tools.append(h('button', {type: 'button', className: 'mp-seg', 'data-minutes': String(m), textContent: t, onclick: () => update({trendMinutes: m})}));
    }
    root.append(head, tools, body); container.append(root);
    const data = () => Object.fromEntries(subs.map(s => [s.kind, s.sub.f.data]));
    const state = () => { const st = subs.map(s => stateOf(s.sub.f)).filter(x => x !== 'uncollected'); return st.includes('failed') ? 'failed' : st.includes('loading') ? 'loading' : st.includes('stale') ? 'stale' : 'ok'; };
    function draw() {
      if (!alive) return;
      const d = data(), st = state();
      const at = Math.max(0, ...subs.map(s => s.sub.f.at || 0));
      status.textContent = `${st === 'failed' && !at ? '조회 실패' : STATE_TEXT[st]}${at ? ` · ${fmtTime(at)} 기준` : ''}`; status.dataset.state = st;
      root.dataset.state = st;
      for (const b of tools.querySelectorAll('[data-minutes]')) b.setAttribute('aria-pressed', String(Number(b.dataset.minutes) === opts.trendMinutes));
      // 같은 데이터 · 옵션이면 다시 만들지 않는다
      const sig = JSON.stringify([opts, st, subs.map(s => [s.sub.f.at, stateOf(s.sub.f), s.sub.f.error])]);   // 조회마다 따로: 하나가 이미 실패한 뒤 다른 조회가 실패해도 다시 그린다.
      //   // 함수 옵션(onDetail)은 JSON 에서 빠진다
      if (sig === lastSig) return; lastSig = sig;
      // 다시 그려도 키보드 위치를 잃지 않게: 같은 영역 · 위치 표시 · 글자의 버튼으로 초점을 돌려준다
      const a = document.activeElement, had = a && body.contains(a) ? (a.dataset.area ? `[data-area="${CSS.escape(a.dataset.area)}"]` : a.dataset.anchor ? `[data-anchor="${CSS.escape(a.dataset.anchor)}"]` : null) : null, hadText = a && body.contains(a) ? a.textContent : null;
      body.replaceChildren(def.draw(body, d, {...opts, _state: st, _set: update, _states: Object.fromEntries(subs.map(s => [s.kind, stateOf(s.sub.f)])), _at: Object.fromEntries(subs.map(s => [s.kind, s.sub.f.at])), _errors: Object.fromEntries(subs.map(s => [s.kind, s.sub.f.state === 'failed' ? s.sub.f.error : null]))})); drawnW = body.clientWidth;
      drawn = {d, subs: subs.map(s => ({kind: s.kind, f: s.sub.f, st: stateOf(s.sub.f)}))};   // 스냅샷 = 화면에 그린 값 (화면 밖으로 나가 구독을 끊어도 유지)
      if (had || hadText) (had && body.querySelector(`:is(button, [role="button"])${had}`) || [...body.querySelectorAll('button')].find(b => b.textContent === hadText))?.focus({preventScroll: true});
      if (opts.highlight) anchor(opts.highlight)?.setAttribute('data-highlight', 'true');
    }
    function connect() { const old = subs; subs = def.needs.map(kind => ({kind, sub: subscribe(kind, opts, draw)})); for (const s of old) s.sub.off(); lastSig = ''; draw(); }   // 새 구독 먼저, 옛 구독은 뒤에 끊는다
    function disconnect() { for (const s of subs) s.sub.off(); subs = []; }
    // 보일 때만 구독 (숨김 탭 · 접힌 영역 · 화면 밖이면 조회를 멈춘다)
    const setVisible = v => { if (!alive || v === visible) return; visible = v; v ? connect() : disconnect(); };
    const io = new IntersectionObserver(es => setVisible(es.at(-1).isIntersecting),   // 한 번에 여러 기록이 오면 마지막이 지금 상태다 (첫 기록을 쓰면 숨김으로 굳어 로딩에서 멈춘다)
       {rootMargin: '200px 0px'});
    io.observe(root);   // rootMargin: 바로 아래 패널은 스크롤 전에 미리 읽는다
    // 숨김 → 표시 보강: 분리된 채 만든 뒤 숨김 부모에 붙고 나중에 보이는 경우(noc.js 보기 전환) IO 가 새 항목을 주지 않는 일이 있어
    // 크기가 0 ↔ 양수로 바뀔 때 직접 다시 판단한다 (스크롤은 IO, 표시 · 숨김은 RO)
    const ro = new ResizeObserver(() => { const r = root.getBoundingClientRect(); setVisible(r.width > 0 && r.height > 0 && r.bottom > -200 && r.top < innerHeight + 200);
      // fluid 패널(추세선): 폭이 바뀌면 받은 데이터 그대로 다시 그린다 (조회 없음). 높이 변화만으로는 다시 그리지 않아 반복되지 않는다
      if (def.fluid && drawn && visible && body.clientWidth && Math.abs(body.clientWidth - drawnW) > 4) { lastSig = ''; draw(); } });
    ro.observe(root);
    { const r = root.getBoundingClientRect(); if (r.width > 0 && r.height >= 0 && r.top < innerHeight + 200 && r.bottom > -200 && root.isConnected) setVisible(true); }
    function update(next = {}) {
      const before = def.needs.map(k => SOURCES[k].url(opts)).join();
      opts = {...opts, ...next};
      const after = def.needs.map(k => SOURCES[k].url(opts)).join();
      if (before !== after && visible) connect(); else { lastSig = ''; draw(); }
    }
    function anchor(name) { return root.querySelector(`[data-anchor="${CSS.escape(name)}"], [data-anchor-alt="${CSS.escape(name)}"]`); }
    function unmount() { alive = false; io.disconnect(); ro.disconnect(); disconnect(); root.remove(); }
    return {key, root, update, anchor, unmount,
      anchors: () => [...root.querySelectorAll('[data-anchor]')].map(e => e.getAttribute('data-anchor')),
      snapshot, ready};
    // 지금 화면에 그려진 값 그대로 (다시 조회하지 않는다 → LLM 답변과 근거 패널이 같은 시점을 말한다).
    // 아직 그리지 않았으면(화면 밖 · 숨김) 공유 조회에 이미 있는 마지막 값으로 만든다 (rendered:false). 새로 조회하지 않는다
    function cached() { const fs = def.needs.map(kind => ({kind, f: feed(kind, opts)})); return {d: Object.fromEntries(fs.map(x => [x.kind, x.f.data])), subs: fs.map(x => ({kind: x.kind, f: x.f, st: x.f.data || x.f.state === 'failed' ? stateOf(x.f) : x.f.state === 'uncollected' ? 'uncollected' : 'loading'}))}; }
    function snapshot() { return snapshotOf(drawn || cached(), !!drawn); }
    // 화면에 보이지 않아도 근거 값이 필요할 때 (V5.1): 그리지 않고 필요한 조회만 잠시 구독해 값이 오면 스냅샷을 돌려준다.
    // 같은 주소 조회는 공유(중복 요청 없음), 끝나면 구독을 풀어 보이지 않는 패널이 계속 조회하지 않는다. 이미 그렸으면 그 값을 바로 돌려준다
    function ready({timeout = 8000} = {}) {
      if (drawn && state() !== 'loading') return Promise.resolve(snapshot());
      return new Promise(resolve => {
        let done = false, temp = [];
        const finish = () => { if (done) return; done = true; clearTimeout(timer); const snap = snapshotOf(drawn || cached(), !!drawn); for (const t of temp) t.off(); resolve(snap); };
        const check = () => { if (def.needs.every(kind => { const f = feed(kind, opts); return f.data || f.state === 'failed' || f.state === 'uncollected'; })) queueMicrotask(finish); };
        temp = def.needs.map(kind => subscribe(kind, opts, check));
        const timer = setTimeout(finish, timeout); check();
      });
    }
    function snapshotOf(src, rendered) {
      const ds = src?.subs || [], d = src?.d || {}, CONTRACT = {ok: 'collected', stale: 'stale', failed: 'error', loading: 'missing', uncollected: 'missing'};
      const srcOf = kind => CONTRACT[ds.find(x => x.kind === kind)?.st || 'loading'];
      srcOf.at = kind => { const f = ds.find(x => x.kind === kind)?.f; return f?.data?.generated_at || (f?.at ? new Date(f.at).toISOString() : null); };   // 서버 시각이 없는 응답(/api/lines)은 받은 시각
      const ats = ds.map(s => srcOf.at(s.kind)).filter(Boolean).sort();
      const {onDetail, highlight, links, ...plain} = opts; void onDetail; void highlight; void links;
      const sts = ds.map(x => x.st).filter(x => x !== 'uncollected');
      return {panel: key, as_of: ats[0] || null, options: plain, rendered, state: !ds.length || sts.includes('loading') && !Object.values(d).some(Boolean) ? 'loading' : ['failed', 'loading', 'stale'].find(x => sts.includes(x)) || 'ok',
        sources: ds.map(s => ({url: s.f.url, fetched_at: s.f.at ? new Date(s.f.at).toISOString() : null, generated_at: d[s.kind]?.generated_at || null, state: CONTRACT[s.st]})),
        items: def.items ? def.items(d, opts, srcOf) : {}, data: def.snapshot ? def.snapshot(d, opts) : null};
    }
  }

  // 검사 이력으로 이동 (조건 유지): 라인 · 상태(normal|defect|pending) · 최근 N분. 없는 라인 선택지는 고르지 않는다(전체 허용 라인 유지)
  function openHistory({line, state, minutes, from, to} = {}) {
    const form = document.getElementById('history-search'), tab = document.querySelector('[data-tab="history"]');
    if (!form || !tab || tab.hidden) return false;
    const set = (name, v) => { const f = form.elements[name]; if (f && (v === '' || [...(f.options || [])].some(o => o.value === v) || f.type === 'date')) f.value = v; };
    set('source', 'line'); set('state', state || ''); set('filename', '');
    const lineSel = form.elements.line, wantLine = line && line !== 'all' ? line : '';
    // 라인 선택지는 검사 화면(integrated-inspection.js)이 열려야 채워진다. 없으면 이 라인 하나를 임시로 넣는다
    // (조회 권한은 서버가 다시 확인하고, 검사 화면이 열리면 허용 라인 목록으로 다시 채워지며 선택은 유지된다)
    if (lineSel && wantLine && ![...lineSel.options].some(o => o.value === wantLine)) lineSel.add(new Option(wantLine, wantLine));
    if (lineSel) lineSel.value = wantLine;
    for (const k of ['date_to', 'hour_to', 'minute_to']) set(k, '');
    // from · to: 정해진 구간 (ms, 분 단위). minutes: 지금부터 거꾸로
    const stamp = (side, t) => { const kst = new Date(t + 9 * 3600000); set(`date_${side}`, kst.toISOString().slice(0, 10)); set(`hour_${side}`, String(kst.getUTCHours()).padStart(2, '0')); set(`minute_${side}`, String(kst.getUTCMinutes()).padStart(2, '0')); };
    if (from) { stamp('from', from); if (to) stamp('to', to); }
    else if (minutes) stamp('from', Date.now() - minutes * 60000);
    else for (const k of ['date_from', 'hour_from', 'minute_from']) set(k, '');
    const queried = document.getElementById('history-table')?.hidden === false;
    tab.click();
    if (queried) form.requestSubmit();   // 처음 여는 경우는 history-review.js 가 보이는 순간 한 번 조회한다
    return true;
  }

  // 등록부(panel-registry.js) 연결: 키는 등록부 약속대로 영문 소문자 · 하이픈. 예전 점 표기(production.kpi)도 render 에서 받는다
  const ALIAS = {'production-kpi': 'production.kpi', 'production-quality-trend': 'production.quality-trend', 'production-pending': 'production.pending',
    'infra-overview': 'infra.overview', 'infra-incidents': 'infra.incidents'};
  const REG = {
    'production-kpi': {topics: ['생산', '검사 건수', '불량률', '판정 대기', '수신', '상태 보고', 'kpi'], anchors: ['kpi.processed', 'kpi.defect-rate', 'kpi.pending', 'kpi.intake']},
    'production-quality-trend': {topics: ['불량률', '추세', '라인별', '품질'], anchors: []},
    'production-pending': {topics: ['판정 대기', '미분류', '재검토', '대기'], anchors: ['pending.total', 'pending.untyped', 'pending.review', 'pending.oldest']},
    'infra-overview': {topics: ['인프라', '서비스', '가용성', '배포', 'argo', 'mlops', '실행 환경', '클러스터', '노드', 'pod', '파드', '인스턴스', 'replica', 'queue', '큐', '스토리지', '디스크', '네트워크', '관측', 'prometheus', '모델 서버'],
      anchors: ['area.svc', 'area.pipe', 'area.model', 'area.node', 'area.store', 'area.net', 'area.obs', 'area.deploy'], target: {tab: 'monitor', view: 'infra', type: 'topology'}},
    'infra-incidents': {topics: ['장애', '원인', '영향', '복구', '정상화', '타임라인', 'incident'], anchors: ['incident.facts', 'incident.suspected', 'incident.unverified', 'incident.timeline', 'incident.recovery'],
      target: {tab: 'monitor', view: 'incidents', type: 'incident'}},
  };
  if (window.ZeroDefectPanels?.register) for (const [k, r] of Object.entries(REG)) {
    window.ZeroDefectPanels.register({key: k, title: PANELS[ALIAS[k]].title, target: {tab: 'monitor', view: 'overview', type: 'lines'}, ...r,
      // 같은 el 에 다시 그리면 이전 인스턴스를 정리한다 (조회 구독 · 관찰자 누적 방지). 정리는 el.__zdPanel.unmount()
      render(el, context = {}) {
        el.__zdPanel?.unmount();
        const sel = context.selection || {};
        const {line, trendMinutes, anchor: highlight, area, instance, incident, workload} = sel;
        el.__zdPanel = render(k, el, {line: line ? (String(line).startsWith('line-') ? line : `line-${line}`) : 'all', trendMinutes: trendMinutes || 60, highlight,
          ...(area ? {area} : {}), ...(instance ? {instance} : {}), ...(incident ? {incident: String(incident)} : {}), ...(workload ? {workload} : {}),
          ...(context.parts?.length ? {parts: context.parts} : {})});
        return el.__zdPanel;
      }});
    // 공정도는 모니터링 화면 안의 실시간 재현(noc.js)이라 다른 곳에 그리지 않고 '모니터링 탭에서 열기'만 준다 (위치 표시는 그 화면 안)
    window.ZeroDefectPanels.register({key: 'production-process', title: '생산라인 · 검사 흐름 (공정도)', topics: ['공정', '공정도', '검사 흐름', '이상치 탐지', '결함 분류', 'p95', '지연', '설비'],
      anchors: [], target: {tab: 'monitor', view: 'overview', type: 'lines'}});
  }
  // 패널 밖 화면(공정도 단계 지표 등)이 같은 스냅샷을 쓰도록 조회만 구독한다: {off(), data(), state()}
  function watch(kind, opts, fn) { const s = subscribe(kind, opts, () => fn(s.f.data, stateOf(s.f))); return {off: s.off, data: () => s.f.data, state: () => stateOf(s.f)}; }
  // 관제 화면 전용 패널 추가 (infra-view.js · ops-console.js). keys() · 패널 등록부(LLM 계약)에는 넣지 않는다
  const own = new Set();
  const register = (key, def) => { if (PANELS[key]) throw new Error(`이미 있는 패널: ${key}`); PANELS[key] = {admin: true, items: () => ({}), snapshot: () => ({}), ...def}; own.add(key); };
  return {render, watch, poll, openHistory, register, kit: {firingAlerts, h, svgEl, k8sOn, bytes, bps, fmtAgo, fmtTime, STAGE_ST, STATE_TEXT}, keys: () => Object.keys(PANELS).filter(k => !own.has(k)), _feeds: () => [...feeds.values()].map(f => ({url: f.url, subscribers: f.subs.size}))};
})();
