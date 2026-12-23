// TX04 관리자 화면: 계정 관리 > 라인 설정 대화상자(#panel-lines: 등록 · 이름 변경 · 정지 · 재개 · 활성)와
// 계정 목록의 사용자별 라인 배정 대화상자(#assign-dialog). 대화상자 열기 · 닫기 · 포커스 복귀는 session.js 의 ZeroDefectAccounts 가 맡는다.
(() => {
  const el = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };
  const $ = id => document.getElementById(id);
  const tone = (text, value) => { const b = el('span', {className: 'badge', textContent: text}); b.dataset.tone = value; return b; };
  async function api(method, url, body) {
    const response = await fetch(url, {method, cache: 'no-store', headers: body ? {'Content-Type': 'application/json'} : {}, body: body && JSON.stringify(body)});
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : `요청 실패 (${response.status})`);
    return data;
  }

  // ---------------------------------------------------------------- 확인 대화상자
  // 라인 정지 · 재개 · 활성 변경 · 배정 해제처럼 작업자 화면에 바로 영향을 주는 조작은 한 번 더 확인한다.
  // 라인 설정 대화상자 위에 겹쳐 열리며(top layer), Esc · 취소는 이 확인창만 닫고 포커스를 누른 버튼으로 돌려준다
  const confirmDialog = el('dialog', {className: 'acc-dialog zd-confirm'});
  confirmDialog.setAttribute('aria-labelledby', 'zd-confirm-title');
  confirmDialog.setAttribute('aria-describedby', 'zd-confirm-body');
  const confirmTitle = el('h2', {id: 'zd-confirm-title'}), confirmBody = el('div', {id: 'zd-confirm-body', className: 'zd-confirm-body'});
  const confirmOk = el('button', {type: 'submit', value: 'ok'}), confirmCancel = el('button', {type: 'submit', value: 'cancel', className: 'secondary', textContent: '취소'});
  confirmDialog.append(el('form', {method: 'dialog'}, confirmTitle, confirmBody, el('div', {className: 'acc-dialog-foot'}, confirmCancel, confirmOk)));
  document.body.append(confirmDialog);
  function confirmAction({title, body, ok, danger = false, opener}) {
    confirmTitle.textContent = title;
    confirmBody.replaceChildren(...[].concat(body).map(line => line instanceof Node ? line : el('p', {textContent: line})));
    confirmOk.textContent = ok; confirmOk.className = danger ? 'danger' : 'primary';
    confirmDialog.returnValue = '';
    confirmDialog.showModal();
    confirmCancel.focus();   // 기본 포커스는 안전한 쪽(취소)
    return new Promise(resolve => confirmDialog.addEventListener('close', () => { resolve(confirmDialog.returnValue === 'ok'); opener?.focus(); }, {once: true}));
  }

  // ---------------------------------------------------------------- 생산라인 관리
  let registry = [];
  async function loadLines(message) {
    $('lm-status').textContent = '불러오는 중';
    try {
      // 시뮬레이터 상태 보고(030)는 라인 현황 응답에 있다. 못 읽어도 등록 정보는 보여 준다
      const [reg, live] = await Promise.all([api('GET', '/api/lines/registry'), api('GET', '/api/lines').catch(() => null)]);
      const beat = new Map((live?.lines || []).map(x => [x.line, x]));
      registry = reg.lines.map(x => ({...x, ...pickBeat(beat.get(x.code))}));
      renderLines();
      $('lm-status').textContent = message || `등록 라인 ${registry.length}개`;
    } catch (error) { $('lm-status').textContent = error.message; }
  }

  // 목업 V6: 요약(전체 · 가동 가능 · 정지) + 라인 표 + 선택한 라인 상세(정지 · 재개 · 활성 변경). 값은 /api/lines/registry 그대로
  let selectedCode = null;
  // 입력 방식: 시뮬레이터 설정(lines.json mode · LINE_INPUT_DIR · LINE_ASYNC)으로 정해지고 지금은 서버가 알 수 없다 (상태 파일은 시뮬레이터 컨테이너 안에만 있음).
  // 서버가 effective_mode 를 주는 경우에만 표시하고, 없으면 '확인 불가' (추정 표시 금지)
  const pickBeat = x => x ? {heartbeat_at: x.heartbeat_at, heartbeat_fresh: x.heartbeat_fresh, heartbeat_fresh_seconds: x.heartbeat_fresh_seconds,
    effective_mode: x.effective_mode, input_mode: x.configured_mode, process_started_at: x.process_started_at} : {};
  const kst = t => new Date(t).toLocaleTimeString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false});
  // 입력 방식 = 마지막 보고 값. 보고가 오래되면 값 뒤에 '보고 끊김'을 붙인다 (지금 값이라고 단정하지 않음)
  const modeText = l => !l.effective_mode ? '확인 불가 · 시뮬레이터 상태 보고 없음'
    : `${MODE_NAME[l.effective_mode] || l.effective_mode}${l.input_mode && l.input_mode !== l.effective_mode ? ` (설정 ${MODE_NAME[l.input_mode] || l.input_mode})` : ''}${l.heartbeat_fresh ? '' : ' · 보고 끊김 (마지막 값)'}`;
  const beatText = l => !l.heartbeat_at ? '보고 없음' : `${kst(l.heartbeat_at)} ${l.heartbeat_fresh ? '· 정상' : `· ${l.heartbeat_fresh_seconds || 90}초 넘게 보고 없음 (프로세스 중단 의심)`}`;
  const MODE_NAME = {auto: '자동 공급', direct: '직접 투입', hybrid: '자동 + 직접 (직접 투입 우선)'};
  function lineControls(l) {
      const stop = el('button', {type: 'button', className: l.stopped ? 'primary' : 'danger', textContent: l.stopped ? '검사 접수 재개' : '검사 접수 일시정지', disabled: !l.is_active});
      stop.onclick = async () => {
        const ok = await confirmAction({opener: stop, danger: !l.stopped, ok: l.stopped ? '검사 접수 재개' : '검사 접수 일시정지',
          title: `${l.name} 검사 접수 ${l.stopped ? '재개' : '일시정지'}`,
          // 실제 동작(simulator.py 확인 · DEV 실측): DB 정지 표시(line_controls)만 바꾼다. 시뮬레이터는 자동 공급 직전마다 이 값을 새로 읽고(즉시),
          // 직접 투입은 최대 5초 지난 값을 쓴다. 재개는 다음 자동 공급 주기(라인 설정 interval, DEV 60초) 또는 다음 직접 투입 확인 때 적용된다.
          // 서버(접수 API)는 이 값으로 요청을 거절하지 않으며, 이미 접수된 작업(Outbox · Queue · 검사 중)은 그대로 끝까지 처리된다
          body: l.stopped ? ['정지 표시를 해제합니다. 다음 자동 공급 주기(라인 설정에 따라 최대 수십 초) 또는 직접 투입 확인(최대 5초) 때 새 이미지 접수를 다시 시작합니다.', '검사 화면의 라인 상태도 다시 수신 기준으로 표시됩니다.']
            : ['다음 접수부터 새 이미지를 보내지 않습니다 (자동 공급은 접수 직전마다 확인, 직접 투입은 최대 5초 지연 · 투입 폴더의 이미지는 보내지 않고 남겨 둡니다).',
               '이미 접수된 검사는 취소되지 않고 끝까지 처리됩니다.', '시뮬레이터 프로세스 · 설비를 종료하지 않으며, 검사 화면과 모니터링에 "정지"로 보입니다.']});
        if (ok) actStop();
      };
      const actStop = () => act(stop, async () => { await api('PUT', `/api/lines/${encodeURIComponent(l.code)}/state`, {stopped: !l.stopped}); return `${l.name} 검사 접수 ${l.stopped ? '재개' : '일시정지'}`; });
      const active = el('button', {type: 'button', className: 'secondary', textContent: l.is_active ? '비활성화' : '활성화'});
      active.onclick = async () => {
        const ok = await confirmAction({opener: active, danger: l.is_active, ok: l.is_active ? '비활성화' : '활성화',
          title: `${l.name} ${l.is_active ? '비활성화' : '활성화'}`,
          body: l.is_active ? ['비활성 라인은 검사 화면 · 작업자 배정 목록에서 빠집니다.', `배정 작업자: ${l.workers.join(', ') || '없음'} · 검사 기록은 그대로 유지됩니다.`]
            : ['라인을 다시 활성화합니다. 검사 화면과 배정 목록에 표시됩니다.']});
        if (ok) actActive();
      };
      const actActive = () => act(active, async () => { await api('PUT', `/api/lines/registry/${encodeURIComponent(l.code)}`, {code: l.code, name: l.name, is_active: !l.is_active}); return `${l.name} ${l.is_active ? '비활성화 · 검사 화면과 작업자 배정 범위에서 제외' : '활성화'}`; });
      return [stop, active];
  }
  function renderLines() {
    const host = $('lm-lines');
    host.className = 'lm-board';
    if (!registry.length) { host.replaceChildren(el('p', {className: 'hint', textContent: '등록된 생산라인이 없습니다. 위에서 라인을 등록하세요.'})); return; }
    if (!registry.some(l => l.code === selectedCode)) selectedCode = registry[0].code;
    const active = registry.filter(l => l.is_active);
    const ICONS = {grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
      play: '<path d="M7 4.5v15l12-7.5z"/>', pause: '<path d="M8 5v14M16 5v14"/>'};
    const sum = (icon, label, value, note) => {
      const mark = el('span', {className: 'lm-sum-icon'});
      mark.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[icon]}</svg>`;
      return el('div', {}, mark, el('span', {}, el('small', {textContent: label}), el('strong', {textContent: `${value}개`}), ...(note ? [el('small', {textContent: note})] : [])));
    };
    const inactive = registry.length - active.length;
    const summary = el('div', {className: 'lm-summary'},
      sum('grid', '전체 라인', registry.length, inactive ? `비활성 ${inactive}개 포함` : ''),
      sum('play', '접수 가능', active.filter(l => !l.stopped).length), sum('pause', '접수 일시정지', active.filter(l => l.stopped).length));
    const stateBadge = l => !l.is_active ? tone('비활성', '') : l.stopped ? tone('접수 일시정지', 'defect') : tone('접수 가능', 'normal');
    const rows = registry.map(l => {
      const pick = el('button', {type: 'button', className: 'lm-pick', textContent: l.name});
      pick.setAttribute('aria-pressed', String(l.code === selectedCode));
      pick.onclick = () => { selectedCode = l.code; renderLines(); $('lm-lines').querySelector('.lm-pick[aria-pressed="true"]')?.focus(); };
      const tr = el('tr', {}, el('td', {}, pick), el('td', {className: 'mono', textContent: l.code}), el('td', {}, stateBadge(l)),
        el('td', {textContent: l.workers.join(', ') || '없음'}), el('td', {textContent: new Date(l.created_at).toLocaleDateString('ko-KR', {timeZone: 'Asia/Seoul'})}));
      tr.setAttribute('aria-selected', String(l.code === selectedCode));
      tr.onclick = event => { if (event.target === pick) return; pick.click(); };
      return tr;
    });
    const head = el('tr', {}, ...['라인명', '라인 코드', '상태', '배정 작업자', '등록일'].map(t => el('th', {scope: 'col', textContent: t})));
    const table = el('div', {className: 'lm-table-wrap'}, el('table', {className: 'lm-table'}, el('thead', {}, head), el('tbody', {}, ...rows)));
    const l = registry.find(x => x.code === selectedCode);
    const dl = el('dl', {}, ...[['라인 코드', l.code], ['입력 디렉터리 (목표)', `incoming/${l.code}/`], ['입력 방식', modeText(l)], ['시뮬레이터 상태 보고', beatText(l)], ...(l.process_started_at ? [['프로세스 시작', kst(l.process_started_at)]] : []), ['배정 작업자', l.workers.join(', ') || '없음'],
      ['등록일', new Date(l.created_at).toLocaleDateString('ko-KR', {timeZone: 'Asia/Seoul'})]].flatMap(([k, v]) => [el('dt', {textContent: k}), el('dd', {textContent: v})]));
    const detail = el('section', {className: 'lm-detail', ariaLabel: `${l.name} 상세`}, el('h3', {}, el('span', {textContent: l.name}), stateBadge(l)), dl,
      el('div', {className: 'row'}, ...lineControls(l)),
      el('details', {className: 'lm-input-guide'}, el('summary', {textContent: '이미지 넣는 방법'}),
        el('ul', {}, ...[
          `직접 투입: 시뮬레이터의 LINE_INPUT_DIR/incoming/${l.code}/ 에 이미지 파일을 복사 (DEV: .local-dev/tx03/line-input/incoming/${l.code}/)`,
          'png · jpg · jpeg, 5 MiB 이하. 복사가 끝나고 2초 뒤 가져가며, 처리 후 submitted/ 또는 failed/ 로 옮겨짐 (원본 삭제 없음)',
          `자동 공급: 시뮬레이터 설정의 데이터셋 폴더에서 설정 주기마다 한 장 (DEV: /opt/ksdd2/line-datasets/${l.code}/). 입력 방식은 시뮬레이터 설정(lines.json mode)에서 바꾼다`,
        ].map(t => el('li', {textContent: t})))),
      el('small', {className: 'hint', textContent: '이름 변경은 위 입력란에 같은 라인 코드로 저장합니다.'}));
    host.replaceChildren(summary, el('div', {className: 'lm-layout'}, table, detail));
  }

  async function act(button, work) {
    button.disabled = true;
    try {
      await loadLines(await work());
      window.dispatchEvent(new Event('account-assignments-changed'));   // 라인 이름 · 활성 변경을 계정 목록의 배정 라인에도 반영
    } catch (error) { $('lm-status').textContent = error.message; button.disabled = false; }
  }

  $('lm-form').addEventListener('submit', event => {
    event.preventDefault();
    const form = event.currentTarget, code = form.elements.code.value.trim(), name = form.elements.name.value.trim();
    const button = form.querySelector('button[type=submit]');
    act(button, async () => {
      const saved = await api('PUT', `/api/lines/registry/${encodeURIComponent(code)}`, {code, name, is_active: true});
      form.reset(); button.disabled = false;
      return `${saved.name} (${saved.code}) 저장`;
    });
  });
  $('lm-refresh').onclick = () => loadLines();

  // ---------------------------------------------------------------- 사용자별 라인 배정
  // 계정 목록(/api/auth/users)의 사용자 1명을 받아 활성 라인 체크 목록을 그리고, 저장은 기존 PUT /api/lines/assignments/{id}
  let assignUser = null;
  async function assign(user, opener) {
    if (!user || user.role !== 'worker' || !user.is_active) return;
    assignUser = user;
    const form = $('assign-form'), save = form.querySelector('button[type=submit]');
    $('assign-user').textContent = user.email;
    $('assign-lines').replaceChildren();
    $('assign-status').textContent = '불러오는 중';
    save.disabled = true;
    window.ZeroDefectAccounts?.open($('assign-dialog'), opener);
    try {
      const {lines} = await api('GET', '/api/lines/registry');
      if (assignUser !== user) return;
      const mine = new Set(user.lines.map(l => l.code));
      // 비활성 라인은 배정할 수 없다. 이미 배정된 비활성 라인은 저장 시 빠지므로 표시만 한다
      const boxes = lines.filter(l => l.is_active || mine.has(l.code)).map(l => {
        const box = el('input', {type: 'checkbox', name: 'line', value: l.code, checked: mine.has(l.code) && l.is_active, disabled: !l.is_active});
        return el('label', {className: 'checkline'}, box, el('span', {textContent: `${l.name} `}), el('small', {className: 'hint mono', textContent: l.is_active ? l.code : `${l.code} · 비활성 (저장 시 해제)`}));
      });
      $('assign-lines').replaceChildren(...boxes);
      $('assign-status').textContent = boxes.length ? '' : '등록된 활성 라인이 없습니다. 라인 설정에서 먼저 등록하세요.';
      save.disabled = !boxes.length;
      (form.querySelector('input:not(:disabled)') || save).focus();
    } catch (error) { if (assignUser === user) $('assign-status').textContent = error.message; }
  }
  $('assign-form').addEventListener('submit', async event => {
    event.preventDefault();
    const user = assignUser, save = event.currentTarget.querySelector('button[type=submit]');
    if (!user) return;
    const lines = [...event.currentTarget.querySelectorAll('input[name=line]:checked')].map(box => box.value);
    // 배정을 해제하면 그 작업자는 해당 라인의 검사 결과를 더 이상 볼 수 없다 → 해제가 있을 때만 확인
    const removed = user.lines.filter(l => !lines.includes(l.code));
    if (removed.length && !await confirmAction({opener: save, danger: true, ok: '배정 저장', title: '라인 배정 해제 확인',
      body: [`${user.email} 계정에서 ${removed.map(l => l.name || l.code).join(', ')} 배정을 해제합니다.`, '해제한 라인의 검사 결과 조회 · 판정이 바로 막힙니다.']})) return;
    if (assignUser !== user) return;
    save.disabled = true;
    $('assign-status').textContent = '저장 중';
    try {
      await api('PUT', `/api/lines/assignments/${user.id}`, {lines});
      if (assignUser !== user) return;
      $('assign-dialog').close();
      window.dispatchEvent(new Event('account-assignments-changed'));   // session.js 가 계정 목록을 다시 읽는다
    } catch (error) { $('assign-status').textContent = error.message; save.disabled = false; }
  });
  $('assign-dialog').addEventListener('close', () => { assignUser = null; });

  // 라인 설정 대화상자가 열릴 때만 라인 목록을 불러온다 (#panel-lines hidden 을 대화상자 상태와 맞춘다)
  const settings = $('line-settings-dialog');
  settings.addEventListener('account-dialog-open', () => { $('panel-lines').hidden = false; });
  settings.addEventListener('close', () => { $('panel-lines').hidden = true; $('lm-form').reset(); });
  new MutationObserver(() => { if (!$('panel-lines').hidden) loadLines(); }).observe($('panel-lines'), {attributes: true, attributeFilter: ['hidden']});

  window.ZeroDefectLines = {assign};
})();
