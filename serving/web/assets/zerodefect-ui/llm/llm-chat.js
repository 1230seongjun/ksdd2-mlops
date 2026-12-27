// LLM 도우미: 오른쪽 아래 버튼을 누르면 열리는 대화창 (조회 전용). 서버: routes/llm.py
// 순서: 숫자(/api/llm/facts)를 먼저 보여 주고 LLM 설명(/api/llm/analyze, SSE)을 만들어지는 대로 붙인다 → LLM 이 멈춰도 숫자는 보인다.
// 판정(정상 · 확인 필요 · 위험)과 볼 수 있는 범위는 서버가 정한다. 여기 역할 구분은 버튼을 숨기는 용도다.
(() => {
  const shell = document.getElementById('inspection-screen');
  if (!shell) return;
  const BADGE_MS = 30000, IDLE_MS = 75000;   // IDLE_MS: 답 조각 사이 최대 대기 (서버의 50초 제한보다 길게 → 서버가 이유를 먼저 보낸다)
  const svg = paths => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const el = (tag, props, ...children) => {
    const node = Object.assign(document.createElement(tag), props || {});
    node.append(...children);
    return node;
  };
  const TOPICS = {
    risk: {label: '위험 상태 확인', icon: '<path d="M12 4 2.500 20h19Z"/><path d="M12 10v4M12 17h.01"/>'},
    lines: {label: '생산라인 현황 요약', icon: '<path d="M3 21V9l6 3V6l6 3V3h6v18z"/>'},
    resources: {label: '리소스 요약', admin: true, icon: '<rect x="5" y="5" width="14" height="14" rx="2"/><path d="M9 1.500V5M15 1.500V5M9 19v3.500M15 19v3.500M1.500 9H5M1.500 15H5M19 9h3.500M19 15h3.500"/>'},
  };
  // 작업자 화면: 서버 대신 지금 할 일 · 내 라인 · 화면 사용법을 묻는다. 사용법 답은 서버의 WORKER_PROMPT 에 있는 내용으로 만든다
  const WORKER_LABELS = {risk: '지금 먼저 할 일', lines: '내 라인 현황'};
  const HOWTO = [
    {text: '판정은 어떻게 하나요?', icon: '<path d="M4 12l5 5L20 6"/>', link: ['이미지 검사 열기', () => openTab('inspect')]},
    {text: '판정을 잘못했어요', icon: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13 7l4 4"/>', link: ['검사 이력 열기', () => openTab('history')]},
    {text: '라인에 사진이 안 들어와요', icon: '<path d="M3 8h4l2-3h6l2 3h4v11H3z"/><path d="M4 4l16 16"/>', link: ['이미지 검사 열기', () => openTab('inspect')]},
  ];
  const openTab = name => document.querySelector(`.console-nav [data-tab="${name}"]`)?.click();
  const inspectLink = ['이미지 검사에서 보기', () => openTab('inspect')];
  const LINKS = {
    risk: admin => admin ? ['장애 기록 보기', () => window.ZeroDefectNav?.go({tab: 'monitor', view: 'incidents', type: 'incident'})] : inspectLink,
    lines: () => inspectLink,
    resources: () => ['인프라 상세 보기', () => window.ZeroDefectNav?.go({tab: 'monitor', view: 'infra', type: 'topology'})],
  };

  const badge = el('span', {className: 'la-badge', hidden: true});
  const opener = el('button', {type: 'button', id: 'llm-chat-open', className: 'la-open', hidden: true});
  opener.innerHTML = '<svg class="la-z" viewBox="0 0 32 32" aria-hidden="true"><mask id="la-z-pen" maskUnits="userSpaceOnUse" x="0" y="0" width="32" height="32"><path d="M5 8H24L8 24H27" pathLength="1" fill="none" stroke="#fff" stroke-width="7" stroke-linejoin="round"/></mask><g mask="url(#la-z-pen)"><path fill="#3984FF" d="M19.6 9.5H26L12.4 22.5H6Z"/><path fill="#83C7FF" d="M6 6h20v4H6zm0 16h20v4H6z"/></g></svg>';
  opener.append(badge);
  opener.setAttribute('aria-expanded', 'false');
  opener.setAttribute('aria-controls', 'llm-chat');
  const iconButton = (label, paths, onclick) => {
    const button = el('button', {type: 'button', className: 'la-icon', title: label, onclick});
    button.setAttribute('aria-label', label);
    button.innerHTML = svg(paths);
    return button;
  };
  const health = el('span', {className: 'la-state', hidden: true});
  health.setAttribute('role', 'status');
  const log = el('div', {className: 'la-log', tabIndex: 0});
  log.setAttribute('role', 'log');
  log.setAttribute('aria-label', '대화 내용');
  const lineSelect = el('select', {id: 'llm-chat-line'});
  const input = el('input', {type: 'text', maxLength: 300, autocomplete: 'off', placeholder: '궁금한 점을 입력하세요'});
  input.setAttribute('aria-label', '질문');
  const send = el('button', {type: 'submit', textContent: '보내기'});
  const form = el('form', {className: 'la-form'}, input, send);
  const panel = el('section', {id: 'llm-chat', className: 'la-panel', hidden: true},
    el('div', {className: 'la-head', title: '끌어서 옮기기 · 두 번 누르면 처음 위치로'}, el('h2', {id: 'llm-chat-title', textContent: 'LLM 도우미'}), health,
      el('div', {className: 'la-tools'}, iconButton('새 대화', '<path d="M12 5v14M5 12h14"/>', () => { reset(); input.focus(); }),
        iconButton('닫기', '<path d="m6 6 12 12M18 6 6 18"/>', () => toggle(false)))),
    log,
    el('div', {className: 'la-foot'},
      el('div', {className: 'la-scope'}, el('label', {htmlFor: 'llm-chat-line', textContent: '대상'}), lineSelect), form));
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-labelledby', 'llm-chat-title');
  document.body.append(panel, opener);

  const lineLabel = code => code.replace(/\d+$/, n => n.padStart(2, '0'));
  let busy = false, controller = new AbortController();
  const isAdmin = () => document.querySelector('[data-tab="invite"]')?.hidden === false;
  const signedIn = () => shell.style.display !== 'none';
  const clock = seconds => new Date(seconds * 1000).toLocaleTimeString('ko-KR', {hour12: false, hour: '2-digit', minute: '2-digit'});

  function setBusy(value) {
    busy = value;
    for (const button of [send, ...log.querySelectorAll('.la-quick button')]) button.disabled = value;
  }

  // 새 대화 · 로그아웃 · 계정 변경: 진행 중인 요청을 끊고 앞 사람의 대화를 지운다
  function reset() {
    controller.abort();
    controller = new AbortController();
    const quick = el('div', {className: 'la-quick'});
    const worker = !isAdmin();
    for (const [topic, {label: name, icon, admin}] of Object.entries(TOPICS)) {
      if (admin && worker) continue;
      const label = worker ? WORKER_LABELS[topic] : name;
      const button = el('button', {type: 'button', className: 'secondary', onclick: () => ask(topic, label)});
      button.innerHTML = svg(icon);
      button.append(el('span', {textContent: label}));
      quick.append(button);
    }
    const compare = el('button', {type: 'button', className: 'secondary', onclick: askChanges});
    compare.innerHTML = svg('<path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/>');
    compare.append(el('span', {textContent: '달라진 점 확인'}));
    quick.append(compare);
    if (worker) for (const {text, icon, link} of HOWTO) {
      const button = el('button', {type: 'button', className: 'secondary', onclick: () => ask(null, text, link)});
      button.innerHTML = svg(icon);
      button.append(el('span', {textContent: text}));
      quick.append(button);
    }
    log.replaceChildren(el('div', {className: 'la-ans'}, el('p', {textContent: '무엇을 확인할까요?'}), quick,
      el('p', {className: 'la-src', textContent: '조회만 하며 설비를 조작하지 않습니다.'})));
    setBusy(false);
  }

  async function failure(response) {
    const body = await response.json().catch(() => ({}));
    if (response.status === 401) return new Error('세션이 만료되었습니다. 다시 로그인하세요.');
    return new Error(typeof body.detail === 'string' ? body.detail : `요청 실패 (${response.status})`);
  }
  async function request(url, options, signal, timeout) {
    const response = await fetch(url, {cache: 'no-store', ...options, signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)])});
    if (!response.ok) throw await failure(response);
    return response.json();
  }
  // SSE 응답을 읽어 이벤트마다 onEvent(이름, 값)를 부른다. 조각 사이가 IDLE_MS 넘게 멈추면 시간 초과로 끊는다
  async function stream(url, options, signal, onEvent) {
    const idle = new AbortController();
    let timer;
    const kick = () => { clearTimeout(timer); timer = setTimeout(() => idle.abort(new DOMException('응답 시간이 초과되었습니다.', 'TimeoutError')), IDLE_MS); };
    kick();
    try {
      const response = await fetch(url, {cache: 'no-store', ...options, signal: AbortSignal.any([signal, idle.signal])});
      if (!response.ok) throw await failure(response);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      for (;;) {
        const {value, done} = await reader.read();
        if (done) return;
        kick();
        buffer += value;
        for (let end; (end = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(end + 2)) {
          const block = buffer.slice(0, end), name = /^event: (.*)$/m.exec(block)?.[1], data = /^data: (.*)$/m.exec(block)?.[1];
          if (name && data) onEvent(name, JSON.parse(data));
        }
      }
    } finally { clearTimeout(timer); }
  }
  const reason = error => error.name === 'TimeoutError' ? '응답 시간이 초과되었습니다.' : error instanceof TypeError ? '서버에 연결할 수 없습니다.' : error.message;

  function factsView(data) {
    const pill = el('span', {className: 'la-pill', textContent: data.level_label});
    pill.dataset.level = data.level;
    const list = el('dl', {className: 'la-facts'});
    for (const fact of data.facts) {
      const row = el('div', {}, el('dt', {textContent: fact.label}), el('dd', {textContent: fact.value}));
      row.dataset.level = fact.level;
      list.append(row);
    }
    return el('div', {className: 'la-ans'}, el('div', {className: 'la-verdict'}, el('span', {textContent: data.title}), pill), list);
  }

  async function ask(topic, text, link) {
    if (busy) return;
    setBusy(true);
    const {signal} = controller, line = lineSelect.value, admin = isAdmin();
    const numbers = el('div', {hidden: true}), wait = el('p', {className: 'la-wait', textContent: topic ? '값을 읽는 중입니다.' : '답변을 작성하는 중입니다.'});
    const box = el('div', {className: 'la-ans'}, numbers, wait);
    const question = el('div', {className: 'la-me', textContent: text});
    log.append(question, box);
    const show = () => { log.scrollTop = question.offsetTop - log.offsetTop - 12; };
    show();
    let facts = null, answer = null;
    const fill = data => { facts = data; numbers.replaceChildren(factsView(data)); numbers.hidden = false; if (topic === 'risk' && !line) setBadge(data.count); };
    try {
      if (topic) {
        fill(await request(`/api/llm/facts?${new URLSearchParams({topic, ...(line && {line})})}`, {}, signal, 20000));
        wait.textContent = '설명을 작성하는 중입니다.';
        show();
      }
      let finished = false, failed = null;
      await stream('/api/llm/analyze', {method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({topic, line: line || null, question: topic ? '' : text})}, signal, (name, data) => {
        if (name === 'facts') fill(data);
        else if (name === 'delta') {
          if (!answer) { answer = el('p', {className: 'la-text la-typing'}); wait.replaceWith(answer); }
          answer.textContent += data.text;
        } else if (name === 'done') finished = true;
        else if (name === 'error') failed = data.detail;
      });
      if (signal.aborted) return;
      if (failed || !finished) throw new Error(failed || '응답이 중간에 끊겼습니다. 다시 시도하세요.');
      if (!answer) wait.replaceWith(el('p', {className: 'la-text', textContent: '답변이 비어 있습니다. 다시 시도하세요.'}));
    } catch (error) {
      if (signal.aborted) return;
      const message = el('p', {className: 'la-err', textContent: reason(error)});
      if (answer) answer.after(message);
      else wait.replaceWith(message, ...(facts ? [el('p', {textContent: '설명은 만들지 못했지만 위 숫자는 실제 값입니다.'})] : []));
    }
    answer?.classList.remove('la-typing');
    const [label, go] = facts ? LINKS[topic](admin) : link || [];
    if (go) box.append(el('div', {className: 'la-more'}, el('button', {type: 'button', className: 'secondary', textContent: label, onclick: () => { go(); if (innerWidth <= 560) toggle(false); }})));
    if (facts) box.append(el('p', {className: 'la-src', textContent: `${clock(facts.generated_at)} 수집 값`}));
    setBusy(false);
    show();
  }

  // 기준값은 이 브라우저에 계정별로 둔다. 다른 계정으로 로그인하면 버린다
  const CHECK_KEY = 'zerodefect.llm-chat-check';
  const account = () => document.getElementById('account-name').textContent;
  function readCheck() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(CHECK_KEY)); } catch { /* 저장값이 깨졌으면 처음부터 */ }
    return saved?.account === account() ? saved : {account: account(), baseline: {}};
  }
  function writeCheck(change) {
    try { localStorage.setItem(CHECK_KEY, JSON.stringify({...readCheck(), ...change})); } catch { /* 저장 못 하면 다음 점검이 첫 점검이 된다 */ }
  }
  async function requestCheck(signal) {
    const data = await request('/api/llm/check', {method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({baseline: readCheck().baseline})}, signal, 75000);
    signal.throwIfAborted();
    writeCheck({baseline: data.baseline});
    return data;
  }
  function checkView(data) {
    const pill = el('span', {className: 'la-pill', textContent: data.level_label});
    pill.dataset.level = data.level;
    const box = el('div', {className: 'la-ans'}, el('div', {className: 'la-verdict'}, el('span', {textContent: data.title}), pill));
    if (data.changes.length) {
      const list = el('dl', {className: 'la-facts'});
      for (const change of data.changes) {
        const row = el('div', {}, el('dt', {textContent: change.label}),
          el('dd', {title: `${clock(change.since)} 값과 비교`, textContent: `${change.before} → ${change.after}`}));
        row.dataset.level = change.worse ? 'warn' : 'ok';
        list.append(row);
      }
      box.append(list);
      if (data.more) box.append(el('p', {className: 'la-src', textContent: `외 ${data.more}개`}));
      box.append(data.answer ? el('p', {className: 'la-text', textContent: data.answer}) : el('p', {className: 'la-err', textContent: data.error || '답변이 비어 있습니다. 다시 시도하세요.'}));
    } else box.append(el('p', {textContent: data.first ? '지금 값을 기준으로 저장했습니다. 다음 점검부터 달라진 점을 알려 줍니다.' : '눈에 띄게 달라진 점이 없습니다.'}));
    box.append(el('p', {className: 'la-src', textContent: `${clock(data.generated_at)} 수집 값`}));
    return box;
  }
  async function askChanges() {
    if (busy) return;
    setBusy(true);
    const {signal} = controller, wait = el('p', {className: 'la-wait', textContent: '지난 값과 비교하는 중입니다.'});
    const question = el('div', {className: 'la-me', textContent: '달라진 점 확인'});
    log.append(question, wait);
    const show = () => { log.scrollTop = question.offsetTop - log.offsetTop - 12; };
    show();
    try {
      wait.replaceWith(checkView(await requestCheck(signal)));
    } catch (error) {
      if (signal.aborted) return;
      wait.replaceWith(el('p', {className: 'la-err', textContent: reason(error)}));
    }
    setBusy(false);
    show();
  }
  function setBadge(count) {
    badge.hidden = !count;
    badge.textContent = count > 99 ? '99+' : String(count || '');
    opener.setAttribute('aria-label', count ? `LLM 도우미, 확인할 위험 ${count}건` : 'LLM 도우미');
  }
  async function refreshBadge() {
    if (!signedIn() || document.hidden) return;
    try {
      const {signal} = controller, data = await ZeroDefectQuery.json('/api/llm/facts?topic=risk', {signal, timeout: 20000});
      if (!signal.aborted) setBadge(data.count);
    } catch { /* 읽지 못하면 이전 표시를 둔다. 자세한 이유는 대화창에서 보인다 */ }
  }

  async function refreshPanel() {
    const {signal} = controller;
    ZeroDefectQuery.json('/api/llm/health', {signal}).then(data => data.ok, () => false).then(ok => {
      if (signal.aborted) return;
      health.hidden = false;
      health.dataset.ok = String(ok);
      health.textContent = ok ? '연결됨' : '연결 안 됨';
    });
    try {
      const {lines} = await ZeroDefectQuery.json('/api/lines', {signal});
      const selected = lineSelect.value;
      lineSelect.replaceChildren(el('option', {value: '', textContent: '전체 라인'}), ...lines.map(l => el('option', {value: l.line, textContent: lineLabel(l.line)})));
      if (lines.some(l => l.line === selected)) lineSelect.value = selected;
    } catch { /* 목록을 못 읽으면 전체 라인만 고를 수 있다 */ }
  }

  const POSITION_KEY = 'zerodefect.llm-chat-position', EDGE = 8, GAP = 12;
  let position = {};
  try { position = JSON.parse(localStorage.getItem(POSITION_KEY)) || {}; } catch { /* 저장값이 없거나 깨졌으면 기본 위치 */ }
  const savePosition = () => { try { localStorage.setItem(POSITION_KEY, JSON.stringify(position)); } catch { /* 저장 못 해도 지금 화면에서는 옮겨진다 */ } };
  const viewport = () => [document.documentElement.clientWidth, innerHeight];
  const clamp = (value, max) => Math.max(EDGE, Math.min(value, max - EDGE));
  function place(node, left, top) {   // offsetWidth: 커졌다 작아지는 효과(transform)와 무관한 실제 크기
    const [width, height] = viewport();
    const right = clamp(width - left - node.offsetWidth, width - node.offsetWidth);
    const bottom = clamp(height - top - node.offsetHeight, height - node.offsetHeight);
    node.style.right = `${right}px`;
    node.style.bottom = `${bottom}px`;
    return {right, bottom};
  }
  const valid = spot => Number.isFinite(spot?.right) && Number.isFinite(spot?.bottom);
  function placeSaved(node, spot) {
    const [width, height] = viewport();
    place(node, width - spot.right - node.offsetWidth, height - spot.bottom - node.offsetHeight);
  }
  function placeButton() {
    if (valid(position.button)) placeSaved(opener, position.button);
    else opener.style.right = opener.style.bottom = '';
  }
  function placePanel() {
    if (panel.hidden) return;
    if (valid(position.panel)) return placeSaved(panel, position.panel);
    if (!valid(position.button)) { panel.style.right = panel.style.bottom = ''; return; }
    const [width, height] = viewport(), w = panel.offsetWidth, h = panel.offsetHeight;
    const x = opener.offsetLeft, y = opener.offsetTop, size = opener.offsetWidth, onRight = x + size / 2 > width / 2;
    const above = y - GAP - h, below = y + size + GAP;
    if (above >= EDGE || below + h <= height - EDGE) place(panel, onRight ? x + size - w : x, above >= EDGE ? above : below);
    else place(panel, onRight ? x - GAP - w : x + size + GAP, y + size / 2 - h / 2);
  }
  function draggable(handle, node, key, moved) {
    let start = null, dragging = false;
    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0 || (handle !== node && event.target.closest('button'))) return;
      dragging = false;
      start = {id: event.pointerId, dx: event.clientX - node.offsetLeft, dy: event.clientY - node.offsetTop, x: event.clientX, y: event.clientY};
    });
    handle.addEventListener('pointermove', event => {
      if (event.pointerId !== start?.id) return;
      if (!dragging) {
        if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 5) return;   // 손떨림은 누르기로 본다
        dragging = true;
        handle.setPointerCapture(event.pointerId);
        node.classList.add('la-dragging');
      }
      position[key] = place(node, event.clientX - start.dx, event.clientY - start.dy);
      moved?.();
    });
    const end = event => {
      if (event.pointerId !== start?.id) return;
      start = null;
      node.classList.remove('la-dragging');
      if (dragging) savePosition();
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
    handle.addEventListener('lostpointercapture', end);
    handle.addEventListener('click', event => { if (dragging) { dragging = false; event.stopImmediatePropagation(); } }, true);   // 끌고 놓은 것은 누르기가 아니다
  }
  draggable(opener, opener, 'button', placePanel);
  draggable(panel.querySelector('.la-head'), panel, 'panel');
  panel.querySelector('.la-head').addEventListener('dblclick', event => {
    if (event.target.closest('button')) return;
    position = {};
    savePosition();
    placeButton();
    placePanel();
  });
  window.addEventListener('resize', () => { placeButton(); placePanel(); });

  function toggle(open) {
    panel.hidden = !open;
    opener.setAttribute('aria-expanded', String(open));
    if (open) { refreshPanel(); placePanel(); }
    (open ? input : opener).focus({preventScroll: true});
  }
  function syncSession() {
    opener.hidden = !signedIn();
    if (!opener.hidden) placeButton();
    panel.hidden = true;
    opener.setAttribute('aria-expanded', 'false');
    health.hidden = true;
    lineSelect.replaceChildren(el('option', {value: '', textContent: '전체 라인'}));
    input.value = '';
    setBadge(0);
    reset();
    refreshBadge();
  }

  opener.addEventListener('click', () => toggle(panel.hidden));
  panel.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); toggle(false); } });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text || busy) return;
    input.value = '';
    ask(null, text);
  });
  window.addEventListener('session-ready', syncSession);
  new MutationObserver(() => { if (!signedIn() && !opener.hidden) syncSession(); }).observe(shell, {attributes: true, attributeFilter: ['style']});
  document.addEventListener('visibilitychange', refreshBadge);
  setInterval(refreshBadge, BADGE_MS);
  syncSession();
})();
