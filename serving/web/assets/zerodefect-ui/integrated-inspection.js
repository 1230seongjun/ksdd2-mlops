// TX03~06 실시간 이미지 검사: 요약 · 라인 선택(Popover) · 최신 검사 이미지와 판정 작업대 · 최근 이미지 스트립 · 판정 대기열 · 최근 완료 이력.
// 관리자는 모든 라인, 작업자는 배정 라인만 (서버가 /api/lines* 에서 거른다). 수동 검사(#manual-inspection)는 상단 버튼으로 여는 대화상자다.
(() => {
  const root = document.getElementById('integrated-inspection');
  const TYPES = {normal: '정상', defect: '불량', untyped: '미분류', review: '재검토', cancelled: '취소'};
  const DEFECTS = {brown: '갈적색', black: '흑색', blue: '청색', surface: '표면'};
  const W = 184, H = 597, PAGE = 5, LIMIT = 100;
  const CATEGORIES = [['all', '전체'], ['pending', '판정 필요'], ['untyped', '미분류'], ['review', '재검토'], ['normal', '정상'], ['defect', '불량']];
  const LINE_STATE = {stopped: ['정지', 'defect'], running: ['수신 중', 'normal'], silent: ['수신 없음', '']};
  const STRIP = 6, STRIP_MORE = 18;

  root.innerHTML = `
<header class="ii-head"><div><h2 class="ii-title">실시간 이미지 검사</h2><p class="hint" id="ii-scope">자동 검사 결과 · AI 판정과 작업자 최종 판정</p></div>
 <div class="row ii-actions">
  <div class="ii-anchor"><button type="button" class="secondary ii-line-toggle" id="ii-line-toggle" aria-expanded="false" aria-controls="ii-line-pop">전체 허용 라인 ▾</button>
   <section class="ii-pop" id="ii-line-pop" aria-labelledby="ii-lines-title" hidden>
    <div class="ii-bar"><h3 id="ii-lines-title">생산라인 현황 <span class="badge" id="ii-line-count">0개</span></h3><button type="button" class="link" id="ii-line-close">닫기</button></div>
    <form class="row" id="ii-line-find" role="search"><input id="ii-line-search" type="search" placeholder="라인 검색" aria-label="라인 검색"><button type="submit" class="secondary">검색</button></form>
    <p class="hint">최근 10분 · 검사 수신 기록 기준이며 설비 상태가 아닙니다.</p>
    <div class="ii-line-list" id="ii-lines"></div></section></div>
  <span id="ii-live" class="badge" data-tone="normal">● 실시간</span><button type="button" class="secondary" id="ii-toggle">일시정지</button><button type="button" class="secondary" id="ii-refresh">↻ 새로고침</button>
  <button type="button" class="primary" id="ii-manual" hidden>수동 이미지 검사</button></div></header>
<p class="ii-toast" id="ii-toast" role="status" aria-live="polite" hidden></p>
<section class="ii-summary" aria-label="검사 요약">
 <div><small id="ii-sum-scope">검사 · 최근 10분</small><b id="ii-sum-total">—</b><small id="ii-sum-split"></small></div>
 <div><small>판정 필요</small><b id="ii-sum-pending" class="warn">—</b><small>최종 판정 전까지 대기열에 유지</small></div>
 <div><small>최근 수신</small><b id="ii-sum-last">—</b><small id="ii-sum-lines"></small></div>
 <div><small>갱신</small><b id="ii-sum-updated">—</b><small class="ii-status" id="ii-status" role="status">대기 중</small></div></section>
<div class="ii-views" role="group" aria-label="작업 영역 선택" id="ii-views">
 <button type="button" class="secondary" data-view="work" aria-pressed="true">이미지 · 판정</button>
 <button type="button" class="secondary" data-view="queue" aria-pressed="false">대기열 <span class="badge" data-tone="untyped" id="ii-views-queue">0</span></button>
 <button type="button" class="secondary" data-view="recent" aria-pressed="false">최근 검사</button></div>
<div class="ii-work" id="ii-work" data-view="work">
 <section class="card ii-col ii-main" data-col="work" aria-labelledby="ii-image-title">
  <div class="ii-bar"><h3 id="ii-image-title">최신 검사</h3><span class="row"><span id="ii-image-badge"></span><button type="button" class="link" id="ii-follow" hidden>최신 검사 따라가기</button></span></div>
  <div class="ii-bar ii-file"><b id="ii-file"></b><small id="ii-file-meta"></small></div>
  <div class="ii-viewer" id="ii-viewer"><p class="hint" id="ii-image-empty">이미지를 선택하세요.</p><img id="ii-image" alt="" hidden><svg id="ii-boxes" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"></svg></div>
  <div class="ii-bar"><small id="ii-image-hint"></small><button type="button" class="secondary" id="ii-clear" hidden>박스 초기화</button></div></section>
 <section class="card ii-col ii-decision" data-col="work" aria-labelledby="ii-decision-title"><div class="ii-bar"><h3 id="ii-decision-title">판정 상세</h3><small id="ii-record-id"></small></div><div class="ii-col-body" id="ii-decision"><p class="hint">선택한 검사 없음</p></div></section>
 <aside class="card ii-col ii-queue" data-col="queue" aria-labelledby="ii-queue-title"><div class="ii-bar"><h3 id="ii-queue-title">판정 대기열 <span class="badge" data-tone="untyped" id="ii-queue-count">0건</span></h3>
   <select id="ii-queue-filter" aria-label="판정 대기 유형"><option value="all">전체</option><option value="review">재검토</option><option value="untyped">미분류</option></select></div>
  <div class="ii-queue-list" id="ii-queue"></div><small class="hint">오래된 건부터 · 최근 이미지와 별도로 유지</small></aside>
 <section class="card ii-col ii-recent-col" data-col="recent" aria-labelledby="ii-list-title">
  <div class="ii-bar"><h3 id="ii-list-title">최근 검사</h3><small id="ii-list-count"></small></div>
  <div class="ii-filters" role="group" aria-label="검사 상태 필터" id="ii-categories"></div>
  <div class="ii-strip" id="ii-records" role="list" aria-labelledby="ii-list-title"></div>
  <div class="ii-bar"><small class="hint" id="ii-retention">정상 원본은 보존 정책에 따라 정리될 수 있으며 검사 기록은 유지됩니다.</small><button type="button" class="link" id="ii-more">더 보기</button></div></section>
</div>
<section class="card" aria-labelledby="ii-recent-title"><div class="ii-bar"><h3 id="ii-recent-title">최근 완료 이력</h3><button type="button" class="link" id="ii-history-link">전체 이력 보기 →</button></div><div id="ii-recent"></div></section>
<dialog id="ii-cancel-dialog" aria-labelledby="ii-cancel-title"><h2 id="ii-cancel-title">검사 취소 확인</h2><p>검사 대상 외 이미지로 취소하면 일반 검사 이력에서 제외됩니다.</p>
 <form method="dialog" class="row"><button value="confirm" class="danger">취소 확정</button><button value="back" class="secondary">돌아가기</button></form></dialog>`;

  const $ = id => document.getElementById('ii-' + id);
  const el = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };
  const tone = status => { const b = el('span', {className: 'badge', textContent: TYPES[status] || '—'}); b.dataset.tone = status || ''; return b; };
  const pending = r => r.review_required;
  const time = v => v ? new Date(v).toLocaleTimeString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false}) : '—';

  const state = {lines: [], role: null, records: [], line: 'all', category: 'all', selected: null, draft: null,
                 search: '', live: true, saving: false, lastSuccess: null, missing: new Set(), notice: null, follow: true, more: false};

  // ---------------------------------------------------------------- 생산라인 현황 (상단 버튼의 Popover. 큰 카드로 상시 나열하지 않는다)
  function renderLines() {
    const term = state.search.toLowerCase();
    const matches = state.lines.filter(l => `${l.name} ${l.line}`.toLowerCase().includes(term));
    const pendingCount = line => state.records.filter(r => pending(r) && (line === 'all' || r.line === line)).length;
    const row = (id, title, badgeNode, detail) => {
      const button = el('button', {type: 'button', className: 'ii-line-row'}, el('span', {className: 'ii-bar'}, el('b', {textContent: title}), badgeNode), el('small', {textContent: detail}));
      button.setAttribute('aria-pressed', String(state.line === id));
      button.onclick = () => { state.line = id; state.selected = null; state.draft = null; state.follow = true; setPop(false); render(); $('line-toggle').focus(); };
      return button;
    };
    const all = state.lines, sum = f => all.reduce((n, l) => n + (l[f] || 0), 0);
    const allBadge = el('span', {className: 'badge', textContent: `${all.length}개`}); allBadge.dataset.tone = 'review';
    const rows = [row('all', '전체 허용 라인', allBadge, `검사 ${sum('processed')} · 불량 ${sum('defects')} · 판정 대기 ${pendingCount('all')}`)];
    for (const l of matches) {
      const [label, tone] = l.stopped ? LINE_STATE.stopped : LINE_STATE[l.state] || (l.last_seen ? LINE_STATE.running : LINE_STATE.silent);   // 상태 판정은 서버 (/api/lines state)
      const b = el('span', {className: 'badge', textContent: label});
      b.dataset.tone = tone;
      rows.push(row(l.line, l.name, b, `검사 ${l.processed} · 불량 ${l.defects} · 판정 대기 ${pendingCount(l.line)} · ${l.last_seen ? `마지막 수신 ${time(l.last_seen)}` : '수신 기록 없음'}${l.failed ? ` · 실패 ${l.failed}` : ''}`));
    }
    $('lines').replaceChildren(...rows);
    if (!state.lines.length) $('lines').append(el('p', {className: 'hint', textContent: state.role === 'admin'
      ? '등록된 생산라인이 없습니다. 계정 관리의 라인 설정에서 라인을 등록하세요.' : '배정된 생산라인이 없습니다. 관리자에게 라인 배정을 요청하세요.'}));
    else if (!matches.length) $('lines').append(el('p', {className: 'hint', textContent: '검색 결과가 없습니다.'}));
    $('line-count').textContent = `${state.lines.length}개`;
    const name = state.line === 'all' ? '전체 허용 라인' : (state.lines.find(l => l.line === state.line)?.name || state.line);
    $('line-toggle').textContent = `${name} ▾`;
    $('line-toggle').setAttribute('aria-label', `생산라인 선택: ${name}`);
  }
  // 좁은 화면(≤760px)에서는 4열 대신 작업 영역 전환 버튼: 이미지·판정 / 대기열 / 최근 검사. 넓은 화면에서는 버튼이 숨고 모두 보인다
  function showView(view) {
    if (!matchMedia('(max-width: 760px)').matches && view === 'work') return;
    $('work').dataset.view = view;
    for (const b of $('views').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.view === view));
  }
  $('views').addEventListener('click', e => { const b = e.target.closest('button[data-view]'); if (b) showView(b.dataset.view); });
  // 판정 폼을 만지기 시작하면 최신 검사 따라가기를 멈춘다 (새 이미지 수신으로 작업 중인 선택이 바뀌지 않게)
  $('decision').addEventListener('focusin', () => { if (!state.follow || !state.draft) return; state.follow = false; $('follow').hidden = false; $('image-title').textContent = '선택한 검사'; });
  function setPop(open) { $('line-pop').hidden = !open; $('line-toggle').setAttribute('aria-expanded', String(open)); if (open) $('line-search').focus(); }

  // ---------------------------------------------------------------- 목록
  function filtered() {
    const rows = state.records.filter(r => state.line === 'all' || r.line === state.line);
    return {rows, list: rows.filter(r => state.category === 'all' || (state.category === 'pending' ? pending(r) : r.status === state.category))};
  }

  const lineName = r => state.lines.find(l => l.line === r.line)?.name || r.line;
  const thumbs = new Map();   // 같은 기록의 썸네일은 다시 만들지 않는다 (이미지 재요청 방지)
  function thumb(r) {
    let t = thumbs.get(r.id);
    if (!t) {
      const img = el('img', {alt: '', loading: 'lazy', decoding: 'async'});
      img.onerror = () => { state.missing.add(r.id); img.replaceWith(el('span', {className: 'ii-thumb-gone', textContent: '원본 정리됨'})); };
      img.src = `/api/inference/${encodeURIComponent(r.id)}/image`;
      t = el('button', {type: 'button', className: 'ii-thumb'}, el('span', {className: 'ii-thumb-img'}, img), el('span', {className: 'ii-thumb-meta'}));
      t.onclick = () => { state.selected = r.id; state.draft = null; state.follow = false; showView('work'); render(); };
      thumbs.set(r.id, t);
    }
    t.querySelector('.ii-thumb-meta').replaceChildren(el('b', {textContent: r.filename.split('/').pop()}), el('small', {textContent: `${time(r.created_at)} · ${lineName(r)}`}), tone(r.status));
    t.setAttribute('aria-pressed', String(r.id === state.selected));
    t.setAttribute('aria-label', `${r.filename.split('/').pop()} · ${lineName(r)} · ${TYPES[r.status] || ''} · ${time(r.created_at)}`);
    t.setAttribute('role', 'listitem');
    return t;
  }
  function renderList(list) {
    const limit = state.more ? STRIP_MORE : STRIP;
    let shown = list.slice(0, limit);
    const current = list.find(r => r.id === state.selected);
    if (current && !shown.includes(current)) shown = [...shown.slice(0, limit - 1), current];
    $('categories').replaceChildren(...CATEGORIES.map(([value, label]) => {
      const b = el('button', {type: 'button', className: 'secondary', textContent: label});
      b.setAttribute('aria-pressed', String(state.category === value));
      b.onclick = () => { state.category = value; state.selected = null; state.draft = null; state.follow = true; render(); };
      return b;
    }));
    for (const id of [...thumbs.keys()]) if (!state.records.some(r => r.id === id)) thumbs.delete(id);
    $('records').replaceChildren(...shown.map(thumb));
    if (!shown.length) $('records').append(el('p', {className: 'hint', textContent: '표시할 이미지가 없습니다.'}));
    $('list-count').textContent = `${shown.length} / ${list.length}건`;
    $('more').hidden = list.length <= STRIP;
    $('more').textContent = state.more ? '접기' : `더 보기 (최대 ${STRIP_MORE})`;
  }
  function renderQueue(rows) {
    const kind = $('queue-filter').value;
    const waiting = rows.filter(pending).filter(r => kind === 'all' || r.status === kind)
      .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    $('queue-count').textContent = `${rows.filter(pending).length}건`; $('views-queue').textContent = String(rows.filter(pending).length);
    $('queue').replaceChildren(...waiting.map(r => {
      const b = el('button', {type: 'button', className: 'ii-queue-item'}, el('span', {className: 'ii-bar'}, el('b', {textContent: r.filename.split('/').pop()}), tone(r.status)),
        el('small', {textContent: `${lineName(r)} · ${time(r.created_at)}${state.missing.has(r.id) ? ' · 원본 없음' : ''}`}));
      b.setAttribute('aria-pressed', String(r.id === state.selected));
      b.onclick = () => { state.selected = r.id; state.draft = null; state.follow = false; showView('work'); render(); };
      return b;
    }));
    if (!waiting.length) $('queue').append(el('p', {className: 'hint', textContent: '판정 대기 없음'}));
  }
  function renderSummary(rows) {
    const scoped = state.line === 'all' ? state.lines : state.lines.filter(l => l.line === state.line);
    const sum = f => scoped.reduce((n, l) => n + (l[f] || 0), 0);
    const last = scoped.map(l => l.last_seen).filter(Boolean).sort().pop();
    $('sum-scope').textContent = `검사 · 최근 10분${state.line === 'all' ? '' : ' · ' + (scoped[0]?.name || state.line)}`;
    $('sum-total').textContent = String(sum('processed'));
    $('sum-split').textContent = `불량 ${sum('defects')} · 실패 ${sum('failed')}`;
    $('sum-pending').textContent = String(rows.filter(pending).length);
    $('sum-last').textContent = last ? time(last) : '없음';
    $('sum-lines').textContent = `수신 라인 ${scoped.filter(l => l.last_seen && Date.now() - Date.parse(l.last_seen) < 600000).length} / ${scoped.length}`;
  }

  // ---------------------------------------------------------------- 이미지 · 박스
  const regionBoxes = r => {
    const img = $('image'), sx = W / (img.naturalWidth || W), sy = H / (img.naturalHeight || H);
    return (Array.isArray(r.regions) ? r.regions : []).map(g => Array.isArray(g) ? g : g?.bbox).filter(Array.isArray)
      .map(([x, y, w, h]) => ({x: x * sx, y: y * sy, w: w * sx, h: h * sy}));
  };

  // AI 원본 = 점선(참고용), 작업자 = 실선. 판정 대기 건의 불량 수정 중에만 끌어서 추가 · 이동 · 크기 조절 (bbox-editor.js)
  const boxEditor = window.ZeroDefectBoxes.create($('boxes'), {W, H,
    onChange: () => { state.follow = false; render(); },
    onSelect: () => { if (state.draft) renderDecision(current()); }});
  function drawBoxes(r) {
    const editing = !!(r && state.draft && state.draft.id === r.id);
    const mine = !r ? [] : editing ? (state.draft.label === 'defect' ? state.draft.boxes : []) : (r.reviewed_boxes || []);
    boxEditor.render({key: r ? `${r.id}${editing ? ':edit' : ''}` : null, ai: r ? regionBoxes(r) : [], mine, editable: editing && state.draft.label === 'defect'});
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
      ? (state.draft.label === 'defect' ? '끌어서 박스 추가 · 박스를 끌어 이동 · 모서리로 크기 조절 · Delete 삭제 (점선 = AI 원본)' : '정상 판정은 박스를 저장하지 않습니다')
      : (r.reviewed_boxes?.length ? '실선 = 작업자 지정 · 점선 = AI 원본 결함 위치' : regionBoxes(r).length ? 'AI 원본 결함 위치 (점선)' : '표시할 결함 위치 없음');
    drawBoxes(r);
  }

  $('image').onload = () => { const r = current(); if (r) renderImage(r); };
  $('image').onerror = () => {
    const id = $('image').dataset.record;
    if (id && !state.missing.has(id)) { state.missing.add(id); queueMicrotask(render); }
    $('image').hidden = true; $('image-hint').textContent = '';
    $('image-empty').hidden = false; $('image-empty').textContent = '원본 이미지를 찾을 수 없습니다. 보존 정리(K8s 정책: 판정이 끝난 정상 10분 · 불량 120분 뒤 삭제, 판정 대기는 보존)되었거나 저장되지 않았습니다. 검사 기록은 유지됩니다.';
  };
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
        const picked = boxEditor.selected() >= 0;
        const undo = el('button', {type: 'button', id: 'ii-box-remove', className: 'secondary', textContent: picked ? '선택 박스 삭제' : '마지막 박스 제거', disabled: !d.boxes.length});
        undo.onclick = () => { if (boxEditor.selected() >= 0) boxEditor.remove(); else { d.boxes.pop(); render(); } };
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
    // 최신 검사 따라가기: 사용자가 이미지를 고르거나 판정을 시작하면 멈춘다 (새 이미지 수신으로 선택이 바뀌지 않음)
    if ((state.follow && list[0] && state.selected !== list[0].id) || !list.some(r => r.id === state.selected)) { state.selected = list[0]?.id || null; state.draft = null; }
    renderList(list);
    renderQueue(rows);
    renderSummary(rows);
    $('follow').hidden = state.follow;
    $('image-title').textContent = state.follow ? '최신 검사' : '선택한 검사';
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
    $('sum-updated').textContent = at.toLocaleTimeString('ko-KR', {hour12: false});
    $('status').textContent = '3초 간격 자동 갱신';
  }, failure: error => {
    $('status').textContent = `조회 실패 (${error.kind === 'http' ? error.status : error.name}) · ${state.lastSuccess ? '이전 데이터 표시 · ' + state.lastSuccess.toLocaleTimeString('ko-KR', {hour12: false}) : '성공한 조회 없음'} · 자동 재시도`;
  }});

  $('toggle').onclick = () => { state.live = !state.live; sync(); render(); };
  $('refresh').onclick = () => query.refresh();
  $('line-find').onsubmit = event => { event.preventDefault(); state.search = $('line-search').value.trim(); render(); };
  $('line-search').oninput = () => { state.search = $('line-search').value.trim(); renderLines(); };
  $('line-toggle').onclick = () => setPop($('line-pop').hidden);
  $('line-close').onclick = () => { setPop(false); $('line-toggle').focus(); };
  document.addEventListener('click', event => { if (!$('line-pop').hidden && !event.composedPath().includes($('line-pop').parentNode)) setPop(false); });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !$('line-pop').hidden) { setPop(false); $('line-toggle').focus(); } });
  $('follow').onclick = () => { state.follow = true; state.draft = null; render(); };
  $('more').onclick = () => { state.more = !state.more; render(); };
  $('queue-filter').onchange = () => render();
  // 판정 폼을 만지기 시작하면 최신 검사 따라가기를 멈춘다 (작업 중 선택 보존)
  $('decision').addEventListener('focusin', () => { if (current() && pending(current())) state.follow = false; });
  // 수동 이미지 검사 (관리자 전용, 기존 #manual-inspection 을 대화상자로 연다)
  const manual = document.getElementById('manual-inspection');
  const syncManual = () => { $('manual').hidden = !manual || manual.hidden; };
  if (manual) new MutationObserver(syncManual).observe(manual, {attributes: true, attributeFilter: ['hidden']});
  syncManual();
  $('manual').onclick = () => { if (manual && !manual.open) manual.showModal(); };

  function sync() {
    const signedIn = document.getElementById('logout-button')?.hidden === false;
    if (root.hidden === signedIn) root.hidden = !signedIn;   // 같은 값을 다시 쓰면 MutationObserver 가 무한 반복된다
    if (signedIn && state.live && document.getElementById('panel-inspect').offsetParent) query.start(); else query.stop();
  }
  // 검사 이력 상세의 "실시간 검사에서 판정 수정" (history-review.js)
  window.ZeroDefectInspect = {open(id, filename) {
    Object.assign(state, {line: 'all', category: 'pending', selected: id, draft: null, live: true, follow: false, lookup: filename ? {id, filename} : null});
    document.querySelector('[data-tab="inspect"]')?.click();
    sync(); query.refresh(); render();
    root.scrollIntoView({block: 'start'});
  }};
  new MutationObserver(sync).observe(document.getElementById('inspection-screen'), {attributes: true, subtree: true, attributeFilter: ['hidden', 'style']});
  window.addEventListener('session-ready', () => { state.line = 'all'; state.selected = null; state.draft = null; state.records = []; state.follow = true; thumbs.clear(); sync(); });
  sync();
})();
