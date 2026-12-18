// TX03~06 실시간 이미지 검사: 생산라인 현황 · 검사 이미지 목록 · 이미지 상세 · 판정 상세(최종 판정 수정) · 최근 이력.
// 관리자는 모든 라인, 작업자는 배정 라인만 (서버가 /api/lines* 에서 거른다). 수동 검사(#manual-inspection)는 그대로 둔다.
(() => {
  const root = document.getElementById('integrated-inspection');
  const TYPES = {normal: '정상', defect: '불량', untyped: '미분류', review: '재검토', cancelled: '취소'};
  const DEFECTS = {brown: '갈적색', black: '흑색', blue: '청색', surface: '표면'};
  const W = 184, H = 597, PAGE = 5, LIMIT = 100;
  const CATEGORIES = [['all', '전체'], ['pending', '판정 필요'], ['untyped', '미분류'], ['review', '재검토'], ['normal', '정상'], ['defect', '불량']];
  const SVG = 'http://www.w3.org/2000/svg';
  const LINE_STATE = {stopped: ['정지', 'defect'], running: ['가동 중', 'normal'], silent: ['수신 없음', '']};

  root.innerHTML = `
<header class="ii-head"><div><h2 class="ii-title">실시간 이미지 검사</h2><p class="hint">생산라인 상태 · 자동 검사 결과 · 작업자 판정</p></div>
 <div class="row"><span id="ii-live" class="badge" data-tone="normal">● 실시간</span><button type="button" class="secondary" id="ii-toggle">일시정지</button><button type="button" class="secondary" id="ii-refresh">↻ 새로고침</button></div></header>
<p class="ii-toast" id="ii-toast" role="status" aria-live="polite" hidden></p>
<section class="card ii-overview" aria-labelledby="ii-lines-title">
 <div class="ii-bar"><h3 id="ii-lines-title">생산라인 현황 <span class="badge" id="ii-line-count">0개</span></h3>
  <form class="row" id="ii-line-find"><small id="ii-selected">선택: 전체 허용 라인</small><input id="ii-line-search" type="search" placeholder="라인 검색" aria-label="라인 검색"><button type="submit" class="secondary">검색</button></form></div>
 <div class="ii-line-grid" id="ii-lines"></div>
 <div class="row ii-paging"><small id="ii-range"></small><button type="button" class="secondary" id="ii-prev">이전</button><small id="ii-page"></small><button type="button" class="secondary" id="ii-next">다음</button><small class="ii-status" id="ii-status" role="status">최근 갱신: 대기 중</small></div>
</section>
<div class="ii-grid">
 <section class="card" aria-labelledby="ii-list-title"><div class="ii-bar"><h3 id="ii-list-title">검사 이미지 목록</h3><small id="ii-list-count"></small></div>
  <div class="ii-filters" role="group" aria-label="검사 상태 필터" id="ii-categories"></div><div class="ii-records" id="ii-records"></div></section>
 <section class="card" aria-labelledby="ii-image-title"><div class="ii-bar"><h3 id="ii-image-title">이미지 상세</h3><span id="ii-image-badge"></span></div>
  <div class="ii-bar"><b id="ii-file"></b><small id="ii-file-meta"></small></div>
  <div class="ii-viewer" id="ii-viewer"><p class="hint" id="ii-image-empty">이미지를 선택하세요.</p><img id="ii-image" alt="" hidden><svg id="ii-boxes" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"></svg></div>
  <div class="ii-bar"><small id="ii-image-hint"></small><button type="button" class="secondary" id="ii-clear" hidden>박스 초기화</button></div></section>
 <section class="card ii-decision" aria-labelledby="ii-decision-title"><div class="ii-bar"><h3 id="ii-decision-title">판정 상세</h3><small id="ii-record-id"></small></div><div id="ii-decision"><p class="hint">선택한 검사 없음</p></div></section>
</div>
<section class="card" aria-labelledby="ii-recent-title"><div class="ii-bar"><h3 id="ii-recent-title">최근 검사 이력</h3><button type="button" class="link" id="ii-history-link">전체 이력 보기 →</button></div><div id="ii-recent"></div></section>
<dialog id="ii-cancel-dialog" aria-labelledby="ii-cancel-title"><h2 id="ii-cancel-title">검사 취소 확인</h2><p>검사 대상 외 이미지로 취소하면 일반 검사 이력에서 제외됩니다.</p>
 <form method="dialog" class="row"><button value="confirm" class="danger">취소 확정</button><button value="back" class="secondary">돌아가기</button></form></dialog>`;

  const $ = id => document.getElementById('ii-' + id);
  const el = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };
  const tone = status => { const b = el('span', {className: 'badge', textContent: TYPES[status] || '—'}); b.dataset.tone = status || ''; return b; };
  const pending = r => r.review_required;
  const time = v => v ? new Date(v).toLocaleTimeString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false}) : '—';

  const state = {lines: [], role: null, records: [], line: 'all', category: 'all', selected: null, draft: null,
                 search: '', page: 0, live: true, saving: false, lastSuccess: null, missing: new Set(), notice: null};

  // ---------------------------------------------------------------- 생산라인 현황
  function renderLines() {
    const term = state.search.toLowerCase();
    const matches = state.lines.filter(l => `${l.name} ${l.line}`.toLowerCase().includes(term));
    const pages = Math.max(1, Math.ceil(matches.length / PAGE));
    state.page = Math.max(0, Math.min(state.page, pages - 1));
    const pendingCount = line => state.records.filter(r => pending(r) && (line === 'all' || r.line === line)).length;
    const stat = (label, value, cls = '') => el('div', {}, el('small', {textContent: label}), el('strong', {className: cls, textContent: String(value)}));
    const card = (id, title, badgeNode, stats) => {
      const button = el('button', {type: 'button', className: 'ii-line-card'}, el('span', {className: 'ii-bar'}, el('b', {textContent: title}), badgeNode), el('span', {className: 'ii-stats'}, ...stats));
      button.setAttribute('aria-pressed', String(state.line === id));
      button.onclick = () => { state.line = id; state.selected = null; state.draft = null; render(); };
      return button;
    };
    const all = state.lines;
    const allBadge = el('span', {className: 'badge', textContent: `${all.length}개`}); allBadge.dataset.tone = 'review';
    const cards = [card('all', '전체 허용 라인', allBadge, [
      stat('검사', all.reduce((n, l) => n + l.processed, 0)), stat('대기', all.reduce((n, l) => n + l.waiting, 0)),
      stat('재검토', pendingCount('all'), 'warn')])];
    for (const l of matches.slice(state.page * PAGE, state.page * PAGE + PAGE)) {
      const [label, tone] = LINE_STATE[l.state] || LINE_STATE.silent;   // 상태 판정은 서버 (/api/lines state)
      const b = el('span', {className: 'badge', textContent: label});
      b.dataset.tone = tone;
      cards.push(card(l.line, l.name, b, [stat('검사', l.processed), stat('불량', l.defects), stat('재검토', pendingCount(l.line), 'warn')]));
    }
    $('lines').replaceChildren(...cards);
    if (!state.lines.length) $('lines').append(el('p', {className: 'hint', textContent: state.role === 'admin'
      ? '등록된 생산라인이 없습니다. 생산라인 관리에서 라인을 등록하세요.' : '배정된 생산라인이 없습니다. 관리자에게 라인 배정을 요청하세요.'}));
    $('line-count').textContent = `${state.lines.length}개`;
    $('selected').textContent = `선택: ${state.line === 'all' ? '전체 허용 라인' : (state.lines.find(l => l.line === state.line)?.name || state.line)}`;
    $('range').textContent = `${matches.length ? state.page * PAGE + 1 : 0}–${Math.min(matches.length, (state.page + 1) * PAGE)} / ${matches.length}개 라인`;
    $('page').textContent = `${state.page + 1} / ${pages}`;
    $('prev').disabled = state.page === 0; $('next').disabled = state.page >= pages - 1;
  }

  // ---------------------------------------------------------------- 목록
  function filtered() {
    const rows = state.records.filter(r => state.line === 'all' || r.line === state.line);
    return {rows, list: rows.filter(r => state.category === 'all' || (state.category === 'pending' ? pending(r) : r.status === state.category))};
  }

  function renderList(list) {
    let shown = list.slice(0, LIMIT);
    const current = list.find(r => r.id === state.selected);
    if (current && !shown.includes(current)) shown = [...shown.slice(0, LIMIT - 1), current];
    $('categories').replaceChildren(...CATEGORIES.map(([value, label]) => {
      const b = el('button', {type: 'button', className: 'secondary', textContent: label});
      b.setAttribute('aria-pressed', String(state.category === value));
      b.onclick = () => { state.category = value; state.selected = null; state.draft = null; render(); };
      return b;
    }));
    const scroll = $('records').scrollTop;
    $('records').replaceChildren(...shown.map(r => {
      const b = el('button', {type: 'button', className: 'ii-record'},
        el('span', {className: 'ii-bar'}, el('span', {className: 'ii-name', textContent: r.filename.split('/').pop()}), tone(r.status)),
        el('small', {textContent: `${state.lines.find(l => l.line === r.line)?.name || r.line} · ${time(r.created_at)}`}));
      b.setAttribute('aria-pressed', String(r.id === state.selected));
      b.onclick = () => { state.selected = r.id; state.draft = null; render(); };
      return b;
    }));
    if (!shown.length) $('records').append(el('p', {className: 'hint', textContent: '표시할 이미지가 없습니다.'}));
    $('records').scrollTop = scroll;
    $('list-count').textContent = `${shown.length}/${list.length}건`;
  }

  // ---------------------------------------------------------------- 이미지 · 박스
  const regionBoxes = r => {
    const img = $('image'), sx = W / (img.naturalWidth || W), sy = H / (img.naturalHeight || H);
    return (Array.isArray(r.regions) ? r.regions : []).map(g => Array.isArray(g) ? g : g?.bbox).filter(Array.isArray)
      .map(([x, y, w, h]) => ({x: x * sx, y: y * sy, w: w * sx, h: h * sy}));
  };

  function drawBoxes(r) {
    const boxes = !r ? [] : state.draft ? state.draft.boxes
      : r.reviewed_boxes?.length ? r.reviewed_boxes : regionBoxes(r);
    $('boxes').replaceChildren(...boxes.map(b => {
      const rect = document.createElementNS(SVG, 'rect');
      for (const [k, v] of Object.entries({x: b.x, y: b.y, width: b.w, height: b.h})) rect.setAttribute(k, v);
      return rect;
    }));
  }

  function renderImage(r) {
    const img = $('image');
    $('image-badge').replaceChildren(...(r ? [tone(r.status)] : []));
    $('file').textContent = r ? r.filename.split('/').pop() : '';
    $('file-meta').textContent = r ? `${state.lines.find(l => l.line === r.line)?.name || r.line} · ${W}×${H}` : '';
    $('image-empty').hidden = !!r;
    if (!r) { img.hidden = true; img.removeAttribute('src'); delete img.dataset.record; drawBoxes(null); }
    else if (img.dataset.record !== r.id) {
      img.dataset.record = r.id; img.alt = `${r.filename} 원본 이미지`; img.hidden = false;
      $('image-hint').textContent = '원본 이미지 불러오는 중';
      img.src = `/api/inference/${encodeURIComponent(r.id)}/image`;
    }
    const editing = !!state.draft;
    $('viewer').classList.toggle('editing', editing && state.draft.label === 'defect');
    $('clear').hidden = !editing;
    if (r && img.complete && img.naturalWidth) $('image-hint').textContent = editing
      ? (state.draft.label === 'defect' ? '이미지를 눌러 결함 박스 추가' : '정상 판정은 박스를 저장하지 않습니다')
      : (r.reviewed_boxes?.length ? '작업자 지정 결함 위치' : 'AI 원본 결함 위치');
    drawBoxes(r);
  }

  $('image').onload = () => { const r = current(); if (r) renderImage(r); };
  $('image').onerror = () => {
    const id = $('image').dataset.record;
    if (id && !state.missing.has(id)) { state.missing.add(id); queueMicrotask(render); }
    $('image').hidden = true; $('image-hint').textContent = '';
    $('image-empty').hidden = false; $('image-empty').textContent = '원본 이미지를 조회할 수 없습니다 (보존 기간 만료 또는 미저장). 검사 메타데이터만 조회 가능합니다.';
  };
  $('boxes').addEventListener('click', event => {
    if (!state.draft || state.draft.label !== 'defect') return;
    const svg = $('boxes'), p = svg.createSVGPoint(); p.x = event.clientX; p.y = event.clientY;
    const at = p.matrixTransform(svg.getScreenCTM().inverse());
    const w = 45, h = 40;
    state.draft.boxes.push({x: Math.max(0, Math.min(W - w, Math.round(at.x - w / 2))), y: Math.max(0, Math.min(H - h, Math.round(at.y - h / 2))), w, h});
    render();
  });
  $('clear').onclick = () => { if (state.draft) { state.draft.boxes = []; render(); } };

  // ---------------------------------------------------------------- 판정 상세 · 최종 판정 수정
  function renderDecision(r) {
    $('record-id').textContent = r ? r.id.slice(0, 8).toUpperCase() : '';
    if (!r) { $('decision').replaceChildren(el('p', {className: 'hint', textContent: '선택한 검사 없음'})); return; }
    const kv = (k, v) => el('div', {}, el('small', {textContent: k}), el('b', {textContent: v ?? '—'}));
    const score = Number.isFinite(r.anomaly_score) ? r.anomaly_score.toFixed(3) : '—';
    const boxCount = state.draft ? state.draft.boxes.length : (r.reviewed_boxes?.length || regionBoxes(r).length);
    const title = el('div', {className: 'ii-verdict', textContent: TYPES[r.status] || '—'}); title.dataset.tone = r.status;
    const nodes = [title, el('div', {className: 'ii-keyval'},
      kv('AI 판정', TYPES[r.ai_prediction]), kv('이상 점수', score), kv('결함 유형', DEFECTS[r.defect_type]),
      kv('결함 영역', `${boxCount}개`), kv('모델', r.model_choice), kv('판정자', r.reviewer))];
    if (pending(r) && state.missing.has(r.id)) {
      state.draft = null;
      nodes.push(el('hr'), el('small', {className: 'hint', textContent: '원본 이미지가 없어 수정할 수 없습니다.'}));
    } else if (pending(r)) {
      if (!state.draft || state.draft.id !== r.id) state.draft = {id: r.id, label: 'defect', type: r.defect_type || 'surface', boxes: []};
      const d = state.draft;
      const label = el('select', {id: 'ii-label'}, ...[['defect', '불량'], ['normal', '정상']].map(([v, t]) => new Option(t, v, false, d.label === v)));
      label.onchange = () => { d.label = label.value; render(); };
      const form = [el('hr'), el('h4', {textContent: '최종 판정 수정'}), el('label', {className: 'ii-field'}, '최종 판정', label)];
      if (d.label === 'defect') {
        const type = el('select', {id: 'ii-defect'}, ...Object.entries(DEFECTS).map(([v, t]) => new Option(t, v, false, d.type === v)));
        type.onchange = () => { d.type = type.value; };
        const undo = el('button', {type: 'button', className: 'secondary', textContent: '마지막 박스 제거', disabled: !d.boxes.length});
        undo.onclick = () => { d.boxes.pop(); render(); };
        form.push(el('label', {className: 'ii-field'}, '결함 유형', type), el('div', {className: 'ii-bar'}, el('small', {textContent: `수정 영역 ${d.boxes.length}개`}), undo));
      }
      const save = el('button', {type: 'button', className: 'primary ii-wide', textContent: state.saving ? '저장 중…' : '최종 판정 확정', disabled: state.saving});
      save.onclick = () => submit(r, d.label === 'defect' ? {label: 'defect', defect_type: d.type, boxes: d.boxes} : {label: 'normal'});
      const cancel = el('button', {type: 'button', className: 'danger ii-wide', textContent: '검사 대상 아님 · 취소', disabled: state.saving});
      cancel.onclick = () => { $('cancel-dialog').returnValue = ''; $('cancel-dialog').showModal(); };
      form.push(save, cancel, el('small', {className: 'hint', textContent: 'AI 원본 판정은 유지하고 최종 판정만 저장합니다.'}));
      nodes.push(...form);
    } else {
      nodes.push(el('hr'), el('small', {className: 'hint', textContent: r.review_status === 'finalized' ? `판정 완료 · ${time(r.reviewed_at)}` : '자동 판정 완료 · 전체 이력에서 상세 조회'}));
    }
    nodes.push(el('p', {id: 'ii-save-status', role: 'status', className: 'hint', textContent: state.notice?.id === r.id ? state.notice.text : ''}));
    const focused = document.activeElement?.id;
    $('decision').replaceChildren(...nodes);
    if (focused && document.getElementById(focused)) document.getElementById(focused).focus();
  }

  $('cancel-dialog').addEventListener('close', () => {
    const r = current();
    if ($('cancel-dialog').returnValue === 'confirm' && r && pending(r)) submit(r, {label: 'cancelled'});
  });

  async function submit(r, body) {
    if (state.saving) return;
    state.saving = true; render();
    let message;
    try {
      const response = await fetch(`/api/inference/${encodeURIComponent(r.id)}/review`, {
        method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
      if (!response.ok) {
        const detail = (await response.json().catch(() => ({}))).detail;
        throw new Error(typeof detail === 'string' ? detail : `저장 실패 (${response.status})`);
      }
      const saved = await response.json();
      if (saved.review_status === 'cancelled') {
        state.records = state.records.filter(x => x.id !== r.id); state.selected = null; message = '검사 취소 · 일반 이력에서 제외했습니다.';
      } else {
        Object.assign(r, {review_required: false, review_status: 'finalized', status: saved.reviewed_label,
          defect_type: saved.reviewed_defect_type, reviewed_boxes: saved.reviewed_boxes, reviewed_at: saved.reviewed_at, reviewer: '나'});
        message = '최종 판정을 저장했습니다.';
      }
      state.draft = null;
      query.refresh();
    } catch (error) {
      message = error.message;
    } finally {
      state.notice = {id: r.id, text: message}; state.saving = false; render();
      $('toast').textContent = `${r.filename.split('/').pop()} · ${message}`; $('toast').hidden = false;
    }
  }

  // ---------------------------------------------------------------- 최근 이력
  function renderRecent(rows) {
    const recent = rows.filter(r => !pending(r)).slice(0, 5);
    if (!recent.length) { $('recent').replaceChildren(el('p', {className: 'hint', textContent: '최근 10분 동안 판정 완료된 검사가 없습니다.'})); return; }
    const head = el('tr', {}, ...['검사 시각 (KST)', '라인', '파일명', 'AI 판정', '최종 상태', '판정자'].map(t => el('th', {scope: 'col', textContent: t})));
    const body = recent.map(r => el('tr', {},
      el('td', {textContent: time(r.created_at)}), el('td', {textContent: state.lines.find(l => l.line === r.line)?.name || r.line}),
      el('td', {textContent: r.filename.split('/').pop()}), el('td', {}, tone(r.ai_prediction)), el('td', {}, tone(r.status)),
      el('td', {textContent: r.reviewer || '—'})));
    $('recent').replaceChildren(el('div', {className: 'table-wrap'}, el('table', {}, el('thead', {}, head), el('tbody', {}, ...body))));
  }

  $('history-link').onclick = () => {
    const select = document.getElementById('history-line');
    if (select) select.value = state.line === 'all' ? '' : state.line;
    document.querySelector('[data-tab="history"]')?.click();
    document.getElementById('history-search')?.requestSubmit();
  };

  // ---------------------------------------------------------------- 전체 렌더
  const current = () => state.records.find(r => r.id === state.selected);
  function render(fromPoll = false) {
    renderLines();
    const {rows, list} = filtered();
    if (!list.some(r => r.id === state.selected)) { state.selected = list[0]?.id || null; state.draft = null; }
    renderList(list);
    const r = current();
    // 자동 갱신 때 편집 중인 판정 폼은 다시 그리지 않는다 (열린 선택 상자 · 입력 보존)
    if (!(fromPoll && state.draft && state.draft.id === r?.id)) renderDecision(r);
    renderImage(r);
    renderRecent(rows);
    $('live').textContent = state.live ? '● 실시간' : '일시정지';
    $('live').dataset.tone = state.live ? 'normal' : '';
    $('toggle').textContent = state.live ? '일시정지' : '갱신 재개';
  }

  function syncHistoryLines() {
    const select = document.getElementById('history-line');
    if (!select) return;
    const ids = JSON.stringify(state.lines.map(l => l.line));
    if (select.dataset.ids === ids) return;
    const chosen = select.value;
    select.replaceChildren(new Option('전체 허용 라인', ''), ...state.lines.map(l => new Option(l.name, l.line)));
    select.dataset.ids = ids;
    if (state.lines.some(l => l.line === chosen)) select.value = chosen;
  }

  const query = ZeroDefectQuery.poll({interval: () => 3000, read: async signal => {
    const [lines, feed, reviews] = await Promise.all(['/api/lines', '/api/lines/feed', '/api/lines/reviews'].map(url => ZeroDefectQuery.json(url, {signal})));
    return {lines, records: [...new Map([...reviews.records, ...feed.records].map(r => [r.id, r])).values()]
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))};
  }, success: (data, at) => {
    state.role = data.lines.role; state.lines = data.lines.lines;
    // 선택한 기록이 조회 범위를 벗어나도 계속 보여준다 (판정 중인 작업 보존)
    const previous = current(); state.records = data.records;
    if (previous && !state.records.some(r => r.id === previous.id) && previous.review_required) state.records.push(previous);
    if (state.line !== 'all' && !state.lines.some(l => l.line === state.line)) state.line = 'all';
    if (state.lookup) {   // 알림에서 연 검사가 목록 범위에 없으면 (확정 · 만료) 검사 이력에서 찾는다
      const {id, filename} = state.lookup; state.lookup = null;
      if (!state.records.some(r => r.id === id)) { state.selected = null; window.ZeroDefectNav?.go({tab: 'history', type: 'inspection', id, filename}); return; }
    }
    state.lastSuccess = at; syncHistoryLines(); render(true);
    $('status').textContent = `최근 갱신: ${at.toLocaleTimeString('ko-KR', {hour12: false})}`;
  }, failure: error => {
    $('status').textContent = `조회 실패 (${error.kind === 'http' ? error.status : error.name}) · ${state.lastSuccess ? '이전 데이터 표시 · ' + state.lastSuccess.toLocaleTimeString('ko-KR', {hour12: false}) : '성공한 조회 없음'} · 자동 재시도`;
  }});

  $('toggle').onclick = () => { state.live = !state.live; sync(); render(); };
  $('refresh').onclick = () => query.refresh();
  $('line-find').onsubmit = event => { event.preventDefault(); state.search = $('line-search').value.trim(); state.page = 0; render(); };
  $('prev').onclick = () => { state.page--; render(); };
  $('next').onclick = () => { state.page++; render(); };

  function sync() {
    const signedIn = document.getElementById('logout-button')?.hidden === false;
    if (root.hidden === signedIn) root.hidden = !signedIn;   // 같은 값을 다시 쓰면 MutationObserver 가 무한 반복된다
    if (signedIn && state.live && document.getElementById('panel-inspect').offsetParent) query.start(); else query.stop();
  }
  // 검사 이력 상세의 "실시간 검사에서 판정 수정" (history-review.js)
  window.ZeroDefectInspect = {open(id, filename) {
    Object.assign(state, {line: 'all', category: 'pending', selected: id, draft: null, live: true, lookup: filename ? {id, filename} : null});
    document.querySelector('[data-tab="inspect"]')?.click();
    sync(); query.refresh(); render();
    root.scrollIntoView({block: 'start'});
  }};
  new MutationObserver(sync).observe(document.getElementById('inspection-screen'), {attributes: true, subtree: true, attributeFilter: ['hidden', 'style']});
  window.addEventListener('session-ready', () => { state.line = 'all'; state.selected = null; state.draft = null; state.records = []; sync(); });
  sync();
})();
