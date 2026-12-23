// 장애 주입 콘솔 (관리자). 실제 장애를 일으킨다. 화면만 바꾸는 가상 시연은 noc-demo.js.
// 실행은 별도 서비스 chaos-console 이 한다. /api/monitoring/chaos 가 enabled 를 주지 않으면(chaos 피처를 안 켠 환경) 버튼도 만들지 않는다.
// 팝업은 모니터링 화면 위에 뜨고(비모달) 기존 배치를 밀지 않는다. 장애 id 만 보내며 실행 명령은 화면에 없다.
(() => {
  const noc = window.ZeroDefectNoc, tools = document.querySelector('.noc-head-tools');
  if (!noc || !tools || document.getElementById('noc-chaos')) return;
  const API = '/api/monitoring/chaos';
  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) if (k.includes('-') || k === 'role') n.setAttribute(k, v); else n[k] = v;
    n.append(...kids.filter(k => k != null && k !== ''));
    return n;
  };
  const hms = iso => iso ? new Date(iso).toLocaleTimeString('sv-SE', {timeZone: 'Asia/Seoul'}) : '';
  const duration = s => s >= 60 ? `${s / 60}분` : `${s}초`;
  const button = (text, className, run) => { const b = el('button', {type: 'button', className, textContent: text}); b.addEventListener('click', run); return b; };

  let state = null, lost = false, sending = false, open = false, folded = false, built = false, timer = 0;
  const picked = new Set();

  // ---------------------------------------------------------------- 골격
  const toggle = button('장애 주입', 'secondary noc-chaos-open', () => open ? close() : show());
  toggle.setAttribute('aria-controls', 'noc-chaos'); toggle.setAttribute('aria-expanded', 'false');
  toggle.hidden = true;
  const fold = button('›', 'secondary', () => { folded = true; place(); tab.focus(); });
  fold.setAttribute('aria-label', '접기'); fold.title = '접기';
  const tab = button('‹ 장애 주입', 'secondary noc-chaos-tab', () => { folded = false; place(); fold.focus(); });
  tab.hidden = true;
  const bundles = el('div', {className: 'noc-chaos-bundles'}), list = el('div', {className: 'noc-chaos-list'});
  const count = el('h5', {id: 'noc-chaos-count', textContent: '장애 선택'});
  const hold = el('select', {id: 'noc-chaos-hold'}), gap = el('select', {id: 'noc-chaos-gap'});
  const line = el('select', {id: 'noc-chaos-line'}), ratio = el('select', {id: 'noc-chaos-ratio'});
  const lineBox = el('div', {}, el('label', {htmlFor: 'noc-chaos-line', textContent: '불량을 늘릴 라인'}), line);
  const ratioBox = el('div', {}, el('label', {htmlFor: 'noc-chaos-ratio', textContent: '불량 비율'}), ratio);
  const holdBox = el('div', {}, el('label', {htmlFor: 'noc-chaos-hold', textContent: '불량 유지 시간'}), hold);
  const gapBox = el('div', {}, el('label', {htmlFor: 'noc-chaos-gap', textContent: '실행 간격'}), gap);
  const rate = el('input', {id: 'noc-chaos-rate', type: 'range', min: 1, step: 1}), rateNow = el('output', {htmlFor: 'noc-chaos-rate'});
  const rateMax = el('small'), rateNote = el('small');
  const rateBox = el('div', {className: 'noc-chaos-rate'}, el('label', {htmlFor: 'noc-chaos-rate', textContent: '전송 속도'}), rateNow, rate,
    el('small', {textContent: '1배'}), rateMax, rateNote);
  const confirm = el('input', {id: 'noc-chaos-confirm', type: 'text', autocomplete: 'off', spellcheck: false, maxLength: 20});
  const flag = el('span', {className: 'noc-chaos-flag'}), ask = el('label', {htmlFor: 'noc-chaos-confirm'});   // 문구는 build() 에서 지금 환경 이름으로 채운다
  const inject = button('선택한 장애 주입', 'noc-chaos-go', () => send('runs', {faults: [...picked], hold_seconds: Number(hold.value), interval_seconds: Number(gap.value), confirm: confirm.value.trim(),
    ...(picked.has('surge') ? {rate: Number(rate.value)} : {}),
    ...(picked.has('defect') ? {line: line.value, defect_ratio: Number(ratio.value)} : {})}));
  const restore = button('전체 원복', 'secondary', () => send('restore', {}));
  const message = el('p', {className: 'noc-chaos-message', role: 'status'});
  const history = el('div', {className: 'noc-chaos-history'});
  list.setAttribute('role', 'group'); list.setAttribute('aria-labelledby', 'noc-chaos-count');
  const panel = el('section', {id: 'noc-chaos', className: 'noc-chaos', hidden: true, 'aria-label': '장애 주입'},
    el('div', {className: 'noc-chaos-head'}, el('b', {textContent: '장애 주입'}), flag, fold, button('닫기', 'secondary', () => close())),
    el('div', {className: 'noc-chaos-body'},
      el('div', {}, el('h5', {textContent: '묶음 실행'}), bundles), el('div', {}, count, list),
      el('div', {className: 'noc-chaos-two'}, lineBox, ratioBox, holdBox, gapBox),
      rateBox,
      el('div', {}, ask, confirm),
      el('div', {className: 'noc-chaos-two'}, inject, restore), message,
      el('p', {className: 'hint', textContent: '전체 원복은 전송 속도와 불량 비율을 되돌리고 남은 주입을 취소합니다. 삭제된 파드는 자동으로 복구되고, kubelet은 운영 자동화에서 복구합니다.'}),
      el('div', {}, el('h5', {textContent: '실행 기록'}), history)));
  tools.append(toggle);
  document.body.append(panel, tab);

  // ---------------------------------------------------------------- 열기 · 위치
  function place() {
    const on = open && noc.visible();
    panel.hidden = !on || folded; tab.hidden = !on || !folded;
    toggle.setAttribute('aria-expanded', String(open && !folded));
    if (!on) return;
    // 제목 줄(장애 주입 버튼 · 활성 장애)을 가리지 않게 그 아래에서 시작한다. 화면이 낮으면 머리말 바로 아래까지 올린다
    const header = document.querySelector('.console-header')?.getBoundingClientRect().bottom || 0;
    const below = Math.max(header, tools.getBoundingClientRect().bottom) + 8;
    panel.style.top = tab.style.top = `${innerHeight - below < 420 ? header + 8 : below}px`;
  }
  function show() { open = true; folded = false; place(); draw(); poll(); fold.focus(); }
  function close() { open = false; place(); toggle.focus(); }
  panel.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  addEventListener('resize', place);
  addEventListener('scroll', place, {passive: true});

  // ---------------------------------------------------------------- 그리기
  function build() {
    flag.textContent = state.namespace === 'stage' ? 'STAGE 전용 · 실제 장애' : `${state.namespace.toUpperCase()} · 실제 장애`;
    ask.textContent = `확인: ${state.namespace} 를 입력하세요`;
    bundles.replaceChildren(...state.bundles.map(b => {
      const names = b.faults.map(id => state.faults.find(f => f.id === id)?.label.replace(/ (파드|1대|primary) 삭제$/, '')).join(', ');
      const item = button('', 'secondary', () => { picked.clear(); b.faults.forEach(id => picked.add(id)); draw(); });
      item.dataset.faults = [...b.faults].sort().join(); item.append(el('b', {textContent: b.label}), el('small', {textContent: names}));
      return item;
    }));
    list.replaceChildren(...state.faults.map(f => {
      const box = el('input', {type: 'checkbox', value: f.id});
      box.addEventListener('change', () => { box.checked ? picked.add(f.id) : picked.delete(f.id); draw(); });
      return el('label', {className: 'noc-chaos-fault'}, box, el('span', {}, el('b', {textContent: f.label}),
        el('small', {}, el('span', {textContent: `영향: ${f.impact}`}), el('span', {textContent: `복구: ${f.recovery}`}))));
    }));
    hold.replaceChildren(...state.hold_seconds.map(s => new Option(duration(s), s, s === 300, s === 300)));
    line.replaceChildren(...state.lines.map(l => new Option(l.name, l.code)));
    ratio.replaceChildren(...state.defect_ratios.map(r => new Option(`${Math.round(r * 100)}%`, r, r === 0.8, r === 0.8)));
    rate.max = state.surge.max; rate.value = state.surge.default; rateMax.textContent = `${state.surge.max}배`;
    gap.replaceChildren(...state.interval_seconds.map(s => new Option(duration(s), s, s === 30, s === 30)));
    built = true;
  }
  function row(r) {
    const cell = (text, tone) => el('td', tone ? {'data-tone': tone, textContent: text} : {textContent: text});
    const failed = r.phase === 'failed', tr = el('tr', {}, el('td', {textContent: r.label}), cell(hms(r.injected_at)),
      cell(failed ? '—' : r.detected_at ? hms(r.detected_at) : r.watching ? '확인 중' : '탐지 안 됨', failed || r.detected_at ? '' : 'warn'),
      failed ? cell('주입 안 됨', 'warn') : r.recovered_at ? cell(hms(r.recovered_at), 'ok') : cell(r.restore_at ? `${hms(r.restore_at)} 원복 예정` : '복구 중', 'warn'));
    if (r.note) tr.title = r.note;
    return tr;
  }
  // 고른 배수로 대기가 얼마나 쌓이고 언제 다 처리되는지의 어림값
  function drawRate() {
    const s = state.surge, x = Number(rate.value), base = (s.lines ?? state.lines.length) * s.per_line, inflow = base * x;
    const piled = Math.round((inflow - s.capacity) * s.seconds / 10) * 10, minutes = Math.max(1, Math.round(piled / (s.capacity - base) / 60));
    rateNow.textContent = `${x}배 · 초당 ${inflow}장`;
    rateNote.textContent = x === 1 ? '평소 속도와 같습니다.'
      : piled <= 100 ? '처리할 수 있는 양이라 “지연”이 뜨지 않을 수 있습니다.'
      : base >= s.capacity ? `${s.seconds / 60}분 동안 약 ${piled.toLocaleString()}장이 쌓입니다.`
      : `${s.seconds / 60}분 동안 약 ${piled.toLocaleString()}장이 쌓이고, 끝난 뒤 다 처리하기까지 약 ${minutes}분 걸립니다.`;
  }
  function draw() {
    if (!state?.enabled) return;
    if (!built) build();
    const key = [...picked].sort().join(), demo = !!window.ZeroDefectDemo?.active;
    for (const b of bundles.children) b.setAttribute('aria-pressed', String(b.dataset.faults === key));
    for (const box of list.querySelectorAll('input')) box.checked = picked.has(box.value);
    count.textContent = `장애 선택 (${picked.size})`;
    lineBox.hidden = ratioBox.hidden = holdBox.hidden = !picked.has('defect'); gapBox.hidden = picked.size < 2;
    rateBox.hidden = !picked.has('surge'); drawRate();
    inject.disabled = sending || lost || demo || state.busy || !state.ready || !picked.size || (picked.has('surge') && rate.value === '1') || confirm.value.trim() !== state.namespace;
    restore.disabled = sending || lost;
    const error = state.errors.at(-1);
    if (!message.dataset.sticky) message.textContent = lost ? '연결이 끊겼습니다. DB 전환 중일 수 있으며 자동으로 다시 연결합니다.'
      : demo ? '가상 시연 중에는 주입할 수 없습니다.'
      : state.waiting.length ? `다음 주입: ${state.waiting[0]} (${hms(state.next_at)})`
      : state.busy ? '주입한 장애의 복구를 확인하는 중입니다.'
      : error ? `주입하지 않음: ${error.label} — ${error.reason}` : '';
    history.replaceChildren(state.history.length
      ? el('table', {}, el('thead', {}, el('tr', {}, ...['장애', '주입', '탐지', '복구'].map(t => el('th', {scope: 'col', textContent: t})))), el('tbody', {}, ...state.history.map(row)))
      : el('p', {className: 'hint', textContent: '실행 기록이 없습니다.'}));
  }
  rate.addEventListener('input', draw);
  confirm.addEventListener('input', () => { delete message.dataset.sticky; draw(); });
  document.addEventListener('zerodefect:demo', draw);

  // ---------------------------------------------------------------- 서버
  async function send(action, body) {
    sending = true; delete message.dataset.sticky; draw();
    try {
      const response = await fetch(`${API}/${action}`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : `요청 실패 (${response.status})`);
      state = result; confirm.value = '';
    } catch (e) {
      // 응답을 못 받았으면 실행됐을 수도 있다: 자동으로 다시 보내지 않고 기록으로 확인하게 한다
      message.textContent = e instanceof TypeError ? '응답을 받지 못했습니다. 실행 기록을 확인하세요.' : e.message;
      message.dataset.sticky = 'true';
    }
    sending = false; draw(); poll();
  }
  let request = 0;
  async function poll() {
    clearTimeout(timer);
    const mine = ++request;
    if (noc.visible() && document.getElementById('logout-button')?.hidden === false) {
      try {
        const body = await ZeroDefectQuery.json(API);
        if (mine !== request) return;
        lost = false;
        if (body.enabled) state = body;
        else { state = null; open = false; }
      } catch (e) {
        if (mine !== request) return;
        // 한 번 확인된 뒤의 실패(DB 전환 등)는 팝업을 숨기지 않고 알린다. 권한이 없으면 숨긴다
        if (e.status === 401 || e.status === 403) { state = null; open = false; } else lost = true;
      }
      toggle.hidden = !state;
      place(); draw();
    }
    // enabled = false 는 배포 설정이라 바뀌지 않는다: 열려 있을 때만 자주 묻는다
    timer = setTimeout(poll, open ? 3000 : 60000);
  }
  const revisit = () => { place(); if (noc.visible()) poll(); };
  for (const id of ['panel-monitor', 'noc-overview']) new MutationObserver(revisit).observe(document.getElementById(id), {attributes: true, attributeFilter: ['hidden']});
  const logout = document.getElementById('logout-button');
  if (logout) new MutationObserver(() => {
    if (logout.hidden) { request++; state = null; open = false; picked.clear(); confirm.value = ''; delete message.dataset.sticky; toggle.hidden = true; place(); } else poll();
  }).observe(logout, {attributes: true, attributeFilter: ['hidden']});
  poll();
})();
