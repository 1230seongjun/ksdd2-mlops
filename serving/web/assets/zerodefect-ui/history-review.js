// TX07~09 검사 이력: 요약 지표 · 상세의 원본 이미지 · AI 원본/최종 판정 · 판정 재수정 · 변경 이력.
// session.js 의 history-loaded / history-detail 이벤트를 받아 기존 상세 영역(#history-detail-data)에 덧붙인다.
(() => {
  const TYPES = {normal: '정상', defect: '불량', untyped: '미분류', review: '재검토'};
  const DEFECTS = {brown: '갈적색', black: '흑색', blue: '청색', surface: '표면'};
  const ACTIONS = {finalize: '최초 확정', revise: '재수정', cancel: '검사 취소'};
  const W = 184, H = 597, SVG = 'http://www.w3.org/2000/svg';
  const el = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };
  const tone = (status) => { const b = el('span', {className: 'badge', textContent: TYPES[status] || '—'}); b.dataset.tone = status || ''; return b; };
  const when = v => v ? new Date(v).toLocaleString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false, dateStyle: 'short', timeStyle: 'short'}) : '—';

  // ---------------------------------------------------------------- 요약 지표 (목업 V2: 조회 결과 · 정상 · 불량 · 검토 대기)
  window.addEventListener('history-loaded', ({detail: {summary, filters}}) => {
    const box = document.getElementById('history-summary');
    if (!summary) { box.hidden = true; return; }
    const metric = (label, value, t) => { const v = el('strong', {textContent: typeof value === 'number' ? value.toLocaleString('ko-KR') : value}); if (t) v.dataset.tone = t;
      return el('div', {className: 'hr-metric'}, el('small', {textContent: label}), v); };
    const f = new URLSearchParams(filters), done = f.get('status') === 'done' || f.has('prediction'), judged = summary.normal + summary.defect;
    // 완료만 조회하면 응답의 대기 건수는 언제나 0 이다. 대기가 없다고 읽히지 않게 대기는 조회 범위에 있을 때만 보인다
    const one = f.get('prediction'), parts = [one ? metric(TYPES[one], summary.total, one) : metric(done ? '판정 완료' : f.get('status') === 'pending' ? '판정 대기' : '조회 결과', summary.total, f.get('status') === 'pending' ? 'untyped' : '')];
    if (!one && f.get('status') !== 'pending') parts.push(metric('정상', summary.normal, 'normal'), metric('불량', summary.defect, 'defect'));
    if (done && !one && judged) parts.push(metric('불량 비율', `${(100 * summary.defect / judged).toFixed(1)}%`));
    if (!done && f.get('status') !== 'pending') parts.push(metric('판정 대기', summary.pending, 'untyped'));
    if (f.get('status') === 'pending' && summary.pending) parts.push(el('button', {type: 'button', className: 'link', textContent: '이미지 검사에서 판정 →', onclick: () => document.querySelector('[data-tab="inspect"]').click()}));
    box.replaceChildren(...parts);
    box.hidden = false;
  });

  // ---------------------------------------------------------------- 고급 필터 요약 · 초기화
  const form = document.getElementById('history-search');
  const field = name => form.elements[name];
  const isDefault = input => input.value === (input.name.endsWith('_min') ? input.min : input.max);
  function advancedFilters() {
    const active = [];
    if (field('reviewed').value) active.push(`최종 판정: ${field('reviewed').selectedOptions[0].textContent.trim()}`);
    if (field('worker_id').value) active.push(`접수 계정: ${field('worker_id').selectedOptions[0].textContent.trim()}`);
    for (const [kind, label] of [['anomaly', '이상 점수'], ['confidence', '분류 점수']]) {
      const lo = field(`${kind}_min`), hi = field(`${kind}_max`);
      if (!isDefault(lo) || !isDefault(hi)) active.push(`${label} ${Number(lo.value).toFixed(2)}~${Number(hi.value).toFixed(2)}`);
    }
    return active;
  }
  function renderAdvancedSummary() {
    const active = advancedFilters();
    const count = document.getElementById('history-advanced-count');
    count.hidden = !active.length; count.textContent = String(active.length);
    document.getElementById('history-advanced-text').textContent = `고급 필터 ${active.length}개 적용: ${active.join(' · ')}`;
    document.getElementById('history-advanced-summary').hidden = !active.length;
  }
  let resetting = false;   // 초기화는 여러 칸을 한꺼번에 바꾸고 끝에 한 번만 조회한다
  function resetFields(names) {
    resetting = true;
    for (const name of names) {
      const input = field(name);
      if (input.type === 'range') input.value = name.endsWith('_min') ? input.min : input.max;
      else if (input.tagName === 'SELECT') input.value = input.querySelector('option[selected]')?.value ?? '';
      else input.value = '';
      input.dispatchEvent(new Event('input', {bubbles: true}));
      input.dispatchEvent(new Event('change', {bubbles: true}));
    }
    resetting = false; renderAdvancedSummary();
    if (!document.getElementById('history-table').hidden || document.getElementById('history-summary').hidden === false) form.requestSubmit();
  }
  const ADVANCED = ['reviewed', 'worker_id', 'anomaly_min', 'anomaly_max', 'confidence_min', 'confidence_max'];
  form.addEventListener('input', renderAdvancedSummary);
  form.addEventListener('change', renderAdvancedSummary);
  document.getElementById('history-advanced-reset').onclick = () => resetFields(ADVANCED);
  document.getElementById('history-reset').onclick = () => resetFields(['date_from', 'hour_from', 'minute_from', 'date_to', 'hour_to', 'minute_to',
    'line', 'source', 'state', 'filename', ...ADVANCED]);
  renderAdvancedSummary();

  // 기간 빠른 선택 (KST 날짜, 오늘 포함). 다른 화면에서 넘어온 기간은 '직접 설정' 단추에 그대로 보인다
  const quick = [...document.querySelectorAll('#history-quick button')], periodLabel = document.getElementById('history-period-label');
  const kstDay = back => new Date(Date.now() + 9 * 36e5 - back * 864e5).toISOString().slice(0, 10);
  const PERIOD = ['date_from', 'hour_from', 'minute_from', 'date_to', 'hour_to', 'minute_to'];
  function renderPeriod() {
    const [df, hf, mf, dt, ht, mt] = PERIOD.map(name => field(name).value), plain = !hf && !mf && !dt && !ht && !mt;
    const on = quick.find(b => plain && df === (b.dataset.days ? kstDay(b.dataset.days - 1) : ''));
    for (const b of quick) b.setAttribute('aria-pressed', String(b === on));
    const at = (d, h, m) => d ? `${d.slice(5).replace('-', '/')}${h ? ` ${h}:${m || '00'}` : ''}` : '';
    periodLabel.textContent = on ? '직접 설정' : `${at(df, hf, mf) || '처음'} ~ ${at(dt, ht, mt) || '지금'}`;
    periodLabel.parentElement.toggleAttribute('data-on', !on);
  }
  for (const b of quick) b.onclick = () => {
    for (const name of PERIOD) field(name).value = '';
    if (b.dataset.days) field('date_from').value = kstDay(b.dataset.days - 1);
    renderPeriod(); form.requestSubmit();
  };
  form.addEventListener('change', renderPeriod);
  form.addEventListener('submit', renderPeriod);
  form.addEventListener('reset', () => queueMicrotask(renderPeriod));
  for (const name of ['line', 'source', 'state']) field(name).addEventListener('change', () => { if (!resetting) form.requestSubmit(); });   // 고르면 바로 조회

  // ---------------------------------------------------------------- 상세
  let token = 0;
  window.addEventListener('history-detail', ({detail: record}) => {
    const mine = ++token;
    const host = document.getElementById('history-detail-data');
    const section = el('section', {className: 'hr-review'});
    host.prepend(section);
    const final = record.final_status ?? record.prediction, pending = record.review_status === 'pending';
    const draft = {label: final === 'normal' ? 'normal' : 'defect', type: record.defect_type || 'surface', boxes: (record.reviewed_boxes || []).map(b => ({...b}))};
    let editing = false;

    // 원본 이미지 + 결함 박스
    const viewer = el('div', {className: 'ii-viewer hr-viewer'});
    const img = el('img', {alt: `${record.filename} 원본 이미지`});
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('aria-hidden', 'true');
    const aiBoxes = () => {
      const sx = W / (img.naturalWidth || W), sy = H / (img.naturalHeight || H);
      return (Array.isArray(record.regions) ? record.regions : []).map(g => Array.isArray(g) ? {bbox: g} : g).filter(g => Array.isArray(g?.bbox))
        .map(({bbox: [x, y, w, h], score}) => ({x: x * sx, y: y * sy, w: w * sx, h: h * sy, score: typeof score === 'number' ? score : undefined}));
    };
    // AI 원본 = 빨간 실선 + 라벨, 작업자 = 파란 실선 + 라벨. 수정 중(불량)에만 끌어서 추가 · 이동 · 크기 조절 (bbox-editor.js 공용)
    let boxUi = null;
    const syncBoxUi = () => { if (!boxUi) return; const picked = boxes.selected() >= 0;
      boxUi.count.textContent = `결함 영역 ${draft.boxes.length}개 · 끌어서 추가 · 모서리로 크기 조절`;
      boxUi.undo.textContent = picked ? '선택 박스 삭제' : '마지막 박스 제거'; boxUi.undo.disabled = !draft.boxes.length; };
    const boxes = window.ZeroDefectBoxes.create(svg, {W, H, onChange: syncBoxUi, onSelect: syncBoxUi});
    const draw = () => {
      const on = editing && draft.label === 'defect';
      const mine = editing ? (draft.label === 'defect' ? draft.boxes : []) : record.review_status === 'finalized' ? record.reviewed_boxes || [] : [];
      const mineType = editing ? (draft.label === 'defect' ? draft.type : null) : record.review_status === 'finalized' ? record.defect_type : null;
      boxes.render({key: editing ? 'edit' : 'view', ai: aiBoxes(), mine, editable: on, aiLabel: DEFECTS[record.model_defect_type ?? record.ai_defect_type] || '', mineLabel: DEFECTS[mineType] || ''});
      viewer.classList.toggle('editing', on);
    };
    // 원본이 없거나 못 불러올 때의 자리표시 (아이콘 + 상태 + 설명). 검사 기록 조회 · 메타데이터는 그대로 유지
    function placeholder(title, note) {
      const box = el('div', {className: 'hr-placeholder'}, el('b', {textContent: title}), el('small', {textContent: note}));
      box.insertAdjacentHTML('afterbegin', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/><path d="m3 3 18 18"/></svg>');
      return box;
    }
    // 원본 보존 상태 (image-state.js): 서버가 파일 없음을 확인한 경우(has_image=false)만 '원본 없음', 불러오기 실패는 '확인 불가'
    const IS = window.ZeroDefectImageState;
    const retain = el('span', {role: 'status'});
    const setRetain = phase => retain.replaceChildren(IS ? IS.badge(record, phase) : el('b', {textContent: record.has_image ? '조회 가능' : '없음'}));
    setRetain(record.has_image ? 'loading' : 'absent');
    if (record.has_image) {
      const load = n => { setRetain('loading'); img.src = `/api/inference/${encodeURIComponent(record.id)}/image${n ? `?retry=${n}` : ''}`; };
      let tries = 0;
      img.onload = () => { if (!img.isConnected) viewer.replaceChildren(img, svg); setRetain('loaded'); draw(); };
      img.onerror = () => {
        setRetain('failed');
        const box = placeholder('원본 확인 불가', IS?.describe(record, 'failed').note || '원본 이미지를 불러오지 못했습니다.');
        const retry = el('button', {type: 'button', className: 'secondary', textContent: '다시 시도'});
        retry.onclick = () => { retry.disabled = true; retry.textContent = '불러오는 중'; load(++tries); };
        box.append(retry); viewer.replaceChildren(box); if (tries) retry.focus();
      };
      load(0);
      viewer.append(img, svg);
    } else viewer.append(placeholder('원본 없음 · 서버 확인', IS?.describe(record, 'absent').note || '검사 메타데이터만 조회 가능'));

    const kv = (k, v) => el('div', {}, el('small', {textContent: k}), v instanceof Node ? v : el('b', {textContent: v ?? '—'}));
    const facts = el('div', {className: 'ii-keyval'},
      kv('AI 판정', tone(record.model_prediction ?? record.prediction)), kv('최종 상태', tone(final)),
      kv('AI 결함 유형', DEFECTS[record.model_defect_type]), kv('최종 결함 유형', final === 'normal' ? '해당 없음' : DEFECTS[record.defect_type]),
      kv('판정자', record.reviewer_account ?? (pending ? '판정 대기' : '자동 판정')), kv('판정 시각', when(record.reviewed_at)),
      kv('라인', record.line ?? '수동 검사'), kv('검사 시각', when(record.created_at)), kv('원본', retain));

    const editor = el('div', {className: 'hr-form'});
    const status = el('p', {className: 'hint', role: 'status'});
    function renderForm() {
      if (pending) {
        const go = el('button', {type: 'button', className: 'primary', textContent: '이미지 검사에서 판정'});
        go.onclick = () => window.ZeroDefectInspect?.open(record.id);
        editor.replaceChildren(go); return;
      }
      if (!record.has_image) { editor.replaceChildren(el('small', {className: 'hint', textContent: '원본 이미지가 없어 최종 판정을 수정할 수 없습니다.'})); return; }
      boxUi = null;
      if (!editing) {
        const start = el('button', {type: 'button', className: 'secondary', textContent: '최종 판정 수정'});
        start.onclick = () => { editing = true; renderForm(); draw(); };
        editor.replaceChildren(start); return;
      }
      const label = el('select', {}, ...[['defect', '불량'], ['normal', '정상']].map(([v, t]) => new Option(t, v, false, draft.label === v)));
      label.onchange = () => { draft.label = label.value; renderForm(); draw(); };
      const nodes = [el('label', {className: 'ii-field'}, '최종 판정', label)];
      if (draft.label === 'defect') {
        const type = el('select', {}, ...Object.entries(DEFECTS).map(([v, t]) => new Option(t, v, false, draft.type === v)));
        type.onchange = () => { draft.type = type.value; };
        const undo = el('button', {type: 'button', className: 'secondary'}), count = el('small');
        undo.onclick = () => { if (boxes.selected() >= 0) boxes.remove(); else { draft.boxes.pop(); draw(); syncBoxUi(); } };
        const add = el('button', {type: 'button', className: 'secondary', textContent: '박스 추가'});
        add.onclick = () => boxes.add();
        const reset = el('button', {type: 'button', className: 'link', textContent: '원래 박스로'});
        reset.onclick = () => { draft.boxes.splice(0, draft.boxes.length, ...(record.reviewed_boxes || []).map(b => ({...b}))); boxes.select(-1); draw(); syncBoxUi(); };
        boxUi = {count, undo}; syncBoxUi();
        nodes.push(el('label', {className: 'ii-field'}, '결함 유형', type), el('div', {className: 'ii-bar'}, count, el('span', {className: 'row'}, reset, add, undo)));
      }
      const reason = el('textarea', {rows: 2, maxLength: 500, required: true, placeholder: '수정 사유 (필수)', value: draft.reason || ''});
      reason.oninput = () => { draft.reason = reason.value; };   // 판정을 바꿔 폼을 다시 그려도 입력을 유지
      reason.setAttribute('aria-label', '수정 사유');
      const save = el('button', {type: 'button', className: 'primary', textContent: '수정 저장'});
      const cancel = el('button', {type: 'button', className: 'secondary', textContent: '취소'});
      cancel.onclick = () => { editing = false; draft.reason = ''; renderForm(); draw(); };
      save.onclick = async () => {
        if (!reason.value.trim()) { status.textContent = '수정 사유를 입력하세요.'; reason.focus(); return; }
        save.disabled = true; status.textContent = '저장 중';
        try {
          const body = draft.label === 'defect' ? {label: 'defect', defect_type: draft.type, boxes: draft.boxes, reason: reason.value}
            : {label: 'normal', reason: reason.value};
          const response = await fetch(`/api/inference/${encodeURIComponent(record.id)}/verdict`, {method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : `저장 실패 (${response.status})`);
          Object.assign(record, {review_status: 'finalized', reviewed_label: data.reviewed_label, reviewed_defect_type: data.reviewed_defect_type,
            reviewed_boxes: data.reviewed_boxes, reviewed_at: data.reviewed_at, final_status: data.reviewed_label,
            defect_type: data.reviewed_label === 'normal' ? null : data.reviewed_defect_type, reviewer_account: '나'});
          if (mine === token) window.dispatchEvent(new CustomEvent('history-detail', {detail: record}));
          section.remove();
        } catch (error) { status.textContent = error.message; save.disabled = false; }
      };
      nodes.push(el('label', {className: 'ii-field'}, '수정 사유', reason), el('div', {className: 'row'}, save, cancel),
        el('small', {className: 'hint', textContent: 'AI 원본은 유지하고 최종 판정만 바꿉니다. 수정한 기록은 원본이 보존되고 재학습 데이터에 포함됩니다.'}));
      editor.replaceChildren(...nodes);
    }

    const changes = el('div', {className: 'hr-changes'}, el('small', {className: 'hint', textContent: '변경 이력 불러오는 중'}));
    // 원본 · 판정을 먼저, 점수 · 모델 · 처리 정보(session.js 카드)와 변경 이력은 접어 둔다
    const more = el('details', {className: 'hr-more'}, el('summary', {textContent: '점수 · 모델 · 처리 정보'}));
    more.append(...[...host.children].filter(node => node !== section));
    const changeTitle = el('h4', {textContent: '판정 변경 이력'}), changeBox = el('section', {className: 'hr-history'}, changeTitle, changes);
    section.append(el('div', {className: 'hr-grid'}, viewer, el('div', {className: 'hr-side'}, facts, editor, status)), changeBox);
    host.append(more);
    renderForm();
    fetch(`/api/inference/${encodeURIComponent(record.id)}/changes`, {cache: 'no-store'}).then(r => r.ok ? r.json() : Promise.reject(r.status)).then(({changes: list}) => {
      if (mine !== token) return;
      const verdict = (l, t) => l ? `${TYPES[l]}${l === 'defect' && t ? ` · ${DEFECTS[t] || t}` : ''}` : '—';
      changeTitle.textContent = `판정 변경 이력 ${list.length}건`;
      // 첫 줄은 저장된 AI 원본. 그 뒤로 사람이 확정 · 수정한 기록을 시간 순으로 잇는다
      const ai = record.model_prediction ?? record.prediction, step = (title, at, body, reason) => el('li', {}, el('div', {className: 'hr-step'}, el('b', {textContent: title}), el('time', {textContent: at})), el('div', {textContent: body}), ...(reason ? [el('small', {textContent: `사유: ${reason}`})] : []));
      const ordered = [...list].sort((a, b) => Date.parse(a.changed_at) - Date.parse(b.changed_at));
      changes.replaceChildren(el('ol', {}, step('AI 판정', when(record.created_at), verdict(ai, record.model_defect_type)),
        ...ordered.map(c => step(`${ACTIONS[c.action] || c.action} · ${c.changed_by || '계정 미확인'}`, when(c.changed_at),
          c.action === 'cancel' ? '검사 대상 아님으로 취소' : c.before_label ? `${verdict(c.before_label, c.before_defect_type)} → ${verdict(c.after_label, c.after_defect_type)}` : verdict(c.after_label, c.after_defect_type), c.reason))),
        ...(list.length ? [] : [el('small', {className: 'hint', textContent: pending ? '아직 사람이 판정하지 않았습니다.' : record.review_status === 'finalized' ? '확정 기록은 있으나 변경 이력이 저장되지 않은 이전 검사입니다.' : '사람이 바꾼 기록이 없습니다.'})]));
    }).catch(code => { if (mine === token) changes.replaceChildren(el('small', {className: 'hint', textContent: `변경 이력을 불러오지 못했습니다 (${code}).`})); });
  });
  // ---------------------------------------------------------------- 첫 진입 자동 조회 · 파일명 지연 조회 · 상세 닫기
  // 세션(계정)마다 처음 열 때 기본 조건으로 한 번만 조회한다. 알림 · 실시간 검사에서 넘어와 이미 조회했으면 다시 보내지 않는다.
  // 메뉴를 오가도 조건 · 결과는 그대로 두고, 로그아웃 · 계정 전환(session.js history-reset)에서만 기본값으로 돌린다
  const panel = document.getElementById('panel-history'), loadButton = document.getElementById('load-history');
  const detailData = document.getElementById('history-detail-data');
  let queried = false, typing = 0;
  form.addEventListener('submit', () => { queried = true; clearTimeout(typing); }, true);
  new MutationObserver(() => { if (panel.hidden || queried) return; queueMicrotask(() => { if (!panel.hidden && !queried) form.requestSubmit(); }); })
    .observe(panel, {attributes: true, attributeFilter: ['hidden']});
  field('filename').addEventListener('input', () => {   // 입력을 멈추면 0.5초 뒤 조회 (Enter 는 즉시). 조회 중이면 끝난 뒤 최신 값으로
    clearTimeout(typing);
    const run = () => { if (loadButton.disabled) { typing = setTimeout(run, 300); return; } form.requestSubmit(); };
    typing = setTimeout(run, 500);
  });

  const title = document.getElementById('history-detail-title');
  const head = el('div', {className: 'ii-bar hr-detail-head'}); title.before(head);
  const closeButton = el('button', {type: 'button', id: 'history-detail-close', className: 'secondary', textContent: '닫기'});
  closeButton.setAttribute('aria-label', '검사 상세 닫기');
  const move = (step, text, label) => { const b = el('button', {type: 'button', className: 'secondary', textContent: text}); b.setAttribute('aria-label', label);
    b.onclick = () => { const next = neighbour(step); if (!next) return; next.click(); next.closest('tr').scrollIntoView({block: 'nearest'}); }; return b; };
  const neighbour = step => { const all = [...document.querySelectorAll('#history-rows .history-view-button')], at = all.findIndex(b => b.getAttribute('aria-pressed') === 'true'); return at < 0 ? null : all[at + step]; };
  const prev = move(-1, '이전', '이전 검사 기록'), next = move(1, '다음', '다음 검사 기록');
  head.append(title, el('span', {className: 'row hr-nav'}, prev, next, closeButton));
  window.addEventListener('history-detail', () => { prev.disabled = !neighbour(-1); next.disabled = !neighbour(1); });
  function closeDetail(focus) {
    const pressed = document.querySelector('#history-rows .history-view-button[aria-pressed="true"]');
    token++; detailData.replaceChildren(); detailData.hidden = true;
    pressed?.setAttribute('aria-pressed', 'false');
    if (focus) pressed?.focus();
  }
  closeButton.onclick = () => closeDetail(true);
  document.getElementById('history-detail').addEventListener('keydown', e => { if (e.key === 'Escape' && !detailData.hidden) { e.preventDefault(); closeDetail(true); } });

  // 기간 · 고급 필터 Popover: 바깥을 누르거나 Esc 로 닫는다 (Esc 는 요약 버튼으로 포커스 복귀)
  const pops = ['history-period', 'history-advanced'].map(id => document.getElementById(id));
  document.addEventListener('pointerdown', e => { for (const d of pops) if (d.open && !d.contains(e.target)) d.open = false; });
  for (const d of pops) d.addEventListener('keydown', e => { if (e.key === 'Escape' && d.open) { e.stopPropagation(); d.open = false; d.querySelector('summary').focus(); } });

  window.addEventListener('history-reset', () => {
    queried = false; clearTimeout(typing);
    form.reset();   // 기본 조건: 생산라인 검사 · 기간 미지정 · 고급 필터 없음
    for (const input of form.querySelectorAll('input[type="range"]')) input.dispatchEvent(new Event('input', {bubbles: true}));
    document.getElementById('history-advanced').open = false; document.getElementById('history-period').open = false;
    document.getElementById('history-summary').hidden = true;
    renderAdvancedSummary(); closeDetail(false);
  });

  // ---------------------------------------------------------------- 표시 전용 모션 (motion.js). 조회 · 상세 데이터 흐름은 그대로
  const M = window.ZeroDefectMotion;
  const list = document.getElementById('history-list'), rows = document.getElementById('history-rows'), detail = document.getElementById('history-detail');
  // 조회 중: 처음이면 표 자리에 스켈레톤, 다시 조회면 이전 결과를 흐리게 유지 (빈 화면 깜빡임 없음). 상태 문구는 session.js 가 그대로 알린다
  const skeleton = el('div', {className: 'zd-skel-list', ariaHidden: 'true'}, ...Array.from({length: 8}, () => el('div', {className: 'zd-skeleton'})));
  new MutationObserver(() => {
    const busy = loadButton.getAttribute('aria-busy') === 'true';
    if (busy) list.setAttribute('aria-busy', 'true'); else list.removeAttribute('aria-busy');
    if (busy && !rows.children.length) list.append(skeleton); else skeleton.remove();
  }).observe(loadButton, {attributes: true, attributeFilter: ['aria-busy']});
  // 새 결과: 화면에 보이는 위쪽 행만 짧게 순차 등장 (자동 갱신이 아니라 사용자가 조회한 경우에만 발생)
  window.addEventListener('history-loaded', () => { skeleton.remove(); M?.stagger(rows.children, {step: 18, max: 14, distance: 6, duration: 300}); });
  // 상세: 처음 열 때는 오른쪽에서 미끄러져 들어오고, 열린 채 다른 행을 고르면 내용만 바뀌며 떠오른다.
  // 큰 면적이라 clip-path 대신 transform · opacity 만 쓴다 (clip-path 는 프레임마다 다시 그려 측정상 끊김이 늘었다).
  // 표 쪽은 크기만 바뀌므로 FLIP(scale) 을 쓰지 않는다 (표 글자가 찌그러짐)
  let detailOpen = false;
  window.addEventListener('history-detail', () => {
    if (!M) return;
    if (!detailOpen) M.play(detail, [{opacity: 0, transform: 'translateX(24px)'}, {opacity: 1, transform: 'none'}], {duration: 380, easing: M.EASE.out});
    else M.swap(detailData, {distance: 6, duration: 260});
    detailOpen = true;
  });
  new MutationObserver(() => { if (detailData.hidden) detailOpen = false; }).observe(detailData, {attributes: true, attributeFilter: ['hidden']});

  // ---------------------------------------------------------------- CSV 내보내기 (V8 Task 14)
  // 범위: 현재 적용 조건(기본 · 서버 CSV) / 현재 페이지 / 선택한 기록(ID 기준, 페이지를 넘어 유지) / 권한 내 전체(조건 없이 · 명시 확인).
  // 서버 CSV 는 열이 고정(18개)이라 열 선택은 받은 CSV 를 브라우저에서 다시 쓴다. 현재 페이지 · 선택 기록은 서버와 같은 열 · 형식으로 만든다:
  // UTF-8 BOM, 따옴표 최소 인용, 줄 끝 CRLF, 수식 시작 문자(= + - @ · 탭/줄바꿈) 앞에 ' 를 붙이는 서버 safe_cell 과 같은 보호.
  // 권한 범위는 서버가 정한다 (작업자는 본인 · 배정 라인만). 최대 10,000건 제한도 서버 응답(422)을 그대로 알린다.
  const exportBtn = document.getElementById('export-history');
  const VERDICT = {normal: '정상', defect: '불량'};
  const kst = v => v ? new Date(v).toLocaleString('sv-SE', {timeZone: 'Asia/Seoul', hour12: false}).replace('T', ' ') : '';
  const guard = v => typeof v === 'string' && (/^[=+\-@]/.test(v.trimStart()) || /^[\t\r\n]/.test(v)) ? `'${v}` : v;
  const COLS = [
    ['요청 ID', r => r.id], ['파일명', r => guard(r.filename)], ['작업자', r => guard(r.worker_account)], ['검사 시각(KST)', r => kst(r.created_at)],
    ['이상치 탐지 버전', r => guard(r.detector_version)], ['분류 버전', r => guard(r.classifier_version)], ['판정', r => VERDICT[r.prediction] || ''], ['결함 종류', r => DEFECTS[r.defect_type] || ''],
    ['이상 점수', r => r.anomaly_score], ['분류 점수', r => r.confidence], ['처리 시간(ms)', r => r.total_latency_ms], ['최종 판정', r => VERDICT[r.reviewed_label] || ''],
    ['라인', r => r.line || '수동 검사'], ['AI 판정', r => VERDICT[r.model_prediction] || ''], ['AI 결함 종류', r => DEFECTS[r.model_defect_type] || ''], ['최종 상태', r => TYPES[r.final_status] || ''],
    ['판정자', r => guard(r.reviewer_account || '')], ['판정 시각(KST)', r => kst(r.reviewed_at)],
  ];
  const cell = v => { const t = v == null ? '' : String(v); return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const toCsv = rowsOut => '\ufeff' + rowsOut.map(r => r.map(cell).join(',')).join('\r\n') + '\r\n';
  // RFC 4180 해석 (따옴표 안 쉼표 · 줄바꿈 · "" 처리). 서버 CSV 의 열 선택용
  function parseCsv(text) {
    const out = []; let row = [], f = '', q = false;
    for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; continue; }
      if (c === '"') q = true; else if (c === ',') { row.push(f); f = ''; } else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); out.push(row); row = []; f = ''; } else f += c;
    }
    if (f || row.length) { row.push(f); out.push(row); }
    return out;
  }
  let applied = {filters: new URLSearchParams(), total: 0, records: [], key: ''};
  const picked = new Map();   // 선택 기록: id → 기록 (페이지를 넘어 유지, 조건이 바뀌면 비움)
  const sameScope = f => { const x = new URLSearchParams(f); x.delete('page'); x.sort(); return x.toString(); };
  // 행 선택 상자: 열을 늘리지 않고 파일명 칸 앞에 둔다 (기존 열 너비 · 순서 유지). 행 클릭(상세 열기)과 분리
  const headCell = document.querySelector('#history-table thead th');
  const pageAll = el('input', {type: 'checkbox', className: 'hr-pick-all', title: '이 페이지 모두 선택'});
  pageAll.setAttribute('aria-label', '이 페이지의 검사 기록 모두 선택');
  if (headCell) headCell.prepend(pageAll);
  function syncPicks() {
    const boxes = [...rows.querySelectorAll('.hr-pick')];
    for (const b of boxes) b.checked = picked.has(b.dataset.id);
    const n = boxes.filter(b => b.checked).length;
    pageAll.checked = !!boxes.length && n === boxes.length; pageAll.indeterminate = n > 0 && n < boxes.length;
    countBadge.textContent = picked.size ? `선택 ${picked.size}` : ''; countBadge.hidden = !picked.size;
    if (!pop.hidden) drawPop();
  }
  window.addEventListener('history-loaded', ({detail}) => {
    const key = sameScope(detail.filters || '');
    if (key !== applied.key) picked.clear();   // 조건이 바뀌면 선택을 비운다 (다른 조건의 기록과 섞이지 않게)
    applied = {filters: new URLSearchParams(detail.filters || ''), total: detail.total ?? 0, records: detail.records || [], key};
    const byId = new Map(applied.records.map(r => [String(r.id), r]));
    for (const row of rows.rows) {
      const r = byId.get(row.dataset.id); if (!r || row.querySelector('.hr-pick')) continue;
      const box = el('input', {type: 'checkbox', className: 'hr-pick'}); box.dataset.id = row.dataset.id;
      box.setAttribute('aria-label', `${r.filename} 선택`);
      box.addEventListener('click', e => e.stopPropagation());   // 행 클릭 = 상세 열기와 분리
      box.addEventListener('change', () => { if (box.checked) picked.set(box.dataset.id, r); else picked.delete(box.dataset.id); syncPicks(); });
      (row.cells[0]?.querySelector('.hr-file') || row.cells[0])?.prepend(box);   // 선택 상자 · 미리보기 · 파일명을 한 줄로
    }
    syncPicks();
  });
  pageAll.addEventListener('click', e => e.stopPropagation());
  pageAll.addEventListener('change', () => {
    const byId = new Map(applied.records.map(r => [String(r.id), r]));
    for (const b of rows.querySelectorAll('.hr-pick')) { if (pageAll.checked) picked.set(b.dataset.id, byId.get(b.dataset.id)); else picked.delete(b.dataset.id); }
    syncPicks();
  });
  const clearPicks = () => { picked.clear(); syncPicks(); };
  window.addEventListener('history-reset', clearPicks);
  window.addEventListener('session-ready', clearPicks);

  const countBadge = el('span', {className: 'badge hr-pick-count', hidden: true});
  exportBtn.after(countBadge);
  const pop = el('section', {className: 'hr-export', id: 'hr-export', hidden: true});
  pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-modal', 'false'); pop.setAttribute('aria-labelledby', 'hr-export-title');
  exportBtn.setAttribute('aria-haspopup', 'dialog'); exportBtn.setAttribute('aria-controls', 'hr-export'); exportBtn.setAttribute('aria-expanded', 'false');
  document.body.append(pop);
  let scope = 'applied', allOk = false, busy = false;
  const chosen = new Set(COLS.map((_, i) => i));
  const msg = el('p', {className: 'hint hr-export-msg', role: 'status'});
  function drawPop() {
    const n = {applied: applied.total, page: applied.records.length, selected: picked.size, all: null};
    if (scope === 'selected' && !picked.size) scope = 'applied';
    const radio = (value, label, sub, disabled = false) => {
      const input = el('input', {type: 'radio', name: 'hr-export-scope', value, checked: scope === value, disabled});
      input.addEventListener('change', () => { scope = value; drawPop(); });
      return el('label', {className: 'hr-export-opt'}, input, el('span', {}, el('b', {textContent: label}), el('small', {textContent: sub})));
    };
    const cols = COLS.map(([label], i) => {
      const input = el('input', {type: 'checkbox', checked: chosen.has(i)});
      input.addEventListener('change', () => { if (input.checked) chosen.add(i); else chosen.delete(i); drawFoot(); });
      return el('label', {className: 'hr-export-col'}, input, label);
    });
    const all = el('input', {type: 'checkbox', checked: allOk});
    all.addEventListener('change', () => { allOk = all.checked; drawFoot(); });
    pop.replaceChildren(
      el('div', {className: 'ii-bar'}, el('h4', {id: 'hr-export-title', textContent: 'CSV 내보내기'}), el('button', {type: 'button', className: 'link', textContent: '닫기', onclick: () => setPop(false, true)})),
      el('fieldset', {className: 'hr-export-scope'}, el('legend', {textContent: '내보낼 범위'}),
        radio('applied', '현재 적용 조건', `${n.applied.toLocaleString('ko-KR')}건 · 조회에 쓴 조건 그대로 (기본)`),
        radio('page', '현재 페이지', `${n.page.toLocaleString('ko-KR')}건 · 화면에 보이는 행`, !n.page),
        radio('selected', '선택한 기록', picked.size ? `${n.selected.toLocaleString('ko-KR')}건 · 행 앞 상자로 선택 (페이지를 넘어 유지)` : '행 앞 상자로 먼저 선택하세요', !picked.size),
        radio('all', '권한 내 전체', '조건 없이 볼 수 있는 모든 기록 · 최대 10,000건'),
        scope === 'all' ? el('label', {className: 'hr-export-confirm'}, all, '검색 조건을 적용하지 않고 전체를 내보냅니다') : ''),
      el('fieldset', {className: 'hr-export-cols'}, el('legend', {}, '열 선택 ', el('button', {type: 'button', className: 'link', textContent: '전체', onclick: () => { COLS.forEach((_, i) => chosen.add(i)); drawPop(); }}),
        el('button', {type: 'button', className: 'link', textContent: '기본', onclick: () => { chosen.clear(); [0, 1, 3, 12, 13, 14, 15, 16, 17].forEach(i => chosen.add(i)); drawPop(); }})),
        el('div', {className: 'hr-export-grid'}, ...cols)),
      el('p', {className: 'hint', textContent: 'UTF-8 (Excel 호환 BOM) · 수식으로 시작하는 값은 앞에 \' 를 붙여 실행되지 않게 저장 · 권한 범위는 서버 기준'}),
      msg, foot);
    drawFoot();
  }
  const go = el('button', {type: 'button', className: 'primary', textContent: '내보내기'});
  const foot = el('div', {className: 'row hr-export-foot'}, el('button', {type: 'button', className: 'secondary', textContent: '취소', onclick: () => setPop(false, true)}), go);
  function drawFoot() {
    const reason = busy ? '내보내는 중' : !chosen.size ? '열을 하나 이상 고르세요' : scope === 'all' && !allOk ? '전체 내보내기를 확인하세요' : scope === 'selected' && !picked.size ? '선택한 기록이 없습니다' : '';
    go.disabled = !!reason; go.title = reason; go.textContent = busy ? '내보내는 중…' : '내보내기';
  }
  const place = () => {
    if (pop.hidden) return;
    const r = exportBtn.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
    const below = r.bottom + 6 + h <= innerHeight - 8 || r.top < h + 14;
    pop.style.left = `${Math.round(Math.max(8, Math.min(r.left, innerWidth - w - 8)))}px`;
    pop.style.top = `${Math.round(below ? Math.min(r.bottom + 6, innerHeight - h - 8) : r.top - h - 6)}px`;
  };
  function setPop(open, focus = false) {
    pop.hidden = !open; exportBtn.setAttribute('aria-expanded', String(open));
    if (open) { msg.textContent = ''; drawPop(); place(); pop.querySelector('input:checked, input')?.focus(); }
    else if (focus) exportBtn.focus();
  }
  // session.js 의 기존 내보내기(현재 적용 조건 · 전체 열)보다 먼저 받아 범위 · 열 선택 Popover 를 연다 (문서 캡처 단계)
  document.addEventListener('click', e => {
    if (e.target.closest?.('#export-history')) { e.stopPropagation(); e.preventDefault(); if (!exportBtn.disabled) setPop(pop.hidden); return; }
    if (!pop.hidden && !pop.contains(e.target)) setPop(false);
  }, true);
  pop.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); setPop(false, true); } });
  addEventListener('resize', () => requestAnimationFrame(place));
  addEventListener('scroll', () => requestAnimationFrame(place), {passive: true});
  window.addEventListener('session-ready', () => setPop(false));

  const save = (text, name) => {
    const url = URL.createObjectURL(new Blob([text], {type: 'text/csv;charset=utf-8'}));
    const a = el('a', {href: url, download: name}); document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const stamp = () => new Date().toLocaleString('sv-SE', {timeZone: 'Asia/Seoul', hour12: false}).replace(/[-: ]/g, '').replace(/^(\d{8})(\d{6}).*/, '$1_$2');
  go.addEventListener('click', async () => {
    if (go.disabled) return;
    const cols = [...chosen].sort((a, b) => a - b);
    busy = true; drawFoot(); msg.textContent = '';
    try {
      let table, name = `inspection_history_${stamp()}`;
      if (scope === 'page' || scope === 'selected') {
        const recs = scope === 'page' ? applied.records : [...picked.values()];
        table = [COLS.map(c => c[0]), ...recs.map(r => COLS.map(c => c[1](r)))];
        name += scope === 'page' ? '_page' : '_selected';
      } else {
        const params = scope === 'all' ? new URLSearchParams() : new URLSearchParams(applied.filters);
        params.delete('page'); params.set('export_csv', 'true');
        const res = await fetch(`/api/inference/history?${params}`, {cache: 'no-store'});
        if (!res.ok) { const err = await res.json().catch(() => ({})); throw new Error(typeof err.detail === 'string' ? err.detail : `CSV 다운로드 실패 (${res.status})`); }
        table = parseCsv(await res.text());
        if (scope === 'all') name += '_all';
      }
      const out = cols.length === COLS.length ? table : table.map(r => cols.map(i => r[i] ?? ''));
      save(toCsv(out), `${name}.csv`);
      msg.textContent = `${(table.length - 1).toLocaleString('ko-KR')}건 · ${cols.length}개 열을 내보냈습니다.`;
    } catch (error) {
      msg.textContent = error.message;
      msg.classList.add('error');
    } finally { busy = false; drawFoot(); setTimeout(() => msg.classList.remove('error'), 4000); }
  });
})();
