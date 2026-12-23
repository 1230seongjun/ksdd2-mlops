// 분석 LLM 탭 (#panel-llm, 관리자): 질문 → 관련 화면을 띄우고, 답변의 번호(①)를 화면 위 그 자리에 표시한다 (조회 전용). 서버: routes/llm.py
// 순서: POST /api/llm/analyze {cite: true} → focus(띄울 패널 · 번호 붙은 근거 · 그림 값) → delta(답 조각) → done
// - 패널은 등록부(panel-registry.js)로 띄운다. 모니터링의 공정도 · 파이프라인은 복사가 아니라 실제 그림을 빌려 온다 (noc.js lend)
// - 자리는 서버가 준 이름(facts[].anchors)을 패널 안의 data-anchor 에서 찾는다. 없으면 번호 없이 글 · 한눈에 보기 창으로만 보여 준다
// - 패널은 질문에 필요한 조각(parts)만 보기 전용으로 띄운다. '한눈에 보기' 창의 그림은 llm-visual.js 가 서버 값으로 그린다
// - 답변 번호는 나온 순서대로 1부터 다시 매긴다
// session.js 의 LAZY.llm 이 탭을 처음 열 때 불러온다. 모양은 styles/llm-tab.css
(() => {
  const lv = document.getElementById('panel-llm');
  if (!lv || !window.ZeroDefectUI || !window.ZeroDefectPanels) return;
  const {el} = ZeroDefectUI, $ = id => document.getElementById(id);
  const view = $('lv-view'), wrap = $('lv-panels'), layer = $('lv-marks'), detail = $('lv-detail'), log = $('lv-log'), form = $('lv-form');
  const IDLE_MS = 75000;      // 답 조각 사이 최대 대기 (서버의 50초 제한보다 길게 → 서버가 이유를 먼저 보낸다)
  const DETAIL_ROWS = 10;
  const HOME = {panels: [{key: 'production-kpi'}, {key: 'production-process', parts: ['lines']}], marks: [], rows: []};   // 질문 전 · 관련 화면이 정해지지 않은 질문
  const RETRAIN = ['retrain-flow', 'model-deploy'];
  const LEVEL = {warn: '확인 필요', bad: '위험', unknown: '확인할 수 없는 값'};
  const wait = ms => new Promise(done => setTimeout(done, ms));
  const clock = seconds => new Date(seconds * 1000).toLocaleTimeString('ko-KR', {hour12: false, hour: '2-digit', minute: '2-digit'});

  // cur = 지금 띄운 장면 {panels, marks: [{n: [번호], anchors: [자리 후보]}], rows, title, note}
  let cur = null, live = [], turn = 0, hot = 0, busy = false, controller = new AbortController();

  // ---------------------------------------------------------------- 자리 찾기 · 번호
  function spot(mark) {
    for (const name of mark.anchors) {
      const id = CSS.escape(name), node = wrap.querySelector(`[data-anchor="${id}"], [data-anchor-alt="${id}"]`);
      const box = node?.getBoundingClientRect();
      if (box?.width && box.height) return {node, box};
    }
    return null;
  }
  // 같은 자리를 가리키는 번호는 한 테두리에 모은다
  function boxes() {
    const base = wrap.getBoundingClientRect(), seen = new Map();
    for (const mark of cur?.marks || []) {
      const found = spot(mark);
      if (!found) continue;
      const same = seen.get(found.node);
      if (same) { same.n.push(...mark.n); continue; }
      const {box} = found;
      seen.set(found.node, {n: [...mark.n], x: box.left - base.left, y: box.top - base.top, w: box.width, h: box.height});
    }
    return [...seen.values()];
  }
  let drawn = '';
  function layout() {
    const html = boxes().map(b => `<div class="lv-mark${b.n.includes(hot) ? ' hot' : ''}" style="left:${(b.x - 3).toFixed(1)}px;top:${(b.y - 3).toFixed(1)}px;width:${(b.w + 6).toFixed(1)}px;height:${(b.h + 6).toFixed(1)}px"><span>${b.n.map(n => `<b>${n}</b>`).join('')}</span></div>`).join('');
    if (html !== drawn) layer.innerHTML = drawn = html;
  }
  const setHot = n => { if (n !== hot) { hot = n; layout(); } };

  // ---------------------------------------------------------------- 한눈에 보기 창
  function union() {
    const all = boxes();
    if (!all.length) return null;
    const x = Math.min(...all.map(b => b.x)), y = Math.min(...all.map(b => b.y));
    return {x, y, w: Math.max(...all.map(b => b.x + b.w)) - x, h: Math.max(...all.map(b => b.y + b.h)) - y, first: Math.min(...all.map(b => b.y))};
  }
  async function openView() {
    const id = turn;
    $('lv-zoom').textContent = '한눈에 보기 닫기';
    const t = union();
    if (t && view.scrollHeight > view.clientHeight) { view.scrollTo({top: Math.max(0, t.y - 12), behavior: 'instant'}); await wait(30); }
    if (id === turn) openDetail();
  }
  function closeView() {
    $('lv-zoom').textContent = '한눈에 보기';
    detail.classList.remove('open');
  }

  // 창은 번호 자리를 가장 덜 가리는 곳에 띄운다. 사용자가 옮기거나 크기를 바꾸면 그 상태를 지킨다 (제목 줄 두 번 누르면 자동으로)
  let moved = false, size = '', placedAt = '';
  const markBoxes = () => (cur?.marks || []).map(m => spot(m)?.box).filter(Boolean);
  const covered = (x, y, w, h, rects) => rects.reduce((sum, r) => sum + Math.max(0, Math.min(x + w, r.right) - Math.max(x, r.left)) * Math.max(0, Math.min(y + h, r.bottom) - Math.max(y, r.top)), 0);
  function put(x, y) {
    const base = lv.getBoundingClientRect();
    detail.style.left = `${Math.max(8, Math.min(base.width - detail.offsetWidth - 8, x - base.left))}px`;
    detail.style.top = `${Math.max(8, Math.min(base.height - detail.offsetHeight - 8, y - base.top))}px`;
  }
  const where = () => JSON.stringify([view.getBoundingClientRect(), ...markBoxes()].map(r => [r.left, r.top, r.right, r.bottom].map(Math.round)));
  function place() {
    if (moved) { const r = detail.getBoundingClientRect(); put(r.left, r.top); return; }
    detail.style.width = detail.style.height = '';
    const area = view.getBoundingClientRect(), rects = markBoxes().filter(r => r.bottom > area.top && r.top < area.bottom);
    detail.style.maxHeight = `${Math.round(area.height * .8)}px`;
    if (rects.length) {
      const l = Math.min(...rects.map(r => r.left)), t = Math.min(...rects.map(r => r.top)), r = Math.max(...rects.map(q => q.right)), b = Math.max(...rects.map(q => q.bottom));
      const below = area.bottom - b - 20, beside = Math.max(area.right - r, l - area.left) - 24;
      if (!cur.visual && beside < detail.offsetWidth && below < detail.offsetHeight) detail.style.maxHeight = `${Math.round(Math.max(below, 200))}px`;   // 자리가 모자라면 창을 줄인다 (안에서 스크롤)
      const w = detail.offsetWidth, h = detail.offsetHeight;
      const xs = [l, r - w, r + 14, l - w - 14, area.right - w - 16, area.left + 16], ys = [area.bottom - h - 16, b + 10, t - h - 10, t, area.bottom - h - 16, area.top + 16];
      const drawnAt = live.flatMap(x => [...x.host.querySelectorAll('.noc-line,.noc-stage,.mp-chart,.mp-facts>div,.mp-ev,.mp-kpi,.mp-row,.mp-total')]).map(n => n.getBoundingClientRect());
      let best = null;
      for (const y0 of ys) for (const x0 of xs) {
        const x = Math.max(area.left + 8, Math.min(area.right - w - 8, x0)), y = Math.max(area.top + 8, Math.min(area.bottom - h - 8, y0)), c = covered(x, y, w, h, rects) * 20 + covered(x, y, w, h, drawnAt);
        if (!best || c < best.c - 1) best = {x, y, c};
      }
      put(best.x, best.y);
    } else put(area.right - detail.offsetWidth - 16, area.bottom - detail.offsetHeight - 16);
    size = `${detail.offsetWidth}x${detail.offsetHeight}`;
    placedAt = where();
  }
  function openDetail() {
    if (!cur?.rows.length) return;
    detail.classList.add('open');
    place();
  }
  // 값이 늦게 오거나 화면 크기가 바뀌면 다시 자리를 잡는다
  function follow() {
    if (!detail.classList.contains('open')) return;
    if (!moved && size && size !== `${detail.offsetWidth}x${detail.offsetHeight}`) moved = true;
    if (!moved && where() !== placedAt) place();
  }
  const bar = $('lv-drag');
  bar.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.target.closest('button')) return;
    const r = detail.getBoundingClientRect(), dx = event.clientX - r.left, dy = event.clientY - r.top;
    const move = e => { moved = true; put(e.clientX - dx, e.clientY - dy); };
    bar.setPointerCapture(event.pointerId);
    bar.addEventListener('pointermove', move);
    bar.addEventListener('lostpointercapture', () => bar.removeEventListener('pointermove', move), {once: true});
  });
  bar.addEventListener('dblclick', event => { if (!event.target.closest('button')) { moved = false; place(); } });

  const numberButton = n => { const b = el('button', {type: 'button', className: 'lv-num', textContent: String(n)}); b.dataset.n = n; b.setAttribute('aria-label', `${n}번 위치 보기`); return b; };
  function fillDetail(scene) {
    const row = r => el('tr', {}, el('td', {}, ...(r.n ? [numberButton(r.n)] : []), r.label), el('td', {textContent: r.value}), el('td', {textContent: [LEVEL[r.level], r.hint].filter(Boolean).join(' · ')}));
    $('lv-dtitle').textContent = scene.title || '';
    detail.classList.toggle('wide', scene.visual?.kind === 'diagnose' && !scene.visual.clear);
    const picture = window.ZeroDefectVisual?.draw(scene.visual);
    if (picture) { $('lv-dtitle').textContent = scene.at ? `${clock(scene.at)} 실제 값` : ''; $('lv-dbody').replaceChildren(el('div', {className: 'lv-v'}, ...picture)); return; }
    $('lv-dbody').replaceChildren(...(scene.rows.length ? [
      el('table', {className: 'lv-dt'}, el('thead', {}, el('tr', {}, ...['항목', '값', '뜻 · 기준'].map(textContent => el('th', {textContent})))), el('tbody', {}, ...scene.rows.map(row))),
      el('p', {className: 'lv-note', textContent: `${scene.at ? `${clock(scene.at)} 수집 값 · ` : ''}${scene.marks.length ? '답변이 짚은 값만 보여 줍니다.' : '답변이 짚은 값이 없어 모은 값을 모두 보여 줍니다.'}`})] : []));
  }

  // ---------------------------------------------------------------- 패널 띄우기
  // 끝나면 정리한다: 빌려 온 그림은 모니터링 화면의 제자리로 돌아간다
  function release() {
    for (const {host, result} of live) { result.panel?.unmount?.(); host.remove(); }
    live = [];
    layer.innerHTML = drawn = '';
  }
  // 값을 받은 뒤 그려지는 그림을 기다린다 (최대 3초). 하나라도 보이면 나머지는 0.6초까지만: 이 화면에 없는 자리일 수 있다
  async function settled(scene, id) {
    for (let i = 0; i < 60 && id === turn && !scene.marks.every(spot) && !(i >= 12 && scene.marks.some(spot)); i++) await wait(50);
    return id === turn;
  }
  // 답변이 라인을 짚었으면 그 라인 카드만 남긴다. 번호가 없어도 답변이 말한 라인은 남기고, '모두' 라고 했으면 줄이지 않는다
  function narrow(scene) {
    if (scene.every) return;
    const codes = [...new Set([...scene.marks.map(m => m.anchors[0]), ...(scene.told || [])].map(a => /^line\.(.+)$/.exec(a)?.[1]).filter(Boolean))];
    if (codes.length) for (const {result} of live) result.panel?.only?.(codes);
  }
  async function show(scene, zoomIn = true) {
    const id = ++turn;
    release();
    cur = scene; size = ''; hot = 0;
    detail.classList.remove('open');
    view.scrollTo(0, 0);
    const panels = scene.panels.filter(p => ZeroDefectPanels.get(p.key));
    for (const {key, selection = {}, parts} of panels) {
      const host = el('div', {className: 'lv-host'});
      wrap.insertBefore(host, layer);
      const result = ZeroDefectPanels.mount(key, host, {selection, parts});
      if (!result.ok) host.append(el('p', {className: 'hint', textContent: '이 화면을 띄우지 못했습니다.'}));
      live.push({host, result});
    }
    $('lv-title').textContent = panels.map(p => ZeroDefectPanels.get(p.key).title).join(' · ') || '지금 상황';
    $('lv-from').textContent = !panels.length ? '' : RETRAIN.includes(panels[0].key) ? '재학습 탭의 화면' : '모니터링 탭의 화면';
    $('lv-open').hidden = !panels.length;
    fillDetail(scene);
    $('lv-zoom').hidden = !scene.rows.length;
    $('lv-zoom').textContent = '한눈에 보기';
    await Promise.all(live.map(x => x.result.panel?.ready?.()));
    if (id === turn) narrow(scene);
    if (!await settled(scene, id)) return;
    layout();
    if (zoomIn && scene.rows.length) await openView();
  }
  // 답변이 끝난 뒤: 띄워 둔 패널은 그대로 두고 번호만 단다
  async function annotate(scene) {
    if (lv.hidden) { cur = scene; return; }
    const id = turn;
    cur = scene;
    fillDetail(scene);
    $('lv-zoom').hidden = !scene.rows.length;
    narrow(scene);
    if (!await settled(scene, id)) return;
    layout();
    if (scene.rows.length) await openView();
  }

  // ---------------------------------------------------------------- 답변 글의 번호
  const CIRCLED = /[①-⑳]/g, order = mark => mark.charCodeAt(0) - 0x245f;
  // 답변에 나온 근거를 나온 순서대로: Map(서버 번호 → 화면 번호). 없는 번호는 버린다
  function citations(text, facts) {
    const known = new Set(facts.map(f => f.n)), found = new Map();
    for (const [mark] of text.matchAll(CIRCLED)) if (known.has(order(mark)) && !found.has(order(mark))) found.set(order(mark), found.size + 1);
    return found;
  }
  function writeAnswer(node, text, facts) {
    const cited = citations(text, facts), parts = [];
    let last = 0;
    for (const match of text.matchAll(CIRCLED)) {
      parts.push(text.slice(last, match.index));
      const n = cited.get(order(match[0]));
      last = match.index + 1;
      if (!n) continue;
      const end = /^[.,!?]+/.exec(text.slice(last))?.[0] || '';   // 문장 부호만 다음 줄로 떨어지지 않게 번호와 묶는다
      parts.push(end ? el('span', {className: 'lv-keep'}, numberButton(n), end) : numberButton(n));
      last += end.length;
    }
    node.replaceChildren(...parts, text.slice(last));
    return cited;
  }
  // LLM 이 번호를 하나도 안 붙였으면 답변이 실제로 말한 근거를 찾아 그 문장 끝에 번호를 넣는다 (3개까지, 이름을 말한 라인은 모두).
  // 라인 이름 · 수치가 맞는 근거가 먼저고, 없을 때만 항목 이름으로 찾는다 (이름만 겹치는 다른 값에 번호가 붙지 않게).
  // 답변에 없는 값에는 번호를 달지 않는다. 라인 하나를 물었는데 아무것도 못 찾으면 그 라인만 짚는다
  const LINE_LABEL = /^line-0*(\d+)$/, FIGURE = /\d[\d,]*(?:\.\d+)?\s*(?:%p?|건|초|개|장|ms|GiB|코어)/g;
  const figures = value => (String(value).match(FIGURE) || []).map(x => x.replace(/[\s,]/g, '')).filter(x => x.replace(/\D/g, '').length > 1 && !/^(?:0+(?:\.0+)?|100)\D/.test(x));
  function exact(sentence, fact) {
    const line = LINE_LABEL.exec(fact.label)?.[1];
    if (line) return new RegExp(`(?:line|라인)\\s*-?\\s*0*${line}(?!\\d)|(?<!\\d)0*${line}\\s*(?:번|호)?\\s*라인`, 'i').test(sentence);
    const spoken = new Set(figures(sentence));
    return figures(fact.value).some(x => spoken.has(x));
  }
  const named = (sentence, fact) => sentence.replace(/\s/g, '').includes(fact.label.replace(/\s/g, ''));
  function withMarks(text, focus) {
    if (!text.trim() || citations(text, focus.facts).size) return text;
    const able = focus.facts.filter(f => f.n <= 20 && f.anchors?.length && f.level !== 'unknown'), used = new Set();
    const attach = (sentence, facts) => {
      facts.forEach(f => used.add(f.n));
      return sentence.replace(/[.!?]?\s*$/, end => facts.map(f => String.fromCharCode(0x245f + f.n)).join('') + end);
    };
    const marked = text.split(/(?<=[.!?])(?=\s)|(?=\n)/).map(sentence => {
      const hits = able.filter(f => exact(sentence, f));
      const fresh = (hits.length ? hits : able.filter(f => named(sentence, f))).filter(f => !used.has(f.n)), lines = fresh.filter(f => LINE_LABEL.test(f.label));
      return attach(sentence, lines.length ? lines : fresh.slice(0, Math.max(0, 3 - used.size)));
    }).join('');
    if (used.size) return marked;
    const line = focus.panels.find(p => p.selection?.line)?.selection.line;
    return attach(text, able.filter(f => line && f.anchors[0] === `line.${line}`));
  }
  function sceneOf(focus, cited, text) {
    const {facts} = focus;
    const picked = facts.filter(f => cited.has(f.n)).sort((a, b) => cited.get(a.n) - cited.get(b.n));
    const rows = [...picked.map(f => ({...f, n: cited.get(f.n)})), ...(picked.length ? [] : facts).map(f => ({...f, n: 0}))].slice(0, Math.max(DETAIL_ROWS, picked.length));
    const panels = focus.panels.length ? focus.panels : HOME.panels;
    const told = facts.filter(f => LINE_LABEL.test(f.label) && exact(text, f)).map(f => f.anchors[0]);
    const every = !focus.panels.some(p => p.selection?.line || p.selection?.lines) && /모두|모든|전부|전체/.test(text);
    return {panels, rows, told, every, visual: focus.visual, at: focus.generated_at, title: `근거 ${picked.length || facts.length}개`, marks: picked.filter(f => f.anchors?.length).map(f => ({n: [cited.get(f.n)], anchors: f.anchors}))};
  }

  // ---------------------------------------------------------------- 질문
  // SSE 응답을 읽어 이벤트마다 onEvent(이름, 값)를 부른다. 조각 사이가 IDLE_MS 넘게 멈추면 끊는다
  async function stream(body, signal, onEvent) {
    const idle = new AbortController();
    let timer;
    const kick = () => { clearTimeout(timer); timer = setTimeout(() => idle.abort(new DOMException('응답 시간이 초과되었습니다.', 'TimeoutError')), IDLE_MS); };
    kick();
    try {
      const response = await fetch('/api/llm/analyze', {method: 'POST', cache: 'no-store', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body), signal: AbortSignal.any([signal, idle.signal])});
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(response.status === 401 ? '세션이 만료되었습니다. 다시 로그인하세요.' : typeof error.detail === 'string' ? error.detail : `요청 실패 (${response.status})`);
      }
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
  function setBusy(value) { busy = value; form.querySelector('button').disabled = value; }

  // [외부 AI용 복사]: 사람이 내용을 보고 직접 복사한다. 밖으로 자동으로 보내지 않는다
  function preview(report) {
    const area = el('textarea', {className: 'lv-report', readOnly: true, value: report.text}), done = el('button', {type: 'button', className: 'primary', textContent: '확인했고 복사하기'});
    area.setAttribute('aria-label', '복사할 내용');
    const close = el('button', {type: 'button', className: 'secondary', textContent: '닫기'});
    const dialog = el('dialog', {className: 'lv-dialog'},
      el('div', {className: 'lv-head'}, el('h3', {}, '외부 AI용 복사', el('small', {textContent: '내용을 확인한 뒤 복사해 Claude 등에 붙여 넣으세요'})), el('div', {className: 'lv-tools'}, close)),
      el('p', {className: 'lv-warn', textContent: `${report.hidden ? `주소 · 비밀번호 · 토큰 · 이메일로 보이는 ${report.hidden}곳을 [가림]으로 바꿨습니다. ` : ''}자동으로 다 걸러지지 않을 수 있으니 회사 밖으로 나가면 안 되는 내용이 없는지 확인하세요.`}),
      area, el('div', {className: 'lv-foot'}, el('small', {textContent: `${report.text.trimEnd().split('\n').length}줄 · ${report.text.length.toLocaleString('ko-KR')}자`}), done));
    close.onclick = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    done.onclick = async () => {
      try { await navigator.clipboard.writeText(report.text); done.textContent = '복사했습니다'; }
      catch { area.focus(); area.select(); done.textContent = 'Ctrl+C로 복사하세요'; }   // 브라우저가 막으면 골라 두기만 한다
    };
    lv.append(dialog);
    dialog.showModal();
  }

  // [runbook] · [runbook에 추가]: 창은 처음 누를 때 불러온다 (llm-runbook.js)
  async function runbook(draft) {
    if (lv.querySelector('.lv-dialog')) return;
    try { await ZeroDefectQuery.script('./assets/zerodefect-ui/llm-runbook.js'); } catch { window.alert('runbook 화면을 불러오지 못했습니다. 다시 눌러 주세요.'); return; }
    if (!lv.hidden && !lv.querySelector('.lv-dialog')) ZeroDefectRunbook.open(lv, draft);
  }

  let previous = '';   // 직전 질문: '어디?' 처럼 이어 묻는 말을 서버가 알아듣게 함께 보낸다
  async function ask(question) {
    if (busy) return;
    setBusy(true);
    const {signal} = controller;
    const step = el('span', {className: 'lv-step', role: 'status', textContent: '관련 화면을 고르는 중'}), answer = el('p', {className: 'lv-text la-text'});   // la-text: i18n.js 가 답변을 번역하지 않게
    const box = el('div', {className: 'lv-ans'}, step, answer);
    log.append(el('div', {className: 'lv-me la-me', textContent: question}), box);
    const bottom = () => { log.scrollTop = log.scrollHeight; };
    bottom();
    let focus = null, text = '', finished = false, failed = null, shown = null;
    try {
      await stream({question, previous, cite: true}, signal, (name, data) => {
        if (signal.aborted) return;
        if (name === 'focus') {
          focus = data;
          previous = data.asked || question;
          if (data.visual?.kind === 'diagnose' && data.visual.title) answer.before(el('span', {className: `lv-tag${data.visual.unknown ? ' new' : ''}`, textContent: data.visual.title}));   // 오류 이름표
          step.textContent = '답변을 쓰는 중';
          if (!lv.hidden) shown = show({...HOME, panels: data.panels.length ? data.panels : HOME.panels}, false);
        } else if (name === 'delta') {
          const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60;   // 위를 읽는 중이면 끌어내리지 않는다
          text += data.text;
          writeAnswer(answer, text, focus?.facts || []);
          if (atEnd) bottom();
        } else if (name === 'done') finished = true;
        else if (name === 'error') failed = data.detail;
      });
      if (signal.aborted) return;
      if (failed || !finished) throw new Error(failed || '응답이 중간에 끊겼습니다. 다시 시도하세요.');
      if (!text.trim()) throw new Error('답변이 비어 있습니다. 다시 시도하세요.');
    } catch (error) {
      if (signal.aborted) return;
      box.append(el('p', {className: 'lv-err', textContent: `${reason(error)}${focus ? ' 왼쪽 화면과 한눈에 보기의 숫자는 실제 값입니다.' : ''}`}));
    }
    step.remove();
    setBusy(false);
    if (!focus) return;
    const scene = sceneOf(focus, writeAnswer(answer, withMarks(text, focus), focus.facts), text);
    box.scene = scene;
    const {visual, report, draft} = focus;
    box.append(el('div', {className: 'lv-acts'}, el('button', {type: 'button', className: 'secondary lv-again', textContent: '이 답변의 화면 다시 보기', onclick: () => show(scene)}),
      ...(report ? [el('button', {type: 'button', className: `${visual?.unknown ? 'primary' : 'secondary'} lv-again`, textContent: '외부 AI용 복사', onclick: () => preview(report)})] : []),
      ...(draft ? [el('button', {type: 'button', className: 'secondary lv-again', textContent: 'runbook에 추가', onclick: () => runbook(draft)})] : [])));
    bottom();
    await shown;
    if (!signal.aborted) await annotate(scene);
  }

  // ---------------------------------------------------------------- 조작
  lv.addEventListener('mouseover', event => {
    const n = event.target.closest?.('.lv-num'), scene = n?.closest('.lv-ans')?.scene;
    setHot(n && (!n.closest('.lv-ans') || scene === cur) ? Number(n.dataset.n) : 0);
  });
  lv.addEventListener('click', async event => {
    const button = event.target.closest?.('.lv-num');
    if (!button) return;
    const n = Number(button.dataset.n), scene = button.closest('.lv-ans')?.scene;
    if (button.closest('.lv-ans') && !scene) return;   // 아직 쓰는 중인 답변
    if (scene && scene !== cur) await show(scene);
    const found = cur.marks.filter(m => m.n.includes(n)).map(spot).find(Boolean);
    if (!found) { openDetail(); return; }   // 화면에 자리가 없는 값은 한눈에 보기 창에서 보여 준다
    found.node.scrollIntoView({block: 'nearest', behavior: 'instant'});
    setHot(n); layout(); follow();
  });
  $('lv-zoom').onclick = () => detail.classList.contains('open') ? closeView() : openView();
  $('lv-close').onclick = closeView;
  $('lv-open').onclick = () => {
    const key = cur?.panels.find(p => ZeroDefectPanels.get(p.key))?.key || '';
    const nav = target => document.querySelector(`.console-nav ${target}`)?.click();
    if (RETRAIN.includes(key)) { nav('[data-tab="training"]'); window.ZeroDefectRetrain?.show(key === 'model-deploy' ? 'deploy' : 'train'); }
    else nav(`[data-monitor-view="${key.startsWith('infra') ? 'infra' : 'line'}"]`);
  };
  wrap.inert = true;   // 띄운 화면은 보기 전용: 눌러도 다른 탭으로 넘어가지 않는다 (이동은 '원래 탭에서 열기'만)
  $('lv-book-open').onclick = () => runbook();
  const hist = $('lv-hist'), histButton = $('lv-hist-open');
  histButton.onclick = async () => {
    const open = hist.hidden;
    hist.hidden = !open; log.hidden = form.hidden = open;
    histButton.textContent = open ? '질문으로 돌아가기' : '대화 기록'; histButton.setAttribute('aria-expanded', String(open));
    $('lv-ctitle').textContent = open ? '대화 기록' : '질문하기'; $('lv-csub').textContent = open ? '내 질문만 · 최근 50개' : '번호를 누르면 위치 표시';
    if (!open) return;
    hist.replaceChildren(el('p', {className: 'hint', textContent: '불러오는 중'}));
    try {
      const response = await fetch('/api/llm/logs', {cache: 'no-store'});
      if (!response.ok) throw new Error();
      const {logs} = await response.json(), out = []; let day = '';
      for (const x of logs) {
        const at = new Date(x.created_at), d = at.toLocaleDateString('ko-KR', {month: 'long', day: 'numeric', weekday: 'short'});
        if (d !== day) out.push(el('h4', {textContent: day = d}));
        out.push(el('details', {}, el('summary', {}, el('time', {textContent: at.toLocaleTimeString('ko-KR', {hour12: false, hour: '2-digit', minute: '2-digit'})}), el('b', {textContent: x.question})),
          el('p', {className: x.status === 'ok' ? 'la-text' : 'la-text fail', textContent: x.answer || x.error || '답변이 중간에 멈췄습니다.'})));
      }
      hist.replaceChildren(...(out.length ? out : [el('p', {className: 'hint', textContent: '아직 기록이 없습니다.'})]));
    } catch { hist.replaceChildren(el('p', {className: 'lv-err', textContent: '대화 기록을 불러오지 못했습니다.'})); }
  };
  form.addEventListener('submit', event => {
    event.preventDefault();
    const question = form.elements.q.value.trim();
    if (!question || busy) return;
    form.elements.q.value = '';
    ask(question);
  });

  // 그림이 다시 그려지거나 크기가 바뀌어도 번호와 창이 따라간다
  const track = () => { if (!lv.hidden && live.length) { layout(); follow(); } };
  new ResizeObserver(() => requestAnimationFrame(track)).observe(wrap);
  addEventListener('resize', track);
  setInterval(track, 400);

  // 탭을 떠나면 빌려 온 그림을 바로 돌려주고, 돌아오면 보던 장면을 다시 띄운다
  function sync() {
    if (lv.hidden) { turn++; release(); detail.classList.remove('open'); }
    else if (!live.length) show(cur || HOME, false);
  }
  new MutationObserver(sync).observe(lv, {attributes: true, attributeFilter: ['hidden']});

  // 로그아웃 · 계정 변경: 진행 중인 요청을 끊고 앞 사람의 대화를 지운다
  function reset() {
    controller.abort();
    controller = new AbortController();
    turn++; release(); cur = null; moved = false; previous = '';
    lv.querySelector('.lv-dialog')?.close();
    detail.classList.remove('open');
    log.replaceChildren(el('div', {className: 'lv-ans'}, el('p', {textContent: '라인, 서버, 장애, 재학습에 대해 물어보세요. 왼쪽에 관련 화면을 띄우고 설명합니다. 조회만 하며 설비를 조작하지 않습니다.'})));
    setBusy(false);
  }
  const logout = $('logout-button');
  if (logout) new MutationObserver(() => { if (logout.hidden) reset(); }).observe(logout, {attributes: true, attributeFilter: ['hidden']});
  window.addEventListener('session-ready', () => { reset(); sync(); });

  // 재학습 탭의 [분석 LLM에게 설명 듣기]: 넘겨받은 질문을 바로 묻는다
  function take() {
    const question = window.ZeroDefectLlmQuestion;
    window.ZeroDefectLlmQuestion = null;
    if (question) ask(question);
  }
  document.addEventListener('zerodefect:llm-ask', take);
  reset();
  sync();
  take();
})();
