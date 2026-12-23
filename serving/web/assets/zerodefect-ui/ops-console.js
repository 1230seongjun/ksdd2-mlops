// OPS 통합 관제 (관리자 상시 표시용). 상태 판정은 ops-state.js 한 곳에서 하고 여기서는 그리기만 한다. 쓰기 요청 없음.
// 색: 정상은 무채색(종합 정상만 초록), 노랑 = 주의, 빨강 = 장애. 불량 제품은 색이 아니라 모양(사각형)으로 구분한다.
// 못 읽은 값은 0 이 아니라 '확인 불가', 조회가 실패하면 마지막 값에 '이전 값'을 붙인다. 사용자 · 계정 정보는 표시하지 않는다.
(() => {
  const P = window.ZeroDefectMonitorPanels, V = window.ZeroDefectInfraView, S = window.ZeroDefectOpsState;
  if (!P?.register || !V || !S) return;
  const {h, svgEl: svg, k8sOn, firingAlerts, STATE_TEXT} = P.kit, {issues, glyph, num, secs, since} = V, NO = '확인 불가';
  const clock = (t, sec = true) => new Date(t).toLocaleTimeString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false, hour: '2-digit', minute: '2-digit', ...(sec ? {second: '2-digit'} : {})});
  const span = s => s == null ? NO : s < 60 ? `${Math.round(s)}초` : s < 3600 ? `${Math.floor(s / 60)}분` : s < 86400 ? `${Math.floor(s / 3600)}시간 ${Math.floor(s % 3600 / 60)}분` : `${Math.floor(s / 86400)}일 ${Math.floor(s % 86400 / 3600)}시간`;
  const ageOf = iso => (Date.now() - Date.parse(iso)) / 1000;
  const empty = o => h('p', {className: 'mp-empty', textContent: STATE_TEXT[o._state === 'failed' ? 'failed' : 'loading']});
  const old = (o, k) => ['failed', 'stale'].includes(o._states?.[k]);
  const judge = (d, o) => S.judge(d, {states: o._states, errors: o._errors, at: o._at}, issues(d));
  const JUDGE = ['overview', 'incidents', 'k8s', 'lines', 'ops'];
  const link = (text, onclick, label) => h('button', {type: 'button', className: 'noc-link', textContent: text, 'aria-label': label || null, onclick});
  const DEFECT = {brown: '갈적색', black: '흑색', blue: '청색', surface: '표면'};

  // ---------------------------------------------------------------- ① 종합 상태
  P.register('ops.status', {title: '종합 상태', needs: JUDGE,
    draw(root, d, o) {
      const r = judge(d, o), L = r.lines, f = d.ops?.failures, w = d.ops?.pending, v = (k, text) => old(o, k) ? `${text} (이전 값)` : text;
      const top = r.problems.find(x => x.sev === 'fault') || r.problems[0];
      const why = r.state === 'expired' ? '다시 로그인해야 최신 상태를 볼 수 있습니다' : r.state === 'offline' ? `${r.confirmed ? '마지막으로 확인한 상태는 장애 · ' : ''}서버 응답 없음`
        : r.state === 'loading' ? '첫 조회 중' : r.state === 'idle' ? '검사 시스템 정상 · 모든 라인 계획 정지' : top ? `${top.where} ${top.what}${r.problems.length > 1 ? ` 외 ${r.problems.length - 1}건` : ''}`
        : r.blind.length ? `최신이 아님: ${r.blind.join(', ')}` : '예정 라인 수신과 검사 처리 정상';
      const times = ['overview', 'lines', 'incidents', 'ops'].map(k => o._at?.[k]).filter(Boolean), base = times.length === 4 ? Math.min(...times) : r.link.at;
      const kpi = (label, value, sub, state) => h('div', {className: 'ops-kpi', 'data-state': state || null}, h('span', {textContent: label}), h('strong', {textContent: value}), h('small', {textContent: sub}));
      const SYS = {ok: '정상', warn: '주의', fault: '장애', unknown: NO}, dead = ['expired', 'loading'].includes(r.state);
      return h('div', {className: 'ops-top'},
        h('div', {className: 'ops-state', 'data-state': r.tone, 'data-overall': r.state, role: 'status'}, h('span', {}, '종합 상태 ', h('b', {className: 'ops-env', textContent: r.env || '환경 확인 중'})), h('strong', {textContent: r.title}), h('small', {textContent: why}),
          r.state === 'expired' ? h('button', {type: 'button', className: 'primary', textContent: '다시 로그인', onclick: () => location.reload()}) : ''),
        kpi('검사 시스템', dead ? NO : SYS[r.system], d.overview?.pipeline?.kpis ? v('overview', `완료 ${num(d.overview.pipeline.kpis.throughput_per_min)}건/분`) : '처리량 확인 불가', dead ? '' : r.system === 'unknown' ? 'warn' : r.system),
        kpi('라인 수신', L.known ? `${L.receiving.length} / ${L.planned.length}` : NO, L.known ? v('lines', `수신 / 가동 예정${L.unknown.length ? ` · 계획 미확인 ${L.unknown.length}` : ''}${L.stopped.length ? ` · 계획 정지 ${L.stopped.length}` : ''}`) : '생산라인 조회 실패', L.allLost ? 'fault' : L.lost.length ? 'warn' : ''),
        kpi('사람 판정 대기', w ? `${num(w.total, 0)}건` : NO, w ? v('ops', w.oldest_at ? `최장 ${span(ageOf(w.oldest_at))} · 24시간 내 ${w.last_24h}건` : '밀린 판정 없음') : '조회 실패'),
        kpi('처리 실패', f ? `${f.total}건` : NO, f ? v('ops', `최근 ${f.hours}시간${f.total ? ` · 재검사 안 됨 ${f.open}건` : ''}`) : d.ops ? '비동기 검사 미사용' : '조회 실패', f?.open ? 'warn' : ''),
        kpi('기준 시각', base ? clock(base) : NO, r.state === 'offline' ? '마지막 갱신 · 화면 연결 끊김' : r.state === 'expired' ? '마지막 갱신 · 로그인 만료' : '모든 조회 성공 기준', r.state === 'offline' ? 'warn' : ''));
    }});

  // ---------------------------------------------------------------- ② 우선 확인할 문제: 없으면 한 줄, 있으면 펼친다
  P.register('ops.focus', {title: '우선 확인할 문제', needs: JUDGE,
    draw(root, d, o) {
      const r = judge(d, o), max = o.limit || 3, F = firingAlerts(d);
      // 경보 건수는 인프라 화면의 활성 경보와 같은 원천이다. 가동 계획 미확인 같은 OPS 판정 사유는 여기에 더하지 않는다
      const frame = (...body) => h('div', {className: 'ops-focus'}, h('div', {className: 'ops-focus-head'}, glyph('alert'), h('b', {textContent: '우선 확인'}),
        F.known && !old(o, 'overview') ? [['경보 심각', F.critical, 'fault'], ['경고', F.warning, 'warn']].map(([t, n, st]) => h('span', {'data-state': n ? st : null, textContent: `${t} ${n}`})) : h('span', {textContent: r.state === 'loading' ? '경보 확인 중' : '경보 확인 불가'})), h('div', {}, ...body));
      if (r.state === 'loading') return frame(h('p', {className: 'ops-clear', textContent: '확인 중'}));
      const gone = ['expired', 'offline'].includes(r.state), miss = gone ? h('p', {className: 'ops-clear', 'data-state': 'warn', textContent: `최신 상태를 확인할 수 없습니다.${r.problems.length ? ' 아래는 마지막으로 확인한 문제입니다.' : ''}`}) : r.blind.length ? h('p', {className: 'ops-clear', 'data-state': 'warn', textContent: `조회가 최신이 아님: ${r.blind.join(', ')}. 아래 목록이 전부가 아닐 수 있습니다.`}) : '';
      if (!r.problems.length) return frame(miss || h('p', {className: 'ops-clear', textContent: '확인할 문제 없음'}));
      const detail = x => x.kind !== '라인' || x.plan ? x.now : `${x.at ? `마지막 접수 ${clock(x.at)} · ${span(ageOf(x.at))} 전` : x.now}${x.heartbeat ? ' · 상태 보고는 정상' : x.heartbeat === false ? ' · 상태 보고도 끊김' : ''}`;
      return frame(miss, h('ul', {className: 'ops-issues'}, r.problems.slice(0, max).map(x => h('li', {'data-state': x.sev}, h('b', {textContent: x.sev === 'fault' ? '장애' : x.sev === 'warn' ? '주의' : '정보'}),
        h('strong', {textContent: `${x.where} · ${x.what}`}), h('span', {textContent: [detail(x), x.guess ? `추정: ${x.guess}` : ''].filter(Boolean).join(' · ')}), h('small', {textContent: x.kind !== '라인' && x.at ? `${since(x.at)}부터` : ''}),
        x.plan ? '' : link('상세', () => x.line ? o.onLine?.(x.line) : o.onGo?.(x), `${x.where} ${x.what} 상세`)))),
        r.problems.length > max ? h('p', {className: 'ops-clear'}, `외 ${r.problems.length - max}건 `, link('장애와 이벤트에서 모두 보기', () => o.onGo?.({tab: 'incident'}))) : '');
    }});

  // ---------------------------------------------------------------- ③ 라인 타일
  const SUPPLY = {receiving: ['', '가동'], starting: ['', '시작 중'], waiting_input: ['', '투입 대기'], lost: ['warn', '수신 끊김'], planned_stop: ['off', '계획 정지'], unknown: ['unknown', NO]};
  const kind = x => x.status === 'normal' ? 'good' : x.status === 'defect' ? 'bad' : 'wait';
  // 최근 검사 점: 양품 = 빈 원, 불량 = 채운 사각형, 판정 대기 = 빈 마름모. 왼쪽이 오래된 것
  const MARK = {good: x => svg('circle', {cx: x + 6, cy: 7, r: 4}), bad: x => svg('rect', {x: x + 1.5, y: 2.5, width: 9, height: 9}), wait: x => svg('path', {d: `M${x + 6} 1.5l5.5 5.5-5.5 5.5-5.5-5.5z`})};
  const mark = (k, x = 0) => { const m = MARK[k](x); m.setAttribute('class', k); return m; };
  function dots(rows, slots) {
    const xs = [...new Map(rows.map(x => [String(x.id), x])).values()].slice(0, slots).reverse(), n = k => xs.filter(x => kind(x) === k).length, per = 10;
    const cell = (k, i) => { const m = mark(k); m.setAttribute('transform', `translate(${i % per * 15} ${Math.floor(i / per) * 15})`); return m; };
    return svg('svg', {class: 'ops-dots', viewBox: `0 0 ${per * 15} ${Math.ceil(slots / per) * 15}`, role: 'img', 'aria-label': xs.length ? `최근 검사 ${xs.length}건: 양품 ${n('good')}, 불량 ${n('bad')}, 판정 대기 ${n('wait')}` : '최근 검사 없음'}, ...xs.map((x, i) => cell(kind(x), i)));
  }
  P.register('ops.lines', {title: '생산라인', needs: ['lines', 'ops'],
    draw(root, d, o) {
      if (!d.lines) return empty(o);
      const w = d.lines.window_minutes, L = S.lines(d), slots = d.ops?.per_line || 20;
      return h('div', {}, h('div', {className: 'ops-legend', 'aria-hidden': 'true'}, ...[['good', '양품'], ['bad', '불량'], ['wait', '판정 대기']].map(([k, t]) => h('span', {}, svg('svg', {class: 'ops-dots', viewBox: '0 0 12 14'}, mark(k)), t)), h('span', {textContent: `최근 최대 ${slots}건 · 마지막 칸이 최신`})),
        h('ul', {className: 'ops-tiles'}, L.all.map(l => {
          const s = l.supply_state || 'unknown', [tone, text] = SUPPLY[s] || SUPPLY.unknown, recent = d.ops?.recent?.[l.line], at = l.last_received || l.last_seen;
          const why = s === 'unknown' ? (l.plan ? '상태 보고 없음' : '계획 미확인') : s === 'lost' ? (l.heartbeat_fresh ? '상태 보고는 정상' : '상태 보고도 끊김') : l.failed ? `처리 실패 ${l.failed}건 · ${d.lines.failed_hours}시간` : '';
          return h('li', {}, h('button', {type: 'button', className: 'ops-tile', 'data-line': l.line, 'data-supply': s, 'data-state': s === 'lost' && L.allLost ? 'fault' : tone || null, title: l.name || l.line, onclick: () => o.onLine?.(l.line)},
            h('span', {className: 'ops-tile-top'}, h('b', {textContent: l.name || l.line}), h('strong', {}, h('i'), old(o, 'lines') ? `${text} (이전 값)` : text)),
            h('span', {className: 'ops-tile-count'}, h('strong', {textContent: l.processed == null ? NO : String(l.processed)}), ` 건 / ${w}분`),
            h('span', {className: 'ops-tile-row', textContent: l.processed ? `불량 ${l.defects}/${l.processed} · ${(100 * l.defects / l.processed).toFixed(l.defects && l.defects / l.processed < .1 ? 1 : 0)}%` : '불량 —'}),
            h('span', {className: 'ops-tile-row', textContent: at ? `최종 수신 ${ageOf(at) < 86400 ? clock(at) : `${span(ageOf(at))} 전`}` : '최종 수신 기록 없음'}), why ? h('small', {textContent: why}) : '',
            d.ops ? recent?.length ? dots(recent, slots) : h('small', {textContent: `최근 ${d.ops.hours}시간 검사 없음`}) : h('small', {textContent: `최근 검사 ${NO}`}))); })));
    }});

  // ---------------------------------------------------------------- ④ 공정 지도
  const per = v => v == null ? NO : `${num(v)}건/분`, cnt = v => v == null ? NO : `${num(v, 0)}건`;
  const STAGES = [['intake', '접수 API', m => `접수 ${per(m.intake_per_min)}`], ['outbox', 'DB · Outbox', m => `미전송 ${cnt(m.outbox_unpublished)}`], ['publisher', 'Publisher', m => `발행 ${per(m.published_per_min)}`],
    ['queue', 'RabbitMQ', m => `큐 대기 ${cnt(m.rabbitmq_ready)}`], ['consumer', 'Consumer', m => `완료 ${per(m.throughput_per_min)}`], ['result', '결과 저장', m => `5분간 ${cnt(m.window_completed)}`], ['model', 'Model Server', m => m.infer_p95_seconds == null ? '최근 추론 없음' : `추론 p95 ${secs(m.infer_p95_seconds)}`]];
  const maps = new WeakMap(), quiet = matchMedia('(prefers-reduced-motion: reduce)');
  P.register('ops.map', {title: '공정 지도', needs: JUDGE,
    draw(root, d, o) {
      if (!d.overview) return empty(o);
      let M = maps.get(root);
      if (!M) { M = {box: h('div', {className: 'ops-map'}), list: h('ol', {className: 'ops-flow'}), dot: h('i', {className: 'ops-token', hidden: true, 'aria-hidden': 'true'}), text: h('p', {className: 'ops-replay'}), seen: null, busy: false}; M.box.append(M.list, M.dot); maps.set(root, M); }
      const r = judge(d, o), p = d.overview.pipeline, stages = p?.status === 'ok' ? p.stages : [], order = STAGES.slice(0, 6).map(x => x[0]), lost = old(o, 'overview');
      // 멈춘 단계부터 흐름을 끊는다. Model Server 가 멈추면 요청하는 Consumer 자리에서 멈춘다. 조회 실패는 멈춤으로 그리지 않는다
      const stops = order.map((id, i) => r.blocked[id] === 'fault' || id === 'consumer' && r.blocked.model === 'fault' ? i : -1).filter(i => i >= 0), stop = stops.length ? stops[0] : -1;
      M.stopped = stop >= 0;
      const waiting = (d.lines?.lines || []).reduce((n, l) => n + (l.waiting || 0), 0);
      M.list.replaceChildren(...STAGES.map(([id, name, text]) => {
        const s = stages.find(x => x.id === id), ts = s?.targets || [], up = ts.filter(t => t.health === 'up').length, i = order.indexOf(id), blind = !s || s.status === 'disconnected' || s.status === 'unavailable' && !up, bad = r.blocked[id];
        const sub = bad ? (bad === 'fault' ? '멈춤' : s.status === 'failed' ? '응답 확인 필요' : '지연') : blind ? NO : ts.length > 1 ? `${up}/${ts.length} 응답` : i > stop && stop >= 0 ? '앞 단계에서 멈춤' : '';
        return h('li', {'data-stage': id, 'data-state': bad || (blind ? 'unknown' : ts.length > 1 && up < ts.length ? 'warn' : null), 'data-cut': stop >= 0 && i >= stop ? '' : null}, id === 'model' ? h('span', {className: 'ops-ask', textContent: '요청 ↓ ↑ 응답'}) : '', glyph(id), h('b', {textContent: name}), h('span', {textContent: s ? text(s.metrics || {}) : NO}), h('small', {textContent: sub}));
      }));
      M.text.textContent = M.note || (r.state === 'expired' || lost ? '지표가 이전 값입니다. 흐름의 정지를 뜻하지 않습니다.' : stop >= 0 ? `${STAGES[stop][1]} 단계에서 멈춤 · 완료를 기다리는 검사 ${waiting}건` : '새 검사가 완료되면 실제 기록을 재생합니다.');
      replay(M, d, o);
      return h('div', {}, M.box, M.text);
    }});

  // 새로 완료된 검사 하나를 저장된 시각(접수 · 발행 · 처리 시작 · 완료)의 비율대로 5초 안에 재생한다.
  // 처음 연 화면의 기록은 재생하지 않고 같은 ID 도 다시 재생하지 않는다. 저장되지 않은 단계 시각은 만들지 않는다
  async function replay(M, d, o) {
    if (!d.ops?.recent || old(o, 'ops')) return;
    const rows = Object.entries(d.ops.recent).flatMap(([line, xs]) => xs.map(x => ({...x, line}))), fresh = M.seen ? rows.filter(x => !M.seen.has(x.id)) : [];
    M.seen = new Set(rows.map(x => x.id));
    if (!fresh.length || M.busy || M.stopped) return;
    const x = fresh.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
    M.busy = true;
    try {
      const j = (await window.ZeroDefectQuery.json(`/api/inference/${encodeURIComponent(x.id)}/trace`)).job, t0 = Date.parse(j?.created_at), end = (Date.parse(j?.completed_at) - t0) / 1000;
      if (!(end > 0)) return;
      const keys = [['intake', '접수', 0], ['publisher', '발행', (Date.parse(j.published_at) - t0) / 1000], ['consumer', '처리 시작', (Date.parse(j.started_at) - t0) / 1000], ['result', '완료', end]].filter(k => k[2] >= 0 && k[2] <= end);
      M.box.dataset.replayed = x.id;
      M.text.textContent = M.note = `최근 처리 재생 · ${x.line} · ${keys.slice(1).map(([, n, s]) => `${n} ${s.toFixed(1)}초`).join(' → ')} · ${clock(j.completed_at)} 완료`;
      if (quiet.matches || keys.length < 2) return void await new Promise(done => setTimeout(done, 5000));
      const at = id => { const e = M.list.querySelector(`[data-stage="${id}"]`); return [e.offsetLeft + e.offsetWidth / 2, e.offsetTop]; }, ms = Math.min(5, Math.max(1.5, end)) * 1000, start = performance.now();
      M.dot.hidden = false;
      await new Promise(done => { (function step(now) {
        const s = Math.max(0, now - start) / ms * end, i = keys.findIndex(k => k[2] > s);
        if (i < 0 || !M.box.isConnected || M.stopped) return done();
        const [a, b] = [keys[i - 1], keys[i]], f = (s - a[2]) / (b[2] - a[2]), p = at(a[0]), q = at(b[0]);
        M.dot.style.transform = `translate(${p[0] + (q[0] - p[0]) * f}px, ${p[1] + (q[1] - p[1]) * f}px)`;
        requestAnimationFrame(step);
      })(start); });
    } catch { /* 기록을 못 읽으면 재생하지 않는다 */ } finally { M.busy = false; M.note = ''; M.dot.hidden = true; }
  }

  // ---------------------------------------------------------------- ④ 최근 불량 이미지 (원본 위에 저장된 위치만)
  const shots = new Map();
  function shot(x, o) {
    const key = `${x.id}|${x.reviewed_at || ''}`; if (shots.has(key)) return shots.get(key);
    const mine = Array.isArray(x.reviewed_boxes) && x.reviewed_boxes.length, boxes = mine ? x.reviewed_boxes.map(b => [b.x, b.y, b.w, b.h]) : (x.regions || []).map(g => Array.isArray(g) ? g : g?.bbox).filter(Array.isArray);
    const url = `/api/inference/${encodeURIComponent(x.id)}/image`, frame = h('span', {className: 'ops-shot'}), img = new Image(), type = DEFECT[x.defect_type] || '유형 없음';
    img.onload = () => frame.replaceChildren(svg('svg', {viewBox: `0 0 ${img.naturalWidth} ${img.naturalHeight}`, role: 'img', 'aria-label': `${type} 불량 이미지, 표시한 위치 ${boxes.length}곳`}, svg('image', {href: url, width: img.naturalWidth, height: img.naturalHeight}), ...boxes.map(([x, y, width, height]) => svg('rect', {x, y, width, height, class: mine ? 'mine' : 'ai'}))));
    img.onerror = () => { frame.textContent = '이미지 미보관'; }; img.src = url;
    const node = h('button', {type: 'button', className: 'ops-defect', onclick: () => { o.onLeave?.(); window.ZeroDefectNav?.go({tab: 'inspect', type: 'inspection', id: x.id}); }}, frame, h('b', {textContent: type}), h('small', {textContent: `${x.line}\n${clock(x.reviewed_at || x.created_at, false)}`}));
    node.title = `${x.reviewed_at ? '사람 판정' : 'AI 판정'} ${new Date(x.reviewed_at || x.created_at).toLocaleString('ko-KR', {timeZone: 'Asia/Seoul'})}`;
    shots.set(key, node); return node;
  }
  P.register('ops.defects', {title: '최근 불량', needs: ['ops'],
    draw(root, d, o) {
      if (!d.ops) return empty(o);
      const xs = d.ops.defects, keep = new Set(xs.map(x => `${x.id}|${x.reviewed_at || ''}`));
      for (const k of shots.keys()) if (!keep.has(k)) shots.delete(k);
      return xs.length ? h('div', {className: 'ops-defects'}, xs.map(x => shot(x, o))) : h('p', {className: 'noc-note', textContent: `최근 ${d.ops.hours}시간 불량 없음`});
    }});

  // ---------------------------------------------------------------- ⑤ 추세 (서버에 저장된 최근 1시간)
  P.register('ops.trend', {title: '최근 1시간 추세', needs: ['trend'], fluid: true,
    draw(root, d, o) {
      const t = d.trend; if (!t) return empty(o);
      if (t.status !== 'ok' || !t.points) return h('p', {className: 'noc-note', 'data-state': 'warn', textContent: `추세를 읽지 못했습니다${t.reason ? ` · ${t.reason}` : ''}`});
      const pts = t.points.map(p => ({...p, at: p.at * 1000})), W = root.clientWidth || 800, /* 열 수 기준은 noc.css .ops-charts 와 같다 */ w = Math.round(W > 480 ? (W - 40) / 3 : Math.max(240, W)), has = f => pts.filter(p => p[f] != null).length > 1;
      const one = (title, unit, series) => h('div', {className: 'ops-chart'}, h('div', {className: 'noc-chart-head'}, h('b', {textContent: title}), series.length > 1 ? h('div', {className: 'noc-legend'}, series.map(s => h('span', {className: s.cls}, h('i'), s.label))) : ''),
        series.some(s => has(s.field)) ? o.chart(pts, series, {unit, w, h: 128}) : h('p', {className: 'noc-note', textContent: '미수집'}));
      return h('div', {className: 'ops-charts'}, one('접수와 완료', '건/분', [{field: 'intake', label: '접수', cls: 's1'}, {field: 'done', label: '완료', cls: 's2'}]), one('큐 대기', '건', [{field: 'queue', label: '큐 대기', cls: 's1'}]),
        one(`접수에서 완료까지 p95 · ${t.goal_seconds == null ? '목표 미설정' : `목표 ${secs(t.goal_seconds)}`}`, '초', [{field: 'e2e', label: 'p95', cls: 's1'}]));
    }});

  // ---------------------------------------------------------------- ⑤ 운영 이벤트: 발생과 해소를 한 줄로 묶는다. 서버 기록만
  const RUN = {queued: '대기', running: '진행 중', stopping: '중지 중', succeeded: '성공', failed: '실패', skipped: '건너뜀', cancelled: '중지', busy: '서버 사용 중'}, MODEL = {anomaly: '이상 탐지', classifier: '결함 분류'};
  const ROLL = {canary: '승격 시험 중', promoted: '승격', aborted: '승격 취소', rolled_back: '되돌림'};
  P.register('ops.events', {title: '운영 이벤트', needs: ['recent', 'ops', 'lines', 'retrain'],
    draw(root, d, o) {
      const ev = [], add = (from, to, open, text, st) => { if (from) ev.push({at: Date.parse(to || from), from, to, open, text, st}); };
      for (const i of d.recent?.incidents || []) add(i.started_at, i.resolved_at, !i.resolved_at, `${i.title}${i.suspected?.[0] ? ` · 추정: ${i.suspected[0].replace(/\s*\(추정\)$/, '')}` : ''}`, i.severity === 'critical' ? 'fault' : 'warn');
      for (const g of d.ops?.gaps || []) add(g.since, g.until, false, `${g.line} 수신 공백`, 'warn');
      for (const l of S.lines(d).lost) add(l.last_received || l.last_seen, null, true, `${l.name || l.line} 수신 끊김`, 'warn');
      for (const r of d.retrain?.rollouts || []) add(r.finished_at || r.started_at, null, false, `모델 ${ROLL[r.status] || r.status}`, '');
      ev.sort((a, b) => b.open - a.open || b.at - a.at);
      const day = t => Date.now() - Date.parse(t) > 72e6 ? `${new Date(t).toLocaleDateString('ko-KR', {timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric'})} ` : '';
      return h('div', {}, ['recent', 'ops'].some(k => old(o, k)) ? h('p', {className: 'noc-note', 'data-state': 'warn', textContent: '일부 기록을 읽지 못해 빠진 이벤트가 있을 수 있습니다.'}) : '',
        ev.length ? h('ul', {className: 'ops-events'}, ev.slice(0, 6).map(e => h('li', {'data-state': e.open ? e.st : null}, h('time', {textContent: `${day(e.from)}${clock(e.from, false)}`}), h('span', {textContent: e.text, title: e.text}), h('b', {textContent: e.open ? `진행 중 · ${span(ageOf(e.from))}` : e.to ? `해소 · ${span((Date.parse(e.to) - Date.parse(e.from)) / 1000)}` : ''}))))
          : h('p', {className: 'noc-note', textContent: o._state === 'loading' ? '불러오는 중' : o._state === 'failed' ? '이벤트를 읽지 못했습니다.' : '최근 이벤트 없음'}));
    }});

  // ---------------------------------------------------------------- 모델 · 재학습 · 자동화: 한 줄 요약, 상세는 각 메뉴에서
  P.register('ops.ml', {title: '모델과 자동화', needs: ['training', 'trainingJobs', 'retrain', 'automation', 'k8s'],
    draw(root, d, o) {
      if (k8sOn(d.k8s) && !o.k8s) queueMicrotask(() => o._set({k8s: true}));
      const ms = d.training?.models?.status === 'ok' ? d.training.models.models || [] : null, bad = k => o._states?.[k] === 'failed';
      const cell = (name, text, state, tab) => h('li', {'data-state': state || null}, h('span', {textContent: name}), h('b', {textContent: text}), tab && document.querySelector(`[data-tab="${tab}"]:not([hidden])`) ? link('열기', () => { o.onLeave?.(); document.querySelector(`[data-tab="${tab}"]`).click(); }, `${name} 화면 열기`) : '');
      const model = key => { const m = ms?.find(x => x.key === key), v = m?.aliases?.champion?.version ?? m?.serving_version; return [m ? v != null ? `${MODEL[key]} v${v}` : `${MODEL[key]} 운영 모델 없음` : `${MODEL[key]} ${o._states?.training === 'loading' ? '확인 중' : NO}`, m?.serving_in_sync === false]; };
      const two = [model('anomaly'), model('classifier')], off = two.some(x => x[1]);
      const jobs = Array.isArray(d.trainingJobs) ? [...d.trainingJobs].sort((a, b) => Date.parse(b.finished_at || b.started_at) - Date.parse(a.finished_at || a.started_at)) : null, job = jobs?.[0];
      const A = d.automation, fails = A ? (A.history || []).filter(x => /fail|error/i.test(x.state || x.status || '')).length : null;
      return h('ul', {className: 'ops-ml'}, cell('운영 모델', `${two.map(x => x[0]).join(' · ')}${off ? ' · 서버 버전 다름' : ''}`, off ? 'warn' : ''),
        cell('재학습', job ? `${MODEL[job.model] || job.model} ${RUN[job.status] || job.status} · ${since(job.finished_at || job.started_at)}` : jobs ? '기록 없음' : bad('trainingJobs') ? NO : '확인 중', job?.status === 'failed' ? 'warn' : '', 'training'),
        cell('자동화', A ? `최근 ${(A.history || []).length}건 중 실패 ${fails}건` : k8sOn(d.k8s) ? (bad('automation') ? NO : '확인 중') : '이 환경에 없음', fails ? 'warn' : '', A ? 'automation' : ''),
        cell('배포 · 서비스 계정 인증', '수집 안 함'));
    }});
})();
