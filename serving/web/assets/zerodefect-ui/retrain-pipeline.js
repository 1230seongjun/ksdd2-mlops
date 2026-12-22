// 재학습 탭 (#panel-training). 위쪽 전환 버튼으로 [재학습] 과 [모델 배포] 를 나눠 보여 준다.
// - 이 파일: 공통 도구 · /api/retrain/overview 조회 · 전환 버튼 · 재학습 보기 (4단계 그림 · 최근 학습 · 자동 일정)
// - model-deploy.js: 모델 배포 보기 (카나리 그림 · 숫자 3개 · 버튼). 이 파일이 불러오고, 같은 조회 결과를 받아 그린다
// 기존 학습 서버 카드들(session.js · training-insight.js 가 그림)은 id 를 그대로 둔 채 "학습 서버 상세" 접기 안으로 옮긴다 (공용 파일은 그대로).
// retrain 피처가 없는 환경은 enabled=false 라 전환 버튼과 그림을 숨기고 상세를 펼쳐 둔다.
// 재학습 탭을 처음 열 때 불러온다 (session.js LAZY). 모양은 styles/retrain-pipeline.css.
(() => {
  const panel = document.getElementById('panel-training');
  if (!panel || !window.ZeroDefectQuery || !window.ZeroDefectUI) return;
  const {el, badge, table, when} = ZeroDefectUI;

  // ---------------------------------------------------------------- 공통 도구 (model-deploy.js 와 같이 씀)
  const STEP = {pending: '대기', waiting: '기다리는 중', running: '진행 중', succeeded: '완료', failed: '실패', skipped: '건너뜀', aborted: '취소', none: '해당 없음'};
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
  const active = s => ['running', 'waiting'].includes(s);
  const kit = {
    el, badge, table, when, esc, active, STEP,
    pct: v => v == null ? '—' : `${(v * 100).toFixed(1)}%`,
    ms: v => v == null ? '—' : `${Math.round(v)}ms`,
    span: s => s == null ? '—' : s < 60 ? `${Math.round(s)}초` : s < 3600 ? `${Math.floor(s / 60)}분` : `${Math.floor(s / 3600)}시간 ${Math.round(s / 60 % 60)}분`,
    ver: v => v ? `v${v}` : '없음',
    pair: (d, c) => `탐지 ${kit.ver(d)} · 분류 ${kit.ver(c)}`,
    word: s => STEP[s] || '대기',
    // 그림 (SVG). 움직이는 점 = 지금 진행 중인 구간 (실제 데이터 양이 아니라 진행 여부). 모션 감소 설정이면 멈춘다 (CSS)
    // 어떤 단계로 들어가는 선의 색: 그 단계가 진행 중이면 흐름(점이 움직임), 아니면 그 단계의 결과
    into: b => active(b) ? 'on' : b === 'succeeded' ? 'done' : ['failed', 'aborted'].includes(b) ? 'bad' : b === 'none' ? 'none' : 'idle',
    pulses: (d, n, dur) => Array.from({length: n}, (_, i) =>
      `<circle r="4" class="rt-pulse"><animateMotion dur="${dur}s" begin="${(i * dur / n).toFixed(2)}s" repeatCount="indefinite" path="${d}"/></circle>`).join(''),
    box: (key, x, y, w, h, title, sub, state, tip) => `<g class="rt-n" data-state="${state}" data-key="${key}">${tip ? `<title>${esc(tip)}</title>` : ''}
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" class="rt-shape"/>
      <text x="${x + w / 2}" y="${y + h / 2 - 3}" class="rt-t">${esc(title)}</text>
      <text x="${x + w / 2}" y="${y + h / 2 + 13}" class="rt-s">${esc(sub)}</text></g>`,
    under: (x, y, title, sub, state) => `<text x="${x}" y="${y}" class="rt-t">${esc(title)}</text><text x="${x}" y="${y + 16}" class="rt-s rt-w" data-state="${state}">${esc(sub)}</text>`,
    lines: (paths, states) => Object.entries(paths).map(([k, d]) => `<path d="${d}" class="rt-e" data-edge="${states[k]}"/>`).join(''),
    picture(svg, label) {
      const wrap = el('div', {className: 'rt-map-wrap'});
      wrap.innerHTML = svg;
      wrap.firstElementChild.setAttribute('aria-label', label);
      return wrap;
    },
    ask: (text, fn) => () => { if (window.confirm(text)) fn(); },
    // 분석 LLM 탭으로 가서 이 질문을 바로 묻는다 (llm-tab.js 가 아직 안 불러와졌으면 불러온 뒤 가져간다)
    explain(question) {
      const tab = document.querySelector('.console-nav [data-tab="llm"]:not([hidden])');
      return el('button', {type: 'button', className: 'secondary rt-explain', textContent: '분석 LLM에게 설명 듣기', hidden: !tab, onclick: () => {
        window.ZeroDefectLlmQuestion = question; tab?.click(); document.dispatchEvent(new Event('zerodefect:llm-ask'));
      }});
    },
    // 그림 단계(data-key)에 위치 표시를 단다: data-anchor="train.data" (docs/monitoring-panel-contract.md)
    mark(node, prefix) { for (const n of node.querySelectorAll('[data-key]')) n.dataset.anchor = `${prefix}.${n.dataset.key}`; return node; },
    // 다른 화면에 띄우는 패널: 같은 조회 결과로 새로 그린다. draw(data) → 넣을 요소 목록
    panel(host, key, title, draw) {
      const state = el('small', {className: 'mp-status'}), body = el('div', {className: 'mp-body rt-pipe'});
      const root = el('section', {className: 'mp-panel'}, el('div', {className: 'mp-head'}, el('h4', {ariaLevel: '3', textContent: title}), state), body);
      root.dataset.panel = key; host.append(root);
      let drawn = false, done;
      const first = new Promise(resolve => { done = resolve; });
      const timer = setTimeout(() => done(), 8000);
      const update = () => {
        if (failed && !data) { state.textContent = '조회 실패'; done(); return; }
        if (!data) { state.textContent = '불러오는 중'; return; }
        state.textContent = failed ? '조회 실패 · 이전 값' : `수집됨 · ${new Date(data.now || Date.now()).toLocaleTimeString('ko-KR', {hour: '2-digit', minute: '2-digit', hour12: false})} 기준`;
        body.replaceChildren(...(data.enabled ? draw(data) : [el('p', {className: 'hint', textContent: '이 환경에서는 재학습 일정 기능이 꺼져 있습니다.'})]));
        drawn = true; done();
      };
      watchers.add(update); sync(); update();
      return {root, ready: () => first.then(() => ({rendered: drawn})), unmount() { clearTimeout(timer); watchers.delete(update); root.remove(); sync(); }};
    },
    async send(url, method, body, done, message) {
      if (busy) return;
      busy = true; message.textContent = '처리 중입니다.'; message.classList.remove('error');
      try {
        const response = await fetch(url, {method, credentials: 'same-origin', cache: 'no-store',
          headers: {'Content-Type': 'application/json'}, body: body ? JSON.stringify(body) : undefined});
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : `요청 실패 (HTTP ${response.status})`);
        message.textContent = done;
      } catch (error) {
        message.textContent = error.message; message.classList.add('error');
      } finally { busy = false; poller.refresh(); }
    },
    show: name => show(name),
    deploy: null,   // model-deploy.js 가 {root, render(data)} 를 넣는다
  };
  window.ZeroDefectRetrain = kit;
  const {ver, word, into, pulses, box, under, lines, picture, send, ask} = kit;
  const watchers = new Set();   // 다른 화면에 띄운 패널 (값이 오면 다시 그린다)
  let failed = false;
  let data = null, picked = null, busy = false, directJob = null, seenSelected;

  // ---------------------------------------------------------------- 화면 배치: 전환 버튼 · 재학습 그림 · 접힌 학습 서버 상세
  const NAMES = {train: '재학습', deploy: '모델 배포'};
  const tabs = Object.fromEntries(Object.entries(NAMES).map(([key, label]) => [key, el('button', {type: 'button', textContent: label})]));
  const switcher = el('div', {className: 'rt-switch', hidden: true}, ...Object.values(tabs));
  switcher.setAttribute('aria-label', '재학습 화면 나누기');
  for (const [key, button] of Object.entries(tabs)) button.onclick = () => show(key);
  function show(name) {
    panel.classList.toggle('rt-deploy-view', name === 'deploy');   // 모델 배포 보기: 재학습 쪽 내용은 CSS 로만 숨긴다
    for (const [key, button] of Object.entries(tabs)) button.setAttribute('aria-pressed', String(key === name));
  }
  show('train');
  panel.querySelector('.tr-head')?.before(switcher);
  const trainRoot = el('section', {className: 'card rt-pipe', id: 'retrain-pipeline', hidden: true});
  trainRoot.setAttribute('aria-labelledby', 'rt-pipe-title');
  document.getElementById('training-feedback')?.after(trainRoot);
  const more = el('details', {id: 'training-more'}, el('summary', {textContent: '학습 서버 상세: 운영 · 후보 모델 · 진행률 · 성능 비교 · 학습 이력 · 로그 · 학습 데이터'}));
  const cards = ['.training-top-grid', '.training-results', '#training-insight'].map(s => panel.querySelector(`:scope > ${s}`)).filter(Boolean);
  if (cards.length) { cards[0].before(more); more.append(...cards); }
  const trainMessage = el('p', {className: 'status', role: 'status'});

  // ---------------------------------------------------------------- 재학습 흐름 (4단계)
  const RUN = {queued: ['대기', 'review'], running: ['진행 중', 'review'], succeeded: ['완료', 'normal'], failed: ['실패', 'defect'], skipped: ['건너뜀', '']};
  const KIND = {daily: '일별 (가벼운 학습)', weekly: '주별 (정식 후보)'};
  // 실행 이름: 일별 · 주별은 일정이 시작, 직접 실행은 사람이 [직접 실행] 으로 시작 (하는 일은 주별과 같음)
  const kindName = (r, names = {daily: '일별', weekly: '주별'}) => r.trigger === 'manual' ? '직접 실행' : names[r.kind];
  const MODEL = {anomaly: '이상 탐지', classifier: '결함 분류', both: '두 모델'};
  const WEEK = ['월', '화', '수', '목', '금', '토', '일'];
  const TRAIN_PATH = {d2t: 'M150 100 H250', t2q: 'M450 100 H535', q2c: 'M595 100 H690'};
  function trainStates(run) {
    const steps = Object.fromEntries((run?.steps || []).map(s => [s.key, s]));
    const daily = run?.kind === 'daily';
    const reg = steps.register?.detail || '';
    // 데이터 준비: 학습 서버 결과 파일(또는 예전 로그)의 [학습 데이터] 줄 (retrain_schedule.follow_data). 예전 기록은 학습 시작 여부로 짐작
    const prep = steps.data;
    const prepLines = prep?.detail && typeof prep.detail === 'object' ? Object.values(prep.detail).flat() : [];
    const added = (prep?.detail?.anomaly || []).reduce((n, line) => n + Number(line.match(/작업자 확정 (\d+)장/)?.[1] || 0), 0);
    const dataState = prep ? (prep.status === 'pending' ? steps.trainer?.status || 'pending' : prep.status)
      : ['running', 'succeeded', 'failed'].includes(steps.anomaly?.status) ? 'succeeded' : steps.trainer?.status || 'pending';
    const parts = [['탐지', steps.anomaly?.status || 'pending'], ...(daily ? [] : [['분류', steps.classifier?.status || 'pending']])];   // 이상 탐지 · 결함 분류
    const ss = parts.map(([, s]) => s);
    const train = ss.includes('failed') ? 'failed' : ss.includes('running') ? 'running'
      : ss.every(s => ['succeeded', 'skipped'].includes(s)) ? (ss.includes('succeeded') ? 'succeeded' : 'skipped')
      : ss.includes('succeeded') ? 'running' : 'pending';   // 이상 탐지가 끝나고 결함 분류를 기다리는 사이도 '학습 중'
    const quality = daily ? 'none' : steps.register?.status || 'pending';
    const cand = daily ? 'none' : /후보 등록/.test(reg) ? 'succeeded' : /기준 미달|등록 안 됨/.test(reg) ? 'failed' : 'pending';
    return {
      st: {data: dataState, train, quality, cand}, daily, reg,
      dataTip: prepLines.length ? prepLines.join('\n') : '작업자가 재검토에서 확정한 검사 기록 + 기본 데이터로 학습 폴더를 다시 만든다',
      dataSub: prepLines.length ? `작업자 확정 ${added}장 추가` : {running: '모으는 중', waiting: '학습 서버 기다림', failed: '준비 실패', skipped: '서버에 있는 데이터 사용'}[dataState] || '학습 시작 때 모음',
      trainSub: parts.map(([name, s]) => `${name} ${word(s)}`).join(' · '),
    };
  }

  // [새 학습] 으로 직접 시작한 학습 (실행 기록 없음): session.js 의 학습 목록 이벤트로 받은 진행 중 작업만 그린다
  function jobStates(job) {
    const dataState = job.data_prep === 'running' ? 'running' : job.data_prep === 'failed' ? 'failed' : 'succeeded';
    const train = dataState === 'running' ? 'pending' : 'running';
    return {st: {data: dataState, train, quality: 'none', cand: 'none'}, daily: false, reg: '', dataTip: (job.data_summary?.lines || []).join('\n') || '학습 시작 때 모음',
      dataSub: {running: '모으는 중', failed: '준비 실패'}[dataState] || '모음', trainSub: `${MODEL[job.model] || job.model} ${word(train)}`};
  }

  function trainFlow(view) {
    const {st, daily} = view;
    const e = {d2t: active(st.data) ? 'on' : into(st.train), t2q: into(st.quality), q2c: into(st.cand)};   // 데이터를 모으는 중에도 학습 쪽으로 흐름
    const moving = Object.entries(e).filter(([, v]) => v === 'on').map(([k]) => pulses(TRAIN_PATH[k], 2, 1.4));
    const candSub = daily ? '후보 안 만듦 (기록만)' : st.cand === 'succeeded' ? '새 후보 등록됨' : st.cand === 'failed' ? '기준 미달 · 운영 그대로' : st.cand === 'none' ? '등록 설정에 따름' : '품질 검사 뒤';
    const svg = `<svg viewBox="0 0 870 178" class="rt-map rt-map-train" role="img">
      ${['1단계', '2단계', '3단계', '4단계'].map((t, i) => `<text x="${[100, 350, 565, 775][i]}" y="40" class="rt-step">${t}</text>`).join('')}
      ${lines(TRAIN_PATH, e)}
      <g class="rt-n" data-state="${st.data}" data-key="data"><title>${kit.esc(view.dataTip)}</title>
        <path d="M66 79 V121 A34 9 0 0 0 134 121 V79" class="rt-shape"/><ellipse cx="100" cy="79" rx="34" ry="9" class="rt-shape rt-cap"/>
        <path d="M66 93 A34 9 0 0 0 134 93 M66 107 A34 9 0 0 0 134 107" class="rt-line"/></g>
      ${under(100, 152, '확정 데이터', view.dataSub, st.data)}
      ${box('train', 250, 72, 200, 56, daily ? '학습 (가볍게)' : '학습', view.trainSub, st.train, '이상 탐지 · 결함 분류 모델을 학습 서버(GPU)에서 학습')}
      <g class="rt-n" data-state="${st.quality}" data-key="quality"><polygon points="565,72 595,100 565,128 535,100" class="rt-shape"/>
        <path d="M554 100 l7 7 l13 -14" class="rt-check"/></g>
      ${under(565, 152, '품질 검사', daily ? '일별은 안 함' : word(st.quality), st.quality)}
      ${box('cand', 690, 72, 170, 56, '새 모델 후보', candSub, st.cand, view.reg)}
      ${moving.join('')}
    </svg>`;
    return picture(svg, `재학습 흐름: 확정 데이터 ${word(st.data)}, 학습 ${word(st.train)}, 품질 검사 ${word(st.quality)}, 새 모델 후보 ${candSub}`);
  }

  function trainStatus(run, view) {
    if (directJob) return `[새 학습] 으로 시작한 학습 진행 중: ${MODEL[directJob.model] || directJob.model} (자세한 진행은 아래 학습 서버 상세)`;
    if (run?.status === 'queued') return '학습 대기 중: 학습 서버를 확인하고 곧 시작합니다.';
    if (run?.status === 'running') {
      const order = [['data', '데이터 모으기'], ['train', '학습'], ['quality', '품질 검사'], ['cand', '후보 등록']];
      const at = order.findIndex(([k]) => !['succeeded', 'skipped', 'none'].includes(view.st[k]));
      return `지금 ${kindName(run, KIND)} 진행 중: ${at < 0 ? '마무리' : `${order[at][1]} (${at + 1}/4단계)`}`;
    }
    const next = data.schedules.map(s => s.next_at).filter(Boolean).sort()[0];
    const last = data.runs[0];
    const lastText = last ? `마지막 학습 ${when(last.finished_at || last.created_at)} ${(RUN[last.status] || [last.status])[0]}` : '아직 학습 기록이 없습니다';
    return `${lastText}${next ? ` · 다음 자동 학습 ${when(next)}` : ' · 자동 학습 꺼짐'}`;
  }

  function scheduleRow(s) {
    const on = el('input', {type: 'checkbox', checked: s.enabled});
    const at = el('input', {type: 'time', value: s.run_time, required: true});
    const day = el('select', {}, ...WEEK.map((w, i) => el('option', {value: String(i), textContent: `${w}요일`, selected: s.weekday === i})));
    const save = el('button', {type: 'button', className: 'secondary', textContent: '저장'});
    save.onclick = () => send(`/api/retrain/schedules/${s.kind}`, 'PUT',
      {enabled: on.checked, run_time: at.value, weekday: s.kind === 'weekly' ? Number(day.value) : null}, `${s.label} 일정을 저장했습니다.`, trainMessage);
    return el('div', {className: 'rt-sched'},
      el('div', {className: 'rt-sched-title'}, el('label', {}, on, ` ${s.label}`), badge(s.enabled ? '켜짐' : '꺼짐', s.enabled ? 'normal' : '')),
      el('small', {className: 'hint', textContent: s.summary}),
      el('div', {className: 'rt-sched-form'}, s.kind === 'weekly' ? day : '', at, save),
      el('small', {className: 'hint', textContent: s.next_at ? `다음 실행: ${when(s.next_at)}` : '일정 꺼짐'}));
  }

  // 짧은 시각: 오늘 14:05 · 내일 02:00 · 12/26 03:00
  function brief(value) {
    const d = new Date(value), day = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 864e5);
    return `${{0: '오늘', 1: '내일', '-1': '어제'}[day] || `${d.getMonth() + 1}/${d.getDate()}`} ${d.toLocaleTimeString('ko-KR', {hour: '2-digit', minute: '2-digit', hour12: false})}`;
  }
  // 요약 4칸: 운영 모델 · 새 후보 · 마지막 학습 · 다음 자동 학습 (분석 LLM 탭의 패널도 같이 쓴다)
  function facts() {
    const a = data.aliases, det = a?.detector || {}, cls = a?.classifier || {}, last = data.runs[0];
    const cell = (anchor, label, value, note, tone = '') => {
      const node = el('div', {className: 'mp-kpi'}, el('span', {className: 'mp-kpi-label', textContent: label}), el('strong', {textContent: value}), el('small', {textContent: note}));
      node.dataset.anchor = anchor; node.dataset.tone = tone;
      return node;
    };
    const fresh = [det, cls].some(m => m.challenger && m.challenger !== m.champion);
    const next = data.schedules.filter(s => s.next_at).sort((x, y) => new Date(x.next_at) - new Date(y.next_at))[0];
    const missing = ['조회 실패', 'MLflow 에서 읽지 못함', 'bad'];
    return el('div', {className: 'rt-facts'},
      cell('train.champion', '운영 모델', ...(a ? [`${ver(det.champion)} · ${ver(cls.champion)}`, '이상 탐지 · 결함 분류'] : missing)),
      cell('train.candidate', '새 후보', ...(!a ? missing : fresh ? [`${ver(det.challenger || det.champion)} · ${ver(cls.challenger || cls.champion)}`, '이상 탐지 · 결함 분류', 'ok'] : ['없음', '학습이 기준을 통과하면 생김'])),
      cell('train.last', '마지막 학습', last ? (RUN[last.status] || [last.status])[0] : '없음', last ? `${brief(last.finished_at || last.created_at)} · ${kindName(last)} #${last.id}` : '아직 학습 기록 없음',
        {succeeded: 'ok', failed: 'bad'}[last?.status]),
      cell('train.next', '다음 자동 학습', next ? brief(next.next_at) : '꺼짐', next ? (next.kind === 'daily' ? '일별 · 기록만' : '주별 · 새 후보') : '아래 자동 학습 일정에서 켜기'));
  }

  function recentRuns() {
    if (!data.runs.length) return el('p', {className: 'hint', textContent: '재학습 기록이 없습니다.'});
    return table(['시각', '종류', '상태', '결과'], data.runs.slice(0, 5).map(r => {
      const [text, tone] = RUN[r.status] || [r.status, ''];
      const reg = r.steps.find(s => s.key === 'register')?.detail;
      return {key: r.id, selected: r.id === picked?.id, run: r, cells: [when(r.due_at || r.created_at),
        kindName(r), badge(text, tone), reg || r.message || '—']};
    }), row => { picked = row.run; renderTrain(); });
  }

  function renderTrain() {
    const on = !!data?.enabled;
    switcher.hidden = trainRoot.hidden = !on;
    if (!on) { show('train'); more.open = true; return; }   // 이 그림이 없는 환경은 예전처럼 상세를 펼쳐 둔다
    const busyRun = data.runs.find(r => ['queued', 'running'].includes(r.status)) || null;
    if (busyRun) directJob = null;   // 학습 서버는 한 번에 한 작업만: 진행 중 작업은 그 실행 기록의 것
    const run = busyRun || (picked && data.runs.find(r => r.id === picked.id)) || data.runs[0] || null;
    const view = directJob ? jobStates(directJob) : trainStates(run);
    const rolling = data.rollouts[0]?.status === 'canary';
    const a = data.aliases || {};
    const fresh = [a.detector, a.classifier].some(m => m?.challenger && m.challenger !== m.champion);
    const go = el('button', {type: 'button', className: 'secondary', textContent: '모델 배포에서 시험하기', hidden: !fresh || rolling || !kit.deploy});
    go.onclick = () => show('deploy');
    // 직접 실행: 일정을 기다리지 않고 주별과 같은 학습(두 모델 · 품질 검사 · 후보 등록)을 바로 시작한다
    const direct = el('button', {type: 'button', textContent: '직접 실행', disabled: !!busyRun || !!directJob || rolling});
    direct.title = rolling ? '새 모델을 시험하는 중에는 학습할 수 없습니다.' : direct.disabled ? '진행 중인 학습이 끝난 뒤 시작할 수 있습니다.' : '두 모델을 바로 학습하고 기준을 통과하면 새 후보로 등록';
    direct.onclick = ask('지금 바로 학습할까요?\n이상 탐지와 결함 분류를 모두 학습하고, 품질 기준을 통과하면 새 후보로 등록합니다. 운영 모델은 바뀌지 않습니다.',
      () => send('/api/retrain/runs', 'POST', {kind: 'weekly'}, '학습을 시작합니다. 잠시 뒤 위 그림에 표시됩니다.', trainMessage));
    const head = directJob ? '[새 학습] 으로 시작한 학습' : run ? `${kindName(run, KIND)} #${run.id} · ${when(run.created_at)}` : '아직 재학습 기록이 없습니다';
    trainRoot.replaceChildren(
      el('div', {className: 'ii-bar'}, el('h3', {id: 'rt-pipe-title', ariaLevel: '2', textContent: '재학습'}),
        data.last_error ? badge(`실행기 오류: ${data.last_error}`, 'defect') : badge(data.scheduler ? '자동 학습 켜짐' : '자동 학습 꺼짐', data.scheduler ? 'normal' : ''),
        kit.explain('재학습 어디까지 됐어?')),
      facts(),
      busyRun || directJob ? el('p', {className: 'rt-status', textContent: trainStatus(busyRun, view)}) : '',   // 진행 중이 아니면 위 4칸이 같은 내용을 보여 준다
      el('div', {className: 'rt-flow-head'}, el('span', {textContent: head}), el('small', {textContent: '움직이는 점 = 지금 진행 중인 단계'})),
      trainFlow(view),
      run?.message && !directJob ? el('p', {className: 'hint', textContent: run.message}) : '',
      el('div', {className: 'rt-actions'}, direct, go), trainMessage,
      el('section', {}, el('h4', {ariaLevel: '3', textContent: '최근 학습 (줄을 누르면 위 그림에 표시)'}), recentRuns()),
      el('details', {className: 'rt-log'}, el('summary', {textContent: '자동 학습 일정'}), ...data.schedules.map(scheduleRow)));
    // 예전 안내 문구(승격은 MLflow 에서 수동)를 이 화면 기준으로 바꾼다
    const hint = panel.querySelector('.tr-head .hint');
    if (hint) hint.textContent = '일별 · 주별 학습은 아래 [자동 학습 일정] 에서 켭니다. 바로 학습하려면 [직접 실행] 을 누르세요. [새 학습] 은 모델 · Fold 를 직접 골라 학습 서버에 바로 보내는 고급 기능입니다.';
    const modelHint = panel.querySelector('#training-models + .hint');
    if (modelHint) modelHint.textContent = '등록 → @challenger(후보) · 운영 반영은 [모델 배포] 화면의 버튼(시험 → @champion) · 모델 서버는 30초마다 운영 모델 확인·교체';
  }

  const render = () => { renderTrain(); kit.deploy?.render(data); for (const update of watchers) update(); };
  window.ZeroDefectPanels?.register({key: 'retrain-flow', title: '재학습 흐름', topics: ['재학습', '학습', '후보'],
    anchors: ['train.data', 'train.train', 'train.quality', 'train.cand'], target: {tab: 'training', type: 'training-job'},
    render: host => kit.panel(host, 'retrain-flow', '재학습 흐름', () => {
      const run = data.runs.find(r => ['queued', 'running'].includes(r.status)) || data.runs[0] || null;
      return [facts(), kit.mark(trainFlow(directJob && !run?.status?.match(/queued|running/) ? jobStates(directJob) : trainStates(run)), 'train')];
    })});
  kit.current = () => data;
  // 모델 배포 보기는 따로 불러온다 (못 불러오면 전환 버튼만 막고 재학습 보기는 그대로)
  ZeroDefectQuery.script('./assets/zerodefect-ui/model-deploy.js').then(() => { if (data) render(); }, () => {
    tabs.deploy.disabled = true; tabs.deploy.title = '모델 배포 화면을 불러오지 못했습니다.';
  });

  // session.js 의 학습 목록 이벤트 (재학습 탭이 열려 있을 때만 온다)
  // - [새 학습] 으로 직접 시작한 학습도 그림이 움직이게 진행 중 작업을 받는다
  // - 알림 등으로 다른 학습 작업이 골라지면 접힌 상세를 펼친다 (새로 시작한 작업으로 바뀌는 것은 제외)
  document.addEventListener('training-jobs', event => {
    const {active: job = null, selected = null} = event.detail || {};
    const id = selected?.job_id ?? null;
    if (seenSelected !== undefined && id && id !== seenSelected && id !== job?.job_id && !more.open) { more.open = true; show('train'); }
    seenSelected = id;
    const key = j => j ? `${j.job_id}:${j.status}:${j.data_prep}` : '';
    if (key(job) === key(directJob)) return;
    directJob = job;
    if (data) renderTrain();
  });

  const poller = ZeroDefectQuery.poll({
    read: signal => ZeroDefectQuery.json('/api/retrain/overview', {signal}),
    success: result => { data = result; failed = false; render(); },
    failure: () => { failed = true; for (const update of watchers) update(); if (!data) { switcher.hidden = trainRoot.hidden = true; more.open = true; } },   // 관리자가 아니거나 API 가 없으면 조용히 숨긴다
    interval: () => (data?.runs?.some(r => ['queued', 'running'].includes(r.status)) || data?.rollouts?.[0]?.status === 'canary' || directJob) ? 10000 : 30000,
  });
  function sync() { panel.hidden && !watchers.size ? poller.stop() : poller.start(); }   // 다른 화면에 띄운 동안에도 읽는다
  new MutationObserver(sync).observe(panel, {attributes: true, attributeFilter: ['hidden']});
  sync();
})();
