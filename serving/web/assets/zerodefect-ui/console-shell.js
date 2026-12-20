// Presentation only: keep API calls, authorization and panel state in session.js.
(() => {
  const shell = document.getElementById('inspection-screen');
  const toggle = document.getElementById('toggle-sidebar');
  const header = document.querySelector('.console-header');
  const pages = {
    inspect: ['품질 검사', '이미지 검사', '생산라인 검사 결과를 확인하고 판정이 필요한 이미지를 처리합니다. 수동 검사는 상단 버튼으로 엽니다.'],
    history: ['품질 검사', '검사 이력', '검사 결과와 작업자 최종 판단을 조회하고 조건별로 확인합니다.'],
    monitor: ['운영', '모니터링', '생산 공정 · 비동기 검사 · 실행 인프라 · 모델 운영 상태를 한 화면에서 모니터링합니다.'],
    training: ['운영', '재학습', '운영 · 후보 모델, 학습 진행, 성능 비교와 실행 이력을 확인합니다. 학습은 [새 학습]에서 시작합니다.'],
    invite: ['관리', '계정 관리', '사용자 권한 · 계정 상태 · 생산라인 배정을 관리합니다. 계정 발급과 라인 설정은 오른쪽 위 버튼으로 엽니다.'],
    // llm-temp.js(다른 담당자)의 버튼은 data-tab 이 없어 id 로 찾는다
    // V8: 백엔드(routes/llm.py)가 로컬 LLM(OpenAI 호환 /v1/chat/completions)을 호출함을 확인 → 'LLM 분석'으로 표시 (llm-temp.js 는 수정하지 않음)
    'llm-temp': ['운영', 'LLM 분석', '수집된 현장 현황을 로컬 LLM으로 분석해 원인과 권장 조치를 확인합니다.'],
  };
  const storageKey = 'zerodefect.sidebar-collapsed';
  let collapsed = matchMedia('(min-width: 561px) and (max-width: 850px)').matches;
  try { const saved = localStorage.getItem(storageKey); if (saved !== null) collapsed = saved === 'true'; } catch { /* Storage is optional. */ }
  function applySidebar() {
    shell.classList.toggle('sidebar-collapsed', collapsed);
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.setAttribute('aria-label', collapsed ? '메뉴 펼치기' : '메뉴 접기');
    toggle.title = collapsed ? '메뉴 펼치기' : '메뉴 접기';
  }
  // 사이드바 접기 · 펼치기 (FLIP): 그리드 열은 한 번에 바꾸고(레이아웃 1회) 작업 영역 · 메뉴 단추는 이전 자리에서 스프링으로 미끄러진다.
  // 예전 grid-template-columns 전환은 매 프레임 전체 레이아웃(관제 연결선 재계산 포함)을 일으켜 끊겼다 (측정: DESIGN.md)
  const M = window.ZeroDefectMotion;
  const sidebar = shell.querySelector('.console-sidebar');
  toggle.addEventListener('click', () => {
    collapsed = !collapsed;
    const workspace = shell.querySelector('.console-workspace');
    if (M && !M.off() && sidebar?.offsetParent) {
      const wide = sidebar.getBoundingClientRect().width;
      M.flip([workspace], applySidebar, {axis: 'x', duration: 420});
      const narrow = sidebar.getBoundingClientRect().width;
      if (!collapsed) {   // 펼침: 사이드바가 오른쪽으로 잘림을 풀며 드러나고 글자가 뒤따라 나타난다
        M.play(sidebar, [{clipPath: `inset(0 ${Math.max(0, narrow - wide)}px 0 0)`}, {clipPath: 'inset(0 0 0 0)'}], {duration: 420, easing: M.EASE.spring});
        M.stagger(sidebar.querySelectorAll('.sidebar-section-label, .nav-text, .sidebar-footer'), {step: 14, max: 14, distance: 0, duration: 260, delay: 90});
      }
    } else applySidebar();
    try { localStorage.setItem(storageKey, String(collapsed)); } catch { /* Current view still works. */ }
  });
  let lastTab = null;
  const navTab = button => button.dataset.tab || (button.id === 'llm-temp-tab' ? 'llm-temp' : '');
  function updatePage() {
    const active = shell.querySelector('.console-nav button[aria-pressed="true"]');
    placeIndicator();
    // 실제로 화면이 바뀐 경우에만 닫는다 (같은 값 재설정 · 권한별 메뉴 표시 갱신으로 열린 팝오버가 닫히지 않게)
    const tab = active ? navTab(active) : '';
    const changed = tab !== lastTab && lastTab !== null && tab;
    if (tab !== lastTab) { if (lastTab !== null) closePopovers(); lastTab = tab; }
    if (!active || !pages[navTab(active)]) return;
    const [group, title, note] = pages[navTab(active)];
    document.getElementById('console-breadcrumb').textContent = `${group} / ${title}`;
    document.getElementById('console-page-title').textContent = title;
    document.getElementById('console-page-note').textContent = note;
    if (changed) enterPage();
  }
  // 화면 전환: 새 화면의 카드들이 위에서부터 순차적으로 떠오른다 (보이는 카드만 · 최대 7개 · 데이터 로딩과 무관하게 이미 있는 DOM 만).
  // 나가는 화면은 즉시 숨긴다 (두 화면이 겹쳐 보이거나 클릭이 막히는 시간 없음)
  const BLOCKS = '.card, .ii-head, .ii-summary, #history-search, .hr-summary, #history-list, #history-detail, .acc-summary > div, .tr-head, .noc-bar, .noc-main > *, .noc-bottom > *';
  let enterFrame = 0;
  function enterPage() {
    if (!M || M.off()) return;
    cancelAnimationFrame(enterFrame);
    enterFrame = requestAnimationFrame(() => {   // session.js 가 패널 hidden 을 바꾼 뒤
      const workspace = shell.querySelector('.console-workspace');
      const panel = [...workspace.children].find(node => node.matches('section, .card') && !node.hidden && node.offsetParent);
      if (!panel) return;
      const nodes = [...panel.querySelectorAll(BLOCKS)].filter(node => !node.closest('dialog, [hidden]') && node.parentElement.closest(BLOCKS) === (panel.matches(BLOCKS) ? panel : null));
      const boxes = new Map(nodes.map(node => [node, node.getBoundingClientRect()]));
      nodes.sort((a, b) => (boxes.get(a).top - boxes.get(b).top) || (boxes.get(a).left - boxes.get(b).left));
      M.stagger(nodes, {step: 38, max: 7, distance: 10, duration: 440});
      M.swap(document.getElementById('console-page-title'), {distance: 6, duration: 320});
      M.swap(document.getElementById('console-page-note'), {distance: 4, duration: 360});
      M.play(pageIcon, [{opacity: 0, transform: 'scale(.8) rotate(-8deg)'}, {opacity: 1, transform: 'none'}], {duration: 420, easing: M.EASE.spring});
    });
  }
  function updateSession() {
    toggle.hidden = shell.style.display === 'none';
    const role = document.getElementById('profile-role').textContent;
    document.getElementById('sidebar-role-badge').textContent = /관리자|admin/i.test(role) ? '관리자' : '작업자';
    updatePage();
  }
  // 선택 메뉴 표시자: 선택된 메뉴 위치로 미끄러진다 (transform · 크기만). 첫 배치와 화면 크기 변화는 애니메이션 없이
  const nav = document.querySelector('.console-nav');
  const indicator = document.createElement('span');
  indicator.className = 'nav-indicator';
  indicator.setAttribute('aria-hidden', 'true');
  nav.prepend(indicator);
  nav.classList.add('has-indicator');
  let indicatorFrame = 0;
  function placeIndicator(animate = true) {
    cancelAnimationFrame(indicatorFrame);
    indicatorFrame = requestAnimationFrame(() => {
      const active = nav.querySelector('button[aria-pressed="true"]:not([hidden])');
      if (!active || !active.offsetParent) { indicator.removeAttribute('data-ready'); return; }
      const box = nav.getBoundingClientRect(), r = active.getBoundingClientRect();
      indicator.toggleAttribute('data-animate', animate && indicator.hasAttribute('data-ready'));
      indicator.style.transform = `translate(${r.left - box.left + nav.scrollLeft}px, ${r.top - box.top + nav.scrollTop}px)`;
      indicator.style.width = `${r.width}px`;
      indicator.style.height = `${r.height}px`;
      indicator.setAttribute('data-ready', '');
    });
  }
  new ResizeObserver(() => placeIndicator(false)).observe(nav);
  shell.addEventListener('transitionend', event => { if (event.target === shell) placeIndicator(false); });
  // 화면을 바꾸면 열린 팝오버(프로필 · 알림함 · 라인 선택)를 닫는다. 각 모듈의 상태는 hidden · aria-expanded 로만 관리된다
  function closePopovers() {
    for (const [panel, button] of [['#profile-menu', '#profile-toggle'], ['#alert-panel', '.alert-bell'], ['#ii-line-pop', '#ii-line-toggle']]) {
      const node = document.querySelector(panel);
      if (!node || node.hidden) continue;
      node.hidden = true;
      document.querySelector(button)?.setAttribute('aria-expanded', 'false');
    }
  }
  new MutationObserver(updatePage).observe(nav, { subtree: true, attributes: true, attributeFilter: ['aria-pressed', 'hidden'] });
  new MutationObserver(updateSession).observe(shell, { attributes: true, attributeFilter: ['style'] });
  new ResizeObserver(() => document.documentElement.style.setProperty('--console-header-height', `${header.getBoundingClientRect().height}px`)).observe(header);
  window.addEventListener('session-ready', updateSession);
  // AI 분석 메뉴(llm-temp.js, 다른 담당자 코드)는 그대로 두고 표시만 다른 메뉴와 맞춘다: Brain Circuit 아이콘 + 접힘 시 아이콘만
  // 아이콘 경로: Lucide "brain-circuit" (ISC License)
  const aiTab = document.getElementById('llm-temp-tab');
  // AI 분석 패널은 llm-temp.js 가 셸 그리드(#inspection-screen) 끝에 붙여 작업 영역 밖(빈 화면)에 놓인다 → 작업 영역으로 옮긴다.
  // 요소 참조 · 이벤트는 그대로라 llm-temp.js 동작은 바뀌지 않는다
  const aiPanel = document.getElementById('panel-llm-temp');
  const workspace = shell.querySelector('.console-workspace');
  if (aiPanel && workspace && aiPanel.parentElement !== workspace) workspace.append(aiPanel);
  // V8 Task 16: 왼쪽 40% 현장 현황(맥락) · 오른쪽 60% 분석 결과로 나눈다. llm-temp.js 가 만든 노드를 그대로 옮기기만 한다
  // (참조 · 이벤트 · 문구 생성은 그대로). 구조가 예상과 다르면(다른 담당자 변경) 아무것도 옮기지 않는다
  if (aiPanel && !aiPanel.querySelector('.llm-grid')) {
    const kids = [...aiPanel.children];
    const [h2, health, controls, ctxTitle, ctx, form, status, ansTitle, answer] = kids;
    const analyze = controls?.lastElementChild;
    if (kids.length === 9 && h2?.tagName === 'H2' && form?.tagName === 'FORM' && ctx?.tagName === 'PRE' && answer?.tagName === 'PRE' && analyze?.tagName === 'BUTTON') {
      const mk = (tag, cls, ...children) => { const n = document.createElement(tag); n.className = cls; n.append(...children); return n; };
      h2.textContent = 'LLM 현장 분석';
      health.classList.add('llm-health');
      const syncHealth = () => { const t = health.textContent; health.dataset.state = /연결됨/.test(t) ? 'ok' : /미연결|실패/.test(t) ? 'fault' : 'neutral'; };
      new MutationObserver(syncHealth).observe(health, {childList: true, characterData: true, subtree: true}); syncHealth();
      analyze.classList.add('llm-analyze');
      const left = mk('section', 'llm-col llm-context', mk('div', 'ii-bar', ctxTitle), health, controls, ctx);
      const right = mk('section', 'llm-col llm-analysis', mk('div', 'ii-bar', ansTitle, analyze), answer, status, form);
      form.classList.add('llm-ask');
      form.querySelector('input')?.setAttribute('aria-label', '추가 질문');
      aiPanel.append(mk('div', 'llm-grid', left, right));
    }
  }
  if (aiTab && !aiTab.querySelector('.nav-icon')) {
    const label = 'LLM 분석';   // 원래 문구(llm-temp.js: 'AI 분석') 대신 확인된 모델 유형으로 표시
    aiTab.innerHTML = '<svg aria-hidden="true" class="nav-icon" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.6" viewBox="0 0 24 24">'
      + '<path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M9 13a4.5 4.5 0 0 0 3-4"/>'
      + '<path d="M6.003 5.125A3 3 0 0 0 6.401 6.5"/><path d="M3.477 10.896a4 4 0 0 1 .585-.396"/><path d="M6 18a4 4 0 0 1-1.967-.516"/>'
      + '<path d="M12 13h4"/><path d="M12 18h6a2 2 0 0 1 2 2v1"/><path d="M12 8h8"/><path d="M16 8V5a2 2 0 0 1 2-2"/>'
      + '<circle cx="16" cy="13" r=".5"/><circle cx="18" cy="3" r=".5"/><circle cx="20" cy="21" r=".5"/><circle cx="20" cy="8" r=".5"/></svg>';
    const text = document.createElement('span');
    text.className = 'nav-text';
    text.textContent = label;
    aiTab.append(text);
    aiTab.title = label;
    aiTab.setAttribute('aria-label', label);
  }
  // ---------------------------------------------------------------- 목업 V6 표면 (표시 전용)
  const svg = (paths, cls) => `<svg aria-hidden="true" class="${cls}" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.7" viewBox="0 0 24 24">${paths}</svg>`;
  // 메뉴 묶음 머리 아이콘 (Feather/Lucide 형태, MIT · ISC): 품질 검사 = layers, 운영 = monitor, 관리 = settings
  const GROUP_ICONS = {
    '품질 검사': '<path d="m12 2 10 5-10 5L2 7z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/>',
    '운영': '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
    '관리': '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  };
  for (const label of nav.querySelectorAll('.sidebar-section-label')) {
    const icon = GROUP_ICONS[label.textContent.trim()];
    if (icon && !label.querySelector('svg')) label.insertAdjacentHTML('afterbegin', svg(icon, 'group-icon'));
  }
  // AI 분석 버튼은 nav 끝에 붙어 있어 묶음 밖에 놓인다 → 운영 묶음으로 옮긴다 (같은 nav 안이라 llm-temp.js 동작 동일)
  const opsGroup = nav.querySelector('[data-tab="training"]')?.closest('.console-nav-group');
  if (aiTab && opsGroup && aiTab.parentElement !== opsGroup) opsGroup.append(aiTab);
  // 페이지 머리 아이콘: 선택한 메뉴의 아이콘을 그대로 크게 보여 준다
  const heading = document.querySelector('.console-page-heading');
  const pageIcon = document.createElement('span');
  pageIcon.className = 'page-icon';
  pageIcon.setAttribute('aria-hidden', 'true');
  heading.prepend(pageIcon);
  function updatePageIcon() {
    const icon = nav.querySelector('button[aria-pressed="true"] .nav-icon');
    if (!icon || pageIcon.dataset.page === lastTab) return;
    pageIcon.dataset.page = lastTab;
    pageIcon.replaceChildren(icon.cloneNode(true));
  }
  new MutationObserver(updatePageIcon).observe(nav, { subtree: true, attributes: true, attributeFilter: ['aria-pressed'] });
  // 프로필 버튼: 아바타 + 계정 이름 + 펼침 표시. session.js 는 버튼 글자(이니셜)만 바꾸므로 그때마다 다시 꾸민다
  const profileToggle = document.getElementById('profile-toggle');
  const accountName = document.getElementById('account-name');
  function decorateProfile() {
    const name = (accountName.textContent || '').trim().split('@')[0];
    let chip = profileToggle.querySelector('.profile-avatar-chip');
    if (!chip) {
      const initial = profileToggle.textContent.trim() || '?';
      chip = document.createElement('span'); chip.className = 'profile-avatar-chip'; chip.textContent = initial;
      const label = document.createElement('span'); label.className = 'profile-name';
      profileToggle.replaceChildren(chip, label);
      profileToggle.insertAdjacentHTML('beforeend', svg('<path d="m6 9 6 6 6-6"/>', 'profile-chevron'));
    }
    const label = profileToggle.querySelector('.profile-name');
    if (label.textContent !== name) label.textContent = name;
  }
  new MutationObserver(decorateProfile).observe(profileToggle, { childList: true });
  new MutationObserver(decorateProfile).observe(accountName, { childList: true, characterData: true, subtree: true });
  decorateProfile();

  applySidebar();
  updateSession();
  placeIndicator(false);
  updatePageIcon();
})();
