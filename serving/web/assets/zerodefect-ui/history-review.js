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
  window.addEventListener('history-loaded', ({detail: {summary}}) => {
    const box = document.getElementById('history-summary');
    if (!summary) { box.hidden = true; return; }
    const metric = (label, value, note, t) => { const v = el('strong', {textContent: value.toLocaleString('ko-KR')}); if (t) v.dataset.tone = t;
      return el('div', {className: 'hr-metric'}, el('small', {textContent: label}), v, el('small', {textContent: note})); };
    box.replaceChildren(metric('조회 결과', summary.total, '현재 조건'), metric('정상', summary.normal, '최종 상태', 'normal'),
      metric('불량', summary.defect, '최종 상태', 'defect'), metric('검토 대기', summary.pending, '미분류 · 재검토', 'untyped'));
    box.hidden = false;
  });

  // ---------------------------------------------------------------- 고급 필터 요약 · 초기화
  const form = document.getElementById('history-search');
  const field = name => form.elements[name];
  const isDefault = input => input.value === (input.name.endsWith('_min') ? input.min : input.max);
  function advancedFilters() {
    const active = [];
    if (field('reviewed').value) active.push(`최종 판정: ${field('reviewed').selectedOptions[0].textContent.trim()}`);
    if (field('worker_id').value) active.push(`작업자: ${field('worker_id').selectedOptions[0].textContent.trim()}`);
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
  function resetFields(names) {
    for (const name of names) {
      const input = field(name);
      if (input.type === 'range') input.value = name.endsWith('_min') ? input.min : input.max;
      else if (input.tagName === 'SELECT') input.value = input.querySelector('option[selected]')?.value ?? '';
      else input.value = '';
      input.dispatchEvent(new Event('input', {bubbles: true}));
      input.dispatchEvent(new Event('change', {bubbles: true}));
    }
    renderAdvancedSummary();
    if (!document.getElementById('history-table').hidden || document.getElementById('history-summary').hidden === false) form.requestSubmit();
  }
  const ADVANCED = ['reviewed', 'worker_id', 'anomaly_min', 'anomaly_max', 'confidence_min', 'confidence_max'];
  form.addEventListener('input', renderAdvancedSummary);
  form.addEventListener('change', renderAdvancedSummary);
  document.getElementById('history-advanced-reset').onclick = () => resetFields(ADVANCED);
  document.getElementById('history-reset').onclick = () => resetFields(['date_from', 'hour_from', 'minute_from', 'date_to', 'hour_to', 'minute_to',
    'line', 'source', 'state', 'filename', ...ADVANCED]);
  renderAdvancedSummary();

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
      return (Array.isArray(record.regions) ? record.regions : []).map(g => Array.isArray(g) ? g : g?.bbox).filter(Array.isArray)
        .map(([x, y, w, h]) => ({x: x * sx, y: y * sy, w: w * sx, h: h * sy}));
    };
    // AI 원본 = 점선, 작업자 = 실선. 수정 중(불량)에만 끌어서 추가 · 이동 · 크기 조절 (bbox-editor.js 공용)
    let boxUi = null;
    const syncBoxUi = () => { if (!boxUi) return; const picked = boxes.selected() >= 0;
      boxUi.count.textContent = `결함 영역 ${draft.boxes.length}개 · 끌어서 추가 · 모서리로 크기 조절`;
      boxUi.undo.textContent = picked ? '선택 박스 삭제' : '마지막 박스 제거'; boxUi.undo.disabled = !draft.boxes.length; };
    const boxes = window.ZeroDefectBoxes.create(svg, {W, H, onChange: syncBoxUi, onSelect: syncBoxUi});
    const draw = () => {
      const on = editing && draft.label === 'defect';
      const mine = editing ? (draft.label === 'defect' ? draft.boxes : []) : record.review_status === 'finalized' ? record.reviewed_boxes || [] : [];
      boxes.render({key: editing ? 'edit' : 'view', ai: aiBoxes(), mine, editable: on});
      viewer.classList.toggle('editing', on);
    };
    if (record.has_image) {
      img.onload = draw; img.onerror = () => viewer.replaceChildren(el('p', {className: 'hint', textContent: '원본 이미지를 불러오지 못했습니다.'}));
      img.src = `/api/inference/${encodeURIComponent(record.id)}/image`;
      viewer.append(img, svg);
    } else viewer.append(el('p', {className: 'hint', textContent: '보존 기간 만료 · 검사 메타데이터만 조회 가능'}));

    const kv = (k, v) => el('div', {}, el('small', {textContent: k}), v instanceof Node ? v : el('b', {textContent: v ?? '—'}));
    const facts = el('div', {className: 'ii-keyval'},
      kv('AI 판정', tone(record.model_prediction ?? record.prediction)), kv('최종 상태', tone(final)),
      kv('AI 결함 유형', DEFECTS[record.model_defect_type]), kv('최종 결함 유형', final === 'normal' ? '해당 없음' : DEFECTS[record.defect_type]),
      kv('판정자', record.reviewer_account ?? (pending ? '판정 대기' : '자동 판정')), kv('판정 시각', when(record.reviewed_at)),
      kv('라인', record.line ?? '수동 검사'), kv('원본', record.has_image ? '조회 가능' : '만료'));

    const editor = el('div', {className: 'hr-form'});
    const status = el('p', {className: 'hint', role: 'status'});
    function renderForm() {
      if (pending) {
        const go = el('button', {type: 'button', className: 'primary', textContent: '실시간 검사에서 판정 수정'});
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
        const reset = el('button', {type: 'button', className: 'link', textContent: '원래 박스로'});
        reset.onclick = () => { draft.boxes.splice(0, draft.boxes.length, ...(record.reviewed_boxes || []).map(b => ({...b}))); boxes.select(-1); draw(); syncBoxUi(); };
        boxUi = {count, undo}; syncBoxUi();
        nodes.push(el('label', {className: 'ii-field'}, '결함 유형', type), el('div', {className: 'ii-bar'}, count, el('span', {className: 'row'}, reset, undo)));
      }
      const reason = el('textarea', {rows: 2, maxLength: 500, required: true, placeholder: '수정 사유 (필수)'});
      reason.setAttribute('aria-label', '수정 사유');
      const save = el('button', {type: 'button', className: 'primary', textContent: '수정 저장'});
      const cancel = el('button', {type: 'button', className: 'secondary', textContent: '취소'});
      cancel.onclick = () => { editing = false; renderForm(); draw(); };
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
    const changeBox = el('details', {className: 'hr-more'}, el('summary', {id: `hr-changes-${mine}`, textContent: '판정 변경 이력'}), changes);
    section.append(el('div', {className: 'hr-grid'}, viewer, el('div', {className: 'hr-side'}, facts, editor, status)), changeBox);
    host.append(more);
    renderForm();
    fetch(`/api/inference/${encodeURIComponent(record.id)}/changes`, {cache: 'no-store'}).then(r => r.ok ? r.json() : Promise.reject(r.status)).then(({changes: list}) => {
      if (mine !== token) return;
      const verdict = (l, t) => l ? `${TYPES[l]}${l === 'defect' && t ? ` · ${DEFECTS[t] || t}` : ''}` : '—';
      changeBox.querySelector('summary').textContent = `판정 변경 이력 (${list.length})`;
      if (list.some(c => c.action === 'revise')) changeBox.open = true;
      changes.replaceChildren(list.length ? el('ol', {}, ...list.map(c => el('li', {},
        el('b', {textContent: `${ACTIONS[c.action] || c.action} · ${c.changed_by || '—'} · ${when(c.changed_at)}`}),
        el('div', {textContent: c.action === 'cancel' ? '검사 대상 아님으로 취소' : `${verdict(c.before_label, c.before_defect_type)} → ${verdict(c.after_label, c.after_defect_type)}`}),
        ...(c.reason ? [el('small', {textContent: `사유: ${c.reason}`})] : []))))
        : el('small', {className: 'hint', textContent: '변경 기록이 없습니다 (자동 판정 그대로).'}));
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
  head.append(title, closeButton);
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
})();
