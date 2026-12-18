// Presentation only: keep API calls, authorization and panel state in session.js.
(() => {
  const shell = document.getElementById('inspection-screen');
  const toggle = document.getElementById('toggle-sidebar');
  const header = document.querySelector('.console-header');
  const pages = {
    inspect: ['품질 검사', '이미지 검사', '생산라인 검사 결과 조회 및 수동 이미지 검사'],
    history: ['품질 검사', '검사 이력', '검사 결과와 작업자 최종 판단을 조회하고 조건별로 확인합니다.'],
    lines: ['운영', '생산라인 관리', '라인 등록 · 정지 · 재개 · 배정 현황을 관리합니다.'],
    monitor: ['운영', '모니터링', '검사 파이프라인 · 인프라 · 로그 상태를 확인합니다. 시계열 분석은 Grafana 단일 대시보드에서 봅니다.'],
    training: ['운영', '재학습', '모델 학습 요청과 진행 상태, 실행 이력을 확인합니다.'],
    invite: ['관리', '계정 관리', '기존 계정 관리와 작업자 초대 기능을 사용합니다.'],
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
    document.getElementById('sidebar-role-badge').textContent = /관리자|admin/i.test(role) ? 'ADMINISTRATOR' : 'OPERATOR';
    updatePage();
  }
  new MutationObserver(updatePage).observe(document.querySelector('.console-nav'), { subtree: true, attributes: true, attributeFilter: ['aria-pressed'] });
  new MutationObserver(updateSession).observe(shell, { attributes: true, attributeFilter: ['style'] });
  new ResizeObserver(() => document.documentElement.style.setProperty('--console-header-height', `${header.getBoundingClientRect().height}px`)).observe(header);
  window.addEventListener('session-ready', updateSession);
  applySidebar();
  updateSession();
})();
