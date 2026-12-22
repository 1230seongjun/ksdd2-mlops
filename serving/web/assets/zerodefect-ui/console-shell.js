// Presentation only: keep API calls, authorization and panel state in session.js.
(() => {
  const shell = document.getElementById('inspection-screen');
  const toggle = document.getElementById('toggle-sidebar');
  const header = document.querySelector('.console-header');
  const pages = {
    inspect: ['공정 관리', '이미지 검사', '생산라인 검사 결과를 확인하고 판정이 필요한 이미지를 처리합니다. 수동 검사는 상단 버튼으로 엽니다.'],
    history: ['공정 관리', '검사 이력', '검사 결과와 작업자 최종 판단을 조회하고 조건별로 확인합니다.'],
    monitor: ['공정 관리', '생산라인 모니터링', '배정된 생산라인의 수신 · 검사 · 판정 대기 현황을 확인합니다.'],
    'monitor-line': ['공정 관리', '생산라인 모니터링', '라인별 수신 · 검사 공정 · 정상 · 불량 · 판정 대기와 품질 추세를 확인합니다. 공정도는 논리적 검사 흐름입니다.'],
    'monitor-infra': ['인프라 운영', '인프라 모니터링', '장애 · 노드 · 서비스 · 검사 파이프라인 · 저장소 상태를 확인합니다.'],
    'monitor-ops': ['인프라 운영', 'OPS 통합 관제', '검사 서비스 · 라인 · 모델의 현재 상태를 한 화면에서 봅니다.'],
    automation: ['인프라 운영', '운영 자동화', '노드 상태를 확인하고 Ansible 점검과 복구 절차를 연습합니다.'],
    llm: ['인프라 운영', '분석 LLM', '질문하면 관련 화면을 띄우고, 숫자가 있는 자리를 짚어 설명합니다.'],
    training: ['인프라 운영', '재학습', '모델을 다시 학습하고, 새 모델을 시험한 뒤 운영에 반영합니다.'],
    alerts: ['관리', '알림 관리', '지금 울리는 경보를 확인하고, 잠시 끄거나 기준을 바꿉니다. 개인 알림 확인은 오른쪽 위 종에서 합니다.'],
    invite: ['관리', '계정 관리', '사용자 권한 · 계정 상태 · 생산라인 배정을 관리합니다. 라인 등록 · 정지는 생산라인 모니터링의 라인 설정에서 합니다.'],
  };
  const storageKey = 'zerodefect.sidebar-collapsed';
  // 기본값: 좁은 화면(브라우저 확대 포함, 561~1024px)은 접힌 메뉴. 사용자가 직접 접거나 펼친 선택(localStorage)이 있으면 그것을 따른다
  const narrowQuery = matchMedia('(min-width: 561px) and (max-width: 1024px)');
  let collapsed = narrowQuery.matches, userChoice = false;
  try { const saved = localStorage.getItem(storageKey); if (saved !== null) { collapsed = saved === 'true'; userChoice = true; } } catch { /* Storage is optional. */ }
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
    userChoice = true;
    try { localStorage.setItem(storageKey, String(collapsed)); } catch { /* Current view still works. */ }
  });
  let lastTab = null;
  const navTab = button => button.dataset.monitorView ? `monitor-${button.dataset.monitorView}` : button.dataset.tab;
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
  const BLOCKS = '.card, .ii-head, .ii-summary, #history-search, .hr-summary, #history-list, #history-detail, .acc-summary > div, .tr-head, .noc-bar, .noc-main > *, .noc-bottom > *, .lv-pane, .lv-chat';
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
  // ---------------------------------------------------------------- 목업 V6 표면 (표시 전용)
  const svg = (paths, cls) => `<svg aria-hidden="true" class="${cls}" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.7" viewBox="0 0 24 24">${paths}</svg>`;
  // 메뉴 묶음 머리 아이콘 (Feather/Lucide 형태, MIT · ISC): 품질 검사 = layers, 운영 = monitor, 관리 = settings
  const GROUP_ICONS = {
    '공정 관리': '<path d="m12 2 10 5-10 5L2 7z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/>',
    '인프라 운영': '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
    '관리': '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  };
  for (const label of nav.querySelectorAll('.sidebar-section-label')) {
    const icon = GROUP_ICONS[label.textContent.trim()];
    if (icon && !label.querySelector('svg')) label.insertAdjacentHTML('afterbegin', svg(icon, 'group-icon'));
  }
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
  // 창 크기 · 브라우저 확대가 바뀌어 좁은 폭에 들어가거나 벗어나면 기본값을 다시 적용 (사용자가 직접 고른 경우는 유지)
  // --console-header-height 를 실제 머리글 높이로 맞춘다 (토큰 60px 은 기본값, 실제는 64px 이상이고 글자 확대 · 줄바꿈으로 달라짐).
  // 사이드바 · 이력 상세 · 표 머리글 고정 위치가 이 값을 쓴다
  const topBar = document.querySelector('.console-header');
  // 대상 환경 표시: 조회 전용 STAGE 프록시(infra/local/stage-proxy.conf.template)만 /env.json 을 준다. DEV 는 404 → 표시 없음
  fetch('/env.json', {cache: 'no-store'}).then(r => r.ok ? r.json() : null).then(env => {
    if (!env?.target || !topBar) return;
    document.documentElement.dataset.env = env.target;
    const badge = document.createElement('span');
    badge.className = 'console-env'; badge.setAttribute('role', 'status');
    badge.textContent = env.label || env.target.toUpperCase();
    badge.title = `${env.label || env.target} · 이 화면의 API 는 ${env.target.toUpperCase()} 로 전달됩니다${env.read_only ? ' (조회만 허용, 상태 변경 요청은 프록시가 차단)' : ''}. DEV 로 돌아가려면 localhost:8080 으로 접속`;
    topBar.querySelector('.console-home')?.after(badge);
  }).catch(() => {});
  if (topBar && 'ResizeObserver' in window) new ResizeObserver(([e]) => {
    const h = Math.round(e.borderBoxSize?.[0]?.blockSize ?? topBar.getBoundingClientRect().height);
    if (h) document.documentElement.style.setProperty('--console-header-height', h + 'px');
  }).observe(topBar);
  narrowQuery.addEventListener('change', e => { if (userChoice) return; collapsed = e.matches; applySidebar(); });
  updateSession();
  placeIndicator(false);
  updatePageIcon();
})();
