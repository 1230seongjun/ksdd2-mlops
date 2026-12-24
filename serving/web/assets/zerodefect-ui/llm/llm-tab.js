// 분석 LLM 탭 (#panel-llm, 관리자): 왼쪽은 지금 상황 한 장 그림, 오른쪽은 질문. 답변의 번호(①)를 그림 위 그 자리에 표시한다 (조회 전용). 서버: routes/llm.py
// - 자리는 서버가 준 이름(facts[].anchors)을 그림의 data-anchor 에서 찾는다. 없으면 말풍선만 띄운다
(() => {
  const lv = document.getElementById('panel-llm');
  if (!lv || !window.ZeroDefectUI || !window.ZeroDefectMap) return;
  const {el} = ZeroDefectUI, $ = id => document.getElementById(id);
  const view = $('lv-view'), wrap = $('lv-panels'), layer = $('lv-marks'), detail = $('lv-detail'), log = $('lv-log'), form = $('lv-form'), host = el('div', {className: 'lv-host'});
  wrap.insertBefore(host, layer);
  const IDLE_MS = 75000;      // 답 조각 사이 최대 대기 (서버의 50초 제한보다 길게 → 서버가 이유를 먼저 보낸다)
  const HOME = {marks: [], rows: []};
  const clock = seconds => new Date(seconds * 1000).toLocaleTimeString('ko-KR', {hour12: false, hour: '2-digit', minute: '2-digit'});

  let cur = null, turn = 0, hot = 0, busy = false, controller = new AbortController();

  // 노드 방이 열려 있으면 방에 가려진 자리는 찾지 않는다 (번호가 방 위에 떠 보이지 않게)
  function spot(mark) {
    const area = wrap.querySelector('.lm-room') || wrap;
    for (const name of mark.anchors) {
      const node = [...area.querySelectorAll('[data-anchor]')].find(n => n.dataset.anchor === name);
      const box = node && ZeroDefectMap.frame(node).getBoundingClientRect();
      if (box?.width && box.height) return {node, box};
    }
    return null;
  }
  function boxes() {
    const base = wrap.getBoundingClientRect(), seen = new Map();
    for (const mark of cur?.marks || []) {
      const found = spot(mark);
      if (!found || ZeroDefectMap.hidden(found.node)) continue;
      const same = seen.get(found.node);
      if (same) { same.n.push(...mark.n); continue; }
      const {box} = found;
      seen.set(found.node, {n: [...mark.n], x: box.left - base.left, y: box.top - base.top, w: box.width, h: box.height});
    }
    return [...seen.values()];
  }
  let drawn = '';
  function layout() {
    const html = boxes().map(b => `<div class="lv-mark${b.n.includes(hot) ? ' hot' : ''}${b.h < 30 ? ' slim' : ''}" style="left:${(b.x - 3).toFixed(1)}px;top:${(b.y - 3).toFixed(1)}px;width:${(b.w + 6).toFixed(1)}px;height:${(b.h + 6).toFixed(1)}px"><span>${b.n.map(n => `<b>${n}</b>`).join('')}</span></div>`).join('');
    if (html !== drawn) layer.innerHTML = drawn = html;
  }
  const setHot = n => { if (n !== hot) { hot = n; layout(); } };

  function openView() {
    if (!auto(cur)) return;
    ZeroDefectMap.hush();
    $('lv-zoom').textContent = '자세한 설명 닫기';
    detail.classList.add('open');
    place();
  }
  function closeView() {
    $('lv-zoom').textContent = '자세한 설명';
    detail.classList.remove('open');
  }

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
      const w = detail.offsetWidth, h = detail.offsetHeight;
      const xs = [l, r - w, r + 14, l - w - 14, area.right - w - 16, area.left + 16], ys = [area.bottom - h - 16, b + 10, t - h - 10, t, area.bottom - h - 16, area.top + 16];
      const drawnAt = [...wrap.querySelectorAll('[data-anchor]:not([data-anchor^="area."],[data-anchor="train.last"])')].map(n => n.getBoundingClientRect());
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
    $('lv-zoom').hidden = !auto(scene);
    detail.classList.toggle('wide', ['diagnose', 'pods', 'pvcs', 'lines'].includes(scene.visual?.kind));
    const picture = auto(scene) && ZeroDefectVisual.draw(scene.visual);
    if (!picture) { $('lv-dbody').replaceChildren(); return; }
    $('lv-dtitle').textContent = scene.at ? `${clock(scene.at)} 실제 값` : '';
    $('lv-dbody').replaceChildren(el('div', {className: 'lv-v'}, ...picture, ZeroDefectMap.link(...(WINDOW[scene.visual.kind]?.(scene.visual) || [ZeroDefectMap.areaOf(scene.rows[0]?.anchors)]))));
  }

  // 저절로 뜨는 창 → 아래쪽 [자세히 보기] 버튼이 갈 곳 (null 이면 첫 근거의 자리를 따른다)
  const WINDOW = {diagnose: () => null, trial: () => ['deploy'], deploy: () => ['deploy'], training: () => ['train'], lines: () => ['line'], pods: () => ['infra'], pvcs: () => ['infra', {type: 'storage'}]};
  const auto = scene => (scene?.visual?.kind || '') in WINDOW;
  const rowOf = n => cur.rows.find(r => r.n === n), spotOf = n => cur.marks.filter(m => m.n.includes(n)).map(spot).find(Boolean);
  function tellFirst() {
    if (auto(cur)) { openView(); return; }
    const n = cur.marks[0]?.n[0], at = n && spotOf(n);
    if (at) ZeroDefectMap.explain(at.node, rowOf(n));
  }
  async function show(scene, open = true) {
    const id = ++turn;
    cur = scene; size = ''; hot = 0; moved = false;
    closeView();
    fillDetail(scene);
    layout();
    if (lv.hidden) return;
    await ZeroDefectMap.ready();
    if (id !== turn) return;
    if (scene.visual?.kind === 'node') ZeroDefectMap.room(scene.visual.node);   // 노드 하나를 물었으면 그림의 파드창을 그대로 연다
    else ZeroDefectMap.reveal(scene.marks[0]?.anchors);
    layout();
    if (open && scene.visual?.kind !== 'node') tellFirst();
  }

  const CIRCLED = /[①-⑳]/g, order = mark => mark.charCodeAt(0) - 0x245f;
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
      const end = /^[.,!?]+/.exec(text.slice(last))?.[0] || '';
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
    return attach(text, able.filter(f => focus.line && f.anchors[0] === `line.${focus.line}`));
  }
  function sceneOf(focus, cited) {
    const at = focus.generated_at, rows = focus.facts.filter(f => cited.has(f.n)).map(f => ({...f, n: cited.get(f.n), at: clock(at)})).sort((a, b) => a.n - b.n);
    // 창에는 답변이 번호를 안 붙였어도 원인 후보의 탭으로 가는 버튼이 있어야 하므로 첫 근거를 남긴다
    return {rows: rows.length ? rows : focus.facts.slice(0, 1).map(f => ({...f, n: 0})), visual: focus.visual, at, marks: rows.filter(f => f.anchors?.length).map(f => ({n: [f.n], anchors: f.anchors}))};
  }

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
  function setBusy(value) { busy = value; for (const button of [form.querySelector('button'), ...lv.querySelectorAll('.lv-faq button')]) button.disabled = value; }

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

  async function runbook(draft) {
    if (lv.querySelector('.lv-dialog')) return;
    try { await ZeroDefectQuery.script('./assets/zerodefect-ui/llm/llm-runbook.js'); } catch { window.alert('runbook 화면을 불러오지 못했습니다. 다시 눌러 주세요.'); return; }
    if (!lv.hidden && !lv.querySelector('.lv-dialog')) ZeroDefectRunbook.open(lv, draft);
  }

  let previous = '';   // 직전 질문: '어디?' 처럼 이어 묻는 말을 서버가 알아듣게 함께 보낸다
  async function ask(question) {
    if (busy) return;
    setBusy(true);
    const {signal} = controller;
    const step = el('span', {className: 'lv-step', role: 'status', textContent: '관련 값을 모으는 중'}), answer = el('p', {className: 'lv-text la-text'});
    const box = el('div', {className: 'lv-ans'}, step, answer);
    log.append(el('div', {className: 'lv-me la-me', textContent: question}), box);
    const bottom = () => { log.scrollTop = log.scrollHeight; };
    bottom();
    let focus = null, text = '', finished = false, failed = null;
    try {
      await stream({question, previous, cite: true}, signal, (name, data) => {
        if (signal.aborted) return;
        if (name === 'focus') {
          focus = data;
          previous = data.asked || question;
          if (data.visual?.kind === 'diagnose' && data.visual.title) answer.before(el('span', {className: `lv-tag${data.visual.unknown ? ' new' : ''}`, textContent: data.visual.title}));
          step.textContent = '답변을 쓰는 중';
          show(HOME, false);
          ZeroDefectMap.refresh();
        } else if (name === 'delta') {
          const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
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
      box.append(el('p', {className: 'lv-err', textContent: `${reason(error)}${focus ? ' 왼쪽 그림의 숫자는 실제 값입니다.' : ''}`}));
    }
    step.remove();
    setBusy(false);
    if (!focus) return;
    const scene = sceneOf(focus, writeAnswer(answer, withMarks(text, focus), focus.facts));
    box.scene = scene;
    const {visual, report, draft} = focus;
    box.append(el('div', {className: 'lv-acts'}, el('button', {type: 'button', className: 'secondary lv-again', textContent: '이 답변의 화면 다시 보기', onclick: () => show(scene)}),
      ...(report ? [el('button', {type: 'button', className: `${visual?.unknown ? 'primary' : 'secondary'} lv-again`, textContent: '외부 AI용 복사', onclick: () => preview(report)})] : []),
      ...(draft ? [el('button', {type: 'button', className: 'secondary lv-again', textContent: 'runbook에 추가', onclick: () => runbook(draft)})] : [])));
    bottom();
    await show(scene);
  }

  lv.addEventListener('mouseover', event => {
    const n = event.target.closest?.('.lv-num'), scene = n?.closest('.lv-ans')?.scene;
    setHot(n && (!n.closest('.lv-ans') || scene === cur) ? Number(n.dataset.n) : 0);
  });
  lv.addEventListener('click', async event => {
    const button = event.target.closest?.('.lv-num');
    if (!button) return;
    const n = Number(button.dataset.n), scene = button.closest('.lv-ans')?.scene;
    if (button.closest('.lv-ans') && !scene) return;   // 아직 쓰는 중인 답변
    if (scene && scene !== cur) await show(scene, false);
    const mark = cur.marks.find(m => m.n.includes(n)), at = mark && spot(mark);
    if (mark && (!at || mark.anchors[0].startsWith('instance.') && !at.node.closest('.lm-room'))) ZeroDefectMap.reveal(mark.anchors);
    setHot(n); layout(); follow();
    if (!detail.classList.contains('open') && rowOf(n)) ZeroDefectMap.explain(spotOf(n)?.node || ZeroDefectMap.root(), rowOf(n));
  });
  layer.addEventListener('click', event => {
    const n = Number(event.target.closest('b')?.textContent), at = n && spotOf(n);
    if (at && !detail.classList.contains('open')) ZeroDefectMap.explain(at.node, rowOf(n), true);
  });
  $('lv-zoom').onclick = () => detail.classList.contains('open') ? closeView() : openView();
  $('lv-close').onclick = closeView;
  const again = $('lv-refresh');
  again.onclick = () => { again.disabled = true; again.textContent = '읽는 중'; ZeroDefectMap.refresh(true); };
  $('lv-book-open').onclick = () => runbook();
  // 고른 기록 하나만 지운다. 그 날짜에 남은 기록이 없으면 날짜도 뺀다
  async function wipe(item, row, button) {
    if (!window.confirm(`이 기록을 삭제할까요? 되돌릴 수 없습니다.\n${item.question}`)) return;
    button.disabled = true;
    try {
      const response = await fetch(`/api/llm/logs/${item.id}`, {method: 'DELETE', cache: 'no-store'});
      if (!response.ok && response.status !== 404) throw new Error();   // 404: 다른 창에서 이미 지운 기록
      const day = row.previousElementSibling, next = row.nextElementSibling;
      row.remove();
      if (day?.tagName === 'H4' && next?.tagName !== 'DETAILS') day.remove();
      if (!hist.querySelector('details')) hist.replaceChildren(el('p', {className: 'hint', textContent: '아직 기록이 없습니다.'}));
    } catch { button.disabled = false; window.alert('기록을 삭제하지 못했습니다. 잠시 뒤 다시 시도하세요.'); }
  }
  const hist = $('lv-hist'), histButton = $('lv-hist-open');
  histButton.onclick = async () => {
    const open = hist.hidden;
    hist.hidden = !open; log.hidden = form.hidden = faq.hidden = open;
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
        const row = el('details', {}), erase = el('button', {type: 'button', className: 'secondary lv-erase', textContent: '삭제', onclick: event => { event.preventDefault(); wipe(x, row, erase); }});
        erase.setAttribute('aria-label', `${x.question} 기록 삭제`);
        out.push(row);
        row.append(el('summary', {}, el('time', {textContent: at.toLocaleTimeString('ko-KR', {hour12: false, hour: '2-digit', minute: '2-digit'})}), el('b', {textContent: x.question}), erase),
          el('p', {className: x.status === 'ok' ? 'la-text' : 'la-text fail', textContent: x.answer || x.error || '답변이 중간에 멈췄습니다.'}));
      }
      hist.replaceChildren(...(out.length ? out : [el('p', {className: 'hint', textContent: '아직 기록이 없습니다.'})]));
    } catch { hist.replaceChildren(el('p', {className: 'lv-err', textContent: '대화 기록을 불러오지 못했습니다.'})); }
  };
  // 자주 하는 질문: 누르면 그 질문을 그대로 보낸다. 어떤 창을 띄울지는 직접 입력했을 때와 똑같이 서버가 정한다
  const FAQ = [['재학습 진행', '재학습 어디까지 됐어?'], ['모델 배포', '새 모델 배포 상황 알려줘'], ['파드 상태', '파드 상태 자세히 보여줘'], ['저장소(PV)', '저장소 PV별 상태 알려줘'], ['라인 상태', '라인 상태 확인해줘']];
  const faq = el('div', {className: 'lv-faq'}, el('small', {textContent: '자주 하는 질문'}), ...FAQ.map(([label, question]) => el('button', {type: 'button', className: 'secondary', textContent: label, title: question, onclick: () => ask(question)})));
  form.before(faq);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const question = form.elements.q.value.trim();
    if (!question || busy) return;
    form.elements.q.value = '';
    ask(question);
  });

  // 그림이 다시 그려지거나 크기가 바뀌어도 번호와 창이 따라간다
  const track = () => { if (!lv.hidden) { layout(); follow(); } };
  new ResizeObserver(() => requestAnimationFrame(track)).observe(wrap);
  wrap.addEventListener('scroll', track, true);
  addEventListener('resize', track);
  setInterval(track, 400);

  // 그림 위 한 줄: 확인할 문제와 갱신 시각. 못 읽은 값이 있으면 '문제 없음' 이라고 하지 않는다
  function state({at, issues, missing, failed}) {
    again.disabled = false; again.textContent = '새로고침';
    const shown = issues?.slice(0, 2).map(x => x.title).join(' · '), more = issues?.length > 2 ? ` 외 ${issues.length - 2}건` : '';
    const text = failed ? '새 값을 불러오지 못함' : issues?.length ? `확인할 문제 ${issues.length}건: ${shown}${more}` : missing || !issues ? '읽지 못한 값이 있음' : '확인할 문제 없음';
    $('lv-from').textContent = [text, at && `${clock(at)} ${failed ? '값' : '갱신'}`].filter(Boolean).join(' · ');
  }
  function sync() {
    if (lv.hidden) { turn++; ZeroDefectMap.stop(); closeView(); return; }
    ZeroDefectMap.start(host, state);
    show(cur || HOME, false);
  }
  new MutationObserver(sync).observe(lv, {attributes: true, attributeFilter: ['hidden']});

  // 로그아웃 · 계정 변경: 진행 중인 요청을 끊고 앞 사람의 대화를 지운다
  function reset() {
    controller.abort();
    controller = new AbortController();
    turn++; ZeroDefectMap.reset(); cur = HOME; moved = false; previous = '';
    $('lv-from').textContent = '';
    lv.querySelector('.lv-dialog')?.close();
    closeView(); layout();
    log.replaceChildren(el('div', {className: 'lv-ans'}, el('p', {textContent: '라인, 서버, 장애, 재학습에 대해 물어보세요. 왼쪽 그림에 위치를 표시하며 설명합니다. 조회만 하며 설비를 조작하지 않습니다.'})));
    setBusy(false);
  }
  const logout = $('logout-button');
  if (logout) new MutationObserver(() => { if (logout.hidden) reset(); }).observe(logout, {attributes: true, attributeFilter: ['hidden']});
  window.addEventListener('session-ready', () => { reset(); sync(); });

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
