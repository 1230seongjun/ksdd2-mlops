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

  // ---------------------------------------------------------------- 생산라인 관리
  let registry = [];
  async function loadLines(message) {
    $('lm-status').textContent = '불러오는 중';
    try {
      registry = (await api('GET', '/api/lines/registry')).lines;
      renderLines();
      $('lm-status').textContent = message || `등록 라인 ${registry.length}개`;
    } catch (error) { $('lm-status').textContent = error.message; }
  }

  function renderLines() {
    $('lm-lines').replaceChildren(...registry.map(l => {
      const kv = (k, v, mono) => el('div', {}, el('small', {textContent: k}), el('b', {className: mono ? 'mono' : '', textContent: v}));
      const stop = el('button', {type: 'button', className: l.stopped ? 'primary' : 'danger', textContent: l.stopped ? '라인 재개' : '라인 정지', disabled: !l.is_active});
      stop.onclick = () => act(stop, async () => { await api('PUT', `/api/lines/${encodeURIComponent(l.code)}/state`, {stopped: !l.stopped}); return `${l.name} ${l.stopped ? '재개' : '정지'}`; });
      const active = el('button', {type: 'button', className: 'secondary', textContent: l.is_active ? '비활성화' : '활성화'});
      active.onclick = () => act(active, async () => { await api('PUT', `/api/lines/registry/${encodeURIComponent(l.code)}`, {code: l.code, name: l.name, is_active: !l.is_active}); return `${l.name} ${l.is_active ? '비활성화 · 검사 화면과 작업자 배정 범위에서 제외' : '활성화'}`; });
      return el('section', {className: 'lm-card'},
        el('div', {className: 'ii-bar'}, el('h3', {textContent: l.name}), !l.is_active ? tone('비활성', '') : l.stopped ? tone('정지', 'defect') : tone('가동 가능', 'normal')),
        el('div', {className: 'ii-keyval'}, kv('라인 코드', l.code, true), kv('입력 디렉터리 (목표)', `incoming/${l.code}/`, true),
          kv('배정 작업자', l.workers.join(', ') || '없음'), kv('등록일', new Date(l.created_at).toLocaleDateString('ko-KR'))),
        el('div', {className: 'row'}, stop, active));
    }));
    if (!registry.length) $('lm-lines').append(el('p', {className: 'hint', textContent: '등록된 생산라인이 없습니다. 위에서 라인을 등록하세요.'}));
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
