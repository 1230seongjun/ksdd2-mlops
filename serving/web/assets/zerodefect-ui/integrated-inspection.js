// TX03~06 이미지 검사 작업 공간: 라인 선택(Popover) · 검사 흐름 띠(수신 → 대기 → 검사 → 결과, 방금 끝난 이미지) · 작업대 3열(목록[판정 대기 | 최근 검사] · 이미지 · 판정). 라인별 비교 · 추이는 모니터링, 완료 이력은 검사 이력 화면에 있다.
// 가장 오래된 판정 대기 건을 먼저 열고, 저장하면 다음 건으로 넘어간다. 열 순서 = DOM 순서 = 키보드 순서. 일시정지는 이 화면의 자동 갱신만 멈춘다 (라인 수신 · 검사 처리는 서버에서 계속).
// 관리자는 모든 라인, 작업자는 배정 라인만 (서버가 /api/lines* 에서 거른다). 수동 검사(#manual-inspection)는 상단 버튼으로 여는 대화상자다.
(() => {
  const root = document.getElementById('integrated-inspection');
  const TYPES = {normal: '정상', defect: '불량', untyped: '미분류', review: '재검토', cancelled: '취소'};
  const DEFECTS = {brown: '갈적색', black: '흑색', blue: '청색', surface: '표면'};
  const W = 184, H = 597;
  const CATEGORIES = [['all', '전체'], ['pending', '판정 필요'], ['untyped', '미분류'], ['review', '재검토'], ['normal', '정상'], ['defect', '불량']];
  const LINE_STATE = {stopped: ['정지', 'defect'], running: ['최근 수신', 'normal'], silent: ['수신 없음', '']};
  // 처리 상태 (서버 processing_state): 라인 수신과 별개. 검사 결과가 늦는 원인이 라인이 아님을 카드에서 바로 구분한다
  const PROC_STATE = {delayed: ['처리 지연', 'untyped'], stalled: ['처리 멈춤 의심', 'defect']};
  const STRIP = 6, STRIP_MORE = 18;

  root.innerHTML = `
<header class="ii-head"><div><h2 class="ii-title">판정 작업</h2><small class="ii-status" id="ii-status" role="status">대기 중</small></div>
 <div class="row ii-actions">
  <div class="ii-anchor"><button type="button" class="secondary ii-line-toggle" id="ii-line-toggle" aria-expanded="false" aria-controls="ii-line-pop">전체 허용 라인 ▾</button>
   <section class="ii-pop" id="ii-line-pop" aria-labelledby="ii-lines-title" hidden>
    <div class="ii-bar"><h3 id="ii-lines-title">생산라인 현황 <span class="badge" id="ii-line-count">0개</span></h3><button type="button" class="link" id="ii-line-close">닫기</button></div>
    <form class="row" id="ii-line-find" role="search"><input id="ii-line-search" type="search" placeholder="라인 검색" aria-label="라인 검색"><button type="submit" class="secondary">검색</button></form>
    <p class="hint">최근 10분 · 검사 수신 기록 기준이며 설비 상태가 아닙니다.</p>
    <div class="ii-line-list" id="ii-lines"></div></section></div>
  <span id="ii-live" class="badge" data-tone="normal">● 실시간</span><button type="button" class="secondary" id="ii-toggle" aria-describedby="ii-pause-note">일시정지</button><small class="hint ii-pause-note" id="ii-pause-note" hidden>화면 갱신만 멈춤 · 라인 수신과 검사는 계속됩니다</small><button type="button" class="secondary" id="ii-refresh">↻ 새로고침</button>
  <button type="button" class="primary" id="ii-manual" hidden>수동 이미지 검사</button></div></header>
<div class="ii-impact" id="ii-impact" role="status" aria-live="polite" hidden></div>
<p class="ii-toast" id="ii-toast" role="status" aria-live="polite" hidden></p>
<section class="card ii-flow" aria-label="검사 흐름"><ul class="ii-belts" id="ii-belts" aria-label="라인별 검사 흐름"></ul><div class="ii-flow-side"><div class="ii-flow-sum" id="ii-flow"></div><ul class="ii-flow-shots" id="ii-shots" aria-label="방금 끝난 검사"></ul></div></section>
<div class="ii-views" role="group" aria-label="작업 영역 선택" id="ii-views">
 <button type="button" class="secondary" data-view="queue" aria-pressed="false">대기열 <span class="badge" data-tone="untyped" id="ii-views-queue">0</span></button>
 <button type="button" class="secondary" data-view="recent" aria-pressed="false">최근 검사</button>
 <button type="button" class="secondary" data-view="work" aria-pressed="true">이미지 · 판정</button></div>
<div class="ii-work" id="ii-work" data-view="work" data-list="queue">
 <div class="card ii-col ii-lists">
  <div class="ii-tabs" role="group" aria-label="목록 선택" id="ii-tabs"><button type="button" class="secondary" data-list="queue" aria-pressed="true">판정 대기 <b id="ii-tab-queue">—</b></button><button type="button" class="secondary" data-list="recent" aria-pressed="false">최근 검사</button></div>
 <aside class="ii-queue" data-col="queue" aria-labelledby="ii-queue-title"><div class="ii-bar"><h3 id="ii-queue-title">판정 대기열 <span class="badge" data-tone="untyped" id="ii-queue-count">0건</span></h3>
   <span class="row ii-queue-tools"><select id="ii-queue-filter" aria-label="판정 대기 유형"><option value="all">전체</option><option value="review">재검토</option><option value="untyped">미분류</option></select>
   <button type="button" class="link ii-terms-btn" id="ii-terms-btn" aria-expanded="false" aria-controls="ii-terms">상태 기준</button></span></div>
  <section class="ii-terms" id="ii-terms" aria-labelledby="ii-terms-title" hidden><div class="ii-bar"><h4 id="ii-terms-title">판정 상태 기준</h4><button type="button" class="link" id="ii-terms-close">닫기</button></div>
   <dl>
    <div><dt>판정 필요</dt><dd>미분류 + 재검토. 작업자가 최종 판정을 저장할 때까지 대기열에 남습니다.</dd></div>
    <div><dt><span class="badge" data-tone="untyped">미분류</span></dt><dd>1차 탐지가 이상이지만 2차 분류가 결함 유형을 내지 못한 경우 (분류 모델 오류 · 미적재 포함).</dd></div>
    <div><dt><span class="badge" data-tone="review">재검토</span></dt><dd>결함 유형은 나왔지만 결함 위치(박스)가 없거나 정의되지 않은 유형인 경우. 미분류와 동시에 적용되지 않습니다.</dd></div>
    <div><dt><span class="badge" data-tone="normal">정상</span></dt><dd>1차 탐지 정상(2차 분류는 실행하지 않음) 또는 작업자가 정상으로 확정.</dd></div>
    <div><dt><span class="badge" data-tone="defect">불량</span></dt><dd>AI가 유형과 위치를 모두 확정해 자동 저장했거나 작업자가 불량으로 확정.</dd></div>
    <div><dt>처리 실패</dt><dd>이미지 오류 · 모델 서버 통신 실패 등으로 재시도 후 실패한 작업. 검사 결과가 없으며 불량과 별개입니다.</dd></div>
    <div><dt>AI 판정 · 최종 판정</dt><dd>AI 원판정은 그대로 보존하고, 최종 판정은 작업자가 저장한 값입니다. 재학습에는 작업자가 확정한 기록만 쓰입니다.</dd></div>
   </dl><p class="hint">불량률 = 확정 불량 ÷ 수신 검사 전체(판정 대기 포함) · 근거: run_inference.py · inspection_consumer.py · line_access.py</p></section>
  <div class="ii-queue-list" id="ii-queue"><div class="zd-skel-list" aria-hidden="true"><div class="zd-skeleton"></div><div class="zd-skeleton"></div><div class="zd-skeleton"></div><div class="zd-skeleton"></div></div></div><small class="hint" id="ii-queue-note">오래된 건부터</small></aside>
 <section class="ii-recent-col" data-col="recent" aria-labelledby="ii-list-title">
  <div class="ii-bar"><h3 id="ii-list-title">최근 검사</h3><small id="ii-list-count"></small></div>
  <div class="ii-filters" role="group" aria-label="검사 상태 필터" id="ii-categories"></div>
  <div class="ii-strip" id="ii-records" role="list" aria-labelledby="ii-list-title"><div class="zd-skel-list" aria-hidden="true"><div class="zd-skeleton"></div><div class="zd-skeleton"></div><div class="zd-skeleton"></div><div class="zd-skeleton"></div></div></div>
  <div class="ii-bar"><small class="hint" id="ii-retention">정상 원본은 보존 정책에 따라 정리될 수 있으며 검사 기록은 유지됩니다.</small><button type="button" class="link" id="ii-more">더 보기</button></div></section></div>
 <section class="card ii-col ii-main" data-col="work" aria-labelledby="ii-image-title">
  <div class="ii-bar"><h3 id="ii-image-title">최신 검사</h3><span class="row"><span id="ii-image-badge"></span><span class="ii-step" id="ii-step"><button type="button" class="secondary" id="ii-prev">이전</button><button type="button" class="secondary" id="ii-next">다음</button></span><button type="button" class="link" id="ii-follow" hidden>최신 검사 따라가기</button></span></div>
  <div class="ii-bar ii-file"><span><b id="ii-file"></b> <small id="ii-file-meta"></small></span><span id="ii-retain" role="status"></span></div>
  <div class="ii-viewer" id="ii-viewer"><p class="hint" id="ii-image-empty">이미지를 선택하세요.</p><img id="ii-image" alt="" hidden><svg id="ii-boxes" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"></svg></div>
  <div class="ii-bar"><small id="ii-image-hint"></small><button type="button" class="secondary" id="ii-clear" hidden>박스 초기화</button></div></section>
 <section class="card ii-col ii-decision" data-col="work" aria-labelledby="ii-decision-title"><div class="ii-bar"><h3 id="ii-decision-title">판정</h3><small id="ii-record-id"></small></div><div class="ii-col-body" id="ii-decision"><p class="hint">선택한 검사 없음</p></div></section>
</div>
<dialog id="ii-cancel-dialog" aria-labelledby="ii-cancel-title"><h2 id="ii-cancel-title">검사 취소 확인</h2><p>검사 대상 외 이미지로 취소하면 일반 검사 이력에서 제외됩니다.</p>
 <form method="dialog" class="row"><button value="confirm" class="danger">취소 확정</button><button value="back" class="secondary">돌아가기</button></form></dialog>`;

  const $ = id => document.getElementById('ii-' + id);
  const el = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };
  const time = v => v ? new Date(v).toLocaleTimeString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false}) : '—';
  const HELP = {untyped: '미분류: 1차 이상 · 2차 분류 유형 없음 (분류 모델 오류 · 미적재 포함) → 작업자 최종 판정 필요',
    review: '재검토: 유형은 있으나 결함 위치(박스) 없음 또는 정의되지 않은 유형 → 작업자 최종 판정 필요',
    normal: '정상: 1차 탐지 정상(2차 분류 미실행) 또는 작업자 정상 확정', defect: '불량: AI가 유형 · 위치를 확정했거나 작업자 불량 확정',
    cancelled: '취소: 검사 대상 외 이미지로 취소되어 일반 이력에서 제외'};
  const tone = status => { const b = el('span', {className: 'badge', textContent: TYPES[status] || '—', title: HELP[status] || ''}); b.dataset.tone = status || ''; return b; };
  const pending = r => r.review_required;
  const kst = v => new Date(v).toLocaleDateString('ko-KR', {timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric'});
  const day = v => v && kst(v) !== kst(Date.now()) ? `${kst(v)} ` : '';   // 대기열은 최근 7일이라 오늘이 아니면 날짜를 붙인다

  const state = {lines: [], role: null, records: [], line: 'all', category: 'all', selected: null, draft: null,
                 search: '', live: true, saving: false, lastSuccess: null, missing: new Set(), notice: null, follow: false, list: 'queue', more: false, loaded: false,
                 got: {}, failed: {}, parts: {feed: [], reviews: []}};   // got: 한 번이라도 받은 조회 · failed: 마지막 조회가 실패한 것 · parts: 조회별 마지막 기록
  // 조회 셋(라인 현황 · 최근 검사 · 판정 대기)은 따로 성공 · 실패한다. 받은 적 없는 값은 0 · 없음이 아니라 '—' 와 이유로 보여 준다
  const API = {lines: ['/api/lines', '라인 현황'], feed: ['/api/lines/feed', '최근 검사'], reviews: ['/api/lines/reviews', '판정 대기']};
  const unknown = key => state.got[key] ? '' : state.failed[key] ? `${API[key][1]} 조회 실패` : '불러오는 중';
  const M = window.ZeroDefectMotion;
  // 목록 갱신 (3초 자동 갱신 포함): 이미 있는 항목 노드는 그대로 두고 순서만 맞춘다 → 키보드 포커스 · 이미지 요청 유지, 불필요한 DOM 재생성 없음.
  // 화면에 보일 때만 남은 항목은 FLIP 으로 제자리로 미끄러지고 새 항목은 위에서 내려앉는다 (최대 4개, 나머지는 즉시)
  function place(container, nodes, animate = true) {
    const before = new Set(container.children);
    const moving = animate && before.size && container.offsetParent && M && !M.off();
    const first = moving ? new Map([...container.children].filter(n => nodes.includes(n)).slice(0, 14).map(n => [n, n.getBoundingClientRect().top])) : null;
    nodes.forEach((node, i) => { const at = container.children[i]; if (at !== node) container.insertBefore(node, at || null); });
    while (container.children.length > nodes.length) container.lastElementChild.remove();
    if (!moving) return;
    const shifts = [...first].map(([node, top]) => [node, top - node.getBoundingClientRect().top]);   // 읽기 먼저, 쓰기는 그다음
    for (const [node, dy] of shifts) if (Math.abs(dy) > 1) M.play(node, [{transform: `translateY(${dy}px)`}, {transform: 'none'}], {duration: 380, easing: M.EASE.spring});
    let entering = 0;
    for (const node of nodes) if (!before.has(node) && entering < 4 && node.nodeName !== 'P')
      M.play(node, [{opacity: 0, transform: 'translateY(-8px) scale(.98)'}, {opacity: 1, transform: 'none'}], {duration: 340, delay: entering++ * 45, easing: M.EASE.out});
  }
  const skeleton = (n = 5) => el('div', {className: 'zd-skel-list', ariaHidden: 'true'}, ...Array.from({length: n}, () => el('div', {className: 'zd-skeleton'})));
  const hint = text => el('p', {className: 'hint', textContent: text});

  // ---------------------------------------------------------------- 생산라인 현황: 검색 가능한 Popover
  function renderLines() {
    const term = state.search.toLowerCase();
    const matches = state.lines.filter(l => `${l.name} ${l.line}`.toLowerCase().includes(term));
    const pendingCount = line => state.got.reviews ? state.records.filter(r => pending(r) && (line === 'all' || r.line === line)).length : '—';
    const row = (id, title, badgeNode, detail) => {
      const button = el('button', {type: 'button', className: 'ii-line-row'}, el('span', {className: 'ii-bar'}, el('b', {textContent: title}), badgeNode), el('small', {textContent: detail}));
      button.setAttribute('aria-pressed', String(state.line === id));
      button.onclick = () => { state.line = id; state.selected = null; state.draft = null; state.follow = state.list === 'recent'; setPop(false); render(); $('line-toggle').focus(); };
      return button;
    };
    const all = state.lines, sum = f => all.reduce((n, l) => n + (l[f] || 0), 0);
    const allBadge = el('span', {className: 'badge', textContent: state.got.lines ? `${all.length}개` : '—'}); allBadge.dataset.tone = 'review';
    const rows = [row('all', '전체 허용 라인', allBadge, state.got.lines ? `검사 ${sum('processed')} · 불량 ${sum('defects')} · 판정 대기(7일) ${pendingCount('all')}` : unknown('lines'))];
    for (const l of matches) {
      const [label, tone] = l.stopped ? LINE_STATE.stopped : LINE_STATE[l.state] || (l.last_seen ? LINE_STATE.running : LINE_STATE.silent);   // 상태 판정은 서버 (/api/lines state)
      const b = el('span', {className: 'badge', textContent: label});
      b.dataset.tone = tone;
      rows.push(row(l.line, l.name, b, `검사 ${l.processed} · 불량 ${l.defects} · 판정 대기(7일) ${pendingCount(l.line)} · ${(l.last_received || l.last_seen) ? `마지막 수신 ${time(l.last_received || l.last_seen)}` : '수신 기록 없음'}${PROC_STATE[l.processing_state] ? ` · ${PROC_STATE[l.processing_state][0]}` : ''}${l.failed ? ` · 실패(24시간) ${l.failed}` : ''}`));
    }
    $('lines').replaceChildren(...rows);
    if (!state.got.lines) ;   // 아직 못 받음: 위 전체 줄이 이유를 알린다 (라인이 없다고 하지 않는다)
    else if (!state.lines.length) $('lines').append(el('p', {className: 'hint', textContent: state.role === 'admin'
      ? '등록된 생산라인이 없습니다. 계정 관리의 라인 설정에서 라인을 등록하세요.' : '배정된 생산라인이 없습니다. 관리자에게 라인 배정을 요청하세요.'}));
    else if (!matches.length) $('lines').append(el('p', {className: 'hint', textContent: '검색 결과가 없습니다.'}));
    $('line-count').textContent = state.got.lines ? `${state.lines.length}개` : '—';
    const name = state.line === 'all' ? '전체 허용 라인' : (state.lines.find(l => l.line === state.line)?.name || state.line);
    $('line-toggle').textContent = `${name} ▾`;
    $('line-toggle').setAttribute('aria-label', `생산라인 선택: ${name}`);
  }
  // 좁은 화면(≤760px)에서는 4열 대신 작업 영역 전환 버튼: 이미지·판정 / 대기열 / 최근 검사. 넓은 화면에서는 버튼이 숨고 모두 보인다
  function showView(view) {
    if (!matchMedia('(max-width: 760px)').matches && view === 'work') return;
    $('work').dataset.view = view;
    if (view !== 'work') setList(view);
    for (const b of $('views').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.view === view));
  }
  $('views').addEventListener('click', e => { const b = e.target.closest('button[data-view]'); if (b) showView(b.dataset.view); });
  // 목록 전환. 박스를 그리던 판정은 그대로 두고, 아니면 그 목록의 첫 검사로 옮긴다
  function setList(name) {
    if (state.list === name) return;
    state.list = name;
    if (!state.draft?.boxes.length) { state.selected = null; state.draft = null; state.follow = name === 'recent'; }
    render();
    M?.swap($('work').querySelector(`[data-col="${name}"]`), {distance: 6});
  }
  $('tabs').addEventListener('click', e => { const b = e.target.closest('button[data-list]'); if (b) setList(b.dataset.list); });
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
      img.onload = () => { img.dataset.loaded = 'true'; };
      // 불러오기 실패만으로 삭제라 단정하지 않는다 (권한 · 일시 오류도 같은 404). image-state.js
      img.onerror = () => { state.missing.add(r.id); img.replaceWith(el('span', {className: 'ii-thumb-gone', textContent: '원본 확인 불가', title: window.ZeroDefectImageState?.describe(r, 'failed').note || ''})); };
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
    if (!$('categories').querySelector('button')) {
      $('categories').replaceChildren(slider, ...CATEGORIES.map(([value, label]) => {
        const b = el('button', {type: 'button', className: 'secondary', textContent: label, title: value === 'pending' ? '판정 필요 = 미분류 + 재검토 (작업자 최종 판정 전)' : HELP[value] || ''});
        b.dataset.value = value;
        b.onclick = () => { state.category = value; state.selected = null; state.draft = null; state.follow = true; render(); };
        return b;
      }));
      $('categories').classList.add('has-slider');
    }
    for (const b of $('categories').querySelectorAll('button')) b.setAttribute('aria-pressed', String(state.category === b.dataset.value));
    placeSlider(state.category !== sliderCategory);
    sliderCategory = state.category;
    for (const id of [...thumbs.keys()]) if (!state.records.some(r => r.id === id)) thumbs.delete(id);
    emptyRecords.textContent = unknown('feed') || '표시할 이미지가 없습니다.';
    place($('records'), shown.length ? shown.map(thumb) : [state.loaded ? emptyRecords : skeleton(4)]);
    $('list-count').textContent = state.got.feed ? `${shown.length} / ${list.length}건` : list.length ? `${shown.length}건 · 일부` : '—';
    $('more').hidden = list.length <= STRIP;
    $('more').textContent = state.more ? '접기' : `더 보기 (최대 ${STRIP_MORE})`;
  }
  // 상태 필터 선택 표시: 선택한 단추 뒤로 알약이 스프링으로 미끄러진다 (같은 단추 · 줄바꿈된 두 번째 줄 모두 transform 하나로)
  const slider = el('span', {className: 'seg-slider', ariaHidden: 'true'});
  let sliderCategory = null, sliderFrame = 0;
  function placeSlider(animate) {
    cancelAnimationFrame(sliderFrame);
    sliderFrame = requestAnimationFrame(() => {
      const b = $('categories').querySelector('button[aria-pressed="true"]');
      if (!b || !b.offsetParent) return;
      slider.toggleAttribute('data-animate', animate && slider.hasAttribute('data-ready'));
      slider.style.transform = `translate(${b.offsetLeft}px, ${b.offsetTop}px)`;
      slider.style.width = `${b.offsetWidth}px`; slider.style.height = `${b.offsetHeight}px`;
      slider.setAttribute('data-ready', '');
    });
  }
  new ResizeObserver(() => placeSlider(false)).observe($('categories'));
  const emptyRecords = hint('표시할 이미지가 없습니다.'), emptyQueue = hint('판정 대기 없음');
  const queueItems = new Map();   // 대기열 항목도 같은 기록이면 같은 노드 (포커스 유지)
  const queueOf = rows => rows.filter(pending).filter(r => $('queue-filter').value === 'all' || r.status === $('queue-filter').value)
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  function renderQueue(rows) {
    const waiting = queueOf(rows);
    const qf = $('queue-filter'), qn = k => { const n = rows.filter(pending).filter(r => k === 'all' || r.status === k).length; return state.got.reviews ? n : '—'; };
    for (const o of qf.options) { const t = `${{all: '전체', review: '재검토', untyped: '미분류'}[o.value]} ${qn(o.value)}`; if (o.textContent !== t) o.textContent = t; }
    const listed = rows.filter(pending).length;   // 판정 대기 조회를 못 받았으면 최근 검사에서 찾은 것만 있다 → 전체 건수로 보이지 않게 '일부'
    $('queue-count').textContent = state.got.reviews ? `${listed}건` : listed ? `${listed}건 · 일부` : '—'; $('views-queue').textContent = state.got.reviews ? String(listed) : '—';
    // 전체 대기 건수(/api/lines/metrics pending, 기간 제한 없음)와 목록(최근 7일 · 최대 100건)은 범위가 다르다. 다르면 그 차이를 적는다
    const tot = state.pendingTotals?.filter(p => state.line === 'all' || p.line === state.line).reduce((n, p) => n + (p.untyped || 0) + (p.review || 0), 0);
    $('tab-queue').textContent = tot != null ? String(tot) : state.got.reviews ? String(listed) : '—';
    $('queue-note').textContent = tot != null && state.got.reviews && tot > listed ? `오래된 건부터 · 전체 ${tot}건 중 최근 7일 ${listed}건` : '오래된 건부터';
    const items = waiting.map(r => {
      let b = queueItems.get(r.id);
      if (!b) {
        b = el('button', {type: 'button', className: 'ii-queue-item'});
        b.onclick = () => { state.selected = r.id; state.draft = null; state.follow = false; showView('work'); render(); };
        queueItems.set(r.id, b);
      }
      const text = `${lineName(r)} · ${day(r.created_at)}${time(r.created_at)}${state.missing.has(r.id) ? ' · 원본 없음' : ''}`;
      if (b.dataset.status !== r.status || b.dataset.text !== text) {
        b.dataset.status = r.status; b.dataset.text = text;
        b.replaceChildren(el('span', {className: 'ii-bar'}, el('b', {textContent: r.filename.split('/').pop()}), tone(r.status)), el('small', {textContent: text}));
      }
      b.setAttribute('aria-pressed', String(r.id === state.selected));
      return b;
    });
    for (const id of [...queueItems.keys()]) if (!waiting.some(r => r.id === id)) queueItems.delete(id);
    emptyQueue.textContent = unknown('reviews') || '판정 대기 없음';
    place($('queue'), items.length ? items : [state.loaded ? emptyQueue : skeleton(5)]);
  }
  // ---------------------------------------------------------------- 검사 흐름 띠: 라인별 벨트 + 최근 1시간 결과 + 방금 끝난 실제 이미지
  // 벨트의 상자는 모두 실제 기록이다. 카메라 왼쪽 = 검사 대기 · 검사 중 작업, 오른쪽 = 끝난 검사(최근 10분, 최신이 카메라 쪽).
  // 벨트는 이미지를 수신하는 동안만 움직인다. 설비가 실제로 돌고 있는지는 수집하지 않으므로 '가동'이라고 쓰지 않는다
  const FLOW_HUE = {normal: ['good', '정상', ''], defect: ['bad', '불량', '!'], untyped: ['wait', '판정 대기', '?'], review: ['wait', '판정 대기', '?']};
  const BELT_DONE = 12, BELT_WAIT = 4;
  const belts = new Map(), shots = new Map(); let seen = null;
  const span = v => v < 90 ? `${Math.round(v)}초` : v < 5400 ? `${Math.round(v / 60)}분` : `${Math.round(v / 3600)}시간`;
  const inLine = x => state.line === 'all' || x.line === state.line;
  const roll = (node, key, text) => M?.count ? M.count(node, `ii.${key}`, text) : Object.assign(node, {textContent: text});
  function openRecord(id) {
    const wait = state.records.some(x => x.id === id && pending(x));
    state.list = wait ? 'queue' : 'recent';
    if (wait) $('queue-filter').value = 'all'; else state.category = 'all';
    state.selected = id; state.draft = null; state.follow = false; showView('work'); render();
    if (wait) queueItems.get(id)?.scrollIntoView({block: 'nearest'});
  }
  // 라인 한 줄의 상태 [색, 글자, 벨트 움직임]. 상태 판정은 서버(/api/lines) 값을 그대로 쓴다
  function beltState(l) {
    if (state.failed.lines) return ['wait', '조회 실패 · 이전 값', false];
    if (l.stopped || l.supply_state === 'planned_stop') return ['off', '계획 정지', false];
    if (l.processing_state === 'stalled') return ['bad', `검사 멈춤${l.oldest_wait_seconds ? ` · 최장 ${span(l.oldest_wait_seconds)} 대기` : ''}`, false];
    if (l.supply_state === 'lost') return ['wait', '수신 끊김', false];
    if (l.processing_state === 'delayed') return ['wait', `검사 지연${l.oldest_wait_seconds ? ` · 최장 ${span(l.oldest_wait_seconds)} 대기` : ''}`, true];
    return ['', l.last_received || l.last_seen ? '' : '수신 기록 없음', l.supply_state === 'receiving'];
  }
  function makeBelt(line) {
    const name = el('button', {type: 'button', className: 'ii-belt-name'}, el('i'), el('b')), wait = el('span', {className: 'ii-belt-wait'}), cam = el('span', {className: 'ii-belt-cam'}), done = el('span', {className: 'ii-belt-done'});
    const text = el('span', {className: 'ii-belt-text'}), left = el('span', {className: 'ii-belt-left'});
    name.onclick = () => { state.line = state.line === line ? 'all' : line; state.selected = null; state.draft = null; state.follow = state.list === 'recent'; render(); };
    return {root: el('li', {className: 'ii-belt'}, name, el('span', {className: 'ii-belt-track'}, el('span', {className: 'ii-belt-run'}), wait, done, cam), text, left), name, wait, cam, done, text, left, chips: new Map()};
  }
  function renderBelt(l, fresh) {
    let b = belts.get(l.line); if (!b) belts.set(l.line, b = makeBelt(l.line));
    const [hue, word, moving] = beltState(l), jobs = l.jobs || {}, ahead = (jobs.queued || 0) + (jobs.running || 0);
    b.root.dataset.hue = hue; b.root.toggleAttribute('data-run', moving && state.live && !state.failing); b.root.toggleAttribute('data-dim', !inLine(l));
    b.name.lastChild.textContent = l.name; b.name.setAttribute('aria-pressed', String(state.line === l.line)); b.name.title = `${l.name}만 보기`;
    if (b.wait.dataset.n !== `${ahead}|${jobs.running || 0}`) {
      b.wait.dataset.n = `${ahead}|${jobs.running || 0}`; b.wait.title = `검사 대기 ${jobs.queued || 0}건 · 검사 중 ${jobs.running || 0}건`;
      const n = Math.min(BELT_WAIT, ahead), run = Math.min(n, jobs.running || 0);
      b.wait.replaceChildren(ahead > n ? el('small', {textContent: `+${ahead - n}`}) : '', ...Array.from({length: n}, (_, i) => { const x = el('i', {className: 'ii-chip'}); if (i >= n - run) x.dataset.run = ''; return x; }));
    }
    const rows = state.parts.feed.filter(r => r.line === l.line && FLOW_HUE[r.status]).sort((x, y) => new Date(y.created_at) - new Date(x.created_at)).slice(0, BELT_DONE);
    for (const id of [...b.chips.keys()]) if (!rows.some(r => r.id === id)) b.chips.delete(id);
    const nodes = rows.map(r => {
      const [tone, label, mark] = FLOW_HUE[r.status]; let c = b.chips.get(r.id);
      if (!c) { c = el('button', {type: 'button', className: 'ii-chip', tabIndex: -1}, el('span'), el('i')); c.onclick = () => openRecord(r.id); b.chips.set(r.id, c); }
      if (c.dataset.status !== r.status) { c.dataset.status = r.status; c.dataset.hue = tone; c.firstChild.textContent = mark; c.title = `${l.name} · ${time(r.created_at)} · ${label}`; c.setAttribute('aria-label', `${c.title}, 이미지 열기`); }
      c.toggleAttribute('data-on', r.id === state.selected);
      return c;
    });
    const same = nodes.length === b.done.children.length && nodes.every((n, i) => b.done.children[i] === n);
    if (!same) {
      const come = nodes.filter((_, i) => fresh.has(rows[i].id)).slice(0, 3), stay = nodes.filter(n => n.isConnected);
      if (M && come.length && stay.length) M.flip(stay, () => b.done.replaceChildren(...nodes), {duration: 700, easing: M.EASE.change, axis: 'x'}); else b.done.replaceChildren(...nodes);
      // 방금 끝난 검사: 벨트 왼쪽 끝에서 들어와 카메라를 지나며 결과 색으로 바뀐다
      if (M && !M.off() && b.root.isConnected && come.length) {
        const from = b.done.offsetLeft + 20;
        come.reverse().forEach((c, i) => { const t = {duration: 1500, delay: i * 260};
          M.play(c, [{transform: `translateX(${-from - c.offsetLeft}px)`}, {transform: 'none'}], {...t, easing: M.EASE.change});
          M.play(c.lastChild, [{opacity: 1}, {opacity: 1, offset: .5}, {opacity: 0, offset: .62}, {opacity: 0}], t); });
        M.play(b.cam, [{opacity: 1}, {opacity: .25, offset: .5}, {opacity: 1}], {duration: 420, delay: 620, fill: 'none'});
      }
    }
    const pts = state.hour?.filter(p => p.line === l.line), tot = k => pts.reduce((n, p) => n + (p[k] || 0), 0), total = pts && tot('total'), bad = pts && tot('defect');
    const text = word || (pts ? total ? `${total}건 · 불량 ${bad}건 (${(bad / total * 100).toFixed(1)}%)` : '1시간 검사 없음' : '집계 확인 중');
    if (b.text.textContent !== text) b.text.textContent = text;
    b.text.title = pts ? `최근 1시간 ${total}건 · 불량 ${bad}건` : '';
    const p = state.pendingTotals?.find(x => x.line === l.line), left = state.pendingTotals ? `판정 대기 ${(p?.untyped || 0) + (p?.review || 0)}` : '';
    if (b.left.textContent !== left) b.left.textContent = left;
    return b.root;
  }
  const setNodes = (box, nodes) => { if (nodes.length !== box.children.length || nodes.some((n, i) => box.children[i] !== n)) box.replaceChildren(...nodes); };
  function renderFlow() {
    const fresh = new Set(seen ? state.parts.feed.filter(r => !seen.has(r.id)).map(r => r.id) : []);
    if (state.got.feed) seen = new Set(state.parts.feed.map(r => r.id));
    // ① 라인별 벨트
    for (const id of [...belts.keys()]) if (!state.lines.some(l => l.line === id)) belts.delete(id);
    const box = $('belts'), none = !state.got.lines ? (state.failed.lines ? '라인 조회 실패' : '라인 확인 중') : state.lines.length ? '' : '표시할 라인 없음';
    if (none) { if (box.textContent !== none) box.replaceChildren(el('li', {className: 'hint', textContent: none})); }
    else setNodes(box, state.lines.map(l => renderBelt(l, fresh)));
    // ② 고른 라인의 최근 1시간 결과와 지금 처리 중인 작업
    const ls = state.lines.filter(inLine), jobs = state.got.lines && ls.length && ls.every(l => l.jobs), job = k => jobs ? `${ls.reduce((n, l) => n + (l.jobs[k] || 0), 0)}건` : '—';
    const pts = state.hour?.filter(inLine), out = [['normal', 'good', '정상'], ['defect', 'bad', '불량'], ['pending', 'wait', '판정 대기']].map(([k, hue, name]) => [hue, name, pts ? pts.reduce((n, p) => n + (p[k] || 0), 0) : null]);
    const now = [['검사 대기', job('queued')], ['검사 중', job('running')]], sum = $('flow'), sign = JSON.stringify([out, now]);
    if (sum.dataset.sign !== sign) {
      sum.dataset.sign = sign;
      const item = (name, text, hue) => { const d = el('span', {}, `${name} `, roll(el('b'), name, text)); if (hue) d.dataset.hue = hue; return d; };
      const split = el('div', {className: 'ii-flow-split', ariaHidden: 'true'}, ...out.filter(o => o[2]).map(([hue, , n]) => { const i = el('i'); i.dataset.hue = hue; i.style.flexGrow = n; return i; }));
      sum.replaceChildren(el('div', {className: 'ii-flow-res'}, el('span', {textContent: '최근 1시간'}), ...out.map(([hue, name, n]) => item(name, n == null ? '—' : `${n}건`, hue)), el('span', {className: 'ii-flow-now'}, ...now.map(([name, text]) => item(name, text)))), split);
    }
    // ③ 방금 끝난 이미지
    const rows = state.parts.feed.filter(r => inLine(r) && FLOW_HUE[r.status]).sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 6);
    for (const id of [...shots.keys()]) if (!rows.some(r => r.id === id)) shots.delete(id);
    const nodes = rows.map(r => {
      const [hue, word] = FLOW_HUE[r.status], sig = `${r.status}|${lineName(r)}`; let li = shots.get(r.id);
      if (!li || li.dataset.sig !== sig) {
        const img = el('img', {alt: '', decoding: 'async'}), pic = el('span', {className: 'ii-shot-pic'}, img); img.onerror = () => { pic.replaceChildren('—'); pic.title = '원본 확인 불가'; }; img.src = `/api/inference/${encodeURIComponent(r.id)}/image`;
        const b = el('button', {type: 'button', ariaLabel: `${lineName(r)} ${time(r.created_at)} ${word}, 이미지 열기`}, pic, el('span', {}, el('b', {textContent: word}), el('small', {textContent: lineName(r)}), el('small', {textContent: time(r.created_at)})));
        b.onclick = () => openRecord(r.id);
        li = el('li', {}, b); li.dataset.sig = sig; li.dataset.hue = hue; shots.set(r.id, li);
      }
      li.firstChild.setAttribute('aria-pressed', String(r.id === state.selected));
      return li;
    });
    const list = $('shots'), text = unknown('feed') || '최근 10분 완료 없음';
    if (nodes.length) setNodes(list, nodes); else if (list.textContent !== text) list.replaceChildren(el('li', {className: 'hint', textContent: text}));
    if (M && !M.off()) for (const r of rows) if (fresh.has(r.id)) M.play(shots.get(r.id), [{opacity: 0, transform: 'translateX(-16px)'}, {opacity: 1, transform: 'none'}], {duration: 380, delay: 900, easing: M.EASE.out});
  }

  // ---------------------------------------------------------------- 이미지 · 박스
  const regionBoxes = r => {
    const img = $('image'), sx = W / (img.naturalWidth || W), sy = H / (img.naturalHeight || H);
    // 서버 regions = [{bbox:[x,y,w,h], score}] (예전 기록은 [x,y,w,h]). 신뢰도는 실제 score 가 있을 때만 라벨에 쓴다
    return (Array.isArray(r.regions) ? r.regions : []).map(g => Array.isArray(g) ? {bbox: g} : g).filter(g => Array.isArray(g?.bbox))
      .map(({bbox: [x, y, w, h], score}) => ({x: x * sx, y: y * sy, w: w * sx, h: h * sy, score: typeof score === 'number' ? score : undefined}));
  };

  // AI 원본 = 빨간 실선 + 라벨(편집 불가), 작업자 = 파란 실선 + 라벨. 판정 대기 건의 불량 수정 중에만 끌어서 추가 · 이동 · 크기 조절 (bbox-editor.js)
  const boxEditor = window.ZeroDefectBoxes.create($('boxes'), {W, H,
    onChange: () => { state.follow = false; render(); },
    onSelect: () => { if (state.draft) renderDecision(current()); }});
  function drawBoxes(r) {
    const editing = !!(r && state.draft && state.draft.id === r.id);
    const mine = !r ? [] : editing ? (state.draft.label === 'defect' ? state.draft.boxes : []) : (r.reviewed_boxes || []);
    const mineType = editing ? state.draft.type : r?.review_status === 'finalized' ? r.defect_type : null;
    boxEditor.render({key: r ? `${r.id}${editing ? ':edit' : ''}` : null, ai: r ? regionBoxes(r) : [], mine, editable: editing && state.draft.label === 'defect',
      aiLabel: DEFECTS[r?.ai_defect_type] || '', mineLabel: DEFECTS[mineType] || ''});
  }

  // 원본 확인 불가 안내 + 다시 시도. 자동 갱신마다 버튼을 새로 만들면 초점을 잃으므로 같은 기록이면 그대로 둔다
  function showGone(r) {
    const box = $('image-empty'); box.hidden = false;
    if (box.dataset.gone === String(r.id)) return;
    box.dataset.gone = String(r.id);
    const retry = el('button', {type: 'button', className: 'secondary', textContent: '다시 시도'});
    retry.onclick = () => { state.missing.delete(r.id); state.retry = (state.retry || 0) + 1; delete $('image').dataset.record; delete box.dataset.gone; render(); };
    box.replaceChildren(el('span', {textContent: window.ZeroDefectImageState?.describe(r, 'failed').note || '원본을 불러오지 못했습니다. 검사 기록은 유지됩니다.'}), retry);
  }

  function renderImage(r) {
    const img = $('image');
    $('image-badge').replaceChildren(...(r ? [tone(r.status)] : []));
    $('file').textContent = r ? r.filename.split('/').pop() : '';
    $('file-meta').textContent = r ? `${state.lines.find(l => l.line === r.line)?.name || r.line} · ${W}×${H}` : '';
    // 원본을 못 불러온 기록은 다음 자동 갱신에서도 안내를 유지한다 (빈 뷰어로 바뀌지 않게)
    const gone = !!r && state.missing.has(r.id);
    $('image-empty').hidden = !!r && !gone;
    if (gone) showGone(r); else { delete $('image-empty').dataset.gone; $('image-empty').textContent = r ? '' : state.list !== 'queue' ? '이미지를 선택하세요.' : unknown('reviews') || '판정할 이미지가 없습니다.'; }
    const phase = !r ? null : state.missing.has(r.id) ? 'failed' : img.dataset.record === r.id && img.complete && img.naturalWidth ? 'loaded' : 'loading';
    const retain = $('retain');
    if (!r) retain.replaceChildren();
    else if (retain.firstChild?.dataset.phase !== phase || retain.dataset.record !== r.id || retain.dataset.status !== r.review_status) {
      retain.dataset.record = r.id; retain.dataset.status = r.review_status || '';
      retain.replaceChildren(window.ZeroDefectImageState ? window.ZeroDefectImageState.badge(r, phase) : '');
    }
    if (!r) { img.hidden = true; img.removeAttribute('src'); delete img.dataset.record; drawBoxes(null); }
    else if (img.dataset.record !== r.id) {
      img.dataset.record = r.id; img.alt = `${r.filename} 원본 이미지`; img.hidden = false; img.dataset.fresh = 'true';
      $('image-hint').textContent = '원본 이미지 불러오는 중';
      img.src = `/api/inference/${encodeURIComponent(r.id)}/image${state.retry ? `?retry=${state.retry}` : ''}`;
    }
    const editing = !!state.draft;
    $('viewer').classList.toggle('editing', editing && state.draft.label === 'defect');
    $('clear').hidden = !editing;
    if (r && img.complete && img.naturalWidth) $('image-hint').textContent = editing
      ? (state.draft.label === 'defect' ? '끌어서 박스 추가 · 모서리로 크기 조절 · Delete 삭제' : '정상 판정은 박스를 저장하지 않습니다')
      : (r.reviewed_boxes?.length ? '실선 = 작업자 지정 · 점선 = AI 원본 결함 위치' : regionBoxes(r).length ? 'AI 원본 결함 위치 (점선)' : '표시할 결함 위치 없음');
    drawBoxes(r);
  }

  $('image').onload = () => {
    const img = $('image');
    if (img.dataset.fresh) { delete img.dataset.fresh; M?.play(img, [{opacity: .2, transform: 'scale(1.015)'}, {opacity: 1, transform: 'none'}], {duration: 280, easing: M.EASE.out}); }
    const r = current(); if (r) renderImage(r);
  };
  $('image').onerror = () => {
    const id = $('image').dataset.record;
    if (id && !state.missing.has(id)) { state.missing.add(id); queueMicrotask(render); }
    $('image').hidden = true; $('image-hint').textContent = '';
    const r = current(); if (r && r.id === id) showGone(r);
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
    const nodes = [title], facts = el('div', {className: 'ii-keyval'},
      kv('AI 판정', TYPES[r.ai_prediction]), kv('이상 점수', score), kv('결함 유형', DEFECTS[r.defect_type]),
      kv('결함 영역', `${boxCount}개`), kv('모델', r.model_choice), kv('판정자', r.reviewer));
    if (!pending(r) || state.missing.has(r.id)) nodes.push(facts);   // 판정할 건은 판정 단추가 먼저, AI 근거 값은 그 아래
    if (pending(r) && state.missing.has(r.id)) {
      state.draft = null;
      nodes.push(el('hr'), el('small', {className: 'hint', textContent: '원본 이미지가 없어 수정할 수 없습니다.'}));
    } else if (pending(r)) {
      if (!state.draft || state.draft.id !== r.id) state.draft = {id: r.id, label: 'defect', type: r.defect_type || 'surface', boxes: []};
      const d = state.draft;
      // 고르는 값이 2 · 4개뿐이라 펼치는 상자 대신 큰 단추(라디오)로 한 번에 고른다
      const pick = (name, legend, options, value, set) => el('fieldset', {className: 'ii-pick', id: `ii-${name}`}, el('legend', {textContent: legend}),
        ...options.map(([v, t]) => { const input = el('input', {type: 'radio', name: `ii-${name}`, id: `ii-${name}-${v}`, value: v, checked: v === value}); input.onchange = () => set(v); return el('label', {}, input, el('span', {textContent: t})); }));
      const form = [pick('label', '최종 판정', [['defect', '불량'], ['normal', '정상']], d.label, v => { d.label = v; render(); })];
      if (d.label === 'defect') {
        const picked = boxEditor.selected() >= 0;
        const add = el('button', {type: 'button', id: 'ii-box-add', className: 'secondary', textContent: '박스 추가'});
        add.onclick = () => boxEditor.add();
        const undo = el('button', {type: 'button', id: 'ii-box-remove', className: 'secondary', textContent: picked ? '선택 박스 삭제' : '박스 제거', disabled: !d.boxes.length});
        undo.onclick = () => { if (boxEditor.selected() >= 0) boxEditor.remove(); else { d.boxes.pop(); render(); } };
        form.push(pick('defect', '결함 유형', Object.entries(DEFECTS), d.type, v => { d.type = v; drawBoxes(r); }), el('div', {className: 'ii-bar'}, el('small', {textContent: `수정 영역 ${d.boxes.length}개`}), el('span', {className: 'row'}, add, undo)));
      }
      const save = el('button', {type: 'button', className: 'primary ii-wide', textContent: state.saving ? '저장 중…' : '판정 저장', disabled: state.saving});
      save.onclick = () => submit(r, d.label === 'defect' ? {label: 'defect', defect_type: d.type, boxes: d.boxes} : {label: 'normal'});
      const cancel = el('button', {type: 'button', className: 'danger ii-wide', textContent: '검사 대상 아님 · 취소', disabled: state.saving});
      cancel.onclick = () => { $('cancel-dialog').returnValue = ''; $('cancel-dialog').showModal(); };
      form.push(save, cancel, el('small', {className: 'hint', textContent: 'AI 원본 판정은 유지하고 최종 판정만 저장합니다.'}));
      nodes.push(...form, el('hr'), facts);
    } else {
      nodes.push(el('hr'), el('small', {className: 'hint', textContent: r.review_status === 'finalized' ? `판정 완료 · ${time(r.reviewed_at)}` : '자동 판정 완료'}));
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
    const order = queueOf(filtered().rows).map(x => x.id), at = order.indexOf(r.id);   // 저장한 뒤 넘어갈 다음 건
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
        state.records = state.records.filter(x => x.id !== r.id); message = '검사 취소 · 일반 이력에서 제외했습니다.';
      } else {
        Object.assign(r, {review_required: false, review_status: 'finalized', status: saved.reviewed_label,
          defect_type: saved.reviewed_defect_type, reviewed_boxes: saved.reviewed_boxes, reviewed_at: saved.reviewed_at, reviewer: '나'});
        message = '최종 판정을 저장했습니다.';
      }
      state.draft = null;
      if (state.selected === r.id && state.list === 'queue') state.selected = at < 0 ? null : order[at + 1] || order[at - 1] || null;
      query.refresh();
    } catch (error) {
      message = error.message;
    } finally {
      state.notice = {id: r.id, text: message}; state.saving = false; render();
      $('toast').textContent = `${r.filename.split('/').pop()} · ${message}`; $('toast').hidden = false;
      clearTimeout(state.toastTimer); state.toastTimer = setTimeout(() => { $('toast').hidden = true; }, 5000);   // 저장 실패 문구는 판정 칸에도 남는다
    }
  }

  // ---------------------------------------------------------------- 전체 렌더
  const current = () => state.records.find(r => r.id === state.selected);
  let shownDecision;
  function render(fromPoll = false) {
    renderLines();
    const {rows, list} = filtered();
    const queue = queueOf(rows), inQueue = state.list === 'queue';
    // 판정 대기: 가장 오래된 건부터. 고른 건은 다른 작업자가 먼저 확정해도 화면에서 갑자기 바뀌지 않는다
    if (inQueue) { if (!rows.some(r => r.id === state.selected) && (state.got.reviews || state.failed.reviews)) { state.selected = (queue.find(r => !state.missing.has(r.id)) || queue[0])?.id || null; state.draft = null; } }
    // 최근 검사 따라가기: 사용자가 이미지를 고르거나 판정을 시작하면 멈춘다 (새 이미지 수신으로 선택이 바뀌지 않음)
    else if ((state.follow && list[0] && state.selected !== list[0].id) || !(state.draft?.boxes.length ? rows : list).some(r => r.id === state.selected)) { state.selected = list[0]?.id || null; state.draft = null; }
    $('work').dataset.list = state.list;
    for (const b of $('tabs').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.list === state.list));
    renderList(list);
    renderQueue(rows);
    renderFlow();
    const r = current(), turn = queue.findIndex(x => x.id === state.selected);
    $('follow').hidden = state.follow || inQueue;
    $('image-title').textContent = inQueue ? turn < 0 ? '판정할 이미지' : `판정할 이미지 ${turn + 1} / ${queue.length}` : state.follow ? '최신 검사' : '선택한 검사';
    $('step').hidden = !inQueue || queue.length < 2;
    $('prev').disabled = turn <= 0; $('next').disabled = turn < 0 || turn >= queue.length - 1;
    // 자동 갱신 때 편집 중인 판정 폼은 다시 그리지 않는다 (열린 선택 상자 · 입력 보존)
    if (!(fromPoll && state.draft && state.draft.id === r?.id)) renderDecision(r);
    // 다른 검사를 고르면 판정 상세가 새 내용으로 떠오른다 (같은 검사의 자동 갱신에는 움직이지 않음)
    if ((r?.id || null) !== shownDecision) { if (shownDecision !== undefined && r) M?.swap($('decision'), {distance: 6, duration: 260}); shownDecision = r?.id || null; }
    renderImage(r);
    $('live').textContent = !state.live ? '화면 갱신 멈춤' : state.failing ? '갱신 실패' : '● 실시간';
    $('pause-note').hidden = state.live;
    $('live').dataset.tone = !state.live ? '' : state.failing ? 'defect' : 'normal';
    $('toggle').textContent = state.live ? '일시정지' : '갱신 재개';
  }

  function syncHistoryLines() {
    const select = document.getElementById('history-line');
    if (!select) return;
    const ids = JSON.stringify([state.role, ...state.lines.map(l => l.line)]);
    if (select.dataset.ids === ids) return;
    const chosen = select.value;
    select.replaceChildren(new Option(state.role === 'admin' ? '전체 라인' : '배정 라인 전체', ''), ...state.lines.map(l => new Option(l.name, l.line)));
    select.dataset.ids = ids;
    if (state.lines.some(l => l.line === chosen)) select.value = chosen;
  }

  // 전체 판정 대기열 건수 (서버 집계, 라인별 미분류 · 재검토). 목록(최근 7일 · 최대 100건)과 범위가 달라 따로 30초마다 받는다
  const totals = ZeroDefectQuery.poll({interval: () => 30000, read: signal => ZeroDefectQuery.json('/api/lines/metrics?trend_minutes=60', {signal}),
    success: body => { state.pendingTotals = Array.isArray(body?.pending) ? body.pending : null; state.hour = Array.isArray(body?.trend?.points) ? body.trend.points : null; render(true); }, failure: () => { state.pendingTotals = null; state.hour = null; renderFlow(); }});
  const query = ZeroDefectQuery.poll({interval: () => 3000, read: async signal => {
    const keys = Object.keys(API), results = await Promise.allSettled(keys.map(k => ZeroDefectQuery.json(API[k][0], {signal})));
    if (results.every(r => r.status === 'rejected')) throw results[0].reason;
    return Object.fromEntries(keys.map((k, i) => [k, results[i]]));
  }, success: (data, at) => {
    for (const [k, r] of Object.entries(data)) { state.failed[k] = r.status === 'rejected'; if (!state.failed[k]) state.got[k] = true; }
    if (!state.failed.lines) { state.role = data.lines.value.role; state.lines = data.lines.value.lines; }
    for (const k of ['feed', 'reviews']) if (!state.failed[k]) state.parts[k] = data[k].value.records;   // 실패한 조회는 이전 기록을 둔다
    const records = [...new Map([...state.parts.reviews, ...state.parts.feed].map(r => [r.id, r])).values()].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    const missed = Object.keys(API).filter(k => state.failed[k]);
    // 선택한 기록이 조회 범위를 벗어나도 계속 보여준다 (판정 중인 작업 보존)
    const previous = current(); state.records = records;
    if (previous && !state.records.some(r => r.id === previous.id) && previous.review_required) state.records.push(previous);
    if (state.got.lines && state.line !== 'all' && !state.lines.some(l => l.line === state.line)) state.line = 'all';
    if (state.lookup && !state.failed.feed && !state.failed.reviews) {   // 알림에서 연 검사가 목록 범위에 없으면 (확정 · 만료) 검사 이력에서 찾는다
      const {id, filename} = state.lookup; state.lookup = null;
      if (!state.records.some(r => r.id === id)) { state.selected = null; window.ZeroDefectNav?.go({tab: 'history', type: 'inspection', id, filename}); return; }
    }
    if (!missed.length) state.lastSuccess = at;
    state.loaded = true; state.failing = false; if (state.got.lines) syncHistoryLines(); render(true); renderImpact();
    if (missed.length) { $('status').textContent = `${missed.map(k => API[k][1]).join(' · ')} 조회 실패 · 나머지는 3초 간격 갱신`; return; }
    $('status').textContent = `${at.toLocaleTimeString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false})} 갱신`;
  }, failure: error => {
    state.failing = true; state.loaded = true; for (const k of Object.keys(API)) state.failed[k] = true;
    render(true); renderImpact();   // 이전 데이터 · 선택 · 작성 중 판정은 지우지 않는다
    $('status').textContent = `조회 실패 (${error.kind === 'http' ? error.status : error.name}) · ${state.lastSuccess ? '이전 데이터 표시 · ' + state.lastSuccess.toLocaleTimeString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false}) : '성공한 조회 없음'} · 자동 재시도`;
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
  $('queue-filter').onchange = () => { state.selected = null; state.draft = null; render(); };
  const step = n => { const q = queueOf(filtered().rows), next = q[q.findIndex(r => r.id === state.selected) + n]; if (!next) return; state.selected = next.id; state.draft = null; render(); queueItems.get(next.id)?.scrollIntoView({block: 'nearest'}); };
  $('prev').onclick = () => step(-1);
  $('next').onclick = () => step(1);
  // 대기열 열은 넘침을 자르므로 버튼 기준 고정 위치로 띄운다 (스크롤 · 크기 변경 시 닫음)
  const setTerms = open => {
    const t = $('terms'); t.hidden = !open; $('terms-btn').setAttribute('aria-expanded', String(open));
    if (!open) return;
    const r = $('terms-btn').getBoundingClientRect(), w = t.offsetWidth;
    t.style.top = `${Math.round(r.bottom + 6)}px`; t.style.left = `${Math.round(Math.max(8, Math.min(r.right - w, innerWidth - w - 8)))}px`;
    $('terms-close').focus();
  };
  addEventListener('scroll', () => { if (!$('terms').hidden) setTerms(false); }, {passive: true});
  addEventListener('resize', () => { if (!$('terms').hidden) setTerms(false); });
  $('terms-btn').onclick = () => setTerms($('terms').hidden);
  $('terms-close').onclick = () => { setTerms(false); $('terms-btn').focus(); };
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !$('terms').hidden) { setTerms(false); $('terms-btn').focus(); } });
  document.addEventListener('click', event => { if (!$('terms').hidden && !event.composedPath().some(n => n === $('terms') || n === $('terms-btn'))) setTerms(false); });
  // 판정 폼을 만지기 시작하면 최신 검사 따라가기를 멈춘다 (작업 중 선택 보존)
  $('decision').addEventListener('focusin', () => { if (current() && pending(current())) state.follow = false; });
  // 수동 이미지 검사 (관리자 전용, 기존 #manual-inspection 을 대화상자로 연다)
  const manual = document.getElementById('manual-inspection');
  const syncManual = () => { $('manual').hidden = !manual || manual.hidden; };
  if (manual) new MutationObserver(syncManual).observe(manual, {attributes: true, attributeFilter: ['hidden']});
  syncManual();
  $('manual').onclick = () => { if (manual && !manual.open) manual.showModal(); };

  // ---------------------------------------------------------------- 처리 영향 배너 (V8 Task 11)
  // 새 조회를 만들지 않고 이 화면이 이미 3초마다 받는 /api/lines 결과와 조회 실패만으로 판단한다.
  // 실제 조건: 조회 실패(이전 데이터 표시) · 결과 지연(라인별 대기 · 최장 대기) · 처리 실패(최근 24시간) · 모든 라인 수신 없음.
  // 복구는 둘로 나눈다: 연결 복구(조회 재성공) / 처리 복구(지연 · 실패 해소 뒤 새 완료 기록 확인). 시연(zerodefect:demo)은 '시연 · 가상'으로 따로 표시한다.
  // 관리자만 모니터링 바로가기를 보고, 작업자에게는 업무 영향 문장만 보인다. 배너는 선택 · 작성 중 판정 · 박스 등 작업 상태를 건드리지 않는다.
  const impactState = {prev: null, recover: null, demo: null, hideTimer: 0, key: ''};
  function realImpact() {
    const at = state.lastSuccess ? state.lastSuccess.toLocaleTimeString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false}) : null;
    if (state.failing) return {kind: 'conn', level: state.lastSuccess ? 'warn' : 'fault', title: '검사 화면 갱신 실패',
      text: state.lastSuccess ? `${at} 기준 데이터를 표시 중입니다. 작업 중인 판정은 유지되며 자동으로 다시 연결합니다.` : '검사 기록을 불러오지 못했습니다. 자동으로 다시 시도합니다.'};
    const missed = Object.keys(API).filter(k => state.failed[k]);
    if (missed.length) return {kind: 'conn', level: 'warn', title: '일부 조회 실패',
      text: `불러오지 못한 항목: ${missed.map(k => `${API[k][1]}${state.got[k] ? ' (이전 값 표시)' : ''}`).join(', ')}. 나머지는 최신 값이며 자동으로 다시 시도합니다.`};
    const ls = state.lines || [];
    const waiting = ls.reduce((n, l) => n + (l.waiting || 0), 0), oldest = Math.max(0, ...ls.map(l => l.oldest_wait_seconds || 0));
    const failed = ls.reduce((n, l) => n + (l.failed || 0), 0);
    const dur = v => v < 90 ? `${Math.round(v)}초` : `${Math.round(v / 60)}분`;
    if (oldest >= 60) return {kind: 'proc', level: oldest >= 300 ? 'fault' : 'warn', title: '검사 결과 지연',
      text: `처리 대기 ${waiting}건 · 가장 오래 기다린 이미지 ${dur(oldest)}. 결과가 평소보다 늦게 표시될 수 있습니다.`};
    if (failed > 0) return {kind: 'proc', level: 'warn', title: '처리 실패 발생',
      text: `최근 24시간 처리 실패 ${failed}건 (작업 실패 · 불량 판정과 별개). 해당 이미지는 결과가 없을 수 있습니다.`};
    const active = ls.filter(l => !l.stopped && l.state !== 'stopped');
    const last = Math.max(0, ...active.map(l => l.last_seen ? Date.parse(l.last_seen) : 0));
    if (active.length && active.every(l => l.state === 'silent') && (!last || Date.now() - last > 120000))
      return {kind: 'proc', level: 'info', title: '새 이미지 수신 없음', text: `모든 라인에서 새 이미지가 들어오지 않습니다${last ? ` (최근 수신 ${new Date(last).toLocaleTimeString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false})})` : ''}.`};
    return null;
  }
  function renderImpact() {
    const box = $('impact'); if (!box) return;
    const now = realImpact(), prev = impactState.prev;
    // 복구 판정: 문제가 사라지는 순간 복구 단계를 시작한다
    if (!now && prev) {
      impactState.recover = prev.kind === 'conn' ? {kind: 'conn', at: Date.now(), done: true}
        : {kind: 'proc', at: Date.now(), done: false, newest: Math.max(0, ...state.records.map(r => Date.parse(r.created_at) || 0))};
    }
    if (now) impactState.recover = null;
    const rec = impactState.recover;
    if (rec && !rec.done && state.records.some(r => Date.parse(r.created_at) > rec.newest)) { rec.done = true; rec.at = Date.now(); }
    if (rec && rec.done && Date.now() - rec.at > 8000) impactState.recover = null;
    impactState.prev = now;
    const items = [];
    if (now) items.push(now);
    else if (impactState.recover) items.push(impactState.recover.kind === 'conn'
      ? {level: 'recovery', title: '연결 복구', text: '최신 데이터로 다시 갱신되었습니다.'}
      : impactState.recover.done ? {level: 'ok', title: '처리 복구', text: '새 검사 완료를 확인했습니다. 정상적으로 처리 중입니다.'}
        : {level: 'recovery', title: '복구 확인 중', text: '지연 · 실패 상태가 해소되었습니다. 새 검사 완료를 기다리는 중입니다.'});
    const demo = impactState.demo;
    if (demo?.active && demo.impact && demo.impact.level !== 'ok') items.push({level: demo.impact.level, title: '시연 · 가상', text: demo.impact.text, sim: true});
    const admin = state.role === 'admin';
    const key = JSON.stringify([items, admin]);
    if (key === impactState.key) return;   // 같은 내용이면 DOM 을 다시 쓰지 않는다 (스크린리더 반복 낭독 방지)
    impactState.key = key;
    box.hidden = !items.length;
    box.replaceChildren(...items.map(it => {
      const row = el('div', {className: 'ii-impact-item'}, el('i', {}), el('b', {textContent: it.title}), el('span', {textContent: it.text}));
      row.dataset.level = it.level; if (it.sim) row.dataset.sim = '';
      if (admin && it.level !== 'ok') row.append(el('button', {type: 'button', className: 'link', textContent: it.sim ? '시연 도구 →' : '모니터링에서 보기 →',
        onclick: () => window.ZeroDefectNav?.go?.({tab: 'monitor'}) || document.querySelector('.console-nav [data-tab="monitor"]')?.click()}));
      return row;
    }));
    clearTimeout(impactState.hideTimer);
    if (impactState.recover?.done) impactState.hideTimer = setTimeout(renderImpact, 8200);
  }
  document.addEventListener('zerodefect:demo', e => { impactState.demo = e.detail; renderImpact(); });

  function sync() {
    const signedIn = document.getElementById('logout-button')?.hidden === false;
    if (root.hidden === signedIn) root.hidden = !signedIn;   // 같은 값을 다시 쓰면 MutationObserver 가 무한 반복된다
    const on = signedIn && document.getElementById('panel-inspect').offsetParent;
    if (on && state.live) query.start(); else query.stop();
    if (on && state.live) totals.start(); else totals.stop();   // 전체 대기열 건수도 일시정지 중에는 멈춘다
  }
  // 검사 이력 상세의 "실시간 검사에서 판정 수정" (history-review.js)
  window.ZeroDefectInspect = {open(id, filename) {
    Object.assign(state, {line: 'all', list: 'queue', category: 'all', selected: id, draft: null, live: true, follow: false, lookup: filename ? {id, filename} : null});
    document.querySelector('[data-tab="inspect"]')?.click();
    sync(); query.refresh(); render();
    root.scrollIntoView({block: 'start'});
  }};
  new MutationObserver(sync).observe(document.getElementById('inspection-screen'), {attributes: true, subtree: true, attributeFilter: ['hidden', 'style']});
  window.addEventListener('session-ready', () => { Object.assign(impactState, {prev: null, recover: null, demo: null, key: ''}); state.failing = false; state.lastSuccess = null; renderImpact(); state.line = 'all'; state.selected = null; state.draft = null; state.records = []; state.follow = false; state.list = 'queue'; state.loaded = false; Object.assign(state, {got: {}, failed: {}, parts: {feed: [], reviews: []}, lines: [], pendingTotals: null, hour: null}); shots.clear(); shotSeen = null; thumbs.clear(); queueItems.clear(); sync(); render(); });
  sync();
})();
