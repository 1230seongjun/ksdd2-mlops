// Presentation only: keep API calls, authorization and panel state in session.js.
(() => {
  const shell = document.getElementById('inspection-screen');
  const toggle = document.getElementById('toggle-sidebar');
  const header = document.querySelector('.console-header');
  const pages = {
    inspect: ['품질 검사', '이미지 검사', '생산라인 검사 결과를 확인하고 판정이 필요한 이미지를 처리합니다. 수동 검사는 상단 버튼으로 엽니다.'],
    history: ['품질 검사', '검사 이력', '검사 결과와 작업자 최종 판단을 조회하고 조건별로 확인합니다.'],
    monitor: ['운영', '모니터링', '생산 공정 · 실행 인프라 · 비동기 검사 · 모델 운영을 한 화면에서 봅니다. 구성 요소를 누르면 상세가 열립니다.'],
    training: ['운영', '재학습', '운영 · 후보 모델, 학습 진행, 성능 비교와 실행 이력을 확인합니다. 학습은 [새 학습]에서 시작합니다.'],
    invite: ['관리', '계정 관리', '사용자 권한 · 계정 상태 · 생산라인 배정을 관리합니다. 계정 발급과 라인 설정은 오른쪽 위 버튼으로 엽니다.'],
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
  toggle.addEventListener('click', () => {
    collapsed = !collapsed;
    applySidebar();
    try { localStorage.setItem(storageKey, String(collapsed)); } catch { /* Current view still works. */ }
  });
  function updatePage() {
    const active = shell.querySelector('[data-tab][aria-pressed="true"]');
    if (!active || !pages[active.dataset.tab]) return;
    const [group, title, note] = pages[active.dataset.tab];
    document.getElementById('console-breadcrumb').textContent = `${group} / ${title}`;
    document.getElementById('console-page-title').textContent = title;
    document.getElementById('console-page-note').textContent = note;
  }
  function updateSession() {
    toggle.hidden = shell.style.display === 'none';
    const role = document.getElementById('profile-role').textContent;
    document.getElementById('sidebar-role-badge').textContent = /관리자|admin/i.test(role) ? '관리자' : '작업자';
    updatePage();
  }
  new MutationObserver(updatePage).observe(document.querySelector('.console-nav'), { subtree: true, attributes: true, attributeFilter: ['aria-pressed'] });
  new MutationObserver(updateSession).observe(shell, { attributes: true, attributeFilter: ['style'] });
  new ResizeObserver(() => document.documentElement.style.setProperty('--console-header-height', `${header.getBoundingClientRect().height}px`)).observe(header);
  window.addEventListener('session-ready', updateSession);
  // AI 분석 메뉴(llm-temp.js, 다른 담당자 코드)는 그대로 두고 표시만 다른 메뉴와 맞춘다: Brain Circuit 아이콘 + 접힘 시 아이콘만
  // 아이콘 경로: Lucide "brain-circuit" (ISC License)
  const aiTab = document.getElementById('llm-temp-tab');
  if (aiTab && !aiTab.querySelector('.nav-icon')) {
    const label = aiTab.textContent.trim() || 'AI 분석';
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
  applySidebar();
  updateSession();
})();
