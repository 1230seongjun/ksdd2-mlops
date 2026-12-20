// 발표용 장애 시연 도구 (모니터링 하단 · 비모달 Popover). 화면 상태만 바꾸며 서버 · DB · 큐 · 모델 · K8s 에 아무 요청도 보내지 않는다.
// 운영 배포에서 이 파일을 빼면 버튼도 생기지 않는다 (noc.js 가 불러오기 실패를 무시).
// 시연 중에는 실제 지표 대신 가상 값만 '가상' 표시와 함께 보인다 (실제 · 가상 값을 섞지 않음). 1초마다 가상 시계가 한 칸 진행한다.
// 다른 화면에 가도 머리말의 '시연 중' 표시가 남고, 이미지 검사 화면은 zerodefect:demo 이벤트로 업무 영향만 표시한다.
// 끝나는 때: '종료' · '운영 화면 복귀' · 로그아웃(#logout-button 숨김) · 다른 계정 로그인(session-ready).
(() => {
  const noc = window.ZeroDefectNoc;
  if (!noc || document.getElementById('noc-demo-toggle')) return;
  const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); for (const k of kids) if (k != null && k !== '') n.append(k); return n; };
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const ramp = (t, t0, t1) => clamp((t - t0) / Math.max(1, t1 - t0), 0, 1);
  const mix = (a, b, f) => a + (b - a) * f;
  // 재현 가능한 흔들림 (같은 시각 = 같은 값) → 초기화 후 다시 재생해도 같은 그림
  const jitter = (t, seed, amp) => amp * Math.sin(t * 1.7 + seed * 3.1) * Math.cos(t * 0.37 + seed);

  // ---------------------------------------------------------------- 가상 공정 모델
  // 기준값(정상): 접수 12건/분, 처리 용량 30건/분, E2E 1.2초, 불량률 8%, 재검토 대기 6건.
  // 각 시나리오는 시간 t(초)에 따라 접수율 · 처리 용량 · 추론 실패율 · 수신 라인을 바꾸고, Queue 는 (접수 - 처리)를 적분해 쌓인다.
  const BASE = {intake: 12, capacity: 30, fail: 0, e2e: 1.2, reviews: 6};
  const LINES = [{line: 'sim-a', name: '가상 Line A'}, {line: 'sim-b', name: '가상 Line B'}, {line: 'sim-c', name: '가상 Line C'}];
  const SC = {
    normal: {title: '정상 운영', cause: null, impact: [], level: 'ok', drive: () => ({}),
      story: ['모든 단계 정상', '접수 = 처리 · Queue 대기 없음', '조치 불필요', '정상 유지 확인']},
    over: {title: '처리량 초과', cause: 'queue', impact: ['consumer', 'result'], level: 'warn',
      drive: t => ({intake: mix(12, 54, ramp(t, 2, 7))}),
      story: ['접수율이 처리 용량(30건/분)을 넘음', 'Queue 대기 · 최장 대기 · E2E 증가', 'Consumer 수평 확장 검토 (시연)', 'Queue 감소 · E2E 정상화 확인']},
    queue: {title: 'Queue 적체', cause: 'queue', impact: ['consumer', 'result'], level: 'warn',
      drive: t => ({capacity: mix(30, 4, ramp(t, 2, 6))}),
      story: ['RabbitMQ Ready 메시지 증가', 'Consumer 처리 속도 < 접수 속도', '느린 처리 원인 확인 (시연)', '대기 감소 · 최장 대기 정상화 확인']},
    consumer: {title: 'Consumer 장애', cause: 'consumer', impact: ['queue', 'result'], level: 'fault',
      drive: t => ({capacity: t < 4 ? 30 : 0, consumerDown: t >= 4}),
      story: ['Consumer 처리 중단 · 수집 대상 down', 'Queue 적체 · 결과 저장 중단', 'Consumer 재기동 (시연)', '처리량 회복 · Queue 감소 확인']},
    model: {title: 'Model 장애', cause: 'model', impact: ['consumer', 'queue', 'result', 'detector', 'classifier'], level: 'fault',
      drive: t => ({fail: mix(0, 0.55, ramp(t, 3, 9)), capacity: mix(30, 18, ramp(t, 3, 9)), modelDown: t >= 6}),
      story: ['/predict 5xx 증가 · 응답 지연', 'Consumer 재시도 · 처리 실패율 증가', '모델 로드 · 리소스 원인 진단 (시연)', '추론 성공 · 실패율 회복 확인']},
    api: {title: 'API 장애', cause: 'intake', impact: ['lines', 'web'], level: 'fault',
      drive: t => ({intake: t < 4 ? 12 : 0, apiDown: t >= 4}),
      story: ['접수 API 응답 실패 · 접수율 0', '라인 업로드 실패 · 하위 단계 처리 없음', 'API 프로세스 · 프록시 확인 (시연)', '접수 재개 · 라인 수신 확인']},
    silent: {title: '라인 수신 중단', cause: 'lines', impact: ['intake'], level: 'warn',
      drive: t => ({intake: mix(12, 4, ramp(t, 4, 6)), silent: t >= 4 ? ['sim-b', 'sim-c'] : []}),
      story: ['가상 Line B · C 수신 없음', '접수율 감소 · 서버 상태 정상', '라인 장비 · 네트워크 확인 (시연)', '수신 재개 확인']},
    recovery: {title: '복구 (Consumer 장애 이후)', cause: 'consumer', impact: ['queue', 'result'], level: 'recovery', startQueue: 160,
      drive: t => ({capacity: t < 5 ? 0 : 60, consumerDown: t < 5}),
      story: ['적체 상태에서 시작', 'Consumer 재기동 · 대기 메시지 소진', 'Queue · E2E 감소 추적', '신규 완료 확인 · 정상 복귀']},
  };
  const ORDER = ['normal', 'over', 'queue', 'consumer', 'model', 'api', 'silent', 'recovery'];
  const SPEED = 10;       // 가상 시간 가속: 실제 1초 = 가상 10초 (짧은 발표 시간 안에 적체 · 복구가 보이게). 화면에 '가상 시간 ×10' 표시

  let key = 'normal', running = false, paused = false, t = 0, startedAt = 0, timer = 0;
  let model = null;       // 현재 가상 상태 (tick 마다 갱신)
  let hist = [];          // 가상 시계열 (최근 120초)
  let tokenDebt = 0;

  function reset() {
    t = 0; hist = []; tokenDebt = 0;
    model = {queue: SC[key].startQueue || 0, oldest: SC[key].startQueue ? 300 : 0, done5: 60, failed5: 0};
    advance(true);
  }
  // 1초 진행: 접수 · 처리 · Queue · 지연 계산
  function advance(first = false) {
    if (!first) t++;
    const sc = SC[key], d = sc.drive(t) || {};
    const intake = Math.max(0, (d.intake ?? BASE.intake) + (d.intake === 0 ? 0 : jitter(t, 1, 1.2)));
    const cap = Math.max(0, d.capacity ?? BASE.capacity);
    const fail = d.fail ?? BASE.fail;
    const step = first ? 0 : SPEED / 60;   // 이번 칸에 흐른 가상 시간(분)
    const want = model.queue + intake * step;
    const processed = Math.min(want, cap * step);
    model.queue = Math.max(0, want - processed);
    const rateNow = step ? processed / step : Math.min(intake, cap);   // 건/분
    const done = rateNow * (1 - fail), failedRate = rateNow * fail;
    // 최장 대기 ≈ 대기 건수 / 처리율 (처리 없음이면 계속 증가)
    model.oldest = model.queue < 0.5 ? 0 : cap > 0 ? Math.min(model.queue / (cap / 60), 3600) : model.oldest + SPEED;
    if (sc.level === 'recovery' && t >= 5 && model.queue < 0.5 && !model.recoveredAt) model.recoveredAt = t;
    const e2e = BASE.e2e + (cap > 0 ? model.queue / (cap / 60) : model.oldest) + 2.5 * fail + jitter(t, 2, 0.08);
    model.done5 = mix(model.done5, done * 5, 0.2); model.failed5 = mix(model.failed5, failedRate * 5, 0.2);
    Object.assign(model, {intake, cap, done, fail, e2e: Math.max(0.3, e2e), d, sc});
    hist.push({at: Date.now(), intake, done, queue: model.queue, e2e: model.e2e, unacked: Math.min(model.queue, cap ? 4 : 0)});
    if (hist.length > 120) hist.shift();
    if (!first) tokenDebt = Math.min(tokenDebt + done / 60 * 0.9, 3);   // 제품 표시는 실제 1초당 처리량 비율만큼 (최대 3개 누적)
  }
  function tick() {
    if (!running || paused || document.hidden) return;
    advance();
    publish();
    noc.render();
    if (!pop.hidden) draw();
  }

  // ---------------------------------------------------------------- noc.js 가 읽는 시뮬레이션 인터페이스
  const stateFor = k => {
    if (!model) return null;
    const sc = model.sc, d = model.d;
    if (sc.level === 'recovery') {
      if (model.recoveredAt) return null;
      if (t >= 5) return k === sc.cause || sc.impact.includes(k) ? 'recovery' : null;
      return k === sc.cause ? 'fault' : sc.impact.includes(k) ? 'impact' : null;
    }
    if (k === sc.cause) {
      if (key === 'silent') return d.silent?.length ? 'warn' : null;
      if (sc.level === 'warn') return model.queue > 120 || model.oldest > 300 ? 'fault' : model.queue > 15 || model.oldest >= 30 ? 'warn' : null;
      return t >= 3 ? 'fault' : null;
    }
    if (sc.impact.includes(k)) return t >= 5 && (sc.level === 'fault' || model.queue > 15 || model.oldest >= 30 || d.silent?.length) ? 'impact' : null;
    if (key === 'api' && t >= 4 && ['outbox', 'publisher', 'queue', 'consumer', 'model', 'result'].includes(k)) return 'idle';
    return null;
  };
  const overall = () => {
    if (!model) return 'ok';
    const states = ['intake', 'outbox', 'publisher', 'queue', 'consumer', 'model', 'result', 'lines'].map(stateFor);
    return states.includes('fault') ? 'fault' : states.some(s => s === 'warn' || s === 'impact' || s === 'recovery') ? 'warn' : 'ok';
  };
  const n0 = v => Math.round(v).toLocaleString('ko-KR');
  const n1 = v => (Math.round(v * 10) / 10).toLocaleString('ko-KR');
  const secs = v => v < 0.5 ? '없음' : v < 90 ? `${n1(v)}초` : `${Math.round(v / 60)}분`;
  function incidents() {
    const sc = model?.sc; if (!sc?.cause) return [];
    const st = stateFor(sc.cause);
    if (!['fault', 'warn', 'recovery'].includes(st)) return [];
    return [{id: `sim-${key}`, severity: st === 'fault' ? 'critical' : 'warning', title: `${sc.title}${st === 'recovery' ? ' · 복구 확인 중' : ''}`, stage: sc.cause,
      started_at: new Date(startedAt + 3000).toISOString(), impact: {stages: sc.impact.filter(k => stateFor(k))}, acknowledged_at: t > 12 ? new Date(startedAt + 12000).toISOString() : null}];
  }
  // 이미지 검사 화면이 보는 업무 영향 (작업자에게는 내부 구성 없이 업무 문장만)
  function impact() {
    if (!model) return null;
    const st = overall();
    if (st === 'ok') return {level: 'ok', text: SC[key].level === 'recovery' && model.recoveredAt ? '처리가 정상으로 돌아왔습니다 (신규 완료 확인).' : '검사 처리 정상'};
    if (key === 'api') return {level: 'fault', text: '검사 접수가 되지 않습니다. 새 이미지 업로드가 실패할 수 있습니다.'};
    if (key === 'silent') return {level: 'warn', text: '일부 라인에서 새 이미지가 들어오지 않습니다.'};
    if (key === 'model') return {level: 'fault', text: '검사 처리 실패가 늘고 있습니다. 일부 이미지는 결과가 늦거나 실패할 수 있습니다.'};
    if (SC[key].level === 'recovery' && t >= 5) return {level: 'recovery', text: `밀린 검사를 처리하고 있습니다 · 대기 ${n0(model.queue)}건`};
    return {level: st, text: `검사 결과가 늦어지고 있습니다 · 대기 ${n0(model.queue)}건 · 결과까지 약 ${secs(model.e2e)}`};
  }
  const api = {
    paused: () => paused,
    state: k => stateFor(k),
    overall,
    headline: () => {
      if (key === 'normal') return '정상 운영 (시연)';
      if (SC[key].level === 'recovery') return model?.recoveredAt ? '복구 확인 · 정상 (시연)' : t >= 5 ? '복구 진행 중 (시연)' : `${SC[key].title} (시연)`;
      return overall() === 'ok' ? `${SC[key].title} · 진행 전 (시연)` : `${SC[key].title} (시연)`;
    },
    active: () => incidents().length,
    kpis: () => {
      const m = model, rate = m.done5 > 0.5 ? 0.08 + jitter(t, 4, 0.006) : null;
      const fr = (m.done5 + m.failed5) > 0.5 ? m.failed5 / (m.done5 + m.failed5) : null;
      const rv = BASE.reviews + Math.floor(t / 20);
      return [
        ['검사 접수 / 완료', `${n0(m.intake * 5)} / ${n0(m.done5)}`, '최근 5분', m.done5 < m.intake * 5 * 0.8 ? 'warn' : ''],
        ['불량률', rate == null ? '처리 없음' : `${n1(rate * 100)}%`, '최근 10분', rate == null ? 'neutral' : ''],
        ['재검토 대기', `${n0(rv)}건`, '작업자 판정 필요', 'warn'],
        ['Queue / 최장 대기', `${n0(m.queue)}건 / ${secs(m.oldest)}`, `처리 용량 ${n0(m.cap)}건/분`, m.oldest > 60 ? 'fault' : m.queue > 15 ? 'warn' : ''],
        ['E2E 지연 p95', m.done > 0 ? secs(m.e2e) : '완료 없음', '접수 → 결과 저장', m.done <= 0 ? 'neutral' : m.e2e > 10 ? 'fault' : m.e2e > 4 ? 'warn' : ''],
        ['처리 실패율', fr == null ? '처리 없음' : `${n1(fr * 100)}%`, '최근 5분', fr == null ? 'neutral' : fr > 0.2 ? 'fault' : fr > 0.05 ? 'warn' : ''],
      ];
    },
    metrics: id => {
      const m = model, R = {
        intake: [['접수율', `${n1(m.intake)} 건/분`], ['접수 실패', m.d.apiDown ? '발생 (응답 없음)' : '0 건/분']],
        outbox: [['미전송', `${key === 'api' ? 0 : 1} 건`], ['최장 미전송', '없음']],
        publisher: [['발행률', `${n1(m.intake)} 건/분`]],
        queue: [['Queue 대기 (Ready)', `${n0(m.queue)} 건`], ['처리 중 (Unacked)', `${n0(Math.min(m.queue, m.cap ? 4 : 0))} 건`], ['최장 대기', secs(m.oldest)]],
        consumer: [['처리량', `${n1(m.done)} 건/분`], ['처리 용량', `${n0(m.cap)} 건/분`], ['상태', m.d.consumerDown ? '수집 대상 down' : '처리 중']],
        model: [['/predict 실패율', `${n1(m.fail * 100)}%`], ['상태', m.d.modelDown ? '5xx 응답' : '응답 정상']],
        result: [['완료', `${n1(m.done)} 건/분`], ['E2E p95', m.done > 0 ? secs(m.e2e) : '완료 없음']],
      };
      return R[id] || [];
    },
    stageSeries: () => hist.map(h => ({at: h.at, intake_per_min: h.intake, outbox_unpublished: key === 'api' ? 0 : 1, published_per_min: h.intake, rabbitmq_ready: h.queue, rabbitmq_unacked: h.unacked,
      throughput_per_min: h.done, predict_p95_seconds: model?.d.modelDown ? 3.5 : 0.4, e2e_p95_seconds: h.e2e})),
    series: () => hist,
    incidents,
    // 가상 라인 (실제 라인 이름과 겹치지 않게 '가상' 접두 · 코드도 sim-)
    lines: () => model ? LINES.map((l, i) => {
      const silent = model.d.silent?.includes(l.line) || model.d.apiDown;
      const processed = silent ? 0 : Math.max(0, Math.round(model.intake * 10 / LINES.length + jitter(t, i + 5, 1.5)));
      return {...l, registered: true, state: silent ? 'silent' : 'running', processed, defects: Math.round(processed * 0.08), reviews: 2 + i,
        last_seen: new Date(silent ? startedAt + 3000 : Date.now() - 2000 - i * 1500).toISOString(), virtual: true};
    }) : [],
    nextToken: () => {
      if (tokenDebt < 1) return null;
      tokenDebt -= 1;
      const r = (Math.sin(t * 12.9898 + hist.length * 78.233) + 1) / 2;
      return r < 0.08 ? 'defect' : r < 0.13 ? 'review' : 'normal';
    },
    detail: k => {
      const sc = SC[key]; if (!sc.cause || (k !== sc.cause && !sc.impact.includes(k))) return [];
      return [el('section', {className: 'noc-sim-flow'}, el('h4', {textContent: `대응 흐름 · ${sc.title} (시연)`}),
        el('ol', {className: 'noc-pop-steps'}, ...['탐지', '영향 분석', '조치', '복구 확인'].map((n, i) => el('li', {textContent: `${n} — ${sc.story[i]}`}))))];
    },
  };

  // ---------------------------------------------------------------- 전역 상태 · 머리말 표시 · 이벤트
  const clock = () => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
  const chip = el('button', {type: 'button', id: 'demo-indicator', className: 'demo-indicator', hidden: true});
  document.querySelector('.console-header .header-actions')?.prepend(chip);
  function publish() {
    const detail = running ? {active: true, paused, scenario: key, title: SC[key].title, elapsed: t, impact: impact()} : {active: false};
    window.ZeroDefectDemo = {...detail, end: () => end(), pause: () => setPaused(true), play: () => setPaused(false)};
    chip.hidden = !running;
    if (running) {
      chip.dataset.state = paused ? 'paused' : overall();
      chip.replaceChildren(el('i'), el('b', {textContent: paused ? '시연 일시정지' : '시연 중'}), el('span', {textContent: `${SC[key].title} · ${clock()}`}));
      chip.title = `가상 값 · 가상 시간 ×${SPEED} · 실제 시스템 변경 없음`;
      chip.setAttribute('aria-label', `시연 중 (가상 값) · ${SC[key].title} · ${paused ? '일시정지' : '진행'} ${clock()} — 시연 도구 열기`);
    }
    document.documentElement.toggleAttribute('data-demo', running);
    document.dispatchEvent(new CustomEvent('zerodefect:demo', {detail}));
  }
  chip.addEventListener('click', () => {
    const go = window.ZeroDefectNav?.go?.({tab: 'monitor'});
    if (!go) document.querySelector('.console-nav [data-tab="monitor"]')?.click();
    setTimeout(() => setOpen(true), 60);
  });

  function start() {
    key = select.value; running = true; paused = false; startedAt = Date.now();
    reset();
    noc.setSimulation(api);
    syncTimer();
    publish(); draw();
    if (SC[key].cause) noc.toast({level: SC[key].level === 'fault' ? 'fault' : 'recovery', title: `${SC[key].title} (시연)`, text: SC[key].story[0], action: {label: '위치 보기', run: () => noc.openDetail(SC[key].cause)}});
  }
  function syncTimer() {
    clearInterval(timer); timer = 0;
    if (running && !paused && !document.hidden) timer = setInterval(tick, 1000);
  }
  document.addEventListener('visibilitychange', syncTimer);
  function setPaused(v) { if (!running) return; paused = v; syncTimer(); publish(); noc.render(); draw(); }
  function restart() { if (!running) return; startedAt = Date.now(); reset(); noc.setSimulation(api); publish(); draw(); }
  function end({quiet = false} = {}) {
    if (!running) return;
    running = false; paused = false; clearInterval(timer); timer = 0; model = null; hist = [];
    noc.setSimulation(null);
    publish(); draw();
    if (!quiet) noc.toast({level: 'success', title: '시연 종료', text: '실제 값 화면으로 돌아왔습니다.'});
  }

  // ---------------------------------------------------------------- 시연 도구 Popover
  const toggle = el('button', {type: 'button', id: 'noc-demo-toggle', className: 'secondary noc-demo-toggle', textContent: '시연 도구'});
  toggle.setAttribute('aria-expanded', 'false'); toggle.setAttribute('aria-controls', 'noc-demo');
  const pop = el('section', {id: 'noc-demo', className: 'noc-popover', hidden: true});
  pop.setAttribute('aria-label', '장애 시연 도구');
  noc.anchor.append(toggle, pop);
  const select = el('select', {id: 'noc-demo-scenario'}, ...ORDER.map(k => new Option(SC[k].title, k)));
  const status = el('p', {className: 'noc-demo-status', role: 'status'});
  const steps = el('ol', {className: 'noc-pop-steps'});
  const btn = (text, cls, fn, id) => { const b = el('button', {type: 'button', className: cls, textContent: text, id}); b.addEventListener('click', fn); return b; };
  const bStart = btn('시작', 'noc-danger', start, 'noc-demo-start');
  const bPause = btn('일시정지', 'secondary', () => setPaused(!paused), 'noc-demo-pause');
  const bReset = btn('초기화', 'secondary', restart, 'noc-demo-reset');
  const bEnd = btn('종료', 'secondary', () => end(), 'noc-demo-end');
  const bBack = btn('운영 화면 복귀', 'secondary', () => { end(); setOpen(false); window.ZeroDefectNav?.go?.({tab: 'monitor'}); toggle.focus(); }, 'noc-demo-back');
  pop.append(el('div', {className: 'noc-pop-head'}, el('b', {textContent: '장애 시연'}), el('span', {className: 'noc-sim-flag', textContent: '가상 · 실제 시스템 변경 없음'})),
    el('label', {htmlFor: 'noc-demo-scenario', textContent: '시나리오'}), select, steps,
    el('div', {className: 'noc-pop-actions'}, bStart, bPause, bReset), el('div', {className: 'noc-pop-actions noc-pop-actions-2'}, bEnd, bBack), status,
    el('p', {className: 'hint', textContent: '서버 · DB · 큐 · 모델 · K8s 에 요청을 보내지 않습니다. 로그아웃하면 자동 종료됩니다.'}));

  function setOpen(open) { pop.hidden = !open; toggle.setAttribute('aria-expanded', String(open)); if (open) { draw(); pop.scrollIntoView({block: 'nearest'}); } }
  toggle.addEventListener('click', () => setOpen(pop.hidden));
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !pop.hidden && !document.querySelector('dialog[open]')) { setOpen(false); toggle.focus(); } });
  document.addEventListener('click', e => { const path = e.composedPath(); if (!pop.hidden && !path.includes(noc.anchor) && !path.includes(chip)) setOpen(false); });
  select.addEventListener('change', draw);

  function draw() {
    const sc = SC[running ? key : select.value];
    select.disabled = running;
    bStart.disabled = running;
    bPause.disabled = bReset.disabled = bEnd.disabled = bBack.disabled = !running;
    bPause.textContent = paused ? '재생' : '일시정지';
    bPause.setAttribute('aria-pressed', String(paused));
    // 단계 표시: 가상 시계 기준 (탐지 3초 · 영향 5초). 조치 · 복구 확인은 설명 단계 (복구 시나리오만 시간에 따라 진행)
    const phase = !running ? -1 : sc.level === 'recovery' ? (t < 5 ? 0 : model?.recoveredAt ? 4 : model?.queue > 60 ? 1 : 2) : !sc.cause ? 4 : t < 3 ? -1 : t < 5 ? 0 : 1;
    steps.replaceChildren(...['탐지', '영향 분석', '조치', '복구 확인'].map((n, i) => { const li = el('li', {textContent: `${n} — ${sc.story[i]}`}); li.dataset.done = String(phase > i); li.dataset.now = String(phase === i); return li; }));
    status.textContent = running ? `${sc.title} · ${paused ? '일시정지' : '진행'} ${clock()} (가상 시간 ×${SPEED}) · 시스템 ${({ok: '정상', warn: '경고', fault: '장애'})[overall()] || ''} (가상)` : '시작 전 · 실제 값 표시 중';
  }

  // 로그아웃 · 다른 로그인 → 시연 종료 (가상 상태가 다음 사용자에게 남지 않게)
  const logout = document.getElementById('logout-button');
  if (logout) new MutationObserver(() => { if (logout.hidden) { end({quiet: true}); setOpen(false); } }).observe(logout, {attributes: true, attributeFilter: ['hidden']});
  window.addEventListener('session-ready', () => end({quiet: true}));
  publish();
})();
