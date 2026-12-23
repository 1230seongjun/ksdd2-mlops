// 생산라인 모니터링 화면: 현재 이슈 · 라인 비교 표 · 사람 판정 대기 · 불량 원인 분석 · 최근 1시간 추이 · 라인별 불량률.
// 조회는 noc.js(라인 현황)와 monitor-panels.js(지표)의 것을 나눠 쓰고, 불량 유형 · 위치만 검사 이력에서 읽는다. 쓰기 요청 없음. 판정 계산은 defect-analysis.js.
// 값 규칙: 불량 = 저장된 최종 상태가 불량인 검사(AI 자동 판정 + 사람 확정). 판정 대기는 불량에 넣지 않고 분모(검사 완료)에는 넣는다.
// 검사가 없던 구간은 0% 가 아니라 '검사 없음', 못 읽은 값은 '조회 실패'. 히트맵처럼 저장하지 않는 값은 그리지 않는다.
(() => {
  const P = window.ZeroDefectMonitorPanels;
  const A = window.ZeroDefectAnalysis;
  if (!P?.kit || !A) return;
  const {h, svgEl: svg} = P.kit, DAY = 86400, DEFECT = {brown: '갈적색', black: '흑색', blue: '청색', surface: '표면'};
  // 수신 상태는 이미지 접수 기록만 본 값이다. 설비가 실제로 돌고 있는지는 수집하지 않으므로 '가동'이라고 쓰지 않는다
  const WAIT = {untyped: '유형 미확정', review: '위치 미확정'};
  const SUPPLY = {receiving: ['', '수신 중'], starting: ['', '수신 시작'], waiting_input: ['', '투입 대기'], lost: ['warn', '수신 끊김'], planned_stop: ['off', '계획 정지'], unknown: ['unknown', '확인 불가']};
  const PROC = {delayed: ['warn', '처리 지연'], stalled: ['fault', '처리 멈춤 의심']};
  const clock = (t, sec = true) => new Date(t).toLocaleTimeString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false, hour: '2-digit', minute: '2-digit', ...(sec ? {second: '2-digit'} : {})});
  const span = s => s < 60 ? `${Math.round(s)}초` : s < 3600 ? `${Math.floor(s / 60)}분` : s < DAY ? `${Math.floor(s / 3600)}시간 ${Math.floor(s % 3600 / 60)}분` : `${Math.floor(s / DAY)}일 ${Math.floor(s % DAY / 3600)}시간`;
  const ageOf = iso => Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  const rate = (a, b) => b ? `${(100 * a / b).toFixed(a && a / b < .1 ? 1 : 0)}%` : '—';
  const pendingOf = p => (p.untyped || 0) + (p.review || 0);
  const same = (node, ...parts) => { const sig = JSON.stringify(parts); if (node.__sig === sig) return true; node.__sig = sig; return false; };
  // ctx = {tabs, foot, lane(code): 라인 색, openTrace(id)}
  function build(ctx) {
    const S = {line: 'all', lines: null, linesAt: null, linesFailed: false, alerts: [], sim: null, on: false};
    const card = (id, title, sub, ...body) => h('section', {className: 'plv-card', 'aria-labelledby': (ctx.id || '') + id}, h('div', {className: 'plv-head'}, h('h4', {id: (ctx.id || '') + id, 'aria-level': '2', textContent: title}), sub), ...body);
    const small = () => h('small', {className: 'plv-sub'});
    const focus = h('section', {className: 'plv-focus', 'aria-label': '현재 이슈'});
    const tableSub = small(), table = h('div', {className: 'plv-scroll', tabIndex: 0, role: 'region', 'aria-label': '라인별 검사 현황 표'});
    const trendSub = small(), facts = h('dl', {className: 'plv-facts'}), plot = h('div', {className: 'plv-plot'}), trendNote = h('p', {className: 'plv-note'}), rateHost = h('div', {className: 'plv-rate'});
    const pendTitle = small(), pendList = h('div', {className: 'plv-pending'});
    const anaSub = small(), verdict = h('div', {className: 'plv-verdict'}), control = h('div', {className: 'plv-control'}), mix = h('div', {className: 'plv-mix'});
    const node = h('div', {className: 'plv'}, focus, h('div', {className: 'plv-top'}, ctx.tabs),
      h('div', {className: 'plv-grid'}, card('plv-lines-t', '라인별 검사 현황', tableSub, table), card('plv-pend-t', '사람 판정 대기', pendTitle, pendList)),
      card('plv-ana-t', '불량 원인 분석', anaSub, h('div', {className: 'plv-ana'}, verdict, control, mix)),
      h('div', {className: 'plv-grid even'}, card('plv-trend-t', '최근 1시간 추이', trendSub, facts, plot, trendNote), rateHost), ctx.foot);
    // 라인별 불량률 추세는 공용 패널을 그대로 쓴다 (라인마다 색이 다른 선 · 점)
    const ratePanel = P.render('production.quality-trend', rateHost, {whole: true});

    // ------------------------------------------------------------ 지표: 언제나 허용된 전체 라인을 받고 화면에서 고른다 → 라인을 바꿔도 이전 라인 값이 남지 않는다
    const M = {hour: null, hourState: 'loading', day: null, dayState: 'loading'};
    let watches = [];
    const inScope = x => S.line === 'all' || x.line === S.line, scope = () => (S.lines?.lines || []).filter(inScope);
    const nameOf = code => S.lines?.lines.find(l => l.line === code)?.name || code || '라인 미확인', scopeName = () => S.line === 'all' ? S.lines?.role === 'worker' ? '배정 라인' : '전체 라인' : nameOf(S.line);

    // ------------------------------------------------------------ 현재 이슈: 인프라 모니터링과 같은 모양 (평소 한 줄, 누르면 펼침). 선택과 무관하게 모든 라인
    const SEV = {fault: '심각', warn: '경고'}, pill = (st, text) => h('span', {className: 'noc-pill', 'data-state': st}, h('i'), text);
    const pickLine = code => ctx.tabs?.querySelector(`[data-line="${CSS.escape(code)}"]`);
    function lineIssues() {
      const xs = [], all = S.sim ? [] : S.lines?.lines || [], add = (sev, where, what, now, kind, go) => xs.push({sev, where, what, now, kind, ...go});
      if (!S.sim && S.linesFailed) add('warn', '생산라인', '조회 실패', S.linesAt ? `표시한 값은 ${clock(S.linesAt)} 기준` : '아직 받은 값 없음', '조회');
      for (const l of all) {
        const proc = PROC[l.processing_state], at = l.last_received || l.last_seen;
        if (l.supply_state === 'lost') add('warn', l.name, '수신 끊김', at ? `마지막 수신 ${span(ageOf(at))} 전` : '수신 기록 없음', '수신', {line: l.line});
        if (proc) add(proc[0], l.name, proc[1], `미완료 ${l.waiting}건 · 최장 ${span(l.oldest_wait_seconds || 0)}`, '처리', {line: l.line});
        if (l.failed) add('warn', l.name, `검사 처리 실패 ${l.failed}건`, `최근 ${S.lines.failed_hours}시간`, '처리', {line: l.line});
      }
      const ps = S.sim ? [] : (M.hour?.pending || []).filter(p => p.oldest_at), old = [...ps].sort((a, b) => Date.parse(a.oldest_at) - Date.parse(b.oldest_at))[0];
      if (old && ageOf(old.oldest_at) >= DAY) add('warn', '사람 판정', `대기 ${ps.reduce((n, p) => n + pendingOf(p), 0)}건`, `최장 ${span(ageOf(old.oldest_at))} · ${nameOf(old.line)}`, '판정 대기', {pending: true});
      for (const a of S.sim ? [] : S.alerts) add('warn', a.data?.line ? nameOf(a.data.line) : '생산라인', '불량률 경보', a.data?.count != null ? `불량 ${a.data.count}건` : '', '경보', a.data?.line ? {line: a.data.line} : {});
      return xs.sort((a, b) => (b.sev === 'fault') - (a.sev === 'fault'));
    }
    const canGo = x => x.pending ? !!document.querySelector('[data-tab="history"]:not([hidden])') : !!(x.line && pickLine(x.line));
    const go = x => x.pending ? P.openHistory({line: 'all', state: 'pending'}) : pickLine(x.line)?.click();
    function drawFocus() {
      const xs = lineIssues(), open = !!S.open && xs.length > 0, toggle = () => { S.open = !open; drawFocus(); };
      // 필요한 조회를 아직 못 읽었으면 '이슈 없음'이라고 하지 않는다
      const wait = S.sim ? '시연 중 · 실제 값 숨김' : xs.length ? '' : M.hourState === 'failed' ? '판정 대기 조회 실패' : !S.lines || !M.hour ? '확인 중' : '';
      if (same(focus, xs, open, wait, xs.map(canGo))) return;
      const had = focus.contains(document.activeElement) ? document.activeElement.dataset.key : null;
      const title = h('h4', {'aria-level': '2', textContent: '현재 이슈'}); if (xs.length) { title.dataset.fold = 'true'; title.onclick = toggle; }
      focus.replaceChildren(title,
        xs.length ? h('button', {type: 'button', className: 'iv-fold', 'data-key': 'toggle', 'aria-expanded': String(open), onclick: toggle},
          h('span', {className: 'iv-fold-count'}, Object.keys(SEV).map(s => [s, xs.filter(x => x.sev === s).length]).filter(([, n]) => n).map(([s, n]) => pill(s, `${SEV[s]} ${n}건`))),
          h('span', {className: 'iv-fold-top', textContent: open ? '' : `${xs[0].where} · ${xs[0].what}`}), h('span', {className: 'iv-fold-more', textContent: open ? '접기' : '펼치기'}))
          : h('p', {className: 'iv-clear'}, wait ? h('small', {textContent: wait}) : [pill('ok', '이슈 없음'), h('small', {textContent: '수신 · 처리 · 판정 대기 · 불량률 경보 기준'})]),
        open ? h('ul', {className: 'iv-issues'}, xs.map((x, i) => h('li', {'data-state': x.sev}, pill(x.sev, SEV[x.sev]),
          h('div', {className: 'iv-issue-main'}, h('b', {textContent: `${x.where} · ${x.what}`}), x.now ? h('span', {textContent: x.now}) : ''), h('small', {className: 'iv-issue-meta', textContent: x.kind}),
          canGo(x) ? h('button', {type: 'button', className: 'noc-link', 'data-key': `go${i}`, textContent: '상세', 'aria-label': `${x.where} ${x.what} 상세`, onclick: () => go(x)}) : ''))) : '');
      if (had) focus.querySelector(`[data-key="${had}"]`)?.focus({preventScroll: true});
    }

    // ------------------------------------------------------------ 라인 비교 표 (순서 = 서버의 라인 순서, 값이 바뀌어도 행은 움직이지 않는다)
    const domain = m => { const b = m.trend.bucket_minutes * 6e4, gen = Date.parse(m.generated_at); return {b, start: Math.floor((gen - m.trend.minutes * 6e4) / b) * b, end: Math.floor(gen / b) * b, gen}; };
    function buckets(m, pick) {
      const {b, start, end, gen} = domain(m), out = [];
      for (let t = start; t <= end; t += b) out.push({t, until: Math.min(t + b, gen), partial: t === start || t === end, total: 0, defect: 0, pending: 0});
      for (const p of m.trend.points) { const x = pick(p) && out[(Date.parse(p.at) - start) / b]; if (x) for (const k of ['total', 'defect', 'pending']) x[k] += p[k] || 0; }
      return out;
    }
    function sparkline(xs, top, name) {
      const W = 156, H = 28, w = W / xs.length;
      return svg('svg', {class: 'plv-spark', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${name} 최근 1시간 검사 ${xs.reduce((n, x) => n + x.total, 0)}건, 불량 ${xs.reduce((n, x) => n + x.defect, 0)}건`},
        ...xs.flatMap((x, i) => { const bar = (v, cls) => svg('rect', {x: (i * w + 1).toFixed(1), y: (H - v / top * (H - 2)).toFixed(1), width: (w - 2).toFixed(1), height: (v / top * (H - 2)).toFixed(1), class: cls});
          return x.total ? [bar(x.total, 'all'), ...(x.defect ? [bar(x.defect, 'bad')] : [])] : [svg('path', {d: `M${(i * w + 1).toFixed(1)} ${H - .5}h${(w - 2).toFixed(1)}`, class: 'none'})]; }));
    }
    let ages = [];
    const ageText = l => { const at = l.last_received || l.last_seen; return at ? `${span(ageOf(at))} 전` : '기록 없음'; };
    function drawTable() {
      const ls = S.sim ? S.sim.lines : S.lines?.lines, w = S.lines?.window_minutes ?? 10, m = S.sim ? null : M.hour;
      if (!ls) { if (!same(table, 'none', S.linesFailed)) table.replaceChildren(h('p', {className: 'plv-empty', textContent: S.linesFailed ? '생산라인 조회 실패' : '불러오는 중'})); return; }
      if (!ls.length) { if (!same(table, 'empty')) table.replaceChildren(h('p', {className: 'plv-empty', textContent: S.lines?.role === 'worker' ? '배정된 생산라인이 없습니다. 관리자에게 라인 배정을 요청하세요.' : '등록된 활성 생산라인이 없습니다.'})); return; }
      tableSub.textContent = S.sim ? '시연 · 가상 값' : `검사 · 불량 ${w}분 / 대기 전체 미해결`;
      if (same(table, ls, S.line, m?.generated_at, M.hourState, !!S.sim)) return;
      const rows = m ? ls.map(l => buckets(m, p => p.line === l.line)) : [], top = Math.max(1, ...rows.flat().map(x => x.total));   // 모든 라인이 같은 척도
      ages = [];
      table.replaceChildren(h('table', {className: 'plv-table'}, h('thead', {}, h('tr', {}, ['라인', '수신 상태', '마지막 수신', `검사 · ${w}분`, `불량 · ${w}분`, '판정 대기', '검사 추이 · 1시간'].map((t, i) => h('th', {scope: 'col', className: i > 2 && i < 6 ? 'num' : '', textContent: t})))),
        h('tbody', {}, ls.map((l, i) => {
          const [tone, text] = SUPPLY[l.supply_state] || (S.sim ? ['', l.state === 'running' ? '수신 중' : '수신 없음'] : SUPPLY.unknown), proc = PROC[l.processing_state], age = h('span', {textContent: ageText(l)}), p = m?.pending.find(x => x.line === l.line);
          ages.push([age, l]);
          const wait = S.sim ? l.reviews : m ? p ? pendingOf(p) : 0 : null;
          return h('tr', {'data-line': l.line, 'data-state': proc?.[0] || tone || null, 'aria-current': S.line === l.line ? 'true' : null}, h('th', {scope: 'row'}, h('span', {className: 'ops-lane', style: `--lane:${ctx.lane?.(l.line) || 'var(--muted)'}`, textContent: l.name})),
            h('td', {}, h('span', {className: 'plv-state', 'data-state': tone || null}, h('i'), text), proc ? h('span', {className: 'plv-state', 'data-state': proc[0]}, h('i'), proc[1]) : ''), h('td', {}, age),
            h('td', {className: 'num', textContent: `${l.processed}건`}), h('td', {className: 'num'}, l.defects ? h('b', {className: 'plv-bad', textContent: `${l.defects}건`}) : '0건'),
            h('td', {className: 'num', 'data-hue': wait ? 'wait' : null, textContent: wait == null ? M.hourState === 'failed' ? '조회 실패' : '확인 중' : `${wait}건`}), h('td', {}, rows[i] ? sparkline(rows[i], top, l.name) : h('span', {className: 'plv-sub', textContent: S.sim ? '시연 중' : M.hourState === 'failed' ? '조회 실패' : '확인 중'})));
        }))));
    }

    // ------------------------------------------------------------ 최근 1시간 추이: 단위마다 축을 나눈다
    const nice = (max, min) => { const half = Math.max(min / 2, max / 2), p = 10 ** Math.floor(Math.log10(half)), s = (p >= 10 ? [1, 1.5, 2, 2.5, 3, 4, 5, 7.5, 10] : [1, 2, 3, 4, 5, 10]).find(k => k * p >= half - 1e-9) * p; return Math.max(1, s) * 2; };
    function drawTrend() {
      trendSub.textContent = `${scopeName()} · 5분 구간`;
      if (S.sim) { if (!same(plot, 'sim')) { facts.replaceChildren(); plot.replaceChildren(h('p', {className: 'plv-empty', textContent: '시연 중 · 실제 값 숨김'})); trendNote.textContent = ''; } return; }
      const W = Math.max(280, plot.clientWidth || 760), m = M.hour, ls = scope(), w = S.lines?.window_minutes ?? 10, done = ls.reduce((n, l) => n + (l.processed || 0), 0), bad = ls.reduce((n, l) => n + (l.defects || 0), 0);
      const xs = m ? buckets(m, inScope) : null, sum = k => xs.reduce((n, x) => n + x[k], 0);
      // 이전 24시간 평균: 24시간 합계에서 지금 보는 구간을 빼고 같은 길이로 환산한다 (생산 목표가 아니다)
      const day = M.day?.trend.points.filter(inScope).reduce((n, p) => n + p.total, 0), avg = day != null && S.lines ? Math.max(0, day - done) / ((1440 - w) / w) : null;
      if (same(plot, W, S.line, m?.generated_at, M.hourState, M.dayState, done, bad, avg, !!S.lines, document.documentElement.style.cssText)) return;
      trendSub.textContent = `${scopeName()} · ${m?.trend.bucket_minutes ?? 5}분 구간${M.hourState === 'failed' && m ? ` · 조회 실패, ${clock(m.generated_at)} 값` : ''}`;
      const fact = (label, value, sub, hue) => h('div', {'data-hue': hue || null}, h('dt', {textContent: label}), h('dd', {textContent: value}), h('small', {textContent: sub}));
      facts.replaceChildren(fact(`검사 완료 · ${w}분`, S.lines ? `${done}건` : '—', avg == null ? M.dayState === 'failed' ? '이전 24시간 평균 조회 실패' : '이전 24시간 평균 확인 중' : `이전 24시간 평균 ${avg.toFixed(1)}건/${w}분`, 'done'),
        fact(`불량 · ${w}분`, S.lines ? `${bad} / ${done}건` : '—', `불량률 ${rate(bad, done)}`, bad ? 'bad' : ''), fact('불량률 · 1시간', xs ? rate(sum('defect'), sum('total')) : '—', xs ? `${sum('defect')} / ${sum('total')}건 · 판정 대기 ${sum('pending')}건 포함` : M.hourState === 'failed' ? '조회 실패' : '확인 중', xs && sum('defect') ? 'bad' : ''));
      if (!xs) { plot.replaceChildren(h('p', {className: 'plv-empty', textContent: M.hourState === 'failed' ? '추이 조회 실패' : '추이 확인 중'})); trendNote.textContent = ''; return; }
      if (!sum('total')) { plot.replaceChildren(h('p', {className: 'plv-empty', textContent: '최근 1시간 검사 없음'})); trendNote.textContent = ''; return; }
      const K = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--text-scale')) || 1, E = Math.max(0, Math.round(20 * (K - 1))), L = Math.round(44 * K), R = 6, step = (W - L - R) / xs.length, X = i => L + i * step, bw = Math.min(40, step * .68), tip = x => `${clock(x.t, false)}~${clock(x.until, false)} · ${x.total ? `검사 ${x.total}건 · 불량 ${x.defect}건 · 판정 대기 ${x.pending}건 · 불량률 ${rate(x.defect, x.total)}` : '검사 없음'}`;
      const kids = [], text = (x, y, t, cls = 'axis', anchor = 'end') => { const n = svg('text', {x, y, class: cls, 'text-anchor': anchor}); n.textContent = t; kids.push(n); };
      const axes = (y0, H, top, fmt, title) => { text(0, y0 - 12 * Math.max(1, K), title, 'title', 'start'); for (const f of [0, .5, 1]) { const y = y0 + H - f * H; kids.push(svg('path', {d: `M${L} ${y.toFixed(1)}H${W - R}`, class: 'grid'})); text(L - 8, y + 4, fmt(top * f)); } };
      const bars = (y0, H, key, title, cls) => { const top = nice(Math.max(...xs.map(x => x[key])), 2); axes(y0, H, top, v => String(Math.round(v)), title);
        xs.forEach((x, i) => { if (!x.total) { kids.push(svg('path', {d: `M${(X(i) + step / 2 - 4).toFixed(1)} ${y0 + H - 4}h8`, class: 'none'})); return; } const v = x[key] / top * H; if (v) kids.push(svg('rect', {x: (X(i) + (step - bw) / 2).toFixed(1), y: (y0 + H - v).toFixed(1), width: bw.toFixed(1), height: v.toFixed(1), rx: 1, class: `${cls}${x.partial ? ' partial' : ''}`})); }); };
      bars(26 + E, 92, 'total', '검사 완료 (건)', 'all'); bars(158 + 2 * E, 56, 'defect', '불량 (건)', 'bad');
      const every = Math.max(1, Math.ceil(56 / step)); xs.forEach((x, i) => { if (i % every === 0) text(X(i) + step / 2, 236 + 3 * E, clock(x.t, false), 'axis', 'middle'); });
      xs.forEach((x, i) => { const hit = svg('rect', {x: X(i).toFixed(1), y: 14, width: step.toFixed(1), height: 204 + 2 * E, class: 'hit'}), t = svg('title'); t.textContent = tip(x); hit.append(t); kids.push(hit); });
      plot.replaceChildren(svg('svg', {viewBox: `0 0 ${W} ${242 + 3 * E}`, class: 'plv-chart', role: 'img', 'aria-label': `${scopeName()} 최근 1시간: 검사 ${sum('total')}건, 불량 ${sum('defect')}건, 불량률 ${rate(sum('defect'), sum('total'))}`}, ...kids));
      trendNote.textContent = '';
    }
    new ResizeObserver(() => { if (S.on) drawTrend(); }).observe(plot);

    // ------------------------------------------------------------ 불량 원인 분석: 지난 24시간에서 평소를 벗어난 시간을 찾고, 그 시간의 유형 · 위치 · 다른 라인을 평소와 견준다
    // 저장된 기록에서 계산한 값과 '먼저 볼 곳'(추정)을 나눈다. 원인을 확정하지 않는다
    const HOUR = 36e5, N = {pick: null, key: '', at: 0, now: null, base: null, failed: false, seq: 0};
    const query = extra => { const q = new URLSearchParams({source: 'line', ...extra}); if (S.line !== 'all') q.set('line', S.line); return `/api/inference/history?${q}`; };
    const hourName = t => { const k = x => new Date(x).toLocaleDateString('ko-KR', {timeZone: 'Asia/Seoul'}), days = k(t) === k(Date.now()) ? '' : '어제 '; return `${days}${Number(clock(t, false).slice(0, 2))}시`; };
    function dayRows(line) {
      const m = M.day, end = Math.floor(Date.parse(m.generated_at) / HOUR) * HOUR, by = new Map();
      for (const p of m.trend.points) if (line === 'all' || p.line === line) { const t = Math.floor(Date.parse(p.at) / HOUR) * HOUR, x = by.get(t) || {total: 0, defect: 0}; x.total += p.total; x.defect += p.defect; by.set(t, x); }
      return Array.from({length: 24}, (_, i) => { const t = end - (23 - i) * HOUR; return {t, total: 0, defect: 0, ...by.get(t)}; });
    }
    // 라인마다 자기 평소와 견준다. 고르지 않았으면 가장 최근에 벗어난 시간을 보여 준다
    function analyse() {
      const codes = [...new Set([...(S.lines?.lines || []).map(l => l.line), ...M.day.trend.points.map(p => p.line)])], per = new Map(codes.map(c => [c, A.control(dayRows(c))]));
      const events = [...per].flatMap(([line, c]) => c.rows.filter(x => x.out).map(x => ({line, t: x.t, rate: x.defect / x.total, usual: c.p, defect: x.defect, total: x.total}))).sort((a, b) => b.t - a.t || b.defect / b.total - a.defect / a.total);
      const mine = events.filter(e => S.line === 'all' || e.line === S.line);
      const line = S.line !== 'all' ? S.line : N.pick?.line || mine[0]?.line || 'all', c = per.get(line) || A.control(dayRows('all'));
      const last = [...c.rows].reverse().find(x => x.total >= 20) || [...c.rows].reverse().find(x => x.total), t = N.pick && c.rows.some(x => x.t === N.pick.t) ? N.pick.t : mine.find(e => e.line === line)?.t ?? last?.t ?? null;
      return {per, events, mine, line, c, t, row: c.rows.find(x => x.t === t), event: events.find(e => e.line === line && e.t === t)};
    }
    // 고른 시간의 모든 라인 불량과, 견줄 평소 불량(같은 라인의 최근 기록에서 벗어난 시간 제외)
    function readDefects(v) {
      if (!v || v.t == null || !S.on || S.sim) return;
      const key = `${v.line}|${v.t}`, live = v.t + HOUR > Date.now();
      if (N.key === key && (N.failed ? Date.now() - N.at < 15000 : !live || Date.now() - N.at < 60000)) return;
      if (N.key !== key) Object.assign(N, {key, now: null, base: null, failed: false});
      N.at = Date.now(); const seq = ++N.seq, kst = x => new Date(x + 9 * HOUR).toISOString(), get = q => window.ZeroDefectQuery.json(`/api/inference/history?${new URLSearchParams({source: 'line', prediction: 'defect', status: 'done', ...q})}`);
      const pages = async (q, max) => { const out = []; for (let page = 1; page <= max; page++) { const j = await get({...q, page}); out.push(...(j.records || [])); if (!j.has_next) break; } return [...new Map(out.map(x => [x.id, x])).values()]; };
      const until = v.t + HOUR - 6e4;
      Promise.all([pages({date_from: kst(v.t).slice(0, 10), time_from: kst(v.t).slice(11, 16), date_to: kst(until).slice(0, 10), time_to: kst(until).slice(11, 16)}, 6), pages(v.line === 'all' ? {} : {line: v.line}, 3)])
        .then(([now, base]) => { if (seq !== N.seq) return; Object.assign(N, {now, base, failed: false}); drawAnalysis(); }, () => { if (seq !== N.seq) return; N.failed = true; drawAnalysis(); });
    }
    const typeOf = r => r.reviewed_defect_type || r.defect_type, boxesOf = r => r.reviewed_boxes?.length ? r.reviewed_boxes.map(b => [b.x, b.y, b.w, b.h]) : (r.regions || []).map(g => Array.isArray(g) ? g : g?.bbox).filter(Array.isArray);
    const SIDE = {left: '왼쪽', mid: '가운데', right: '오른쪽'};
    function evidence(v) {
      if (!N.now || !N.base || N.key !== `${v.line}|${v.t}`) return null;
      const hourOf = r => Math.floor(Date.parse(r.created_at) / HOUR) * HOUR, all = N.now.filter(r => hourOf(r) === v.t), now = all.filter(r => v.line === 'all' || r.line === v.line);
      const base = N.base.filter(r => hourOf(r) !== v.t && !v.per.get(r.line)?.rows.find(x => x.t === hourOf(r))?.out);
      const boxes = [...now, ...base].flatMap(boxesOf), W = Math.max(184, ...boxes.map(b => b[0] + b[2])), H = Math.max(600, ...boxes.map(b => b[1] + b[3]));   // 이미지 크기는 응답에 없어 저장된 좌표의 끝을 쓴다
      const side = r => { const b = boxesOf(r).sort((x, y) => y[2] * y[3] - x[2] * x[3])[0]; if (!b) return null; const c = (b[0] + b[2] / 2) / W; return c < 1 / 3 ? 'left' : c < 2 / 3 ? 'mid' : 'right'; };
      const others = new Map(); for (const r of all) if (r.line !== v.line) { if (!others.has(r.line)) others.set(r.line, []); others.get(r.line).push(r); }
      return {now, base, W, H, type: A.compare(now, base, typeOf, Object.keys(DEFECT)), side: A.compare(now, base, side, Object.keys(SIDE)), burst: A.burst(now.map(r => Date.parse(r.created_at))), others};
    }
    const main = rs => { const c = Object.keys(DEFECT).map(k => [k, rs.filter(r => typeOf(r) === k).length]).sort((a, b) => b[1] - a[1])[0]; return rs.length && c[1] / rs.length >= .5 ? c[0] : null; };
    function findings(v, e) {
      const pct = x => `${Math.round(100 * x)}%`, out = [], same = v.events.filter(x => x.t === v.t && x.line !== v.line), peers = [...v.per].filter(([l, c]) => l !== v.line && c.enough && (c.rows.find(x => x.t === v.t)?.total || 0) >= 20);
      const top = e && main(e.now), peerTop = e && same.length === 1 && main(e.others.get(same[0].line) || []);
      out.push(['시점', e?.burst && v.event ? `${hourName(v.t).replace(/\d+시$/, '')}${clock(e.burst.from, false)}~${clock(e.burst.to, false)}에 집중` : `${hourName(v.t)} · 검사 ${v.row.total}건 중 불량 ${v.row.defect}건`]);
      if (v.line !== 'all' && v.event) out.push(['다른 라인', same.length ? `${same.map(x => `${nameOf(x.line)} ${pct(x.rate)}`).join(', ')}도 함께 상승${top && peerTop ? top === peerTop ? ', 유형도 같음' : `, 유형은 다름 (${DEFECT[peerTop]})` : ''}` : peers.length ? '평소 범위' : '비교할 검사 부족']);
      const diff = (c, names, word) => c.top === undefined ? `판단하기에 불량이 적음 (${c.n}건)` : c.top ? `${names[c.top.key]}${word} ${pct(c.top.usual)} → ${pct(c.top.share)}` : '평소와 비슷';
      if (e) { out.push(['유형', diff(e.type, DEFECT, ' 비중')], ['위치', diff(e.side, SIDE, ' 비중')]); }
      if (e && v.event) {
        const alike = same.filter(x => top && main(e.others.get(x.line) || []) === top);
        const where = same.length && alike.length ? '공용 검사 셀(카메라 · 조명 · 모델)과 공통 소재' : v.line === 'all' ? '라인별 불량률' : same.length || peers.length ? `${nameOf(v.line)}의 소재와 투입 조건` : `${nameOf(v.line)}와 공용 검사 셀`;
        out.push(['먼저 볼 곳 (추정)', `${where}${e.side.top ? `, ${SIDE[e.side.top.key]}에 닿는 롤 · 가이드` : ''}`, 'act']);
      }
      return out;
    }
    function drawControl(v) {
      const W = Math.max(300, control.clientWidth || 620), K = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--text-scale')) || 1, H = Math.round(236 + 24 * (K - 1)), L = Math.round(40 * K), R = 8, T = Math.round(18 * K), B = Math.round(24 * K), xs = v.c.rows, step = (W - L - R) / xs.length, X = i => L + (i + .5) * step;
      const usual = v.c.p ?? 0, top = Math.min(1, Math.max(.2, Math.ceil(Math.max(usual * 3, ...xs.filter(x => x.total >= 5).map(x => x.defect / x.total)) * 1.1 * 5) / 5)), Y = r => T + (H - T - B) * (1 - Math.min(r, top) / top), kids = [];
      const text = (x, y, t, cls = 'axis', anchor = 'end') => { const n = svg('text', {x, y, class: cls, 'text-anchor': anchor}); n.textContent = t; kids.push(n); };
      // 평소 범위: 시간마다 검사 수가 달라 폭도 달라진다. 20건이 안 되는 시간은 범위가 너무 넓어 그리지 않는다
      if (v.c.enough) for (const [i, x] of xs.entries()) if (x.total >= 20) kids.push(svg('rect', {x: (L + i * step).toFixed(1), width: step.toFixed(1), y: Y(x.limit ? x.limit / x.total : top).toFixed(1), height: (H - B - Y(x.limit ? x.limit / x.total : top)).toFixed(1), class: 'range'}));
      for (const f of [0, .5, 1]) { kids.push(svg('path', {d: `M${L} ${Y(top * f).toFixed(1)}H${W - R}`, class: 'grid'})); text(L - 7, Y(top * f) + 4, `${Math.round(100 * top * f)}%`); }
      if (v.c.enough) kids.push(svg('path', {d: `M${L} ${Y(usual).toFixed(1)}H${W - R}`, class: 'usual'}));
      let d = '', pen = false; xs.forEach((x, i) => { if (!x.total) { pen = false; return; } d += `${pen ? 'L' : 'M'}${X(i).toFixed(1)} ${Y(x.defect / x.total).toFixed(1)}`; pen = true; }); kids.push(svg('path', {d, class: 'line'}));
      const every = Math.max(1, Math.ceil(46 * K / step));
      xs.forEach((x, i) => { const y = Y(x.defect / (x.total || 1)); if (i % every === 0) text(X(i), H - 6, `${Number(clock(x.t, false).slice(0, 2))}시`, 'axis', 'middle');
        if (x.total) kids.push(svg('circle', {cx: X(i).toFixed(1), cy: y.toFixed(1), r: x.out ? 5 : 2.6, class: x.out ? 'dot out' : 'dot'})); else kids.push(svg('path', {d: `M${(X(i) - 3).toFixed(1)} ${H - B - 4}h6`, class: 'none'}));
        if (x.out) text(Math.min(W - R - 16, Math.max(L + 16, X(i))), Math.max(12, y - 10), rate(x.defect, x.total), 'peak', 'middle'); });
      xs.forEach((x, i) => { const hit = svg('rect', {x: (L + i * step).toFixed(1), y: T, width: step.toFixed(1), height: H - T - B, class: `hit${x.t === v.t ? ' on' : ''}${x.total ? ' pick' : ''}`, 'data-t': x.t}), t = svg('title'); t.textContent = `${hourName(x.t)} · ${x.total ? `검사 ${x.total}건 · 불량 ${x.defect}건 · ${rate(x.defect, x.total)}${x.out ? ' · 평소 범위를 벗어남' : ''}` : '검사 없음'}`; hit.append(t); if (x.total) hit.addEventListener('click', () => pickHour(v.line, x.t)); kids.push(hit); });
      const has = xs.filter(x => x.total), at = has.findIndex(x => x.t === v.t), move = n => { const x = has[at + n]; if (x) { pickHour(v.line, x.t); control.querySelector(`[data-move="${n}"]`)?.focus({preventScroll: true}); } };
      const nav = (n, t, label) => h('button', {type: 'button', className: 'plv-link', 'data-move': n, 'aria-label': label, disabled: !has[at + n], textContent: t, onclick: () => move(n)});
      control.replaceChildren(h('div', {className: 'plv-chart-head'}, h('b', {textContent: `${v.line === 'all' ? scopeName() : nameOf(v.line)} 시간별 불량률`}), h('span', {className: 'plv-key'}, ...[['line', '불량률'], ...(v.c.enough ? [['range', '평소 범위'], ['out', '벗어남']] : [])].map(([k, t]) => h('span', {'data-key': k}, h('i'), t))), h('span', {className: 'plv-nav'}, nav(-1, '이전', '이전 시간 분석'), h('b', {textContent: v.t == null ? '' : hourName(v.t)}), nav(1, '다음', '다음 시간 분석'))),
        svg('svg', {viewBox: `0 0 ${W} ${H}`, class: 'plv-chart', role: 'img', 'aria-label': `최근 24시간 시간별 불량률. ${v.c.enough ? `평소 ${rate(Math.round(usual * 1000), 1000)}, 벗어난 시간 ${xs.filter(x => x.out).length}개` : '비교할 검사 부족'}`}, ...kids));
    }
    function drawMix(v, e) {
      if (!e) { mix.replaceChildren(h('p', {className: 'plv-empty', textContent: N.failed ? '불량 기록 조회 실패' : '불량 기록 확인 중'})); return; }
      const name = hourName(v.t), bar = (cls, share, n) => h('span', {className: `plv-share ${cls}`}, h('i', {style: `transform:scaleX(${(share || 0).toFixed(3)})`}), h('b', {textContent: share == null ? '—' : `${Math.round(100 * share)}%`, title: `${n}건`}));
      const strip = (rs, cls, label) => h('figure', {}, svg('svg', {viewBox: `-2 -2 ${e.W + 4} ${e.H + 4}`, role: 'img', 'aria-label': `${label} 불량 ${rs.length}건의 결함 위치`}, svg('rect', {width: e.W, height: e.H, rx: 6, class: 'plate'}), ...rs.flatMap(boxesOf).map(([x, y, width, height]) => svg('rect', {x, y, width, height, class: cls}))), h('figcaption', {}, h('b', {textContent: label}), ` ${rs.length}건`));
      const base = [...e.base].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)).slice(0, Math.max(20, e.now.length));   // 건수가 다르면 겹친 진하기를 견줄 수 없어 평소도 비슷한 수만 그린다
      mix.replaceChildren(h('div', {className: 'plv-types'}, h('div', {className: 'plv-chart-head'}, h('b', {textContent: '결함 유형'}), h('span', {className: 'plv-key'}, h('span', {'data-key': 'now'}, h('i'), name), h('span', {'data-key': 'base'}, h('i'), '평소'))),
        h('ul', {}, e.type.items.map(x => h('li', {'data-rose': x.rose ? '' : null}, h('span', {textContent: DEFECT[x.key]}), h('div', {}, bar('now', x.share, x.now), bar('base', x.usual, x.base)))))),
        h('div', {className: 'plv-place'}, h('div', {className: 'plv-chart-head'}, h('b', {textContent: '결함 위치'})), h('div', {className: 'plv-strips'}, strip(e.now, 'now', name), strip(base, 'base', '평소'))));
    }
    function pickHour(line, t) { N.pick = {line, t}; drawAnalysis(); }
    function drawAnalysis() {
      const wait = S.sim ? '시연 중 · 실제 값 숨김' : !M.day ? M.dayState === 'failed' ? '24시간 기록 조회 실패' : '24시간 기록 확인 중' : !M.day.trend.points.some(inScope) ? '최근 24시간 검사 없음' : '';
      const sub = wait ? '' : `최근 24시간${M.dayState === 'failed' ? ` · 조회 실패, ${clock(M.day.generated_at)} 값` : ''}`; if (anaSub.textContent !== sub) anaSub.textContent = sub;
      if (wait) { if (!same(verdict, 'wait', wait)) { verdict.replaceChildren(h('p', {className: 'plv-empty', textContent: wait})); control.replaceChildren(); mix.replaceChildren(); control.__sig = mix.__sig = null; } return; }
      const v = analyse(); readDefects(v);
      const e = v.t == null ? null : evidence(v), W = control.clientWidth, look = [W, document.documentElement.style.cssText], stamp = [S.line, v.line, v.t, M.day.generated_at, S.lines?.lines.map(l => l.name)];
      if (!same(control, stamp, look)) drawControl(v);
      const ids = e && [e.now.map(r => [r.id, typeOf(r)]), e.base.length];
      if (!same(mix, stamp, N.failed, ids)) drawMix(v, e);
      if (same(verdict, stamp, N.failed, ids, !!N.pick)) return;
      const act = document.activeElement?.closest?.('.plv-verdict') === verdict ? document.activeElement.dataset.act : null, now = v.c.rows.filter(x => x.total >= 20).at(-1), short = !v.c.enough;
      const title = v.event ? `${nameOf(v.line)} 불량률 ${rate(v.event.defect, v.event.total)}` : short ? '비교할 검사가 부족함' : v.mine.length ? `${hourName(v.t)} 불량률 평소 범위` : '평소 범위를 벗어난 시간 없음';
      const line2 = v.event ? `${hourName(v.t)} · 평소 ${rate(Math.round(v.event.usual * 1000), 1000)}${now && now.t !== v.t ? now.out ? ' · 지금도 벗어남' : ' · 지금은 평소 범위' : ''}` : short ? `검사 ${v.c.n}건 · 100건부터 판단` : `평소 불량률 ${rate(Math.round(v.c.p * 1000), 1000)}`;
      verdict.replaceChildren(h('div', {className: 'plv-result', 'data-state': v.event ? now?.out ? 'fault' : 'warn' : short ? null : 'good'}, h('strong', {textContent: title}), h('span', {textContent: line2})),
        v.mine.length > 1 || v.mine.length && !v.event ? h('div', {className: 'plv-chips', role: 'group', 'aria-label': '평소 범위를 벗어난 시간'}, v.mine.slice(0, 4).map(x => h('button', {type: 'button', 'data-act': `${x.line}${x.t}`, 'aria-pressed': String(x.line === v.line && x.t === v.t), onclick: () => pickHour(x.line, x.t)}, `${nameOf(x.line)} ${hourName(x.t)}`, h('span', {className: 'plv-bad', textContent: rate(x.defect, x.total)})))) : '',
        v.row ? h('dl', {className: 'plv-why'}, findings(v, e).map(([k, t, cls]) => h('div', {className: cls || ''}, h('dt', {textContent: k}), h('dd', {textContent: t})))) : '',
        v.row?.defect && document.querySelector('[data-tab="history"]:not([hidden])') ? h('button', {type: 'button', className: 'plv-link', 'data-act': 'open', textContent: `이 시간 불량 ${v.row.defect}건 보기`, onclick: () => P.openHistory({line: v.line, state: 'defect', from: v.t, to: v.t + HOUR - 6e4})}) : '');
      if (act) verdict.querySelector(`[data-act="${act}"]`)?.focus({preventScroll: true});
    }
    new ResizeObserver(() => { if (S.on) drawAnalysis(); }).observe(control);

    // ------------------------------------------------------------ 사람 판정 대기: 오래된 순. 이력 조회는 최신순이라 마지막 쪽을 읽는다
    const Q = {url: '', poll: null, rows: null, prev: null, failed: false, page: 1, key: ''};
    function readPending() {
      const ps = (M.hour?.pending || []).filter(inScope), total = M.hour ? ps.reduce((n, p) => n + pendingOf(p), 0) : null;
      if (Q.key !== S.line) { Q.key = S.line; Q.rows = null; Q.failed = false; Q.page = 0; }
      const page = Math.max(1, Math.ceil((total || 0) / 50)), url = S.on && !S.sim && total ? query({status: 'pending', page}) : '';
      if (url !== Q.url) {
        Q.poll?.stop(); Q.poll = null; Q.url = url;
        if (url) (Q.poll = P.poll({url, interval: 15000, success: j => { if (Q.url !== url) return; if (j.records?.length || !Q.rows) Q.rows = (j.records || []).slice().sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)); Q.failed = false; drawPending(); }, failure: () => { if (Q.url === url) { Q.failed = true; drawPending(); } }})).start();
      }
      return {total, day: ps.reduce((n, p) => n + (p.last_24h || 0), 0)};
    }
    function drawPending() {
      const {total, day} = readPending(), rows = (Q.rows || []).slice(0, 5);
      const sub = S.sim ? '시연 중' : total == null ? M.hourState === 'failed' ? '조회 실패' : '확인 중' : `${scopeName()} 미해결 ${total}건 · 24시간 내 발생 ${day}건`;
      if (pendTitle.textContent !== sub) pendTitle.textContent = sub;
      if (same(pendList, S.line, total, M.hourState, !!S.sim, Q.failed, !!Q.rows, rows.map(r => [r.id, span(ageOf(r.created_at))]))) return;
      const had = document.activeElement?.closest?.('.plv-pending')?.contains(document.activeElement) ? document.activeElement.dataset.id : null;
      if (S.sim || !total) { pendList.replaceChildren(h('p', {className: 'plv-empty', textContent: S.sim ? '시연 중 · 실제 값 숨김' : total === 0 ? '판정 대기 없음' : M.hourState === 'failed' ? '조회 실패' : '확인 중'})); return; }
      pendList.replaceChildren(!rows.length ? h('p', {className: 'plv-empty', textContent: Q.failed ? '대기 목록 조회 실패' : '대기 목록 확인 중'}) : h('ul', {}, rows.map(r => h('li', {}, h('button', {type: 'button', 'data-id': r.id, 'aria-label': `${nameOf(r.line)} ${WAIT[r.final_status] || ''} ${span(ageOf(r.created_at))} 대기, ${ctx.openPending ? '판정하기' : '검사 기록 보기'}`, onclick: () => (ctx.openPending || ctx.openTrace)(r.id, r.filename)},
        h('b', {textContent: nameOf(r.line)}), h('span', {textContent: WAIT[r.final_status] || r.final_status}), h('time', {dateTime: r.created_at, title: new Date(r.created_at).toLocaleString('ko-KR', {timeZone: 'Asia/Seoul'}), textContent: `${span(ageOf(r.created_at))}째`}))))),
        document.querySelector('[data-tab="history"]:not([hidden])') ? h('button', {type: 'button', className: 'plv-link', textContent: `전체 ${total}건 목록 보기`, onclick: () => P.openHistory({line: S.line, state: 'pending'})}) : '');
      if (had) pendList.querySelector(`[data-id="${had}"]`)?.focus({preventScroll: true});
    }

    const draw = () => { if (!S.on) return; drawFocus(); drawTable(); drawTrend(); drawAnalysis(); drawPending(); };
    return {node,
      // 화면이 보일 때만 조회한다
      show(on) {
        if (S.on === on) return; S.on = on;
        if (on) watches = [P.watch('metrics', {line: 'all', trendMinutes: 60}, (d, st) => { M.hour = d; M.hourState = st; draw(); }), P.watch('metricsDay', {}, (d, st) => { M.day = d; M.dayState = st; draw(); })];
        else { for (const w of watches) w.off(); watches = []; Q.poll?.stop(); Q.poll = null; Q.url = ''; }
      },
      update(next) { const moved = next.line !== S.line; Object.assign(S, next); rateHost.hidden = !!S.sim; const names = Object.fromEntries((S.lines?.lines || []).map(l => [l.line, l.name])); if (!same(rateHost, names)) ratePanel.update({names}); if (moved) ratePanel.update({line: S.sim ? 'all' : S.line}); if (moved) N.pick = null; draw(); },
      tick() { if (S.on) for (const [n, l] of ages) { const t = ageText(l); if (n.textContent !== t) n.textContent = t; } },
      reset() { Object.assign(M, {hour: null, day: null, hourState: 'loading', dayState: 'loading'}); Object.assign(N, {pick: null, key: '', now: null, base: null, failed: false, seq: N.seq + 1}); Object.assign(Q, {rows: null, key: ''}); S.lines = null; draw(); }};
  }
  // 작업자: 배정 라인만 담긴 같은 화면. 범위는 서버가 정한 응답 그대로 쓰고, 작업자가 볼 수 없는 인프라 API 는 부르지 않는다
  function mountWorker() {
    const host = document.getElementById('worker-monitor'), slot = document.getElementById('wm-view');
    if (!host || !slot) return;
    const LANE = ['var(--blue)', 'var(--error-ink)', 'var(--untyped-ink)', 'var(--normal-ink)', 'var(--muted)'], lane = code => LANE[(Number(/^line-(\d+)$/.exec(code)?.[1]) || 0) % LANE.length];
    const tabs = h('div', {className: 'noc-tabs plain', role: 'group', 'aria-label': '배정 라인 선택'}), stamp = document.getElementById('wm-updated');
    const st = {line: 'all', lines: null, linesAt: null, linesFailed: false, alerts: []};
    let view = null, on = false;
    function show() {
      const ls = st.lines?.lines || [];
      if (st.line !== 'all' && !ls.some(l => l.line === st.line)) st.line = 'all';
      if (!same(tabs, st.line, ls.map(l => [l.line, l.name]))) {
        const had = tabs.contains(document.activeElement);
        tabs.replaceChildren(...[['all', '배정 라인 전체'], ...ls.map(l => [l.line, l.name])].map(([id, name]) => h('button', {type: 'button', className: 'noc-tab', 'data-line': id, 'aria-pressed': String(st.line === id), textContent: name, onclick: () => { st.line = id; show(); }})));
        if (had) tabs.querySelector('[aria-pressed="true"]')?.focus({preventScroll: true});
      }
      tabs.hidden = ls.length < 2;
      stamp.textContent = st.linesFailed ? `조회 실패${st.linesAt ? ` · ${clock(st.linesAt)} 값` : ''}` : st.linesAt ? `${clock(st.linesAt)} 조회` : '';
      view?.update({...st});
    }
    const lines = P.poll({url: '/api/lines', interval: 10000, success: j => { st.lines = j; st.linesAt = Date.now(); st.linesFailed = false; show(); }, failure: () => { st.linesFailed = true; show(); }});
    const alerts = P.poll({url: '/api/alerts', interval: 30000, success: j => { st.alerts = (Array.isArray(j.alerts) ? j.alerts : []).filter(a => a.kind === 'defect_rate'); show(); }, failure: () => {}});
    const sync = () => {
      const now = !host.hidden && !host.closest('[hidden]'); if (now === on) return; on = now;
      if (on && !view) { view = build({id: 'wm-', lane, tabs, foot: '', openTrace: id => window.ZeroDefectTrace?.(id), openPending: (id, filename) => window.ZeroDefectInspect?.open(id, filename)}); slot.replaceChildren(view.node); }
      for (const p of [lines, alerts]) on ? p.start() : p.stop();
      view?.show(on); if (on) show();
    };
    for (const node of [host, document.getElementById('panel-monitor')]) new MutationObserver(sync).observe(node, {attributes: true, attributeFilter: ['hidden']});
    document.getElementById('wm-refresh').addEventListener('click', () => { lines.refresh(); alerts.refresh(); });
    setInterval(() => { if (on && !document.hidden) view?.tick(); }, 1000);
    // 계정이 바뀌면 이전 사람의 라인 값이 남지 않게 비운다
    const clear = () => { for (const p of [lines, alerts]) p.reset(); Object.assign(st, {line: 'all', lines: null, linesAt: null, linesFailed: false, alerts: []}); view?.reset(); if (on) for (const p of [lines, alerts]) p.start(); };
    window.addEventListener('session-ready', clear);
    sync();
  }
  window.ZeroDefectLineView = {build};
  mountWorker();
})();
