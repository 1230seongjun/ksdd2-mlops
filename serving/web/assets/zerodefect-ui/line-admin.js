// TX04 관리자 화면: 생산라인 관리(#panel-lines) · 계정 관리 > 라인 배정(#account-subpanel-lines).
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
    try { await loadLines(await work()); } catch (error) { $('lm-status').textContent = error.message; button.disabled = false; }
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

  // ---------------------------------------------------------------- 라인 배정
  let assignmentsLoading = false;
  async function loadAssignments(message) {
    if (assignmentsLoading) return;
    assignmentsLoading = true;
    $('la-status').textContent = '불러오는 중';
    try {
      const [{users}, {lines}] = await Promise.all([api('GET', '/api/lines/assignments'), api('GET', '/api/lines/registry')]);
      const active = lines.filter(l => l.is_active);
      const head = el('tr', {}, ...['사용자', '역할', ...active.map(l => l.name), '조회 범위'].map(t => el('th', {scope: 'col', textContent: t})));
      const rows = users.filter(u => u.is_active || u.role === 'worker').map(u => {
        if (u.role === 'admin') return el('tr', {}, el('td', {textContent: u.account}), el('td', {}, tone('admin', 'review')),
          ...active.map(() => el('td', {textContent: '전체 허용'})), el('td', {textContent: '모든 라인'}));
        const cells = active.map(l => {
          const box = el('input', {type: 'checkbox', checked: u.lines.includes(l.code), disabled: !u.is_active});
          box.setAttribute('aria-label', `${u.account} ${l.name} 배정`);
          box.onchange = async () => {
            const next = box.checked ? [...new Set([...u.lines, l.code])] : u.lines.filter(c => c !== l.code);
            box.disabled = true;
            try { await api('PUT', `/api/lines/assignments/${u.id}`, {lines: next}); await loadAssignments(`${u.account} 배정 변경`); window.dispatchEvent(new Event('account-assignments-changed')); }
            catch (error) { box.checked = !box.checked; box.disabled = false; $('la-status').textContent = error.message; }
          };
          return el('td', {}, el('label', {className: 'checkline'}, box, '배정'));
        });
        const scope = u.lines.filter(c => active.some(l => l.code === c)).map(c => active.find(l => l.code === c).name);
        return el('tr', {}, el('td', {textContent: u.account + (u.is_active ? '' : ' (비활성)')}), el('td', {textContent: 'worker'}),
          ...cells, el('td', {textContent: scope.join(', ') || '미배정'}));
      });
      $('la-table').replaceChildren(el('table', {}, el('thead', {}, head), el('tbody', {}, ...rows)));
      $('la-status').textContent = message || (active.length ? '' : '등록된 활성 라인이 없습니다. 생산라인 관리에서 먼저 등록하세요.');
    } catch (error) { $('la-status').textContent = error.message; }
    finally { assignmentsLoading = false; }
  }

  // 패널이 열릴 때만 불러온다 (session.js 가 hidden 을 바꾼다)
  const watch = (id, load) => new MutationObserver(() => { if (!$(id).hidden) load(); }).observe($(id), {attributes: true, attributeFilter: ['hidden']});
  watch('panel-lines', () => loadLines());
  let accountVisible = false;
  const syncAssignments = () => {
    const visible = !$('panel-invite').hidden && !$('logout-button').hidden;
    if (visible && !accountVisible) loadAssignments();
    accountVisible = visible;
  };
  new MutationObserver(syncAssignments).observe($('panel-invite'), {attributes: true, attributeFilter: ['hidden']});
  new MutationObserver(syncAssignments).observe($('logout-button'), {attributes: true, attributeFilter: ['hidden']});
  window.addEventListener('account-users-changed', () => { if (accountVisible) loadAssignments(); });
  syncAssignments();
})();
