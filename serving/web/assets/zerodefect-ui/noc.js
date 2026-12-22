// 통합 운영 관제 (관리자 모니터링 첫 화면, V8 최종 목업 배치). 기존 API 만 읽는다: /api/monitoring/overview · incidents · resources · kubernetes,
// /api/lines · /api/lines/feed, /api/models, /api/training/overview · jobs. 가상 데이터를 만들지 않고 0 · 미수집 · 조회 실패 · 오래됨 · 미연동을 나눈다.
// 배치: 머리 도구(환경 · 마지막 갱신 · 새로고침 · 활성 장애) → 핵심 지표 7칸 → [생산라인 · 2.5D 검사 흐름 60% | 비동기 파이프라인 토폴로지 · 선택 노드 상세 · 시계열 40%]
// → [실행 인프라 | 검사 모델 · MLOps | 활성 장애] → [처리량 추세 | Queue · E2E 추세 | 빠른 이동 · 시연 도구].
// 토폴로지 노드는 누르면 같은 화면에서 상세 · 시계열이 바뀌고, 심층 정보는 기존 상세 대화상자(Container Transform · 기존 상세 화면 DOM 재사용)로 연다.
// 시연 도구는 noc-demo.js (분리 배포). 시연 중에는 실제 값을 숨기고 가상 값만 '가상' 표시와 함께 보여 준다.
(() => {
  if (!window.ZeroDefectQuery || !window.ZeroDefectUI) return;
  const root = document.getElementById('noc-overview');
  if (!root || root.dataset.ready) return;
  root.dataset.ready = 'true';
  const {NA, $, num, secs, pct, time, bytes, rate, whenVisible} = ZeroDefectUI;
  // aria-* · data-* · role 은 속성으로, 나머지는 속성값(property)으로 넣는다
  const el = (tag, props = {}, ...children) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) if (k.includes('-') || k === 'role') n.setAttribute(k, v); else n[k] = v;
    n.append(...children.filter(c => c !== '' && c != null && c !== false));
    return n;
  };
  const TECH = window.ZeroDefectTech || {};
  const M = window.ZeroDefectMotion;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const night = () => document.documentElement.dataset.theme === 'night';
  const data = {recent: null, overview: null, incidents: null, resources: null, k8s: null, lines: null, models: null, training: null, jobs: null, alerts: null};
  const fresh = new Map();   // 출처별 마지막 성공 시각 · 실패 여부
  const trend = [];          // 이 화면을 연 뒤 받은 실제 값 (10초 간격, 최대 60개 = 10분)
  let sim = null;            // noc-demo.js 가 넣는 시뮬레이션 상태 (실제 값과 섞지 않는다)

  const SVGNS = 'http://www.w3.org/2000/svg';
  const sv = (tag, attrs = {}, ...kids) => { const e = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); e.append(...kids); return e; };
  const icon = d => { const s = sv('svg', {viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round'}); s.innerHTML = d; return s; };
  const ICON = {
    status: '<path d="M12 3 4 6v6c0 4.4 3.4 8 8 9 4.6-1 8-4.6 8-9V6Z"/><path d="m9 12 2 2 4-4"/>',
    intake: '<path d="m12 3 9 5-9 5-9-5Z"/><path d="m3 13 9 5 9-5"/>',
    rate: '<path d="M19 5 5 19"/><circle cx="7" cy="7" r="2.5"/><circle cx="17" cy="17" r="2.5"/>',
    review: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    queue: '<ellipse cx="12" cy="6" rx="7.5" ry="3"/><path d="M4.5 6v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3V6"/><path d="M4.5 12v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3v-6"/>',
    e2e: '<path d="M13 3 5 13.5h6L10 21l8-10.5h-6Z"/>',
    fail: '<path d="M12 3 4 6v6c0 4.4 3.4 8 8 9 4.6-1 8-4.6 8-9V6Z"/><path d="M12 8v5M12 16h.01"/>',
    refresh: '<path d="M20 11a8 8 0 0 0-14.3-4.9L4 8"/><path d="M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.3 4.9L20 16"/><path d="M20 20v-4h-4"/>',
    line: '<path d="M3 7h18M3 12h18M3 17h18"/>', info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
    infra: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9Z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/>', model: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9Z"/><path d="m4 7.5 8 4.5 8-4.5"/>',
    alert: '<path d="M12 4 2.5 20h19Z"/><path d="M12 10v4M12 17h.01"/>', check: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
    log: '<path d="M6 3h9l3 3v15H6Z"/><path d="M9 9h6M9 13h6M9 17h4"/>', grid: '<path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"/>',
    chart: '<path d="M4 20V10M10 20V4M16 20v-7M21 20H3"/>', cube: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9Z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/>',
    device: '<rect x="4" y="6" width="16" height="11" rx="2"/><path d="M9 21h6M12 17v4"/>', trend: '<path d="M3 17 9 11l4 4 8-8"/><path d="M15 7h6v6"/>',
  };
  const logo = slug => { const t = TECH[slug]; if (!t) return null;
    const svg = sv('svg', {viewBox: '0 0 24 24', 'aria-hidden': 'true'}), path = sv('path', {d: t.path, fill: t.hex});
    svg.append(path); return el('span', {className: 'noc-logo', title: t.title}, svg); };
  const logos = slugs => slugs?.length ? el('span', {className: 'noc-logos'}, ...slugs.map(logo).filter(Boolean)) : '';
  const STATE = {ok: '정상', warn: '지연 · 경고', fault: '장애', impact: '영향 의심', recovery: '복구 확인 중', neutral: '미수집', off: '미연동', idle: '처리 없음'};
  const STAGE_STATE = {normal: 'ok', delayed: 'warn', failed: 'fault', unavailable: 'neutral', disconnected: 'off'};
  const pill = (state, text) => el('span', {className: 'noc-pill', 'data-state': state}, el('i'), text || STATE[state]);
  const ago = ms => ms < 60000 ? `${Math.max(0, Math.round(ms / 1000))}초 전` : ms < 3600000 ? `${Math.round(ms / 60000)}분 전` : `${Math.round(ms / 3600000)}시간 전`;
  const hms = iso => new Date(iso).toLocaleTimeString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit'});
  const stamp = d => d.toLocaleString('sv-SE', {timeZone: 'Asia/Seoul', hour12: false}).replace('T', ' ');

  // ------------------------------------------------------------------ 골격
  // 머리 도구: 페이지 제목 줄 오른쪽(#console-page-tools)에 붙인다. 관제 화면이 보일 때만 보인다
  const envChip = el('span', {className: 'noc-env'});
  const updated = el('span', {className: 'noc-updated', 'aria-live': 'off'});
  const refreshBtn = el('button', {type: 'button', className: 'noc-icon-btn', 'aria-label': '지금 다시 조회', title: '지금 다시 조회'}, icon(ICON.refresh));
  const incChip = el('button', {type: 'button', className: 'noc-chip', 'data-key': 'incidents', textContent: '활성 장애 확인 중'});
  const simFlag = el('span', {className: 'noc-sim-flag', hidden: true, textContent: '시연 중 · 가상 값'});
  const headTools = el('div', {className: 'noc-head-tools', role: 'group', 'aria-label': '관제 상태'}, envChip, simFlag, el('span', {className: 'noc-head-sep'}), updated, refreshBtn, incChip);
  const pageTools = document.getElementById('console-page-tools');
  (pageTools || root).append(headTools);

  // 핵심 지표 7칸 (한 줄, 칸 사이 구분선). 기간 · 단위 · 분모를 각 칸에 적는다
  const bar = el('div', {className: 'noc-bar', id: 'noc-status', role: 'group', 'aria-label': '운영 상태 · 핵심 지표'});
  // 활성 장애 배너 (인프라 보기 맨 위): 열린 장애가 있으면 스크롤 없이 보인다. 누르면 아래 장애 상세로 이동 · 그 장애 선택
  const incBanner = el('div', {className: 'noc-inc-banner', role: 'status', 'aria-live': 'polite', hidden: true});

  // 생산라인 · 검사 흐름 (60%)
  const lineTabs = el('div', {className: 'noc-tabs', role: 'group', 'aria-label': '생산라인 선택'});
  const tabSlider = el('span', {className: 'noc-tab-slider', 'aria-hidden': 'true'});
  const lineCards = el('div', {className: 'noc-lines', role: 'group', 'aria-label': '생산라인 현황'});
  const procMode = el('span', {className: 'noc-tag'});
  const stage = el('div', {className: 'noc-stage'});
  const stations = el('div', {className: 'noc-stations'});
  const procNote = el('p', {className: 'noc-note'});
  // 단계별 실제 지표 (GET /api/lines/metrics, 저장된 값만). 단계 p95 는 서로 더하지 않는다 (E2E 는 접수→완료 실측 따로)
  const stageStrip = el('dl', {className: 'noc-stage-metrics', 'aria-label': '단계별 처리 지표 · 최근 10분'});
  const topoTag = el('span', {className: 'noc-tag', hidden: true});   // 시연 중에만 보인다
  const demoAnchor = el('div', {className: 'noc-demo-anchor', id: 'noc-demo-anchor'});
  // 개별 라인 선택 때만: 같은 검사 ID 의 STEP 01 원본 · STEP 02 이상 탐지 결과 · STEP 03 결함 분류 결과 (전체 라인에서는 개별 이미지를 그리지 않는다)
  const steps = el('section', {className: 'noc-steps', 'aria-labelledby': 'noc-steps-t', hidden: true});
  // 맥락 링크 (V5.1): 라인 경보(판정 대기 · 불량률, /api/alerts) → 알림 관리, 열린 시스템 장애(/api/monitoring/incidents) → 인프라 모니터링.
  // 목적지가 없는 권한(알림 관리 메뉴 숨김)이면 링크를 만들지 않는다 (죽은 링크 없음)
  const ctxBar = el('div', {className: 'noc-ctx', role: 'status', 'aria-live': 'polite', hidden: true});
  // 생산 KPI 4개(공통 패널 production.kpi)와 관리자 라인 설정은 제목 줄에 둔다. 다른 화면에 공정도를 빌려줄 때는 보이지 않는다 (CSS: #noc-view-line 안에서만)
  const kpiHost = el('div', {className: 'noc-prod-kpi'});
  const lineSettings = el('button', {type: 'button', className: 'secondary', id: 'open-line-settings', 'aria-haspopup': 'dialog', textContent: '라인 설정',
    onclick: e => window.ZeroDefectAccounts?.open(document.getElementById('line-settings-dialog'), e.currentTarget)});
  const procPanel = el('section', {className: 'noc-panel noc-proc', 'aria-labelledby': 'noc-proc-t'},
    el('div', {className: 'noc-panel-head'}, el('h4', {id: 'noc-proc-t', 'aria-level': '2'}, icon(ICON.intake), '생산라인 · 검사 흐름'), procMode, kpiHost, ctxBar, el('div', {className: 'noc-line-tools'}, lineTabs, lineSettings)),
    lineCards, stage, el('div', {className: 'noc-proc-foot'}, stageStrip, procNote, demoAnchor), steps);

  // 비동기 검사 파이프라인 (40%): 7개 노드 한 줄 + 선택 노드 상세 · 시계열
  const flow = el('ol', {className: 'noc-flow', 'aria-label': '비동기 검사 단계 (데이터 흐름 순서)'});
  const tDetail = el('div', {className: 'noc-tdetail', 'aria-live': 'polite', 'data-anchor': 'pipe.detail'});
  const tChart = el('div', {className: 'noc-tchart'});
  const topoPanel = el('section', {className: 'noc-panel noc-topo', 'aria-labelledby': 'noc-topo-t'},
    el('div', {className: 'noc-panel-head'}, el('h4', {id: 'noc-topo-t', 'aria-level': '2'}, icon(ICON.queue), '비동기 검사 파이프라인'), topoTag),
    flow, el('div', {className: 'noc-tbody'}, tDetail, tChart));

  // 하단 1행
  const infraRows = el('div', {className: 'noc-rows', role: 'list'});
  const infraEnv = el('small', {className: 'noc-panel-sub'});
  const infraPanel = el('section', {className: 'noc-panel noc-infra', 'aria-labelledby': 'noc-infra-t'},
    el('div', {className: 'noc-panel-head'}, el('h4', {id: 'noc-infra-t', 'aria-level': '2'}, icon(ICON.infra), '실행 인프라'), infraEnv), infraRows);
  const mlRows = el('div', {className: 'noc-rows', role: 'list'});
  const mlPanel = el('section', {className: 'noc-panel noc-ml', 'aria-labelledby': 'noc-ml-t'},
    el('div', {className: 'noc-panel-head'}, el('h4', {id: 'noc-ml-t', 'aria-level': '2'}, icon(ICON.model), '검사 모델 · MLOps'), el('small', {className: 'noc-panel-sub', textContent: '자동 승격 · 롤백 없음'})), mlRows);
  const incBody = el('div', {className: 'noc-inc-body'});
  const incPanel = el('section', {className: 'noc-panel noc-incidents', 'aria-labelledby': 'noc-inc-t'},
    el('div', {className: 'noc-panel-head'}, el('h4', {id: 'noc-inc-t', 'aria-level': '2'}, icon(ICON.alert), '활성 장애'),
      el('button', {type: 'button', className: 'noc-link', 'data-key': 'incidents', textContent: '장애 이력 ›'})), incBody);

  // 하단 2행
  const trendT = el('section', {className: 'noc-panel noc-trend', 'aria-labelledby': 'noc-tt-t'});
  const trendQ = el('section', {className: 'noc-panel noc-trend', 'aria-labelledby': 'noc-tq-t'});
  const trendE = el('section', {className: 'noc-panel noc-trend', 'aria-labelledby': 'noc-te-t'});
  // 인프라 개요(팔각형 · 인스턴스) · 장애 원인/영향/정상화: 공통 패널 (LLM 화면에서도 같은 키로 그린다)
  const ovHost = el('div', {className: 'noc-ov-host'}), incHost = el('div', {className: 'noc-inc-host'});
  const healthHost = el('div', {className: 'noc-health-host'}), resourceHost = el('div', {className: 'noc-resource-host'});
  // 하단 '빠른 이동' 패널은 없앴다: 각 정보(라인 · 장비 · 결과 · 추세 · 판정 대기)의 상세에서 관련 화면으로 바로 간다. 시연 도구 자리는 공정 패널 아래

  // 보기 3개: 생산라인 (기본) · 실행 인프라 · 장애 및 성능. 보이는 보기의 조회만 돌고, 머리 KPI 조회는 공통
  // 보기 2개 = 사이드바 메뉴 2개 (생산라인 모니터링 · 인프라 모니터링, session.js 의 data-monitor-view). 화면 안 탭은 두지 않는다.
  // 보이는 보기의 조회 · 그리기만 돈다. 머리 KPI(bar)는 인프라 보기에서만, 생산라인 보기는 공통 패널(monitor-panels.js)의 생산 KPI 를 쓴다
  const VIEWS = ['line', 'infra', 'ops'];
  const menuView = document.querySelector('[data-monitor-view][aria-pressed="true"]')?.dataset.monitorView;
  let view = VIEWS.includes(menuView) ? menuView : 'line';
  const trendHost = el('div'), pendHost = el('div');
  const viewBox = {
    line: el('div', {className: 'noc-view noc-view-line', id: 'noc-view-line'}, procPanel, el('div', {className: 'noc-prod-row'}, trendHost, pendHost)),
    infra: el('div', {className: 'noc-view', id: 'noc-view-infra'}),
    ops: el('div', {className: 'noc-view ops', id: 'noc-view-ops'}),
  };
  // 인프라 보기 6구역 (infra-view.js). 상태 띠 · 활성 경보 · 장애는 구역과 무관하게 위에 둔다. 안 보이는 구역의 패널은 조회하지 않는다
  const AREAS = [['sum', '요약'], ['node', '노드'], ['svc', '서비스 · 파드'], ['pipe', '검사 파이프라인'], ['store', '저장소 · 네트워크'], ['incident', '장애 · 이벤트']];
  const hosts = {}, slot = key => (hosts[key] ||= el('div'));
  const areaBox = {sum: [slot('infra.focus'), slot('infra.flow'), ovHost, slot('infra.coverage')], node: [slot('infra.nodes'), resourceHost], svc: [slot('infra.workloads'), slot('infra.components')],
    pipe: [el('div', {className: 'noc-main noc-main-solo'}, topoPanel), el('div', {className: 'noc-row1 noc-row-charts'}, trendT, trendQ, trendE)], store: [slot('infra.storage'), slot('infra.network')], incident: [incHost, slot('infra.events')]};
  let area = 'sum';
  const areaTabs = el('div', {className: 'iv-tabs', role: 'tablist', 'aria-label': '인프라 구역'}, ...AREAS.map(([k, name]) => el('button', {type: 'button', role: 'tab', id: `iv-tab-${k}`, 'aria-controls': `iv-area-${k}`, 'data-area-tab': k, textContent: name, onclick: () => setArea(k)})));
  const areaPanels = Object.fromEntries(AREAS.map(([k]) => [k, el('div', {className: 'iv-area', id: `iv-area-${k}`, role: 'tabpanel', 'aria-labelledby': `iv-tab-${k}`}, ...areaBox[k])]));
  function setArea(k, focus = false) {
    if (!areaPanels[k]) return;
    area = k;
    for (const [key] of AREAS) { areaPanels[key].hidden = key !== k; const b = areaTabs.querySelector(`[data-area-tab="${key}"]`); b.setAttribute('aria-selected', String(key === k)); b.tabIndex = key === k ? 0 : -1; if (focus && key === k) b.focus(); }
  }
  areaTabs.addEventListener('keydown', e => {
    const step = {ArrowRight: 1, ArrowLeft: -1}[e.key], i = AREAS.findIndex(([k]) => k === area), n = e.key === 'Home' ? 0 : e.key === 'End' ? AREAS.length - 1 : step ? (i + step + AREAS.length) % AREAS.length : -1;
    if (n >= 0) { e.preventDefault(); setArea(AREAS[n][0], true); }
  });
  viewBox.infra.append(bar, healthHost, incBanner, areaTabs, ...Object.values(areaPanels));
  setArea('sum');
  // 문제 · 장애 → 해당 구역. OPS 화면에서 누르면 인프라 보기로 옮긴 뒤 연다
  function goIssue(x) {
    if (view !== 'infra') document.querySelector('[data-monitor-view="infra"]:not([hidden])')?.click();
    setArea(x.incident ? 'incident' : x.tab || 'sum');
    if (x.incident) infraPanels[1]?.update({incident: String(x.incident)});
    requestAnimationFrame(() => areaTabs.scrollIntoView({behavior: reduce.matches ? 'auto' : 'smooth', block: 'start'}));
  }
  // 공통 패널: 라인 선택(selLine)을 외부 옵션으로 넘긴다. 같은 패널을 LLM 화면 등 다른 컨테이너에도 붙일 수 있다
  const P = window.ZeroDefectMonitorPanels;
  const prodPanels = P ? [P.render('production.kpi', kpiHost, {compact: true}), P.render('production.quality-trend', trendHost), P.render('production.pending', pendHost)] : [];
  // 개요 영역 → 기존 상세(대화상자). 실행 인프라 행 목록은 개요 패널로 대신하고 상세 진입은 그대로 둔다
  const AREA_DETAIL = {line: 'lines', svc: 'web', pipe: 'consumer', model: 'model', node: 'nodes', store: 'storage', net: 'network', incident: 'incidents', obs: 'observe', deploy: 'registry'};
  const infraPanels = P ? [P.render('infra.overview', ovHost, {onDetail: a => openDetail(AREA_DETAIL[a] || 'observe')}), P.render('infra.incidents', incHost)] : [];
  if (P) { P.render('infra.alert-health', healthHost); P.render('infra.system-resources', resourceHost, {onDetail: a => openDetail(a)}); }
  if (P?.register) {
    for (const key of ['infra.focus', 'infra.flow', 'infra.nodes', 'infra.workloads', 'infra.components', 'infra.storage', 'infra.network', 'infra.events', 'infra.coverage']) P.render(key, hosts[key], {onGo: goIssue});
    buildOps();
  }
  // OPS 통합 관제 (ops-console.js): 큰 글자 상시 표시용. 전체 화면이면 메뉴 · 머리줄을 숨긴다. 로그인 · 권한은 다른 화면과 같다
  function buildOps() {
    const full = el('button', {type: 'button', className: 'secondary', id: 'ops-full', textContent: '전체 화면'});
    const put = (key, cls, opts = {}) => { const box = el('div', {className: cls}); P.render(key, box, {onGo: goIssue, ...opts}); return box; };
    viewBox.ops.append(el('div', {className: 'ops-tools'}, full), put('ops.status', 'ops-w3'),
      el('div', {className: 'ops-grid'}, put('infra.focus', 'ops-w3', {limit: 4}), put('ops.lines', 'ops-w3'), put('infra.flow', 'ops-w3'), put('ops.trend', 'ops-w2', {trend: () => opsTrend()}), put('ops.core', 'ops-w1'),
        el('div', {className: 'ops-w2 ops-stack'}, put('ops.model', '', {onTraining: () => { leaveFull(); document.querySelector('[data-tab="training"]')?.click(); }}), put('ops.automation', '')), put('ops.events', 'ops-w1')));
    const leaveFull = () => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); };
    const sync = () => { const on = !!document.fullscreenElement && view === 'ops' && !root.closest('[hidden]'); document.documentElement.toggleAttribute('data-ops-full', on); full.textContent = on ? '전체 화면 끝내기' : '전체 화면'; };
    full.addEventListener('click', () => { if (document.fullscreenElement) leaveFull(); else document.documentElement.requestFullscreen?.().catch(() => { window.ZeroDefectToast?.show({level: 'warning', title: '전체 화면을 열 수 없음', text: '브라우저가 전체 화면을 막았습니다.'}); }); });
    document.addEventListener('fullscreenchange', sync);
    document.addEventListener('zerodefect:monitor-menu', () => setTimeout(sync, 0));
    new MutationObserver(sync).observe(document.getElementById('panel-monitor'), {attributes: true, attributeFilter: ['hidden']});
  }
  const opsTrend = () => {
    const pts = trend.slice(-60); if (pts.length < 2) return null;
    const one = (title, series, unit) => el('div', {className: 'ops-chart'}, el('div', {className: 'noc-chart-head'}, el('b', {textContent: title}), el('div', {className: 'noc-legend'}, ...series.map(s => el('span', {className: s.cls}, el('i'), `${s.label} (${unit})`)))), chart(pts, series, {unit, w: 560, h: 130}));
    return el('div', {className: 'ops-charts'}, one('처리량', [{field: 'intake', label: '접수', cls: 's1'}, {field: 'done', label: '완료', cls: 's2'}], '건/분'), one('대기', [{field: 'queue', label: '대기', cls: 's3'}, {field: 'unacked', label: '처리 중', cls: 's1'}], '건'), el('p', {className: 'noc-note', textContent: `화면을 연 뒤 10초마다 받은 값 ${pts.length}개`}));
  };
  // 다른 화면(분석 LLM 탭)에 빌려준 그림: 보기 이름 → 돌려놓기. 빌려준 동안은 이 화면이 숨겨져 있어도 그 보기의 조회 · 그리기를 계속한다
  const lent = new Map();
  let lentLines = null;   // 빌려준 화면에서 보일 라인 카드 (null = 전부)
  const onScreen = v => (v ? lent.has(v) : lent.size > 0) || !root.hidden && !root.closest('[hidden]') && (!v || view === v);
  function setView(k) {
    view = VIEWS.includes(k) ? k : 'line';
    for (const v of VIEWS) viewBox[v].hidden = v !== view;
    syncViews?.(); render();
  }
  document.addEventListener('zerodefect:monitor-menu', e => setView(e.detail));
  // 단계 지표: 생산라인 보기가 보일 때만 구독 (공통 패널과 같은 조회 · 같은 스냅샷)
  let stageWatch = null, stageData = null, stageState = 'loading';
  const watchStage = () => P && onScreen('line')
    ? P.watch('metrics', {line: selLine.startsWith('sim-') ? 'all' : selLine, trendMinutes: 60}, (d, st) => { stageData = d; stageState = st; render(); }) : null;
  function renderStageStrip() {
    const m = stageData?.stages, ms = v => v == null ? '미수집' : `${Math.round(v)} ms`, sec = v => v == null ? '미수집' : `${v < 10 ? v.toFixed(1) : Math.round(v)}초`;
    const item = (anchor, k, v, sub) => el('div', {'data-anchor': anchor}, el('dt', {textContent: k}), el('dd', {textContent: v}), el('small', {textContent: sub}));
    // 단계별 p95 는 장비 아래 카드(stationMetric)에 있고, 이 줄은 접수 → 완료 실측 E2E 하나만 (단계 p95 의 합이 아님)
    void ms;
    const items = sim ? [item('stage.note', '전체 지연', '시연 중', '실제 값 숨김')] : !m ? [item('stage.note', '전체 지연', stageState === 'failed' ? '조회 실패' : '불러오는 중', '')] : [
      item('stage.e2e', '전체 E2E (접수 → 완료)', sec(m.e2e?.p95_seconds), m.e2e ? `p95 · ${m.e2e.count}건 · 단계 p95 의 합 아님` : '비동기 접수 기록 없음 · 미수집')];
    if (unchanged(stageStrip, JSON.stringify(m), stageState, sim)) return;
    stageStrip.replaceChildren(...items);
    stageStrip.title = `최근 ${stageData?.window_minutes ?? 10}분 · 1차 · 2차 = 결과 테이블의 추론 시간, 접수 · 전체 = 비동기 작업 시각 (inspection_jobs). 정상 판정은 2차를 호출하지 않는다 (run_inference.py)`;
  }
  root.replaceChildren(viewBox.line, viewBox.infra, viewBox.ops);

  // 상세 대화상자 + 기존 상세 화면 보관함 (숨김. 보관함 안에서는 기존 조회가 멈춘다)
  const store = el('div', {id: 'noc-store', hidden: true});
  const dTitle = el('h3', {id: 'noc-detail-title'}), dKicker = el('small', {id: 'noc-detail-kicker'});
  const dClose = el('button', {type: 'button', className: 'secondary', textContent: '닫기'});
  const dSummary = el('div', {className: 'noc-d-summary'}), dRelated = el('nav', {className: 'noc-d-related', 'aria-label': '연결된 구성 요소'}), dBody = el('div', {className: 'noc-d-body'});
  const dialog = el('dialog', {className: 'noc-detail', id: 'noc-detail', 'aria-labelledby': 'noc-detail-title'},
    el('div', {className: 'noc-d-head'}, el('div', {}, dKicker, dTitle), dClose), el('div', {className: 'noc-d-content'}, dSummary, dRelated, dBody));
  root.after(store);
  document.body.append(dialog);
  const SECTIONS = ['pipeline-monitor', 'infra-monitor', 'log-monitor', 'incident-monitor', 'admin-monitor-dashboard'];
  for (const id of SECTIONS) { const s = document.getElementById(id); if (s) { const h = s.hidden; s.hidden = true; store.append(s); s.hidden = h; } }   // hidden 변경으로 이미 돌던 기존 조회를 멈춘다 (보관함 이동만으로는 감지되지 않음)
  document.getElementById('panel-monitor').classList.add('noc-ready');
  document.dispatchEvent(new Event('zerodefect:monitor-layout'));   // 보관함으로 옮긴 Grafana iframe 을 뗀다

  // ------------------------------------------------------------------ 상태 계산
  // 서버 observability.py 의 WAIT_LIMIT · FAIL_LIMIT (alert-rules.yml PipelineWaitTooLong · PipelineFailureRateHigh) 와 같은 값. 바꿀 때 함께 바꾼다
  const WAIT_LIMIT = 60, FAIL_LIMIT = 0.2;
  // 모델 서버 단계: 서버 판단은 /predict 지표만 봐서 비동기 검사(/infer)만 있을 때 '지표 없음(unavailable)'이 된다.
  // 모델 서버 수집 대상이 응답(up)하면 건강은 정상으로 보고 성능 지표 미계측을 사유로 남긴다 (원본 응답은 바꾸지 않고 새 객체로)
  // TX15: /infer 계측 후에는 서버가 infer_* 로 판단하므로 이 보정은 구 버전 API(지표 없음)에서만 작동한다
  let stagesSrc = null, stagesOut = [];
  const stages = () => {
    const src = data.overview?.pipeline?.status === 'ok' ? data.overview.pipeline.stages : null;
    if (src === stagesSrc) return stagesOut;
    const mt = (data.overview?.prometheus?.targets || []).find(t => /model/.test(t.job || ''));
    stagesSrc = src; stagesOut = (src || []).map(x => x.id === 'model' && x.status === 'unavailable' && mt?.health === 'up'
      ? {...x, status: 'normal', reasons: ['응답 정상 (Prometheus up)', '비동기 검사 /infer 처리 지표 미계측 · 성능은 저장된 추론 기록 p95'], derived: true} : x);
    return stagesOut;
  };
  const stageOf = id => stages().find(s => s.id === id);
  const openIncidents = () => data.incidents?.incidents || [];
  const k8s = () => data.overview?.environment === 'kubernetes';
  // 실제 상태: 장애 기록 대상 → fault(확인된 장애), 장애 기록의 영향 단계 → impact(영향 의심). 시뮬레이션 중이면 시뮬레이션 상태만 쓴다
  function stateOf(key, base) {
    if (sim) return sim.state(key) || (base === 'off' || base === 'neutral' ? base : 'ok');
    const inc = openIncidents();
    if (inc.some(i => i.stage === key || i.target?.id === key)) return 'fault';
    if (base === 'fault' || base === 'warn') return base;
    if (inc.some(i => (i.impact?.stages || []).includes(key))) return 'impact';
    return base;
  }

  // 노드: key 는 상세 · 경로 강조 · 시연 상태가 함께 쓰는 식별자. 같은 key 는 같은 DOM 노드를 다시 쓴다 (포커스 유지)
  const NODES = new Map();
  function holder(key, cls, onClick) {
    let b = NODES.get(key);
    if (!b) { b = el('button', {type: 'button', className: cls}); b.dataset.key = key; b.addEventListener('click', () => onClick(key, b)); NODES.set(key, b); }
    return b;
  }
  // 같은 노드를 같은 내용으로 다시 그리지 않는다: 조회 결과가 올 때마다 전체 화면을 다시 그리므로(render),
  // 값이 그대로인 행 · 노드까지 자식을 새로 만들어 스타일 · 레이아웃이 반복되던 비용을 없앤다 (측정: 5초에 행 22회 재생성)
  // 자식 순서가 같으면 다시 붙이지 않는다 (같은 노드를 replaceChildren 하면 목록 전체 레이아웃이 다시 일어남)
  const place = (box, ...items) => { items = items.filter(Boolean); if (box.children.length !== items.length || items.some((x, i) => box.children[i] !== x)) box.replaceChildren(...items); };
  const unchanged = (node, ...parts) => { const sig = JSON.stringify(parts); if (node.__sig === sig) return true; node.__sig = sig; return false; };
  // 공정 장치 카드 (그림 아래 정보, 누르면 상세)
  function station(key, {title, sub, base = 'neutral', note, metric, step}) {
    const b = holder(key, 'noc-station', openDetail), state = stateOf(key, base);
    if (step) b.dataset.step = step;
    if (unchanged(b, title, sub, state, note, metric, step)) return b;
    b.dataset.state = state;
    b.replaceChildren(step ? el('span', {className: 'noc-st-step', textContent: `${Number(step)}단계`}) : '', el('b', {textContent: title}), sub ? el('small', {textContent: sub}) : '',
      metric ? el('span', {className: 'noc-st-metric', 'data-anchor': metric.anchor, title: metric.title || ''}, el('strong', {textContent: metric.value}), el('small', {textContent: metric.sub})) : '', pill(state, note));
    b.setAttribute('aria-label', `${title}${sub ? ' · ' + sub : ''}: ${note || STATE[state]} — 상세 열기`);
    return b;
  }
  // 하단 압축 행 (이름 · 상태 · 실제 값 2~3개)
  function row(key, {title, tech, glyph, base = 'neutral', note, cells = [], hint}) {
    if (sim) { cells = ['시연 중 · 실제 값 숨김']; hint = '시연 중에는 이 행의 실제 값을 표시하지 않습니다 (가상 상태와 섞지 않음)'; note = undefined; }
    const b = holder(key, 'noc-row', openDetail), state = stateOf(key, base);
    if (unchanged(b, title, tech, glyph, state, note, cells, hint)) return b;
    b.dataset.state = state; b.setAttribute('role', 'listitem');
    b.replaceChildren(el('span', {className: 'noc-row-name'}, tech?.length ? logos(tech) : glyph ? el('span', {className: 'noc-glyph'}, icon(glyph)) : '', el('b', {textContent: title})),
      pill(state, note), el('span', {className: 'noc-row-cells'}, ...cells.filter(Boolean).slice(0, 3).map(c => el('span', {className: 'noc-row-cell', textContent: c}))));
    b.title = [title, ...cells.filter(Boolean), hint].filter(Boolean).join(' · ');
    b.setAttribute('aria-label', `${title}: ${note || STATE[state]}${cells.length ? ' · ' + cells.join(' · ') : ''} — 상세 열기`);
    return b;
  }

  // ------------------------------------------------------------------ 머리 도구 · 핵심 지표
  function renderHead() {
    const env = data.overview?.environment, inc = openIncidents();
    // 1초마다 불리므로 바뀐 경우에만 DOM 을 건드린다 (같은 값 재설정도 스타일 재계산을 부른다)
    if (!unchanged(envChip, env, k8s())) envChip.replaceChildren(logo(k8s() ? 'kubernetes' : 'podman') || '', k8s() ? 'Kubernetes' : env ? 'DEV · Podman' : '환경 확인 중');
    const failing = [...fresh].filter(([, f]) => f.failed).map(([name]) => name);
    const last = Math.max(0, ...[...fresh.values()].map(f => f.at || 0)), age = last ? Date.now() - last : null;
    const live = failing.length ? 'fail' : age > 30000 ? 'stale' : last ? 'live' : '';
    if (updated.dataset.live !== live) updated.dataset.live = live;
    if (!unchanged(updated, last, failing, age > 30000 ? Math.floor(age / 1000) : 0)) updated.replaceChildren(el('small', {textContent: '최근 업데이트'}), el('b', {textContent: last ? stamp(new Date(last)) : '수집 전'}),
      failing.length ? el('small', {className: 'bad', textContent: `${failing.length}건 조회 실패`, title: `조회 실패: ${failing.join(' · ')}`}) : age > 30000 ? el('small', {className: 'warn', textContent: `지연 · ${ago(age)}`}) : '');
    const n = sim ? sim.active() : data.incidents ? inc.length : null;
    const failed = !sim && !!fresh.get('장애')?.failed;
    const text = failed ? (n == null ? '조회 실패' : `조회 실패 · 이전 ${n}건`) : n == null ? '—' : `${n}건`;
    if (unchanged(incChip, n, failed, text, !!sim, inc.map(i => i.severity))) { if (simFlag.hidden !== !sim) simFlag.hidden = !sim; return; }
    incChip.dataset.state = n == null || failed && !n ? 'neutral' : n ? (sim ? 'fault' : inc.some(i => i.severity === 'critical') ? 'fault' : 'warn') : 'ok';
    incChip.replaceChildren(el('i'), '활성 장애 ', el('b', {textContent: text}), sim ? ' (가상)' : '');
    incChip.setAttribute('aria-label', `활성 장애 ${text}${sim ? ' (시연 · 가상)' : ''} — 장애 상세 열기`);
    if (simFlag.hidden !== !sim) simFlag.hidden = !sim;
  }
  function renderIncBanner(inc) {
    if (sim || !inc.length) { if (!incBanner.hidden) incBanner.hidden = true; return; }
    if (unchanged(incBanner, inc.map(i => [i.id, i.severity, i.status, i.title, i.started_at]))) { incBanner.hidden = false; return; }
    const sorted = inc.slice().sort((a, b) => (b.severity === 'critical') - (a.severity === 'critical') || Date.parse(b.started_at) - Date.parse(a.started_at));
    incBanner.dataset.state = sorted.some(i => i.severity === 'critical') ? 'fault' : 'warn';
    incBanner.replaceChildren(el('b', {}, icon(ICON.alert), `활성 장애 ${inc.length}건`),
      ...sorted.slice(0, 3).map(i => el('button', {type: 'button', className: 'noc-inc-banner-item', onclick: () => goIssue({incident: String(i.id)})},
        el('span', {className: 'noc-pill', 'data-state': i.severity === 'critical' ? 'fault' : 'warn'}, el('i'), i.severity === 'critical' ? '심각' : '경고'),
        el('strong', {textContent: i.title}), el('small', {textContent: `${stamp(new Date(i.started_at))} 시작 · ${i.stage_label || i.stage || ''}${i.impact?.stages?.length ? ' · 영향 ' + i.impact.stages.join(', ') : ''}`}))),
      inc.length > 3 ? el('small', {textContent: `외 ${inc.length - 3}건`}) : '');
    incBanner.hidden = false;
  }
  function renderBar() {
    renderHead();
    const sts = stages(), inc = openIncidents();
    let state = 'neutral', head = '상태 확인 중', why = '장애 기록 · 파이프라인 단계 기준';
    if (sim) { state = sim.overall(); head = sim.headline(); why = '시연 · 실제 상태 아님'; }
    else if (data.overview) {
      // Kubernetes 환경에서는 노드 응답 없음 · 준비된 파드 없음도 함께 본다 (Prometheus 응답만으로 '정상'이라고 하지 않게)
      const cluster = window.ZeroDefectInfraView?.issues({k8s: data.k8s}) || [];
      const critical = inc.some(i => i.severity === 'critical') || sts.some(s => s.status === 'failed') || cluster.some(x => x.sev === 'fault');
      const warning = inc.length || sts.some(s => s.status === 'delayed') || cluster.length;
      const incomplete = data.overview.pipeline?.status !== 'ok' || !sts.length ||
        sts.some(s => ['unavailable', 'disconnected'].includes(s.status)) || !data.incidents ||
        fresh.get('파이프라인')?.failed || fresh.get('장애')?.failed;
      state = critical ? 'fault' : warning ? 'warn' : incomplete ? 'neutral' : 'ok';
      head = critical ? '장애 · 대응 필요' : warning ? '경고 · 확인 필요' : incomplete ? '상태 확인 필요' : '정상 운영';
      if (incomplete) why = '일부 지표 또는 장애 기록 미확인';
      if (cluster.length) why = `${cluster[0].where} ${cluster[0].what}${cluster.length > 1 ? ` 외 ${cluster.length - 1}건` : ''}`;
    } else if (fresh.get('파이프라인')?.failed) head = '상태 조회 실패';
    // 실데이터 KPI 색: 화면이 임계치를 따로 두지 않고 서버 판단을 그대로 쓴다 (observability.build_pipeline 단계 상태 · alerts 불량률 경보).
    // 근거가 없거나(미수집 · 조회 실패) 판단 결과가 정상이면 색을 올리지 않는다
    const stageOf = id => sts.find(s => s.id === id);
    const toneOf = s => s?.status === 'failed' ? 'fault' : s?.status === 'delayed' ? 'warn' : '';
    const basis = s => s && toneOf(s) && s.reasons?.length ? `서버 판단: ${s.reasons.join(' · ')}` : '';
    const cell = (glyph, label, value, sub, tone = '', tip = '') => el('div', {className: 'noc-kpi', 'data-tone': tone, title: [label, sub, tip].filter(Boolean).join(' · ')},
      el('span', {className: 'noc-kpi-icon'}, icon(glyph)), el('span', {className: 'noc-kpi-text'}, el('small', {textContent: label}), el('b', {textContent: value}), sub ? el('small', {className: 'noc-kpi-sub', textContent: sub}) : ''));
    const p = data.overview?.pipeline, k = p?.status === 'ok' ? p.kpis : null, w = k?.window_minutes;
    // V5 인프라 KPI 6칸 (Golden Signals): 서비스 가용성(Errors · 응답) · 활성 장애 · E2E p95(Latency) · 처리량(Traffic) · 처리 실패율(Errors) · Queue 대기(Saturation).
    // 불량률 · 판정 대기는 생산 지표라 생산라인 모니터링에만 둔다. 수집 실패를 0 으로 보이지 않는다
    const targets = data.overview?.prometheus?.targets || [];
    const core = targets.filter(t => /defectcatch-api|inspection-consumer|inspection-publisher|model-server|rabbitmq/.test(t.job || ''));
    const coreUp = core.filter(t => t.health === 'up').length, coreDown = core.filter(t => t.health === 'down');
    const status = el('div', {className: 'noc-kpi noc-kpi-state', 'data-state': !core.length ? 'neutral' : coreDown.length ? 'fault' : state === 'ok' ? 'ok' : state},
      el('span', {className: 'noc-kpi-icon'}, icon(ICON.status)), el('span', {className: 'noc-kpi-text'}, el('small', {textContent: '서비스 가용성'}),
        el('b', {}, el('i'), !core.length ? (fresh.get('파이프라인')?.failed ? '조회 실패' : '미수집') : coreDown.length ? `${coreDown.length}개 응답 없음` : head),
        el('small', {className: 'noc-kpi-sub', textContent: core.length ? `핵심 서비스 ${coreUp} / ${core.length} 응답${state === 'ok' && !coreDown.length ? '' : ` · ${why}`}` : why})));
    status.title = `서비스 가용성 · API · Publisher · Consumer · Model Server · RabbitMQ 수집 대상 응답(Prometheus up) 기준 · API 요청 5xx 비율 · 지연은 인프라 › 서비스 영역 상세 (요청 성공률과 다른 값)${coreDown.length ? ' · 응답 없음: ' + coreDown.map(t => t.job).join(', ') : ''}`;
    let cells;
    if (sim) cells = sim.kpis().map(([l, v, sub, tone], i) => cell([ICON.intake, ICON.rate, ICON.review, ICON.queue, ICON.e2e, ICON.fail][i] || ICON.intake, l, v, `${sub} · 가상`, tone));
    else {
      const incFailed = !!fresh.get('장애')?.failed;
      const incCell = cell(ICON.alert || ICON.fail, '활성 장애', !data.incidents ? (incFailed ? '조회 실패' : '—') : `${inc.length}건`,
        !data.incidents ? '장애 기록 미확인' : inc.length ? `심각 ${inc.filter(i => i.severity === 'critical').length} · 경고 ${inc.filter(i => i.severity !== 'critical').length}` : '장애 기록 기준',
        !data.incidents ? 'neutral' : inc.some(i => i.severity === 'critical') ? 'fault' : inc.length ? 'warn' : '', '열린 장애 기록(incidents) · 상세는 아래 장애 원인 · 영향 · 정상화');
      if (!k) {
        const na = !p ? (fresh.get('파이프라인')?.failed ? '조회 실패' : '불러오는 중') : '미수집';
        cells = [incCell, cell(ICON.e2e, 'E2E 검사 p95', na, p?.reason || '', 'neutral'), cell(ICON.intake, '검사 처리량', na, '', 'neutral'),
          cell(ICON.fail, '처리 실패율', na, '', 'neutral'), cell(ICON.queue, 'Queue 대기', na, '', 'neutral')];
      } else cells = [incCell,
        cell(ICON.e2e, 'E2E 검사 p95', secs(k.e2e_p95_seconds, '완료 없음'), `p50 ${secs(k.e2e_p50_seconds, '—')} · 최근 ${w}분`, k.e2e_p95_seconds == null ? 'neutral' : toneOf(stageOf('result')),
          [`접수 → 결과 저장 · 최근 ${w}분`, basis(stageOf('result')) || 'E2E 자체 임계치 없음 · 결과 단계 상태를 따름'].join(' · ')),
        cell(ICON.intake, '검사 처리량', `${num(k.throughput_per_min)} 건/분`, `접수 ${num(k.intake_per_min)} · 완료 ${num(k.completed, 0)}건`, '', `최근 ${w}분 · 접수 ${num(k.submitted, 0)} / 완료 ${num(k.completed, 0)}`),
        cell(ICON.fail, '처리 실패율', pct(k.failure_rate, 1, '처리 없음'), `최근 ${w}분 · 실패 ${num(k.failed, 0)}건`, k.failure_rate == null ? 'neutral' : k.failure_rate > FAIL_LIMIT ? 'fault' : '', '작업 처리 실패 (재시도 후 FAILED) · 불량률과 별개'),
        cell(ICON.queue, 'Queue 대기', `${num(k.queue_ready, 0)}건`, `처리 중 ${num(k.queue_unacked, 0)} · 최장 ${k.oldest_wait_seconds === 0 ? '없음' : secs(k.oldest_wait_seconds)}`,
          toneOf(stageOf('queue')) || (k.oldest_wait_seconds > WAIT_LIMIT ? 'warn' : ''),
          ['RabbitMQ Ready · Unacked · 가장 오래 기다린 작업', basis(stageOf('queue')), k.oldest_wait_seconds > WAIT_LIMIT ? `최장 대기 ${WAIT_LIMIT}초 초과 (서버 지연 기준)` : ''].filter(Boolean).join(' · '))];
    }
    renderIncBanner(inc);
    bar.dataset.state = state;
    bar.replaceChildren(status, ...cells);
  }

  // ------------------------------------------------------------------ 생산라인 선택 · 카드
  // 'all' = 허용된 전체 라인 (피드를 라인 조건 없이 조회). 개별 라인은 그 라인의 기록만. 등록 · 활성 · 수신 · 설비 상태를 섞지 않는다:
  // 목록 = 서버의 활성 등록 라인(+ 등록 없이 기록만 있는 라인), 상태 = 최근 수신 기록 기준(설비 · PLC 미연동)
  let selLine = 'all';
  // 라인 수신 상태 (/api/lines state): 최근 silent_after_seconds 안에 접수 또는 완료 기록이 있으면 running. 개별 검사가 '진행 중'이라는 뜻이 아니라서
  // V5 부터 '수신 중' 대신 '최근 수신'으로 부른다. 검사 작업 진행(대기 · 검사 중 · 실패)은 jobs 로 따로 보여 준다
  const lineState = l => l.state === 'stopped' ? ['warn', '정지'] : l.state === 'running' ? ['ok', '최근 수신'] : ['idle', '수신 없음'];
  // 검사 작업 상태 (/api/lines jobs, inspection_jobs): queued = PENDING · QUEUED, running = RUNNING(임대 중), retry = RETRY_WAIT, failed = 최근 24시간 FAILED
  const jobText = l => !('jobs' in l) || l.jobs == null ? ['미수집', '', '비동기 검사 작업 기록(inspection_jobs) 없음 · 0 이 아님']
    : (() => { const j = l.jobs, parts = [j.queued && `대기 ${j.queued}`, j.running && `검사 중 ${j.running}`, j.retry && `재시도 ${j.retry}`, j.failed && `실패 ${j.failed} · ${data.lines?.failed_hours ?? 24}h`].filter(Boolean);
      return [parts.length ? parts.join(' · ') : '진행 중 없음', j.failed || j.retry ? 'warn' : '',
        `검사 작업(inspection_jobs) 상태 · 대기 ${j.queued} · 검사 중 ${j.running} · 재시도 대기 ${j.retry} · 실패 ${j.failed}(최근 ${data.lines?.failed_hours ?? 24}시간) · 완료 건수는 '검사'`]; })();
  // 처리 상태 (/api/lines processing_state, 접수 뒤 검사 작업): 수신 상태와 따로 표시한다. Consumer · Publisher · 모델 서버 장애는
  // 라인 수신이 아니라 여기(처리 지연 · 멈춤 의심)로 드러난다. 값이 없는 응답(이전 서버 · 시연)은 표시하지 않는다
  const PROC = {delayed: ['warn', '처리 지연'], stalled: ['fault', '처리 멈춤 의심']};
  const lastIn = l => l.last_received || l.last_seen;
  const lineTip = l => [l.last_received ? `마지막 접수 ${hms(l.last_received)}` : '', l.last_seen ? `마지막 완료 ${hms(l.last_seen)}` : '',
    l.state === 'silent' && l.silent_after_seconds ? `${l.silent_after_seconds}초 동안 접수 · 완료 없음 (입력 대기와 라인 중단은 구분 불가: 연결 신호 미수집)` : '',
    PROC[l.processing_state] ? `미완료 ${l.waiting}건 · 최장 대기 ${secs(l.oldest_wait_seconds)}` : ''].filter(Boolean).join(' · ');
  const TABS = new Map(), CARDS = new Map();
  function selectLine(code) {
    if (code === selLine) return;
    selLine = code; for (const p of prodPanels) p.update({line: code.startsWith('sim-') ? 'all' : code}); stageWatch?.off(); stageWatch = watchStage(); clearTokens(); feed.records = null; feed.line = null; feed.failed = false;
    renderProcess(); placeTabSlider(true); feedPoll.refresh();
  }
  const lineList = () => sim ? (sim.lines?.() || []) : (data.lines?.lines || []);
  function renderLines() {
    const ls = lineList();
    if (selLine !== 'all' && (sim || data.lines) && !ls.some(l => l.line === selLine)) selLine = 'all';
    const ids = ['all', ...ls.map(l => l.line)];
    const tabs = ids.map(id => {
      let b = TABS.get(id);
      if (!b) { b = el('button', {type: 'button', className: 'noc-tab', onclick: () => selectLine(id)}); b.dataset.line = id; TABS.set(id, b); }
      const name = id === 'all' ? '전체' : ls.find(l => l.line === id).name, pressed = String(selLine === id);
      if (b.textContent !== name) b.textContent = name;
      if (b.getAttribute('aria-pressed') !== pressed) b.setAttribute('aria-pressed', pressed);
      return b;
    });
    for (const id of [...TABS.keys()]) if (!ids.includes(id)) TABS.delete(id);
    if (lineTabs.children.length !== tabs.length + 1 || tabs.some((t, i) => lineTabs.children[i + 1] !== t)) lineTabs.replaceChildren(tabSlider, ...tabs);
    if (!sim && !data.lines) { lineCards.replaceChildren(el('p', {className: 'hint', textContent: fresh.get('생산라인')?.failed ? '생산라인 조회 실패' : '생산라인 불러오는 중'})); return; }
    if (!ls.length && !sim) { lineCards.replaceChildren(el('p', {className: 'hint', textContent: '등록된 활성 생산라인이 없습니다 (계정 관리 › 라인 설정)'})); return; }
    const cards = ls.map(l => {
      let c = CARDS.get(l.line);
      if (!c) { c = el('article', {className: 'noc-line'}); CARDS.set(l.line, c); }
      if (unchanged(c, l, selLine, !!sim)) return c;   // 같은 응답 · 같은 선택이면 다시 만들지 않는다
      const [st, txt] = lineState(l), rateTxt = l.processed ? pct((l.defects || 0) / l.processed, 1) : '—';
      c.dataset.anchor = `line.${l.line}`;
      c.dataset.state = st; c.dataset.selected = String(selLine === l.line); c.classList.toggle('sim', !!l.virtual);
      const proc = PROC[l.processing_state];
      const wasOpen = c.querySelector('details')?.open || false;
      const focusPart = c.contains(document.activeElement) ? (document.activeElement.tagName === 'SUMMARY' ? 'summary' : '.noc-line-select') : null;
      c.title = lineTip(l);
      const win = data.lines?.window_minutes ?? 10, [jobT, jobCls, jobTip] = jobText(l), jobOn = jobT !== '진행 중 없음' && jobT !== '미수집';
      const modeT = !l.effective_mode ? '입력 확인 불가' : `${INPUT_MODE[l.effective_mode] || l.effective_mode}${l.heartbeat_fresh ? '' : ' · 끊김'}`;
      // 위계 (03 목업): 이름 · 상태 → 최근 10분 검사 건수(큰 숫자) → 불량률 · 24시간 판정 대기 한 줄 → 입력 방식 · 최종 수신. 작업 · 보고 시각은 펼치기
      c.replaceChildren(el('button', {type: 'button', className: 'noc-line-select', 'aria-pressed': String(selLine === l.line), onclick: () => selectLine(selLine === l.line ? 'all' : l.line)},
        el('span', {className: 'noc-line-head'}, el('b', {textContent: l.name}), pill(st, txt), proc ? pill(proc[0], proc[1]) : '',
          jobOn ? el('span', {className: `noc-line-job${jobCls ? ' warn' : ''}`, textContent: jobT, title: jobTip}) : '', l.registered === false ? el('small', {className: 'warn', textContent: '미등록'}) : ''),
        el('span', {className: 'noc-line-count', title: `최근 ${win}분 검사 완료 건수`}, el('strong', {textContent: num(l.processed, 0)}), el('small', {textContent: `건 / ${win}분`})),
        el('span', {className: 'noc-line-sub'},
          el('span', {title: `최근 ${win}분 · 불량 ÷ 검사 전체 (판정 대기 포함)`}, `불량률 `, el('b', {textContent: rateTxt})),
          el('span', {title: '최근 24시간 · 작업자 판정이 필요한 건 (미분류 + 재검토, 서로 겹치지 않음). 검사 · 불량률은 최근 10분 기준'}, '판정 대기 ', el('b', {className: l.reviews ? 'warn' : '', textContent: num(l.reviews, 0)}), el('small', {textContent: ' · 24h'}))),
        el('span', {className: 'noc-line-foot'},
          el('span', {className: l.effective_mode && !l.heartbeat_fresh ? 'warn' : '', textContent: modeT}),
          el('span', {textContent: lastIn(l) ? `최종 수신 ${hms(lastIn(l))}` : '수신 기록 없음', title: lastIn(l) ? ago(Date.now() - Date.parse(lastIn(l))) : ''}))),
        el('details', {className: 'noc-line-details', open: wasOpen}, el('summary', {textContent: '작업 · 보고 상세'}), el('dl', {},
          el('div', {}, el('dt', {textContent: '검사 작업'}), el('dd', {className: jobCls, textContent: jobT, title: jobTip})),
          el('div', {}, el('dt', {textContent: '입력 방식'}), el('dd', {className: l.effective_mode && !l.heartbeat_fresh ? 'warn' : '', textContent: !l.effective_mode ? '확인 불가' : `${INPUT_MODE[l.effective_mode] || l.effective_mode}${l.heartbeat_fresh ? '' : ' · 끊김'}`,
            title: !l.effective_mode ? '시뮬레이터 상태 보고 없음 (보고하지 않는 이전 버전이거나 프로세스 미실행). 접수 일시정지 · 최종 수신과 별개' : `마지막 값 · 설정 ${INPUT_MODE[l.configured_mode] || '—'} → 실제 ${INPUT_MODE[l.effective_mode]}`})),
          el('div', {}, el('dt', {textContent: '상태 보고'}), el('dd', {className: l.heartbeat_at && !l.heartbeat_fresh ? 'warn' : '', textContent: l.heartbeat_at ? hms(l.heartbeat_at) : '보고 없음',
            title: l.heartbeat_at ? `${ago(Date.now() - Date.parse(l.heartbeat_at))} · ${l.heartbeat_fresh ? '정상 (30초 주기)' : `${l.heartbeat_fresh_seconds || 90}초 넘게 보고 없음 · 프로세스 중단 의심`}${l.process_started_at ? ` · 프로세스 시작 ${hms(l.process_started_at)}` : ''}` : '시뮬레이터 상태 보고 없음'})),
          el('div', {}, el('dt', {textContent: '최종 수신'}), el('dd', {textContent: lastIn(l) ? hms(lastIn(l)) : '기록 없음', title: lastIn(l) ? ago(Date.now() - Date.parse(lastIn(l))) : ''})))));
      if (focusPart) c.querySelector(focusPart)?.focus({preventScroll: true});
      c.setAttribute('aria-label', `${l.name}${l.virtual ? ' (가상)' : ''} · ${txt}${proc ? ` · ${proc[1]}` : ''} · 최근 ${data.lines?.window_minutes ?? 10}분 검사 ${l.processed}건, 불량률 ${rateTxt}, 재검토 대기 ${l.reviews}건, 최종 수신 ${l.last_seen ? ago(Date.now() - Date.parse(l.last_seen)) : '없음'}${selLine === l.line ? ' · 선택됨, 다시 누르면 전체' : ''}`);
      return c;
    });
    for (const [i, c] of cards.entries()) c.toggleAttribute('data-off', !!lentLines && !lentLines.includes(ls[i].line));
    for (const id of [...CARDS.keys()]) if (!ls.some(l => l.line === id)) CARDS.delete(id);
    if (lineCards.children.length !== cards.length || cards.some((c, i) => lineCards.children[i] !== c)) lineCards.replaceChildren(...cards);
  }
  // Sliding Indicator: 선택 탭 위치만 읽어(offset*) transform 으로 옮긴다. 처음 · 크기 변경은 즉시, 선택 변경은 스프링
  let sliderQueued = false;
  function placeTabSlider(animate = false) {
    if (sliderQueued) return; sliderQueued = true;
    requestAnimationFrame(() => {
      sliderQueued = false;
      const b = TABS.get(selLine); if (!b || !b.offsetParent) return;
      const x = b.offsetLeft, w = b.offsetWidth;
      if (animate && !reduce.matches) lineTabs.dataset.animate = ''; else delete lineTabs.dataset.animate;
      tabSlider.style.width = `${w}px`; tabSlider.style.transform = `translateX(${x}px)`;
    });
  }
  new ResizeObserver(() => placeTabSlider(false)).observe(lineTabs);

  // ------------------------------------------------------------------ 2.5D 검사 공정 (SVG)
  // 실제 흐름 (run_inference.py · inspection_consumer.py): 원본 이미지 → 1차 이상치 탐지 → 정상이면 분류 없이 바로 결과 저장(정상 경로) /
  // 이상이면 같은 원본으로 2차 결함 분류 → 유형 · 박스가 확정되면 불량 저장, 유형 없음(분류 오류 · 미적재 포함) = 미분류, 박스 없음 · 미정의 유형 = 재검토 →
  // 작업자 최종 판정 대기열. 처리 실패(재시도 후 FAILED)는 작업 실패로 따로 남고 제품 판정이 아니다. 재검토 뒤 자동 재검사(재투입)는 없다.
  // 장비 · 카메라 그림은 개념도다 (IoT · PLC 미연동). 정적 장비 그림은 한 번만 만들고, 움직이는 제품 표시만 따로 그린다.
  // 좌표계 (TX03 최종, viewBox 0 24 1200 312): 라인 입력 x 8~150 → 벨트 150~840 (y 190) → 결과 큐브 930~980 · 결과 카드 82%~.
  // 장비 중심 x: 카메라 222 · 1차 450(440 + 깊이) · 2차 690. 아래 STEP 카드 열(CSS grid %)이 이 중심에 맞춰져 있다.
  // 분기: 1차 정상 → x 560 에서 위로 빠져 2차를 건너뛴다 (정상 분류 생략) / 2차 뒤 x 840 에서 불량(직진) · 판정 대기(아래)
  const ROUTE = {
    normal: 'M150 190 H548 Q560 190 560 178 V60 Q560 44 576 44 H884 Q900 44 900 60 V64 Q900 80 916 80 H930',
    defect: 'M150 190 H930',
    review: 'M150 190 H828 Q840 190 846 196 L856 206 Q862 212 862 224 V270 Q862 290 882 290 H930',
  };
  const PIPE = {normal: 'M560 190 V60 Q560 44 576 44 H884 Q900 44 900 60 V64 Q900 80 916 80 H930', defect: 'M840 190 H930', review: 'M840 190 Q846 196 856 206 Q862 212 862 224 V270 Q862 290 882 290 H930'};
  const SPLIT = {normal: 410, defect: 620, review: 620};   // 이 거리(경로 길이)를 지나면 결과 색: 정상 = 분기 지점, 불량 · 대기 = 2차 장비 출구
  const KIND = {normal: 'normal', defect: 'defect', review: 'review', untyped: 'review'};
  // 경로 강조: 장치 카드 · 장비에 올리면 관련 벨트 · 배관을 밝힌다
  const FOCUS = {lines: ['main'], detector: ['main', 'normal'], classifier: ['main', 'defect', 'review'], 'res-normal': ['normal'], 'res-defect': ['defect'], review: ['review']};
  const svg = sv('svg', {viewBox: '0 24 1200 312', class: 'noc-conveyor', 'aria-hidden': 'true', preserveAspectRatio: 'xMidYMid meet'});
  const defs = sv('defs');
  defs.innerHTML = `<linearGradient id="noc-beam" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="beam-a"/><stop offset="1" class="beam-b"/></linearGradient>
    <linearGradient id="noc-glass" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="glass-a"/><stop offset="1" class="glass-b"/></linearGradient>
    <radialGradient id="noc-glow" cx=".5" cy=".9" r=".7"><stop offset="0" class="glow-a"/><stop offset="1" class="glow-b"/></radialGradient>
    <linearGradient id="noc-steel" x1="0" y1="0" x2="1" y2="1"><stop offset="0" class="steel-a"/><stop offset=".45" class="steel-b"/><stop offset="1" class="steel-c"/></linearGradient>
    <linearGradient id="noc-steel-top" x1="0" y1="0" x2="1" y2="1"><stop offset="0" class="steel-hi"/><stop offset="1" class="steel-b"/></linearGradient>
    <linearGradient id="noc-steel-side" x1="0" y1="0" x2="1" y2="1"><stop offset="0" class="steel-c"/><stop offset="1" class="steel-d"/></linearGradient>
    <linearGradient id="noc-rail" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="steel-b"/><stop offset="1" class="steel-d"/></linearGradient>
    <pattern id="noc-vents" width="5" height="5" patternUnits="userSpaceOnUse"><path d="M0 2H4" class="vent"/></pattern>`;
  const belts = {}, routes = {}, equip = {};
  // 메인 벨트: 윗면(슬랫) · 앞 레일(볼트) · 강조선. 분기: 색 배관(바깥 발광 + 심선 + 흐름 점선)
  const mainBelt = sv('g', {class: 'belt belt-main'},
    sv('polygon', {points: '150,196 840,196 856,184 166,184', class: 'belt-top'}),
    sv('path', {d: Array.from({length: 43}, (_, i) => `M${160 + i * 16} 196l16 -12`).join(''), class: 'belt-slat'}),
    sv('path', {d: 'M158 190H848', class: 'belt-run'}),
    sv('rect', {x: 150, y: 196, width: 690, height: 12, class: 'belt-rail'}),
    sv('polygon', {points: '840,196 856,184 856,196 840,208', class: 'belt-end'}),
    sv('path', {d: 'M150 208H840', class: 'belt-lip'}));
  belts.main = mainBelt;
  const pipe = (key, d) => { const g = sv('g', {class: `belt pipe belt-${key}`}, sv('path', {d, class: 'pipe-glow'}), sv('path', {d, class: 'pipe-core'}), sv('path', {d, class: 'belt-run'})); belts[key] = g; return g; };
  const rollers = sv('g', {class: 'rollers'}, ...Array.from({length: 23}, (_, i) => sv('circle', {cx: 162 + i * 30, cy: 202, r: 2.2})));
  // 프레임: 다리 · 발판 · 아래 스트레처 · 대각 보강 (장비 그림은 개념도)
  const LEGS = [176, 330, 560, 800];
  const frame = sv('g', {class: 'conveyor-frame'},
    sv('path', {d: 'M176 244H812', class: 'frame-rail'}),
    ...LEGS.map(x => sv('g', {},
      sv('rect', {x, y: 208, width: 7, height: 50, class: 'frame-support'}),
      sv('rect', {x: x - 6, y: 256, width: 19, height: 4, rx: 1, class: 'frame-foot'}),
      sv('circle', {cx: x + 3.5, cy: 214, r: 1.6, class: 'frame-bolt'}))),
    sv('path', {d: 'M183 244L330 214 M337 244L384 226 M800 244L742 226', class: 'frame-brace'}));
  // 검사 캐비닛 (터널형): 내부(벨트 뒤) · 앞판(터널 구멍, 기둥이 레일 앞으로 내려옴) · 윗면 · 옆면 · 표시창 · 상태등 · 내부 표식 · 스캔 빔
  const DX = 20, DY = -14;
  function housing(key, cx, mark) {
    const x0 = cx - 60, x1 = cx + 60, y0 = 74, yo = y0 + 42, y1 = 212;   // yo: 터널 윗변, y1: 기둥 바닥 (레일 아래)
    const back = sv('g', {class: `equip-back e-${key}`}, sv('rect', {x: x0 + 12, y: yo, width: 96, height: 196 - yo, class: 'equip-inside'}),
      sv('rect', {x: x0 + 12, y: yo, width: 96, height: 196 - yo, class: 'equip-glow', fill: 'url(#noc-glow)'}), mark(cx, yo + 26));
    const front = sv('g', {class: `equip e-${key}`, 'data-key': key},
      sv('polygon', {points: `${x0},${y0} ${x1},${y0} ${x1 + DX},${y0 + DY} ${x0 + DX},${y0 + DY}`, class: 'equip-top'}),
      sv('polygon', {points: `${x1},${y0} ${x1 + DX},${y0 + DY} ${x1 + DX},${y1 + DY} ${x1},${y1}`, class: 'equip-side'}),
      sv('path', {d: `M${x0} ${y0}H${x1}V${y1}H${x0}Z M${x0 + 12} ${yo}V${y1}H${x1 - 12}V${yo}Z`, class: 'equip-front', 'fill-rule': 'evenodd'}),
      sv('path', {d: `M${x0 + 12} ${yo}H${x1 - 12}`, class: 'equip-lintel'}),
      sv('rect', {x: x0 + 12, y: y0 + 9, width: 66, height: 20, rx: 2, class: 'equip-window', fill: 'url(#noc-glass)'}),
      sv('path', {d: `M${x0 + 16} ${y0 + 21} l7 -4 l6 5 l7 -6 l7 3 l8 -5 l9 4 l8 -2`, class: 'equip-trace'}),
      sv('polygon', {points: `${x1 + 4},${y0 + 2} ${x1 + DX - 4},${y0 + DY + 10} ${x1 + DX - 4},${y0 + DY + 58} ${x1 + 4},${y0 + 50}`, class: 'equip-vents', fill: 'url(#noc-vents)'}),
      sv('rect', {x: x0 - 3, y: y1, width: 18, height: 4, rx: 1, class: 'equip-foot'}), sv('rect', {x: x1 - 15, y: y1, width: 18, height: 4, rx: 1, class: 'equip-foot'}),
      sv('circle', {cx: x1 - 16, cy: y0 + 19, r: 4.5, class: 'equip-led'}),
      sv('path', {d: `M${x1 - 30} ${y0 + 13}h6 M${x1 - 30} ${y0 + 19}h6 M${x1 - 30} ${y0 + 25}h6`, class: 'equip-keys'}),
      sv('polygon', {points: `${cx - 7},${yo + 2} ${cx + 7},${yo + 2} ${cx + 32},${188} ${cx - 32},${188}`, class: 'equip-beam', fill: 'url(#noc-beam)'}),
      sv('ellipse', {cx, cy: 190, rx: 32, ry: 4, class: 'equip-scan'}));
    equip[key] = front;
    return [back, front];
  }
  // 내부 표식: 1차 = 이상 영역 탐색(모서리 괄호), 2차 = 결함 위치 박스 (실제 bbox 는 아래 STEP 03 이미지에서 본다)
  const markFind = (cx, cy) => sv('path', {d: `M${cx - 22} ${cy - 8}v-8h9 M${cx + 13} ${cy - 16}h9v8 M${cx + 22} ${cy + 8}v8h-9 M${cx - 13} ${cy + 16}h-9v-8`, class: 'equip-mark'});
  const markBox = (cx, cy) => sv('g', {class: 'equip-mark'}, sv('rect', {x: cx - 24, y: cy - 6, width: 16, height: 16}), sv('rect', {x: cx - 2, y: cy - 16, width: 24, height: 22}));
  const camera = sv('g', {class: 'equip camera e-lines', 'data-key': 'lines'},
    sv('rect', {x: 236, y: 46, width: 7, height: 140, class: 'cam-post'}),
    sv('rect', {x: 206, y: 42, width: 37, height: 6, rx: 1, class: 'cam-arm'}),
    sv('polygon', {points: '202,54 240,54 248,48 210,48', class: 'equip-top'}),
    sv('polygon', {points: '240,54 248,48 248,68 240,74', class: 'equip-side'}),
    sv('rect', {x: 202, y: 54, width: 38, height: 20, rx: 2, class: 'equip-front'}),
    sv('ellipse', {cx: 221, cy: 76, rx: 9, ry: 4.5, class: 'camera-collar'}),
    sv('ellipse', {cx: 221, cy: 78, rx: 5, ry: 2.6, class: 'cam-lens'}),
    sv('circle', {cx: 232, cy: 60, r: 2.6, class: 'equip-led'}),
    sv('polygon', {points: '216,80 226,80 252,188 190,188', class: 'equip-beam', fill: 'url(#noc-beam)'}),
    sv('ellipse', {cx: 221, cy: 190, rx: 31, ry: 4, class: 'equip-scan'}));
  equip.lines = camera;
  const cube = (y, cls) => sv('g', {class: `bin ${cls}`},
    sv('polygon', {points: `930,${y - 18} 966,${y - 18} 978,${y - 28} 942,${y - 28}`, class: 'bin-top'}),
    sv('rect', {x: 930, y: y - 18, width: 36, height: 30, rx: 1.5, class: 'bin-front'}),
    sv('polygon', {points: `966,${y - 18} 978,${y - 28} 978,${y + 2} 966,${y + 12}`, class: 'bin-side'}));
  const [detBack, detFront] = housing('detector', 440, markFind), [clsBack, clsFront] = housing('classifier', 680, markBox);
  const tokLayer = sv('g', {class: 'tokens'}), tagLayer = sv('g', {class: 'token-tags'});   // 이름표는 장비 앞 층
  // 여러 생산라인 → 공용 검사 셀 (논리 흐름). 라인 이름표를 누르면 그 라인을 고른다 (키보드는 위 라인 탭)
  const lanes = sv('g', {class: 'lanes'});
  lanes.addEventListener('click', e => { const c = e.target.closest?.('[data-line]')?.dataset.line; if (c) selectLine(c === selLine ? 'all' : c); });
  const label = (x, y, text, cls = 'cell-label', anchor = 'start') => { const t = sv('text', {x, y, class: cls, 'text-anchor': anchor}); t.textContent = text; return t; };
  const branch = (x, cls) => sv('g', {class: `branch-node ${cls}`}, sv('circle', {cx: x, cy: 190, r: 6}), sv('circle', {cx: x, cy: 190, r: 2.2, class: 'branch-core'}));
  svg.append(defs, sv('ellipse', {cx: 520, cy: 252, rx: 470, ry: 40, class: 'floor'}),
    label(8, 38, '라인 입력'), label(186, 38, '공용 검사 셀 · 개념도'), label(978, 38, '판정 결과', 'cell-label', 'end'),
    frame, lanes, sv('rect', {x: 236, y: 46, width: 7, height: 140, class: 'cam-post cam-post-back'}), detBack, clsBack,
    mainBelt, rollers, pipe('normal', PIPE.normal), pipe('review', PIPE.review), pipe('defect', PIPE.defect),
    tokLayer, camera, detFront, clsFront, branch(560, 'branch-normal'), branch(840, 'branch-result'),
    sv('rect', {x: 527, y: 218, width: 66, height: 17, rx: 8.5, class: 'branch-tag'}), label(560, 230, '정상 분기', 'branch-label', 'middle'),
    cube(80, 'bin-normal'), cube(190, 'bin-defect'), cube(290, 'bin-review'), tagLayer);
  for (const [key, d] of Object.entries(ROUTE)) { routes[key] = sv('path', {d, class: 'route'}); svg.append(routes[key]); }
  // 결과 카드 (분기 종점 오른쪽) · STEP 카드 (각 장비 바로 아래 열): 그림과 같은 % 좌표. 좁은 패널은 셀 전체를 가로 스크롤 (정렬 유지)
  const results = el('div', {className: 'noc-results'});
  const cellHead = el('div', {className: 'noc-cell-head'});
  stage.append(cellHead, el('div', {className: 'noc-cell-scroll', tabindex: '0', role: 'region', 'aria-label': '공용 검사 셀 — 좁은 화면에서는 좌우로 밀어 확인'},
    el('div', {className: 'noc-cell'}, el('div', {className: 'noc-canvas'}, svg, results), stations)));
  const setFocus = key => { stage.dataset.focus = key || ''; for (const [k, g] of Object.entries(belts)) g.classList.toggle('lit', !!key && (FOCUS[key] || []).includes(k)); for (const [k, g] of Object.entries(equip)) g.classList.toggle('lit', k === key); };
  stage.addEventListener('pointerover', e => { const k = e.target.closest?.('[data-key]')?.dataset.key; if (k && FOCUS[k]) setFocus(k); });
  stage.addEventListener('pointerleave', () => setFocus(null));
  stage.addEventListener('focusin', e => { const k = e.target.closest?.('[data-key]')?.dataset.key; if (k && FOCUS[k]) setFocus(k); });
  stage.addEventListener('focusout', () => setFocus(null));
  // 장비 그림을 눌러도 같은 상세를 연다 (키보드는 아래 카드 버튼)
  svg.addEventListener('click', e => { const k = e.target.closest?.('.equip')?.dataset.key; if (k) openDetail(k, NODES.get(k)); });

  // 선택 라인 · 실제 기록 (GET /api/lines/feed[?line=] · 최근 10분 · 최대 100건, 서버 권한 범위)
  const INPUT_MODE = {auto: '자동 공급', direct: '직접 투입', hybrid: '자동 + 직접'};
  const feed = {line: null, records: null, seen: new Set(), failed: false, at: 0};
  const landed = {};   // 결과 카드 key → 가장 최근에 받은 완료 기록 {line, at}. 이동 표시와 상관없이 응답을 받는 즉시 바뀐다
  function counts() {
    const c = {normal: 0, defect: 0, review: 0, untyped: 0, total: 0};
    for (const r of feed.records || []) { if (c[r.status] != null) c[r.status]++; c.total++; }
    return c;
  }
  const resultCard = (key, kind, title, sub, value) => {
    const b = holder(key, 'noc-result', openDetail);
    const last = landed[key];
    if (unchanged(b, kind, title, sub, value, last)) return b;
    b.dataset.kind = kind; b.dataset.state = kind === 'normal' ? 'ok' : kind === 'defect' ? 'fault' : 'warn';
    b.replaceChildren(el('span', {className: 'noc-result-head'}, icon(kind === 'normal' ? ICON.check : kind === 'defect' ? '<circle cx="12" cy="12" r="9"/><path d="M12 7v6M12 16.5h.01"/>' : ICON.refresh), el('b', {textContent: title}),
      last ? el('span', {className: 'noc-result-line', style: `--lane:${laneTone(last.line)}`, title: `가장 최근 ${title} 결과의 생산라인`, textContent: lineTag(last.line)}) : ''),
      el('small', {textContent: sub}), value ? el('strong', {textContent: value}) : '');
    b.setAttribute('aria-label', `${title} 경로 · ${sub}${value ? ' · ' + value : ''}${last ? ` · 최근 ${lineTag(last.line)}` : ''} — 상세 열기`);
    return b;
  };
  // 라인 색: 불량률 추세 패널과 같은 순서의 색을 라인 번호로 고른다 (라인이 늘거나 빠져도 남은 라인의 색이 바뀌지 않게). 색이 겹치면 이름표로 구분한다
  const LANE_TONE = ['var(--blue)', 'var(--error-ink)', 'var(--untyped-ink)', 'var(--normal-ink)', 'var(--muted)'];
  const laneTone = code => { const i = lineList().findIndex(l => l.line === code); if (i < 0) return 'var(--muted)'; const n = /^line-(\d+)$/.exec(code); return LANE_TONE[(n ? +n[1] : i) % LANE_TONE.length]; };
  // 이름표 글자는 기록에 저장된 라인 코드만 쓴다. 코드가 없으면 추측하지 않는다
  const lineTag = code => code ? String(code).toUpperCase() : '라인 미확인';
  const LANES_MAX = 21;   // 이름표 최소 높이 11 로 들어가는 수. 넘으면 마지막 칸에 남은 라인 수를 적는다 (전체는 위 라인 탭 · 카드)
  function renderLanes(ls) {
    const shown = ls.length > LANES_MAX ? ls.slice(0, LANES_MAX - 1) : ls, rest = ls.length - shown.length, slots = shown.length + (rest ? 1 : 0);
    const sig = JSON.stringify([selLine, rest, shown.map(l => [l.line, l.name, l.state])]);
    if (lanes.__sig === sig) return; lanes.__sig = sig;
    const step = slots > 1 ? Math.min(34, 250 / (slots - 1)) : 0, top = Math.min(Math.max(58, 190 - step * (slots - 1) / 2), 322 - step * (slots - 1));
    const tagH = Math.min(22, slots > 1 ? step - 1.5 : 22), font = Math.min(11, tagH * .72), at = i => Math.round((top + i * step) * 10) / 10;
    lanes.replaceChildren(...shown.map((l, i) => {
      const y = at(i), on = l.state === 'running', pick = selLine === 'all' || selLine === l.line;
      const g = sv('g', {class: `lane${on ? ' on' : ''}${pick ? '' : ' dim'}`, 'data-line': l.line, style: `--lane:${laneTone(l.line)}`},
        sv('path', {d: `M96 ${y} C 128 ${y}, 120 190, 152 190`, class: 'lane-path'}),
        sv('rect', {x: 8, y: y - tagH / 2, width: 88, height: tagH, rx: Math.min(5, tagH / 3), class: 'lane-tag'}),
        sv('circle', {cx: 20, cy: y, r: Math.min(3.2, tagH / 4), class: 'lane-dot'}));
      const t = sv('text', {x: 29, y: y + font * .36, class: 'lane-name', style: `font-size:${font.toFixed(1)}px`}); const name = (l.name || l.line).replace(/^line-/i, 'Line-'); t.textContent = name.length > 9 ? `${name.slice(0, 8)}…` : name; g.append(t);
      const tt = sv('title'); tt.textContent = `${l.name || l.line} · ${on ? '최근 수신' : '수신 없음'} — 눌러서 이 라인 선택`; g.append(tt);
      return g;
    }));
    if (rest) { const t = sv('text', {x: 52, y: at(slots - 1) + font * .36, class: 'lane-more', 'text-anchor': 'middle', style: `font-size:${font.toFixed(1)}px`}); t.textContent = `외 ${rest}개 라인`; lanes.append(t); }
  }
  function renderProcess() {
    renderLines();
    const ls = lineList(), l = ls.find(x => x.line === selLine);
    // 라인 현황 · 모델을 아직 못 받았으면 '없음 · 0건'이 아니라 불러오는 중 · 조회 실패로 적는다
    const wait = name => fresh.get(name)?.failed ? '조회 실패' : '불러오는 중', known = sim || !!data.lines;
    const model = data.models?.models?.find(m => m.id === 'champion');
    const ver = uri => uri ? uri.replace(/^models:\//, '').replace('/', ' v') : '운영 모델 없음';
    // 설비(모델) 상태 = 모델 서버 응답(Prometheus up). 비동기 검사는 /infer 를 쓰는데 서버 지표는 /predict 만 계측해서 단계 상태가 '지표 없음'이었다 →
    // 성능 p95(저장된 추론 기록)와 건강을 따로 본다. 수집 대상을 못 보는 권한(작업자)이면 최근 처리 기록이 있을 때만 '처리 기록 있음'
    const mst = stageOf('model'), mt = (data.overview?.prometheus?.targets || []).find(t => /model/.test(t.job || ''));
    const recentDet = stageData?.stages?.detector?.count;
    const modelBase = mst?.status === 'failed' ? 'fault' : mt ? (mt.health === 'up' ? 'ok' : mt.health === 'down' ? 'fault' : 'neutral') : recentDet ? 'ok' : 'neutral';
    const modelNote = mst?.status === 'failed' ? undefined : mt ? (mt.health === 'up' ? '응답 정상' : mt.health === 'down' ? '응답 없음' : '미수집') : recentDet ? '처리 기록 있음' : data.overview || sim ? '미수집' : wait('파이프라인');
    const c = counts(), share = n => c.total ? `${Math.round(100 * n / c.total)}%` : '';
    const showCounts = !sim && feed.records && feed.line === selLine;
    const scope = selLine === 'all' ? '전체 허용 라인' : l?.name || selLine;
    const running = selLine === 'all' ? ls.filter(x => x.state === 'running').length : null;
    const [lst, ltxt] = !known ? ['neutral', `라인 현황 ${wait('생산라인')}`] : selLine === 'all' ? (running ? ['ok', `최근 수신 ${running}/${ls.length}`] : ['idle', ls.length ? '수신 없음' : '라인 없음']) : l ? lineState(l) : ['neutral', '라인 없음'];
    // 시뮬레이터 상태 보고(030): 보고 중인 라인 수. 보고 기능이 없는 서버 응답이면 표시하지 않는다
    const beatLs = (selLine === 'all' ? ls : l ? [l] : []).filter(x => 'heartbeat_at' in x);
    const procTxt = sim || !beatLs.length ? '' : ` · 보고 ${beatLs.filter(x => x.heartbeat_fresh).length}/${beatLs.length}`;
    const pendingN = !known ? null : selLine === 'all' ? ls.reduce((n, x) => n + (x.reviews || 0), 0) : l?.reviews;
    place(results,
      resultCard('res-normal', 'normal', '정상', sim ? '시연 흐름' : '판정 · 결과 저장', sim ? '가상' : showCounts ? `${c.normal}건 · ${share(c.normal)}` : ''),
      resultCard('res-defect', 'defect', '불량', sim ? '시연 흐름' : '유형 · 위치 확정', sim ? '가상' : showCounts ? `${c.defect}건 · ${share(c.defect)}` : ''),
      resultCard('review', 'review', '판정 대기', sim ? '시연 흐름' : '미분류 · 재검토', sim ? '가상' : pendingN != null ? `${num(pendingN, 0)}건 · 24시간` : wait('생산라인')));
    if (!unchanged(cellHead, scope, ltxt, procTxt, !!sim)) cellHead.replaceChildren(el('b', {textContent: '공용 검사 셀'}), el('span', {textContent: `${scope} · ${ltxt}${procTxt}`}),
      el('small', {textContent: sim ? '시연 · 가상 흐름' : '논리 흐름 · 물리 설비 제어 아님'}));
    // 장치 카드 아래 단계 지표 (GET /api/lines/metrics, 최근 10분 · 저장된 값만). 단계 p95 끼리 더하지 않는다
    const m = sim ? null : stageData?.stages, msTxt = v => v == null ? '미수집' : `${Math.round(v)} ms`, secTxt = v => v == null ? '미수집' : `${v < 10 ? v.toFixed(1) : Math.round(v)}초`;
    const none = sim ? {value: '시연 중', sub: '실제 값 숨김'} : {value: stageState === 'failed' ? '조회 실패' : '불러오는 중', sub: ''};
    const tip = '최근 10분 · 1차 · 2차 = 결과 테이블의 추론 시간, 접수 = 비동기 작업 시각 (inspection_jobs). 정상 판정은 2차를 호출하지 않는다 (run_inference.py)';
    place(stations,
      station('lines', {step: '01', title: '이미지 수신', sub: `${ltxt}${procTxt}`, base: lst === 'idle' ? 'idle' : lst, note: lst === 'idle' ? '수신 없음' : known ? undefined : wait('생산라인'),
        metric: {anchor: 'stage.receive', title: tip, ...(m ? {value: secTxt(m.queue_wait?.p95_seconds), sub: m.queue_wait ? `접수→처리 시작 p95 · ${m.queue_wait.count}건` : '접수 대기 기록 없음'} : none)}}),
      station('detector', {step: '02', title: '1차 이상치 탐지', sub: sim ? '시연 · 가상' : model ? ver(model.model_name) : data.models ? '운영 모델 없음' : `모델 정보 ${wait('모델')}`, base: modelBase, note: modelNote,
        metric: {anchor: 'stage.anomaly', title: tip, ...(m ? {value: msTxt(m.detector.p95_ms), sub: `p95 · ${m.detector.count}건 처리`} : none)}}),
      station('classifier', {step: '03', title: '2차 결함 분류', sub: sim ? '시연 · 가상' : model?.classifier_name ? ver(model.classifier_name) : data.models ? '분류 모델 없음' : `모델 정보 ${wait('모델')}`, base: modelBase, note: modelNote,
        metric: {anchor: 'stage.classify', title: tip, ...(m ? {value: m.classifier.count ? msTxt(m.classifier.p95_ms) : '호출 없음', sub: `p95 · 이상 후보만 ${m.classifier.count}건`} : none)}}));
    renderLanes(ls);
    renderSteps(l);
    renderCtx();
    for (const [k, g] of Object.entries(equip)) g.dataset.state = NODES.get(k)?.dataset.state || 'neutral';
    procMode.textContent = sim ? '시연 · 가상 흐름' : reduce.matches ? '실제 기록 · 모션 감소' : '실제 완료 기록 재현';
    procMode.dataset.mode = sim ? 'sim' : 'live';
    const failed = selLine === 'all' ? ls.reduce((n, x) => n + (x.failed || 0), 0) : l?.failed || 0;
    procNote.replaceChildren(icon(ICON.info), sim ? '시연 중 · 제품 이동과 수치는 가상이며 실제 기록과 섞지 않습니다.'
      : `${scope} 최근 ${data.lines?.window_minutes ?? 10}분 기록 ${feed.failed ? '조회 실패' : feed.records && feed.line === selLine ? `${c.total}건${c.total >= 100 ? ' (최근 100건)' : ''}` : '불러오는 중'}${c.untyped ? ` · 미분류 ${c.untyped} 포함` : ''} · 처리 실패 ${known ? `${num(failed, 0)}건` : wait('생산라인')} (${data.lines?.failed_hours ?? 24}시간)${waiting.length ? ` · 재현 대기 ${waiting.reduce((n, w) => n + w.ids.length, 0)}건` : ''}`);
    procNote.title = '결과 카드의 건수와 최근 라인은 응답을 받는 즉시 바뀝니다. 움직이는 표시는 2초마다 받은 새 완료 기록을 저장된 완료 시각 간격대로 재현한 것입니다 (검사 1건 = 표시 1개, 많이 밀리면 같은 라인 · 같은 결과를 ×N 으로 묶음). 실시간 단계 이벤트 · 설비 제어가 아니며 카메라 · 장비 그림은 개념도입니다 (IoT · PLC 미연동). 처리 실패는 작업 실패로 불량과 별개입니다.';
  }

  // ------------------------------------------------------------------ 개별 라인: 단계별 검사 결과 (같은 검사 ID)
  // 근거: run_inference.py — 1차 이상 탐지(점수 · 임계값 · is_defect)가 이상일 때만 2차 분류(유형 · 신뢰도 · regions bbox) 실행.
  // 저장되는 것: 원본(image_store, /api/inference/{id}/image), detector_results(점수), classifier_results(유형 · regions). 히트맵 · 마스크는 저장하지 않는다 →
  // STEP 02 는 점수만, STEP 03 은 원본 위에 실제 bbox 를 겹친다. 결과 이미지를 만들려고 추론을 다시 부르지 않는다
  const DEFECT_KO = {brown: '갈적색', black: '흑색', blue: '청색', surface: '표면'};   // integrated-inspection.js DEFECTS 와 같은 이름
  let stepPick = null;
  const imgState = new Map();   // id → 'ok' | 'missing'
  const stepImg = (r, boxes) => {
    const wrap = el('button', {type: 'button', className: 'noc-step-img', 'aria-label': `${r.filename.split('/').pop()} 원본${boxes ? ' · AI 결함 위치' : ''} 크게 보기`});
    if (imgState.get(r.id) === 'missing') { wrap.disabled = true; wrap.append(el('span', {className: 'noc-step-empty', textContent: '원본 없음 · 보관 기간 경과 또는 미저장 (404)'})); return wrap; }
    const img = el('img', {alt: '', loading: 'lazy', decoding: 'async', src: `/api/inference/${encodeURIComponent(r.id)}/image`});
    img.addEventListener('error', () => { if (imgState.get(r.id) !== 'missing') { imgState.set(r.id, 'missing'); renderSteps(lineList().find(x => x.line === selLine), true); } }, {once: true});
    wrap.append(img);
    if (boxes?.length) {
      const svg = sv('svg', {class: 'noc-step-boxes', 'aria-hidden': 'true', preserveAspectRatio: 'xMidYMid meet'});
      const draw = () => { const W = img.naturalWidth, H = img.naturalHeight; if (!W) return; svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
        svg.replaceChildren(...boxes.map(({bbox: [x, y, w, h]}) => sv('rect', {x, y, width: w, height: h}))); };
      img.complete ? draw() : img.addEventListener('load', draw, {once: true});
      wrap.append(svg);
    }
    wrap.addEventListener('click', () => openStepImage(r, boxes));
    return wrap;
  };
  let stepDialog = null;
  function openStepImage(r, boxes) {
    stepDialog ||= Object.assign(el('dialog', {className: 'noc-step-dialog', 'aria-label': '검사 이미지 상세'}), {});
    if (!stepDialog.isConnected) document.body.append(stepDialog);
    const img = el('img', {alt: `${r.filename} 원본 이미지`, src: `/api/inference/${encodeURIComponent(r.id)}/image`});
    const holder = el('div', {className: 'noc-step-big'}, img);
    if (boxes?.length) { const svg = sv('svg', {class: 'noc-step-boxes', 'aria-hidden': 'true', preserveAspectRatio: 'xMidYMid meet'});
      const draw = () => { svg.setAttribute('viewBox', `0 0 ${img.naturalWidth} ${img.naturalHeight}`); svg.replaceChildren(...boxes.map(({bbox: [x, y, w, h]}) => sv('rect', {x, y, width: w, height: h}))); };
      img.complete && img.naturalWidth ? draw() : img.addEventListener('load', draw, {once: true}); holder.append(svg); }
    const close = el('button', {type: 'button', className: 'noc-link', textContent: '닫기', onclick: () => stepDialog.close()});
    const hist = el('button', {type: 'button', className: 'noc-link', textContent: '검사 이력에서 보기 →', onclick: () => { stepDialog.close(); P?.openHistory?.({line: r.line, minutes: 60}); }});
    const flowBtn = el('button', {type: 'button', className: 'noc-link', textContent: '검사 흐름 보기 →', onclick: () => { stepDialog.close(); openTrace([r.id]); }});
    stepDialog.replaceChildren(el('div', {className: 'noc-panel-head'}, el('h4', {textContent: `${r.filename.split('/').pop()} · 검사 ID ${String(r.id).slice(0, 8)}`}), close), holder,
      el('p', {className: 'noc-note', textContent: boxes?.length ? '빨간 상자 = 2차 분류 모델이 저장한 결함 위치(regions) · AI 원본 값' : '원본 이미지 · 이 검사는 결함 위치 결과가 없습니다'}), traceDialog.open ? '' : flowBtn, hist);
    stepDialog.showModal();
  }
  const LINE_ALERT = {review: '판정 대기', defect_rate: '불량률'};
  function renderCtx() {
    const alerts = (Array.isArray(data.alerts?.alerts) ? data.alerts.alerts : []).filter(a => LINE_ALERT[a.kind]);   // 라인 선택과 무관하게 전체 표시: 선택을 바꿀 때 줄이 생겼다 사라지며 공정도가 움직이지 않게
    const inc = sim ? [] : openIncidents();
    const canAlerts = !!document.querySelector('[data-tab="alerts"]:not([hidden])'), canInfra = !!document.querySelector('[data-monitor-view="infra"]:not([hidden])');
    const parts = [];
    if (alerts.length) parts.push(el('span', {className: 'noc-ctx-item', 'data-state': alerts.some(a => a.level === 'error') ? 'fault' : 'warn'},
      el('b', {textContent: `라인 경보 ${alerts.length}건`}), el('small', {textContent: alerts.map(a => a.kind === 'review' ? `${LINE_ALERT.review} 전체 라인 ${a.data?.count ?? '—'}건 (24시간)${a.data?.line ? ` · 최근 ${a.data.line}` : ''}`   // count 는 모든 라인 합계, line 은 가장 최근 항목의 라인
        : `${LINE_ALERT[a.kind]}${a.data?.line ? ' · ' + a.data.line : ''}${a.data?.count != null ? ` ${a.data.count}건` : ''}`).join(' · ')}),
      canAlerts ? el('button', {type: 'button', className: 'noc-link', textContent: '알림 관리 →', onclick: () => document.querySelector('[data-tab="alerts"]:not([hidden])')?.click()}) : ''));
    if (inc.length) parts.push(el('span', {className: 'noc-ctx-item', 'data-state': inc.some(i => i.severity === 'critical') ? 'fault' : 'warn'},
      el('b', {textContent: `시스템 장애 ${inc.length}건`}), el('small', {textContent: inc.slice(0, 2).map(i => i.title).join(' · ')}),
      canInfra ? el('button', {type: 'button', className: 'noc-link', textContent: '인프라 모니터링 →', onclick: () => goIssue({incident: String(inc[0].id)})}) : ''));
    if (unchanged(ctxBar, alerts.map(a => [a.id, a.data?.count]), inc.map(i => i.id), canAlerts, canInfra)) return;
    ctxBar.replaceChildren(...parts); ctxBar.hidden = !parts.length;
  }
  function renderSteps(l, force = false) {
    const on = !sim && selLine !== 'all' && !!l;
    if (steps.hidden === on) steps.hidden = !on;
    if (!on) return;
    const recs = feed.line === selLine && feed.records ? feed.records.slice().sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)) : null;
    // 최근 6건 + (그 안에 없으면) 가장 최근 이상 후보 1건: 정상만 이어질 때도 실제 분류 결과(위치 상자)를 바로 열어 볼 수 있게
    const recent = (recs || []).slice(0, 6), lastAbn = (recs || []).find(x => x.ai_prediction === 'defect');
    if (lastAbn && !recent.includes(lastAbn)) recent.push(lastAbn);
    if (stepPick && !recent.some(r => r.id === stepPick)) stepPick = null;
    const r = recent.find(x => x.id === stepPick) || recent[0];
    if (!force && unchanged(steps, selLine, r?.id, r?.status, r?.review_status, recent.map(x => [x.id, x.status]), feed.failed, !!recs)) return;
    const head = el('div', {className: 'noc-panel-head'}, el('h5', {id: 'noc-steps-t', 'aria-level': '3', textContent: `${l.name} · 단계별 검사 결과`}),
      el('small', {className: 'noc-panel-sub', textContent: r ? `검사 ID ${String(r.id).slice(0, 8)} · ${hms(r.created_at)} · 같은 검사의 단계별 결과` : ''}));
    if (!recs) { steps.replaceChildren(head, el('p', {className: 'hint', textContent: feed.failed ? '검사 기록 조회 실패' : '검사 기록 불러오는 중'})); return; }
    if (!r) { steps.replaceChildren(head, el('p', {className: 'hint', textContent: `최근 ${data.lines?.window_minutes ?? 10}분 이 라인의 검사 기록 없음`})); return; }
    const picker = el('div', {className: 'noc-step-pick', role: 'group', 'aria-label': '최근 검사 선택'}, ...recent.map(x => el('button', {type: 'button', className: 'noc-step-chip', 'data-state': STATUS_KO[x.status]?.[0] || 'neutral',
      'aria-pressed': String(x.id === r.id), 'data-id': x.id, textContent: `${x === lastAbn && recs.indexOf(x) >= 6 ? '최근 이상 후보 · ' : ''}${hms(x.created_at)} · ${STATUS_KO[x.status]?.[1] || x.status}`, onclick: () => { stepPick = x.id; renderSteps(l, true); }})));
    const [final, cards] = stageCards(r);
    steps.replaceChildren(head, picker, cards,
      el('p', {className: 'noc-note'}, `현재 판정: `, pill(final[0], final[1]), r.review_required ? ' · 작업자 최종 판정 필요' : r.review_status === 'finalized' ? ' · 작업자 확정' : ' · AI 자동 판정',
        el('button', {type: 'button', className: 'noc-link', textContent: '이 검사 흐름 보기 →', onclick: () => openTrace([r.id])})));
  }
  const STATUS_KO = {normal: ['ok', '정상'], defect: ['fault', '불량'], untyped: ['warn', '미분류'], review: ['warn', '재검토']};
  // 검사 한 건의 STEP 01~03 카드 (라인 선택 화면 · 검사 흐름 대화상자 공용). 저장된 값만 그린다
  function stageCards(r) {
    const abnormal = r.ai_prediction === 'defect';
    const regions = (Array.isArray(r.regions) ? r.regions : []).map(g => Array.isArray(g) ? {bbox: g} : g).filter(g => Array.isArray(g?.bbox));
    const score = typeof r.anomaly_score === 'number' ? r.anomaly_score : null, thr = typeof r.anomaly_threshold === 'number' ? r.anomaly_threshold : null;
    const link = (n, on) => stations.querySelector(`.noc-station[data-step="${n}"]`)?.classList.toggle('is-linked', on);
    const hook = (node, n) => { for (const [ev, on] of [['mouseenter', true], ['mouseleave', false], ['focusin', true], ['focusout', false]]) node.addEventListener(ev, () => link(n, on)); return node; };
    const step = (n, title, state, stateText, body, note) => hook(el('div', {className: 'noc-step', 'data-state': state, 'data-step': n},
      el('div', {className: 'noc-step-head'}, el('span', {className: 'noc-step-no', textContent: `${Number(n)}단계`}), el('b', {textContent: title}), pill(state, stateText)), body, note ? el('small', {className: 'noc-step-note', textContent: note}) : ''), n);
    const s1 = step('01', '이미지 수신', 'ok', '수신', stepImg(r, null), `${r.filename.split('/').pop()} · ${hms(r.created_at)}`);
    const s2 = step('02', '이상 탐지', score == null ? 'neutral' : abnormal ? 'warn' : 'ok', score == null ? '점수 없음' : abnormal ? '이상 후보' : '정상',
      el('div', {className: 'noc-step-score'}, el('small', {textContent: '이상 점수 (AI 원본) / 임계값'}),
        el('strong', {textContent: score == null ? '미수집' : `${score.toFixed(3)}${thr != null ? ` / ${thr.toFixed(3)}` : ''}`}),
        score != null && thr ? el('span', {className: 'noc-step-gauge', role: 'img', 'aria-label': `점수 ${score.toFixed(3)}, 임계값 ${thr.toFixed(3)} ${score >= thr ? '이상' : '미만'}`},
          el('i', {style: `width:${Math.min(100, score / (thr * 2) * 100).toFixed(1)}%`}), el('b', {style: 'left:50%', title: '임계값'})) : '',
        el('span', {className: 'noc-step-empty', textContent: '히트맵은 저장하지 않아 점수와 임계값만 표시'})),
      abnormal ? '이상 후보 → 2차 분류로 보냄' : '정상 → 2차 분류 생략');
    const s3 = !abnormal ? step('03', '결함 분류', 'idle', '분류 생략', el('span', {className: 'noc-step-empty', textContent: '1차에서 정상으로 판정해 분류 모델을 호출하지 않음'}), '')
      : !r.ai_defect_type ? step('03', '결함 분류', 'warn', '유형 없음', el('span', {className: 'noc-step-empty', textContent: '분류 결과 없음 — 분류 모델 오류 · 미적재 포함 → 미분류로 판정 대기'}), '')
      : step('03', '결함 분류', regions.length ? 'fault' : 'warn', DEFECT_KO[r.ai_defect_type] || r.ai_defect_type, stepImg(r, regions),
        regions.length ? `결함 위치 ${regions.length}곳${regions[0].score != null ? ` · 신뢰도 ${Math.round(regions[0].score * 100)}%` : ''} · 빨간 상자 = AI가 찾은 위치` : '결함 위치 없음 → 재검토로 판정 대기');
    return [STATUS_KO[r.status] || ['neutral', r.status],
      el('div', {className: 'noc-step-row'}, s1, el('span', {className: 'noc-step-arrow', 'aria-hidden': 'true'}), s2, el('span', {className: 'noc-step-arrow', 'aria-hidden': 'true'}), s3)];
  }

  // ------------------------------------------------------------------ 검사 흐름 (같은 검사 ID 하나, GET /api/inference/{id}/trace)
  // 공정도의 움직임은 완료 기록을 재현한 것이고, 여기 시각 · 소요 시간은 DB 에 저장된 값이다. 저장하지 않는 값(모델별 시작 · 종료 시각)은 만들지 않는다
  const JOB_STATE = {PENDING: ['neutral', '접수됨'], QUEUED: ['neutral', '큐 대기'], RUNNING: ['recovery', '처리 중'], RETRY_WAIT: ['warn', '재시도 대기'], COMPLETED: ['ok', '완료'], FAILED: ['fault', '처리 실패']};
  const traceDialog = el('dialog', {className: 'noc-detail noc-trace', 'aria-labelledby': 'noc-trace-title'});
  const traceTitle = el('h3', {id: 'noc-trace-title'}), traceId = el('small'), traceBody = el('div', {className: 'noc-d-content'}), traceClose = el('button', {type: 'button', className: 'secondary', textContent: '닫기'});
  traceDialog.append(el('div', {className: 'noc-d-head'}, el('div', {}, traceId, traceTitle), traceClose), traceBody);
  document.body.append(traceDialog);
  let traceSeq = 0;
  const endTrace = () => { traceSeq++; traceDialog.close(); traceBody.replaceChildren(); };
  traceClose.addEventListener('click', endTrace);
  traceDialog.addEventListener('cancel', e => { e.preventDefault(); endTrace(); });
  const gap = (a, b) => { const ms = Date.parse(b) - Date.parse(a); return Number.isFinite(ms) && ms >= 0 ? secs(ms / 1000) : null; };
  const msec = v => v == null ? '소요 시간 기록 없음' : `${Math.round(v)} ms`;
  // ids: 1건이면 그 검사, 여러 건(공정도에서 'N건' 으로 묶인 표시)이면 위에서 고를 수 있다
  async function openTrace(ids, id = ids[0]) {
    const seq = ++traceSeq;
    if (!traceDialog.open) traceDialog.showModal();
    traceTitle.textContent = '검사 흐름'; traceId.textContent = `검사 ID ${id}`;
    const picker = ids.length > 1 ? el('div', {className: 'noc-step-pick', role: 'group', 'aria-label': `묶인 검사 ${ids.length}건 중 선택`}, ...ids.map(x => el('button', {type: 'button', className: 'noc-step-chip', 'aria-pressed': String(x === id), textContent: String(x).slice(0, 8), onclick: () => openTrace(ids, x)}))) : '';
    traceBody.replaceChildren(...[picker, el('p', {className: 'hint', role: 'status', textContent: '불러오는 중'})].filter(Boolean));
    let d;
    try { d = await ZeroDefectQuery.json(`/api/inference/${encodeURIComponent(id)}/trace`); }
    catch (error) {
      if (seq === traceSeq) traceBody.replaceChildren(...[picker, el('p', {className: 'hint', role: 'alert', textContent: `검사 흐름을 불러오지 못했습니다: ${error.message}`}), el('button', {type: 'button', className: 'secondary', textContent: '다시 시도', onclick: () => openTrace(ids, id)})].filter(Boolean));
      return;
    }
    if (seq !== traceSeq) return;
    const {job, result: x} = d, file = d.filename.split('/').pop(), dt = x?.detector, cl = x?.classifier;
    traceTitle.textContent = `${lineTag(d.line)} · ${file}`;
    const row = (state, name, when, took, note) => el('li', {'data-state': state}, el('i', {'aria-hidden': 'true'}), el('b', {textContent: name}), el('span', {className: 'noc-trace-when', textContent: when}), el('span', {className: 'noc-trace-took', textContent: took || ''}), note ? el('small', {textContent: note}) : '');
    const at = (iso, none = '기록 없음') => iso ? hms(iso) : none;
    const failed = job?.status === 'FAILED', retried = job && job.attempt_count > 1 ? `시도 ${job.attempt_count}/${job.max_attempts}회 · 시각은 마지막 시도 기준` : '';
    const rows = [
      row(job ? 'ok' : 'neutral', '검사 접수', at(job?.created_at), '', job ? '' : '작업 기록 없음 · 완료 1일 뒤 정리되었거나 비동기 접수가 아닌 검사'),
      ...(job ? [row(job.published_at ? 'ok' : 'neutral', '큐 전달', at(job.published_at), gap(job.created_at, job.published_at) && `접수 후 ${gap(job.created_at, job.published_at)}`, retried),
        row(job.started_at ? 'ok' : 'neutral', '처리 시작', at(job.started_at, '시작 전'), gap(job.published_at, job.started_at) && `큐 대기 ${gap(job.published_at, job.started_at)}`)] : []),
      row(!dt ? 'neutral' : dt.is_defect ? 'warn' : 'ok', '1차 이상 탐지', dt ? (dt.is_defect ? '이상 후보' : '정상') : '결과 없음', dt ? msec(dt.latency_ms) : '', dt?.model_name?.replace(/^models:\//, '').replace('/', ' v')),
      row(cl ? (cl.defect_type ? 'fault' : 'warn') : 'neutral', '2차 결함 분류', cl ? (DEFECT_KO[cl.defect_type] || cl.defect_type || '유형 없음') : dt && !dt.is_defect ? '미실행' : '결과 없음', cl ? msec(cl.latency_ms) : '',
        cl ? cl.model_name?.replace(/^models:\//, '').replace('/', ' v') : dt && !dt.is_defect ? '1차에서 정상으로 판정해 호출하지 않음' : ''),
      row(x ? 'ok' : failed ? 'fault' : 'neutral', '결과 저장', x ? at(x.created_at) : failed ? '저장 안 됨' : '완료 전', gap(job?.started_at, job?.completed_at) && `처리 ${gap(job.started_at, job.completed_at)}`)];
    const total = gap(job?.created_at, job?.completed_at), [js, jt] = job ? JOB_STATE[job.status] || ['neutral', job.status] : ['neutral', '기록 없음'];
    const r = x && {id: d.id, line: d.line, filename: d.filename, created_at: x.created_at, ai_prediction: x.prediction, anomaly_score: dt?.anomaly_score, anomaly_threshold: dt?.threshold,
      ai_defect_type: cl?.defect_type, regions: cl?.regions, review_status: x.review_status, status: x.review_status === 'pending' ? (cl?.defect_type ? 'review' : 'untyped') : x.reviewed_label || x.prediction};
    const [final, cards] = r ? stageCards(r) : [null, ''];
    const canHistory = window.ZeroDefectNav && document.querySelector('[data-tab="history"]:not([hidden])');
    traceBody.replaceChildren(...[picker,
      el('dl', {className: 'noc-trace-sum'}, ...[['작업 상태', pill(js, jt)], ['최종 판정', final ? pill(final[0], final[1]) : '결과 없음'],
        ['판정 주체', !x ? '—' : x.review_status === 'pending' ? '작업자 판정 대기' : x.review_status === 'finalized' ? '작업자 확정' : x.review_status === 'cancelled' ? '취소됨' : 'AI 자동 판정'], ['접수 → 완료', total || '기록 없음']]
        .map(([k, v]) => el('div', {}, el('dt', {textContent: k}), el('dd', {}, v)))),
      el('section', {className: 'noc-trace-log', 'aria-labelledby': 'noc-trace-log-t'}, el('h4', {id: 'noc-trace-log-t', textContent: '저장된 단계 기록'}), el('ol', {}, ...rows),
        el('p', {className: 'hint', textContent: '공정도의 움직임은 완료 기록을 재현한 것이고, 이 표는 실제 저장된 값입니다. 모델별 시작 시각은 저장하지 않아 소요 시간만 표시합니다.'})),
      cards ? el('section', {className: 'noc-steps noc-trace-steps', 'aria-label': '단계별 결과'}, cards) : '',
      canHistory && x ? el('button', {type: 'button', className: 'primary noc-trace-go', textContent: '검사 상세 열기', onclick: () => { endTrace(); closeDetail(true); window.ZeroDefectNav.go({tab: 'history', type: 'inspection', id: d.id, filename: d.filename}); }}) : ''].filter(Boolean));
  }

  // 이동 표시: 실제 = 새로 받은 완료 기록(검사 ID)마다 1개, 시연 = 가상 흐름. 모션 감소면 경로 강조만, 화면을 떠나면 모두 정리한다.
  // 결과 카드(건수 · 최근 라인)는 onFeed 가 바로 바꾸고, 이동 표시는 그 기록을 나중에 재현만 한다 (늦거나 생략돼도 결과에 영향 없음).
  // 2초 조회 한 번에 여러 건이 와도 한꺼번에 내보내지 않고 완료 시각의 간격대로 순서대로 출발시킨다. 밀리면 버리지 않고 묶어서(×N) 보여 준다
  const tokens = [], waiting = [];   // waiting: 출발을 기다리는 {line, kind, ids, at} · ids = 실제 검사 ID (묶이면 여러 개)
  const TOKEN_GAP = 270, WAIT_MERGE = 12;   // 이름표가 겹치지 않는 최소 출발 간격(ms) · 이보다 많이 밀리면 묶는다
  let raf = 0, simTimer = 0, launchTimer = 0, lastLaunch = 0;
  const visible = () => onScreen() && !document.hidden;
  function flash(kind) {
    const g = belts[kind]; if (!g) return;
    g.classList.remove('hit'); void g.getBoundingClientRect(); g.classList.add('hit');
    clearTimeout(g._t); g._t = setTimeout(() => g.classList.remove('hit'), 1400);
  }
  const LANDED = {normal: 'res-normal', defect: 'res-defect', review: 'review'};
  // 늦게 받은 옛 기록이 더 새로운 결과를 덮지 않게 완료 시각을 견준다
  function settle(r) {
    const key = LANDED[KIND[r.status] || 'review'], at = Date.parse(r.created_at);
    if (r.line && !(landed[key]?.at > at)) landed[key] = {line: r.line, at};
  }
  // 라인 이름표에서 공용 벨트까지: 그려진 라인만 그 선을 따라 들어온다. 목록에 없는 라인은 새 라인을 만들지 않고 벨트 입구에서 출발한다
  function lanePoints(line) {
    const path = line && [...lanes.children].find(g => g.dataset.line === line)?.querySelector('.lane-path');
    if (!path) return null;
    const len = path.getTotalLength();
    return {len, at: d => path.getPointAtLength(d)};
  }
  function tokenTag(line, n, simulated, ids) {
    const text = `${lineTag(line)}${n > 1 ? ` ${n}건` : ''}`, w = Math.max(38, [...text].reduce((a, c) => a + (c.charCodeAt(0) > 255 ? 10 : 6.4), 10));
    const t = sv('text', {x: 0, y: -15.5, 'text-anchor': 'middle'}); t.textContent = text;
    const g = sv('g', {class: `tok-tag${simulated ? ' sim' : ''}`, 'data-line': line || '', style: `--lane:${laneTone(line)}`}, sv('rect', {x: -w / 2, y: -26, width: w, height: 14, rx: 4}), t);
    if (ids?.length) traceable(g, ids);
    tagLayer.append(g);
    return g;
  }
  // 움직이는 표시를 누르면 그 검사의 흐름을 연다 (키보드 · 모션 감소는 결과 카드 → 최근 검사 목록에서 같은 창을 연다)
  const traceable = (g, ids) => { g.classList.add('tok-open'); g.append(sv('title', {})); g.lastChild.textContent = ids.length > 1 ? `검사 ${ids.length}건 흐름 보기` : '이 검사 흐름 보기'; g.addEventListener('click', e => { e.stopPropagation(); openTrace(ids); }); };
  function spawn(kind, simulated = false, line = null, ids = []) {
    if (!visible()) return;
    if (reduce.matches) { flash(kind); return; }
    const route = routes[kind], len = route.getTotalLength(), lead = simulated ? null : lanePoints(line);
    const g = sv('g', {class: `token${simulated ? ' sim' : ''}`}, sv('ellipse', {cx: 0, cy: 7, rx: 11, ry: 3, class: 'tok-shadow'}), sv('polygon', {points: '-11,-4 0,-9 11,-4 0,1', class: 'tok-top'}), sv('polygon', {points: '-11,-4 0,1 0,7 -11,2', class: 'tok-left'}), sv('polygon', {points: '11,-4 0,1 0,7 11,2', class: 'tok-right'}));
    if (ids.length) { g.prepend(sv('rect', {x: -18, y: -16, width: 36, height: 30, class: 'tok-hit'})); traceable(g, ids); }
    tokLayer.append(g);
    const pre = lead?.len || 0;
    tokens.push({g, tag: simulated ? null : tokenTag(line, ids.length || 1, false, ids), route, len, lead, pre, kind, line, simulated, t0: performance.now(), dur: (len + pre) * (night() ? 6.2 : 5.2)});
    if (!raf) raf = requestAnimationFrame(step);
  }
  function step(now) {
    raf = 0;
    if (!visible()) { clearTokens(); return; }
    for (let i = tokens.length - 1; i >= 0; i--) {
      const t = tokens[i], p = (now - t.t0) / t.dur;
      if (p >= 1) { t.g.remove(); t.tag?.remove(); tokens.splice(i, 1); flash(t.kind); continue; }
      const d = p * (t.len + t.pre) - t.pre, at = d < 0 ? t.lead.at(d + t.pre) : t.route.getPointAtLength(d), move = `translate(${at.x.toFixed(1)} ${(at.y - 5).toFixed(1)})`;
      t.g.setAttribute('transform', move);
      // 정상 경로의 윗줄에서는 이름표가 그림 위로 잘리므로 올라가는 구간에서 제품 아래로 옮긴다
      t.tag?.setAttribute('transform', `translate(${at.x.toFixed(1)} ${(at.y - 5 + 37 * Math.min(1, Math.max(0, (96 - at.y) / 36))).toFixed(1)})`);
      const k = d > SPLIT[t.kind] ? t.kind : '';
      if (t.g.dataset.kind !== k) t.g.dataset.kind = k;
    }
    if (tokens.length) raf = requestAnimationFrame(step);
  }
  function clearTokens() { for (const t of tokens) { t.g.remove(); t.tag?.remove(); } tokens.length = 0; if (raf) cancelAnimationFrame(raf); raf = 0; clearTimeout(launchTimer); launchTimer = 0; waiting.length = 0; }
  // 새 완료 기록을 출발 대기열에 넣는다: 한 조회 안의 완료 시각 간격을 그대로 쓰되 다음 조회 전에 끝나도록 2초를 넘지 않게 줄인다
  function enqueue(records) {
    const now = performance.now(), first = Date.parse(records[0].created_at), span = Date.parse(records.at(-1).created_at) - first, scale = span > 1800 ? 1800 / span : 1;
    for (const r of records) waiting.push({line: r.line || null, kind: KIND[r.status] || 'review', ids: [r.id], at: now + (Date.parse(r.created_at) - first) * scale});
    if (waiting.length > WAIT_MERGE) {
      const merged = new Map();
      for (const w of waiting) { const k = `${w.line}|${w.kind}`, m = merged.get(k); if (m) m.ids.push(...w.ids); else merged.set(k, w); }
      waiting.splice(0, waiting.length, ...merged.values());
    }
    launch();
  }
  function launch() {
    clearTimeout(launchTimer); launchTimer = 0;
    if (!waiting.length) return;
    const wait = Math.max(waiting[0].at, lastLaunch + TOKEN_GAP) - performance.now();
    if (wait > 4) { launchTimer = setTimeout(launch, wait); return; }
    const w = waiting.shift(); lastLaunch = performance.now();
    spawn(w.kind, false, w.line, w.ids);
    launch();
  }
  function syncSimFlow() {
    clearInterval(simTimer); simTimer = 0;
    if (!sim) return;
    simTimer = setInterval(() => { if (!sim || sim.paused?.()) return; const k = sim.nextToken?.(); if (k) spawn(k, true); }, 900);
  }
  function onFeed({body, line}) {
    if (!body || line !== selLine) return;   // 조회하는 동안 라인을 바꿨으면 이전 라인의 응답은 버린다
    const recs = [...new Map((body.records || []).map(r => [r.id, r])).values()].filter(r => selLine === 'all' || r.line === selLine);
    if (feed.line !== selLine) {   // 처음 받은 기록은 이미 끝난 것이므로 움직이지 않고, 결과 카드의 최근 라인만 채운다
      feed.line = selLine; feed.seen = new Set(recs.map(r => r.id));
      for (const k of Object.keys(landed)) delete landed[k];
      if (!sim) recs.forEach(settle);
    }
    else if (!sim) {
      const fresh0 = recs.filter(r => !feed.seen.has(r.id)).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
      for (const r of fresh0) { feed.seen.add(r.id); settle(r); }
      if (fresh0.length && visible()) enqueue(fresh0);
    }
    feed.records = recs; feed.failed = false; feed.at = Date.now();
    if (feed.seen.size > 2000) feed.seen = new Set(recs.map(r => r.id));
    render();
  }
  const feedPoll = ZeroDefectQuery.poll({interval: () => 2000,   // 앞 조회가 끝난 뒤 2초 (겹쳐 보내지 않는다)
    read: async signal => { const line = selLine;
      return {line, body: await ZeroDefectQuery.json(line === 'all' || line.startsWith('sim-') ? '/api/lines/feed' : `/api/lines/feed?line=${encodeURIComponent(line)}`, {signal})}; },
    success: onFeed, failure() { feed.failed = true; render(); }});

  // ------------------------------------------------------------------ 비동기 파이프라인 토폴로지
  // 노드 = 실제 단계(overview.pipeline.stages). 누르면 같은 화면의 상세 · 시계열이 바뀐다 (대화상자는 '심층 상세'에서만)
  const STAGE_TECH = {intake: ['fastapi'], outbox: ['postgresql'], queue: ['rabbitmq'], model: ['mlflow'], result: ['postgresql']};
  const SHORT = {intake: '접수 API', outbox: 'DB · Outbox', publisher: 'Publisher', queue: 'RabbitMQ', consumer: 'Consumer', model: 'Model Server', result: '결과 저장'};
  const STAGE_IDS = Object.keys(SHORT);
  let selStage = 'queue';
  const metricRows = id => {
    const s = stageOf(id), m = s?.metrics || {}, all = Object.assign({}, ...stages().map(x => x.metrics || {}));
    const v = (x, f, na = NA) => x == null ? na : f(x);
    const perMin = x => `${num(x)} 건/분`, cnt = x => `${num(x, 0)} 건`;
    const champion = data.models?.models?.find(x => x.id === 'champion');
    const R = {
      intake: [['접수량', v(m.intake_per_min, perMin)], ['거절 (4xx 입력 오류)', v(m.rejected_per_min, perMin)], [`접수 · ${data.overview?.pipeline?.kpis?.window_minutes ?? 5}분`, v(m.window_submitted, cnt)], ['접수 지연', '미수집']],
      outbox: [['미전송', v(m.outbox_unpublished, cnt)], ['최장 미전송', v(m.outbox_oldest_seconds, x => x === 0 ? '대기 없음' : secs(x))], ['DB 조회 (Publisher)', v(m.db_snapshot_up, x => x ? '성공' : '실패')]],
      publisher: [['발행량', v(m.published_per_min, perMin)], ['발행 실패', '미수집 (지표 미연동)']],
      queue: [['Queue 대기 (Ready)', v(m.rabbitmq_ready, cnt)], ['처리 중 (Unacked)', v(m.rabbitmq_unacked, cnt)], ['Consumer 수 (수집 대상)', v(all.consumer_targets_up, x => `${num(x, 0)}`)], ['처리량 (Consumer)', v(all.throughput_per_min, perMin)]],
      consumer: [['처리량', v(m.throughput_per_min, perMin)], ['오류', v(m.consumer_errors_per_min, perMin)], ['처리 p95', v(m.process_p95_seconds, x => secs(x))],
        ['상태', m.consumer_states ? Object.entries(m.consumer_states).filter(([, n]) => n).map(([k, n]) => `${({idle: '대기', busy: '처리 중', connecting: '연결 중', waiting_model: '모델 대기'})[k] || k} ${n}`).join(' · ') || '없음' : NA]],
      model: [['운영 모델', champion ? `${champion.model_name?.split('/').slice(-2).join(' v') || NA}` : NA], ['/predict 요청', v(m.predict_per_min, perMin)], ['/predict p95', v(m.predict_p95_seconds, x => secs(x), '요청 없음')],
        ['요청 실패 (5xx)', v(m.predict_5xx_per_min, perMin, '미수집')], ['라인 검사 /infer', v(m.infer_per_min, perMin)],
        ['/infer p95', m.infer_per_min === 0 ? '요청 없음' : v(m.infer_p95_seconds, x => secs(x))], ['순수 추론 p95', m.infer_per_min === 0 ? '요청 없음' : v(m.inference_p95_seconds, x => secs(x))],
        ['모델 적재', v(m.model_ready, x => x ? '적재됨' : '미적재')]],
      result: [[`완료 · ${data.overview?.pipeline?.kpis?.window_minutes ?? 5}분`, v(m.window_completed, cnt)], ['처리 실패', v(m.window_failed, cnt)], ['실패율', v(m.failure_rate, x => pct(x, 1), '처리 없음')], ['E2E p95', v(m.e2e_p95_seconds, x => secs(x), '완료 없음')], ['최장 대기', v(m.oldest_wait_seconds, x => x === 0 ? '대기 없음' : secs(x))]],
    };
    return R[id] || [];
  };
  // 노드별 시계열: 이 화면에서 10초마다 받은 실제 단계 지표 (서버 시계열 API 없음 → 상세 분석은 Grafana)
  const SERIES = {intake: [['intake_per_min', '접수량', '건/분']], outbox: [['outbox_unpublished', '미전송', '건']], publisher: [['published_per_min', '발행량', '건/분']],
    queue: [['rabbitmq_ready', 'Ready', '건'], ['rabbitmq_unacked', 'Unacked', '건']], consumer: [['throughput_per_min', '처리량', '건/분']], model: [['predict_p95_seconds', '/predict p95', '초']],
    result: [['e2e_p95_seconds', 'E2E p95', '초']]};
  function renderTopo() {
    const p = data.overview?.pipeline;
    topoTag.hidden = !sim; topoTag.textContent = '시연 · 가상'; topoTag.dataset.mode = 'sim';
    if (!sim && (!p || p.status !== 'ok')) {
      flow.replaceChildren(el('li', {className: 'noc-empty'}, !data.overview ? (fresh.get('파이프라인')?.failed ? '파이프라인 조회 실패' : '불러오는 중') : `미수집 · ${p?.reason || '지표 없음'}`));
      tDetail.replaceChildren(); tChart.replaceChildren(); return;
    }
    const items = STAGE_IDS.map(id => {
      const s = stageOf(id), b = holder(id, 'noc-tnode', key => selectStage(key, true)), state = stateOf(id, s ? STAGE_STATE[s.status] : 'neutral');
      const stTxt = s?.suspect && !sim ? '병목 의심' : STATE[state];
      if (!unchanged(b, state, id === selStage, stTxt)) {
      b.dataset.state = state; b.dataset.anchor = `pipe.${id}`; b.setAttribute('aria-pressed', String(id === selStage));
      b.replaceChildren(el('span', {className: 'noc-tnode-top'}, el('i'), logos(STAGE_TECH[id]?.slice(0, 1)) || ''), el('b', {textContent: SHORT[id]}), state === 'ok' ? '' : el('span', {className: 'noc-tnode-st'}, stTxt));
      b.title = `${SHORT[id]} · ${stTxt}`;
      b.setAttribute('aria-label', `${SHORT[id]}: ${s?.suspect && !sim ? '병목 의심 (추정)' : STATE[state]}${id === selStage ? ' · 선택됨' : ''}`);
      }
      let li = b.parentElement; if (!li || li.tagName !== 'LI') li = el('li', {}, b);
      li.dataset.state = state; li.dataset.sel = String(id === selStage);
      return li;
    });
    // 선택 노드와 이어진 연결선(앞 · 뒤)을 강조 (Path Highlight)
    const i = STAGE_IDS.indexOf(selStage);
    items.forEach((li, n) => { li.dataset.edge = n === i || n === i + 1 ? 'on' : ''; });
    if (flow.children.length !== items.length || items.some((li, n) => flow.children[n] !== li)) flow.replaceChildren(...items);
    renderStageDetail();
  }
  function selectStage(id, user = false) {
    if (id === selStage && !user) return;
    const changed = id !== selStage; selStage = id;
    renderTopo();
    if (changed && user) M?.swap?.(tDetail, {distance: 6, duration: 260});
  }
  function renderStageDetail() {
    const id = selStage, s = stageOf(id), state = NODES.get(id)?.dataset.state || 'neutral';
    const rows = sim ? (sim.metrics?.(id) || []).map(([k, val]) => [k, `${val}`]) : metricRows(id);
    tDetail.replaceChildren(
      el('div', {className: 'noc-td-head'}, logos(STAGE_TECH[id]) || '', el('b', {textContent: SHORT[id]}), pill(state)),
      el('dl', {className: 'noc-td-list'}, ...rows.map(([k, val]) => el('div', {}, el('dt', {textContent: k}), el('dd', {className: /미수집|실패|미연동/.test(val) ? 'na' : '', textContent: val})))),
      sim ? el('p', {className: 'noc-sim-flag', textContent: '시연 값 · 가상'}) : s?.reason ? el('p', {className: 'hint', textContent: s.reason}) : '',
      el('div', {className: 'noc-td-actions'},
        el('button', {type: 'button', className: 'noc-link', textContent: '심층 상세 ↗', onclick: e => openDetail(id, e.currentTarget)}),
        !sim && toolsFor(id).find(t => t[0] && /Loki/.test(t[0])) ? el('a', {className: 'noc-link', href: toolsFor(id).find(t => t[0] && /Loki/.test(t[0]))[1], target: '_blank', rel: 'noopener noreferrer', textContent: '로그 ↗'}) : ''));
    const series = SERIES[id] || [];
    const pts = sim ? (sim.stageSeries?.(id) || []) : trend.slice(-60).map(t => ({at: t.at, ...(t.stages?.[id] || {})}));
    tChart.replaceChildren(el('div', {className: 'noc-chart-head'}, el('b', {textContent: `${series.map(x => x[1]).join(' · ')}`}), el('small', {textContent: sim ? '가상 (시연)' : '화면을 연 뒤부터', title: '이 화면이 10초마다 받은 실제 값 (최대 10분). 서버에 저장된 시계열은 Grafana에서 봅니다'})),
      chart(pts, series.map(([f, label], n) => ({field: f, label, cls: `s${n + 1}`})), {unit: series[0]?.[2], w: chartW.get(tChart) || 300, h: 176}),
      el('div', {className: 'noc-legend'}, ...series.map(([, label], n) => el('span', {className: `s${n + 1}`}, el('i'), label))));
  }

  // ------------------------------------------------------------------ 시계열 차트 (SVG, 외부 라이브러리 없음)
  // 축 · 단위 · 시각을 같이 그린다. 값 2개 미만이면 '수집 중', 모두 null 이면 '미수집'. 이중 축: right=true 인 계열은 오른쪽 눈금
  function chart(pts, series, {unit = '', unitR = '', w = 420, h = 132} = {}) {
    const W = Math.max(220, Math.round(w)), H = h, L = 34, R = series.some(s => s.right) ? 34 : 10, T = 16, B = 22, x0 = L, x1 = W - R, y0 = T, y1 = H - B;
    const svgC = sv('svg', {viewBox: `0 0 ${W} ${H}`, class: 'noc-chart', role: 'img'});
    const usable = series.filter(s => pts.filter(p => p[s.field] != null).length >= 2);
    const label = usable.length ? series.map(s => { const last = [...pts].reverse().find(p => p[s.field] != null); return `${s.label} 최근 ${last ? num(last[s.field]) : '—'}`; }).join(', ') : '데이터 부족';
    svgC.setAttribute('aria-label', `${series.map(s => s.label).join(' · ')} 추세: ${label}`);
    const top = side => { const vals = pts.flatMap(p => series.filter(s => !!s.right === side).map(s => p[s.field])).filter(v => v != null); const m = Math.max(0, ...vals); return m <= 0 ? 1 : m * 1.15; };
    const tl = top(false), tr = top(true);
    const fmt = v => v >= 100 ? num(v, 0) : num(v, v >= 10 ? 0 : 1);
    for (const f of [0, .5, 1]) {
      const y = y1 - f * (y1 - y0);
      svgC.append(sv('path', {d: `M${x0} ${y}H${x1}`, class: 'grid'}), sv('text', {x: x0 - 5, y: y + 3.5, 'text-anchor': 'end', class: 'axis'}, document.createTextNode(fmt(tl * f))));
      if (R > 10) svgC.append(sv('text', {x: x1 + 5, y: y + 3.5, class: 'axis'}, document.createTextNode(fmt(tr * f))));
    }
    svgC.append(sv('text', {x: 2, y: 8, class: 'axis unit'}, document.createTextNode(unit)));
    if (R > 10) svgC.append(sv('text', {x: W - 2, y: 8, 'text-anchor': 'end', class: 'axis unit'}, document.createTextNode(unitR)));
    if (pts.length) {
      const t0 = pts[0].at, tN = pts[pts.length - 1].at, span = Math.max(1, tN - t0);
      const X = t => x0 + (pts.length < 2 ? 0 : (t - t0) / span) * (x1 - x0);
      const hm = t => new Date(t).toLocaleTimeString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false, hour: '2-digit', minute: '2-digit', second: pts.length < 2 || span < 120000 ? '2-digit' : undefined});
      for (const [t, anchor] of [[t0, 'start'], [tN, 'end']]) if (pts.length >= 2 || anchor === 'start') svgC.append(sv('text', {x: X(t), y: H - 6, 'text-anchor': anchor, class: 'axis'}, document.createTextNode(hm(t))));
      for (const s of usable) {
        const top0 = s.right ? tr : tl;
        const d = pts.map(p => p[s.field] == null ? null : [X(p.at), y1 - (p[s.field] / top0) * (y1 - y0)]).reduce((acc, xy) => { if (!xy) { acc.pen = false; return acc; } acc.d += `${acc.pen ? 'L' : 'M'}${xy[0].toFixed(1)} ${xy[1].toFixed(1)}`; acc.pen = true; acc.last = xy; return acc; }, {d: '', pen: false});
        if (s.area && d.d) svgC.append(sv('path', {d: `${d.d}L${d.last[0].toFixed(1)} ${y1}L${X(pts.find(p => p[s.field] != null).at).toFixed(1)} ${y1}Z`, class: `area ${s.cls}`}));
        svgC.append(sv('path', {d: d.d, class: `line ${s.cls}`, 'vector-effect': 'non-scaling-stroke'}));
      }
    }
    // 장애 표시선: 실제 시작 · 해소 시각을 같은 시간축에 놓는다 (범위 밖이면 그리지 않는다, 고정 좌표 없음)
    if (pts.length >= 2) {
      const t0 = pts[0].at, tN = pts[pts.length - 1].at, X = t => x0 + (t - t0) / Math.max(1, tN - t0) * (x1 - x0);
      for (const i of [...openIncidents(), ...(data.recent?.incidents || [])]) for (const [at, kind] of [[i.started_at, '시작'], [i.resolved_at, '해소']]) {
        const t = at && Date.parse(at); if (!t || t < t0 || t > tN) continue;
        const g = sv('g', {class: `inc-mark ${kind === '해소' ? 'ok' : 'fault'}`}, sv('path', {d: `M${X(t).toFixed(1)} ${y0}V${y1}`}), sv('text', {x: (X(t) + 3).toFixed(1), y: y0 + 8}, document.createTextNode(`#${i.id} ${kind}`)));
        g.append(sv('title', {}, document.createTextNode(`장애 #${i.id} ${i.title} · ${kind} ${new Date(t).toLocaleTimeString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false})}`))); svgC.append(g);
      }
    }
    if (!usable.length) {
      const allNull = pts.length >= 2 && series.every(s => pts.every(p => p[s.field] == null));
      svgC.append(sv('text', {x: (x0 + x1) / 2, y: (y0 + y1) / 2 + 4, 'text-anchor': 'middle', class: 'empty'}, document.createTextNode(allNull ? '미수집 · 값 없음' : '표본 수집 중 (10초 간격 · 2개 이상 필요)')));
    }
    return svgC;
  }
  function trendPanel(box, id, title, series, units) {
    const head = el('div', {className: 'noc-panel-head'}, el('h4', {id, 'aria-level': '2'}, icon(ICON.trend), title), el('small', {className: 'noc-panel-sub', textContent: sim ? '가상 (시연)' : '화면을 연 뒤부터', title: '이 화면이 10초마다 받은 실제 값 (최대 10분). 서버에 저장된 시계열은 Grafana에서 봅니다'}),
      el('div', {className: 'noc-legend'}, ...series.map(s => el('span', {className: s.cls}, el('i'), `${s.label}${s.unit ? ` (${s.unit})` : ''}`))));
    const pts = sim ? (sim.series?.() || []) : trend.slice(-60);
    const open = el('button', {type: 'button', className: 'noc-chart-btn', 'data-key': 'trend', 'aria-label': `${title} — Grafana 시계열 상세 열기`, onclick: e => openDetail('trend', e.currentTarget)},
      chart(pts, series, {...units, w: chartW.get(box) || 420, h: 116}), el('small', {className: 'hint', textContent: sim ? '시연 값 · 실제 추세와 섞지 않음' : '긴 기간은 Grafana에서 보기 ↗'}));
    box.replaceChildren(head, open);
  }
  function renderTrends() {
    trendPanel(trendT, 'noc-tt-t', '검사 처리량 추세', [{field: 'intake', label: '접수', cls: 's1', unit: '건/분'}, {field: 'done', label: '완료', cls: 's2', unit: '건/분', area: true}], {unit: '건/분'});
    trendPanel(trendQ, 'noc-tq-t', 'Queue 대기 추세', [{field: 'queue', label: 'Ready', cls: 's3', unit: '건'}, {field: 'unacked', label: 'Unacked', cls: 's1', unit: '건'}], {unit: '건'});
    trendPanel(trendE, 'noc-te-t', 'E2E 검사 지연 추세', [{field: 'e2e', label: 'E2E p95', cls: 's1', unit: '초'}], {unit: '초'});
  }
  function renderBottom() {
    renderTrends();
    const sub = root.querySelector('.noc-q-sub-resources'); if (sub) sub.textContent = k8s() ? '(Kubernetes)' : '(컨테이너)';
    // 활성 장애: 확인된 장애(기록) · 영향 의심(기록의 영향 단계)을 나눠 보인다. 조회 실패는 '장애 없음'으로 보이지 않는다
    const inc = openIncidents();
    if (sim) { incBody.replaceChildren(...(sim.incidents?.() || []).map(i => incItem(i, true)), el('p', {className: 'noc-sim-flag', textContent: '시연 · 가상 장애 (실제 기록은 시연 종료 후 표시)'})); return; }
    const incidentFailed = !!fresh.get('장애')?.failed;
    if (!data.incidents || incidentFailed && !inc.length) { incBody.replaceChildren(el('p', {className: 'noc-empty-state', 'data-state': 'neutral'}, icon(ICON.info), el('b', {textContent: fresh.get('장애')?.failed ? '장애 기록 조회 실패' : '불러오는 중'}), el('small', {textContent: fresh.get('장애')?.failed ? '활성 장애 없음으로 판단할 수 없습니다' : ''}))); return; }
    if (!inc.length) { incBody.replaceChildren(el('p', {className: 'noc-empty-state', 'data-state': 'ok'}, icon(ICON.check), el('b', {textContent: '진행 중인 장애가 없습니다.'}), el('small', {textContent: `장애 기록 기준 · 조회 ${fresh.get('장애')?.at ? time(new Date(fresh.get('장애').at).toISOString()) : '—'}`}))); return; }
    incBody.replaceChildren(incidentFailed ? el('p', {className: 'hint', textContent: '조회 실패 · 마지막 정상 조회 기록'}) : '',
      el('ul', {className: 'noc-inc-list'}, ...inc.slice(0, 4).map(i => incItem(i, false))), inc.length > 4 ? el('small', {className: 'hint', textContent: `외 ${inc.length - 4}건 · 장애 이력에서 확인`}) : '');
  }
  function incItem(i, virtual) {
    const dur = i.started_at ? Date.now() - Date.parse(i.started_at) : null;
    return el('li', {}, el('button', {type: 'button', className: 'noc-inc', 'data-severity': i.severity,
      onclick: () => virtual ? openDetail(i.stage || 'incidents') : window.ZeroDefectNav?.go({tab: 'monitor', view: 'incidents', type: 'incident', id: String(i.id)})},
      el('span', {className: 'noc-inc-top'}, pill(i.severity === 'critical' ? 'fault' : 'warn', i.severity === 'critical' ? '심각' : '경고'), el('b', {textContent: i.title})),
      el('small', {textContent: [`대상 ${i.stage_label || SHORT[i.stage] || i.target?.id || '—'}`, i.started_at ? `${time(i.started_at)}부터 · ${dur != null ? ago(dur).replace(' 전', '') : ''} 지속` : '',
        i.impact?.stages?.length ? `영향 의심 ${i.impact.stages.map(s => SHORT[s] || s).join(' · ')}` : '', i.acknowledged_at ? '확인됨' : '미확인'].filter(Boolean).join(' · ')})));
  }

  // ------------------------------------------------------------------ 실행 인프라 · 검사 모델 MLOps (압축 행)
  function renderInfra() {
    const o = data.overview, prom = o?.prometheus;
    infraEnv.textContent = k8s() ? 'Kubernetes' : o ? 'DEV · Podman' : '';
    const targets = prom?.targets || [], up = targets.filter(t => t.health === 'up').length;
    const byJob = name => Object.fromEntries((prom?.vectors?.[name] || []).map(v => [v.labels.job, v.value]));
    const cpu = byJob('process_cpu_cores'), mem = byJob('process_memory_bytes');
    const tgt = comp => targets.find(t => t.component === comp);
    const res = data.resources, fs = res?.storage?.filesystem?.status === 'ok' ? res.storage.filesystem.filesystems?.[0] : null;
    const ext = res?.pod_network?.status === 'ok' ? res.pod_network.interfaces?.find(i => i.scope === 'external') : null;
    const dbUp = stageOf('outbox')?.metrics?.db_snapshot_up;
    const api = tgt('api');
    const items = [
      row('web', {title: 'Web / API', tech: ['nginx', 'fastapi'], base: !o ? 'neutral' : api ? (api.health === 'up' ? 'ok' : 'fault') : 'ok', note: !o ? undefined : api ? undefined : '응답 중',
        cells: [api ? '' : '웹 응답 중', api && cpu[api.job] != null ? `CPU ${num(cpu[api.job] * 1000, 0)}m` : 'CPU 미수집', api && mem[api.job] != null ? `메모리 ${bytes(mem[api.job])}` : '메모리 미수집'],
        hint: '정적 화면 · /api · /grafana 프록시 · 프로세스 지표 (컨테이너 cgroup 아님)'})];
    if (k8s() && data.k8s?.status === 'ok') {
      const nodes = data.k8s.nodes || [], pods = (data.k8s.pods || []).filter(p => p.health !== 'succeeded');
      const cp = nodes.filter(n => (n.roles || []).some(r => /control/.test(r))), workers = nodes.filter(n => !cp.includes(n));
      items.push(row('nodes', {title: 'Node', tech: ['kubernetes'], base: nodes.every(n => n.ready) ? 'ok' : 'fault', cells: [`Control Plane ${cp.filter(n => n.ready).length}/${cp.length}`, `Worker ${workers.filter(n => n.ready).length}/${workers.length}`]}));
      items.push(row('pods', {title: '워크로드 · Pod', tech: ['kubernetes'], base: pods.every(p => p.all_ready) ? 'ok' : 'warn', cells: [`Ready ${pods.filter(p => p.all_ready).length}/${pods.length}`, `재시작 반복 ${pods.filter(p => p.health === 'crashloop').length}`]}));
    } else items.push(row('pod', {title: k8s() ? '워크로드 (K8s API 미연결)' : 'Prometheus 수집 대상', tech: ['podman'], base: !targets.length ? 'neutral' : up === targets.length ? 'ok' : 'fault',
      cells: [`수집 성공 ${up}/${targets.length}`, k8s() ? 'Node · Pod 미수집' : '컨테이너 수 미수집', ''], hint: 'Prometheus 수집 대상 수 (실제 컨테이너 개수 미확인)'}));
    items.push(row('db', {title: 'PostgreSQL', tech: ['postgresql'], base: dbUp == null ? 'neutral' : dbUp ? 'ok' : 'fault', cells: [dbUp == null ? '미수집' : dbUp ? '조회 정상' : '조회 실패', '기록 · 큐 · Outbox'], hint: 'Publisher 의 Outbox 조회 성공 여부 기준'}),
      row('storage', {title: 'Storage', glyph: ICON.cube, base: fs ? (fs.used_ratio > 0.9 ? 'fault' : fs.used_ratio > 0.8 ? 'warn' : 'ok') : 'neutral',
        cells: fs ? [`사용 ${pct(fs.used_ratio, 1)}`, `${bytes(fs.used_bytes)} / ${bytes(fs.total_bytes)}`] : [res?.storage?.pvc?.status === 'ok' ? 'PVC' : '미수집'], hint: fs ? fs.mounts.join(' · ') : ''}),
      row('network', {title: 'Network', glyph: '<path d="M4 12h16M12 4c2.5 2.5 2.5 13.5 0 16M12 4c-2.5 2.5-2.5 13.5 0 16"/><circle cx="12" cy="12" r="8.5"/>', base: 'neutral', note: ext || res?.hubble?.status === 'ok' ? '수집 중 · 상태 미판정' : '미수집',
        cells: ext ? [`수신 ${rate(ext.rx_bps)}`, `송신 ${rate(ext.tx_bps)}`] : [k8s() ? `Hubble ${res?.hubble?.status === 'ok' ? '수집' : '미수집'}` : '미수집'], hint: k8s() ? '통신 상태는 별도 확인' : 'Pod 공유 네트워크 외부 인터페이스 (/proc/net/dev) · 전송률은 연결 상태를 판정하지 않음'}),
      row('observe', {title: 'Observability', tech: ['prometheus', 'grafana'], base: prom?.source?.status === 'ok' ? 'ok' : prom ? 'fault' : 'neutral',
        cells: prom ? [`수집 대상 ${up}/${targets.length}`, `경보 규칙 ${prom.alert_rules ?? NA} · 발생 ${(prom.alerts || []).filter(a => a.state === 'firing').length}`] : ['미수집']}));
    place(infraRows, ...items);
  }
  function renderMlops() {
    const ms = data.training?.models?.status === 'ok' ? data.training.models.models : null;
    const job = (data.jobs || [])[0], running = (data.jobs || []).filter(j => j.status === 'running').length;
    const champion = data.models?.models?.find(x => x.id === 'champion');
    const mrow = (key, label, uri, m) => row(key, {title: label, glyph: key === 'm-detector' ? '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/>' : '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9Z"/>',
      base: !uri ? (data.models ? 'warn' : 'neutral') : m?.serving_in_sync === false ? 'warn' : 'ok', note: !uri && data.models ? '운영 모델 없음' : m?.serving_in_sync === false ? '서빙 버전 불일치' : undefined,
      cells: [uri ? uri.replace(/^models:\//, '').replace('/', ' v') : '—', m && (m.serving ?? m.serving_version) != null ? `서빙 v${m.serving ?? m.serving_version}` : ''],
      hint: m?.aliases?.champion ? `champion v${m.aliases.champion.version}` : ms ? 'champion 없음' : ''});
    const det = ms?.find(m => /이상/.test(m.label)), cls = ms?.find(m => /분류/.test(m.label));
    place(mlRows,
      mrow('m-detector', '이상치 탐지 모델', champion?.model_name, det), mrow('m-classifier', '결함 분류 모델', champion?.classifier_name, cls),
      row('registry', {title: 'MLflow Registry', tech: ['mlflow'], base: !ms ? 'neutral' : 'ok', cells: ['버전 · 별칭', '수동 승격'], hint: '모델 버전 · champion 별칭 관리 · 승격은 재학습 화면에서 수동'}),
      row('train', {title: '재학습', glyph: ICON.refresh, base: !data.training ? 'neutral' : data.training.trainer?.status !== 'ok' ? 'warn' : job?.status === 'failed' ? 'warn' : 'ok',
        note: data.training && data.training.trainer?.status !== 'ok' ? '학습 서버 미연결' : undefined,
        cells: [running ? `실행 중 ${running}` : job ? `최근 ${job.model} ${({succeeded: '성공', failed: '실패', cancelled: '중지'})[job.status] || job.status}` : '학습 기록 없음', job?.started_at ? hms(job.started_at).slice(0, 5) : '']}),
      row('ci', {title: '이미지 빌드 · 배포', tech: ['tekton'], base: 'off', note: '미연동', cells: ['Tekton · Zot · Argo CD'], hint: '서비스 이미지 CI/CD · 모델 등록 · 승격과 별개'}));
  }

  // 차트는 그릴 자리의 실제 폭(px)을 viewBox 폭으로 쓴다 → 글자 · 선 굵기가 화면 폭에 따라 줄지 않는다.
  // 폭이 8px 이상 바뀌고 크기 변화가 멈춘 뒤(300ms, 사이드바 FLIP 등 전환 중에는 다시 그리지 않음) 차트만 다시 그린다 (전체 다시 그리기 아님)
  const chartW = new Map();
  let chartTimer = 0, chartFirst = true;
  const redrawCharts = () => { chartTimer = 0; if (!onScreen() || !data.overview && !sim) return; renderTrends(); if (sim || data.overview?.pipeline?.status === 'ok') renderStageDetail(); };
  const chartRO = new ResizeObserver(entries => {
    let changed = false;
    for (const e of entries) { const w = Math.round(e.contentRect.width); if (w > 0 && Math.abs((chartW.get(e.target) || 0) - w) >= 8) { chartW.set(e.target, w); changed = true; } }
    if (!changed) return;
    if (chartFirst) { chartFirst = false; if (!root.hidden) render(); return; }   // 처음 측정은 바로 (첫 그림을 실제 폭으로)
    clearTimeout(chartTimer); chartTimer = setTimeout(redrawCharts, 300);
  });
  for (const box of [tChart, trendT, trendQ]) chartRO.observe(box);

  // ------------------------------------------------------------------ 렌더 · 조회
  function renderNow() {
    renderQueued = false;
    if (view === 'line' || lent.has('line')) { renderProcess(); renderStageStrip(); }
    if (view === 'infra' || lent.has('infra')) { renderBar(); resourceHost.hidden = data.resources?.usage?.status === 'ok'; renderTopo(); renderInfra(); renderMlops(); renderBottom(); }
    placeTabSlider(false);
    if (dialog.open && current) fillSummary(current);
  }
  // 화면 진입 때 여러 조회가 따로 도착해도 다음 프레임에 한 번만 그린다
  let renderQueued = false, syncViews = null;
  function render() { if (!renderQueued) { renderQueued = true; requestAnimationFrame(renderNow); } }

  // resume: 관제 화면을 잠깐 떠났다 오면 주기 안의 값은 다시 받지 않는다
  // 같은 주소를 공통 패널(monitor-panels.js)과 한 번만 조회한다 (패널 모듈이 없으면 예전처럼 직접 조회)
  const source = (name, url, interval, key, after) => {
    const success = body => { data[key] = body; fresh.set(name, {at: Date.now(), failed: false}); after?.(body); render(); };
    const failure = () => { fresh.set(name, {...fresh.get(name), failed: true}); render(); };   // 실패해도 이전 값을 지우지 않는다
    return window.ZeroDefectMonitorPanels?.poll ? window.ZeroDefectMonitorPanels.poll({url, interval, success, failure})
      : ZeroDefectQuery.poll({interval: () => interval, resume: true, read: signal => ZeroDefectQuery.json(url, {signal}), success, failure});
  };   // 실패해도 이전 값을 지우지 않는다
  const resolvedToast = new Set();
  let knownOpen = null;
  const linesPoll = source('생산라인', '/api/lines', 10000, 'lines');
  const polls = [
    source('파이프라인', '/api/monitoring/overview', 10000, 'overview', body => {
      const k = body.pipeline?.kpis;
      if (k) {
        trend.push({at: Date.now(), intake: k.intake_per_min, done: k.throughput_per_min, queue: k.queue_ready, unacked: k.queue_unacked, e2e: k.e2e_p95_seconds,
          stages: Object.fromEntries((body.pipeline.stages || []).map(s => [s.id, s.metrics || {}]))});
        if (trend.length > 60) trend.shift();
      }
    }),
    source('장애', '/api/monitoring/incidents?status=open', 15000, 'incidents', body => {
      // 해결 알림: 화면을 보는 동안 열린 장애가 목록에서 빠지면 한 번 알린다 (발생 알림은 종 알림이 담당)
      const ids = new Map((body.incidents || []).map(i => [i.id, i]));
      if (knownOpen) for (const [id, i] of knownOpen) if (!ids.has(id) && !resolvedToast.has(id)) {
        resolvedToast.add(id);
        window.ZeroDefectToast?.show({level: 'success', title: '장애 해결 기록', text: `${i.title} · 조건 해소가 기록되었습니다. 처리 정상화는 처리량 · Queue 회복으로 따로 확인하세요.`,
          action: {label: '장애 상세', run: () => window.ZeroDefectNav?.go({tab: 'monitor', view: 'incidents', type: 'incident', id: String(id)})}});
      }
      knownOpen = ids;
    }),
    linesPoll,
    source('모델', '/api/models', 60000, 'models'),
    source('알림', '/api/alerts', 30000, 'alerts'),   // 불량률 경보 (서버 alerts.defect_rate_alert 기준)
  ];
  whenVisible(root, polls);
  window.addEventListener('account-assignments-changed', () => linesPoll.refresh());   // 라인 설정에서 이름 · 활성을 바꾸면 바로 반영
  const commonPolls = [...polls];
  // 보기별 조회: 해당 보기가 보일 때만 (생산라인 = 선택 라인 기록, 실행 인프라 = 자원 · K8s · 학습)
  const viewPolls = {line: [feedPoll], infra: [
    source('자원', '/api/monitoring/resources', 15000, 'resources'),
    source('K8s', '/api/monitoring/kubernetes', 15000, 'k8s'),
    source('최근 장애', '/api/monitoring/incidents?limit=5', 30000, 'recent'),   // 차트 장애 표시선 (해소된 장애 포함)
    source('학습', '/api/training/overview', 60000, 'training'),
    source('학습 이력', '/api/training/jobs', 30000, 'jobs')], perf: []};
  syncViews = () => { stageWatch?.off(); stageWatch = watchStage(); for (const [k, ps] of Object.entries(viewPolls)) for (const p of ps) onScreen(k) ? p.start() : p.stop();
    if (lent.size) for (const p of commonPolls) p.start(); };   // whenVisible 은 이 화면이 보일 때만 켠다
  polls.push(...Object.values(viewPolls).flat());
  setView(view);
  refreshBtn.addEventListener('click', () => { for (const p of polls) p.refresh(); M?.bump?.(refreshBtn); });
  incChip.addEventListener('click', e => openDetail('incidents', e.currentTarget));
  setInterval(() => { if (visible()) renderHead(); }, 1000);
  // 머리 도구는 관제 화면이 보일 때만 (페이지 제목 줄은 모든 화면이 같이 쓴다)
  const syncHead = () => { headTools.hidden = root.hidden || !!root.closest('[hidden]'); };
  // 화면을 떠나면 이동 표시를 정리한다 (다시 오면 새 기록부터 다시 보여 준다)
  const leave = () => { syncHead(); syncViews(); if (!visible()) { clearTokens(); feed.line = null; } };
  new MutationObserver(leave).observe(document.getElementById('panel-monitor'), {attributes: true, attributeFilter: ['hidden']});
  new MutationObserver(leave).observe(root, {attributes: true, attributeFilter: ['hidden']});
  document.addEventListener('visibilitychange', leave);
  syncHead();

  // 서버의 권한 검사와 별개로 이전 사용자 관측 데이터가 재진입 때 표시되지 않도록 초기화한다.
  function resetSession() {
    for (const poll of polls) poll.reset();
    for (const key of Object.keys(data)) data[key] = null;
    fresh.clear();
    trend.length = 0;
    knownOpen = null;
    resolvedToast.clear();
    if (traceDialog.open) endTrace();
    clearTokens();
    selLine = 'all';
    feed.line = null;
    feed.records = null;
    feed.seen.clear();
    for (const k of Object.keys(landed)) delete landed[k];
    feed.failed = false;
    render();
    if (visible() && document.getElementById('logout-button')?.hidden === false) {
      for (const poll of polls) poll.start();
    }
  }
  const logoutButton = document.getElementById('logout-button');
  if (logoutButton) new MutationObserver(() => {
    if (logoutButton.hidden) resetSession();
  }).observe(logoutButton, {attributes: true, attributeFilter: ['hidden']});
  window.addEventListener('session-ready', resetSession);

  // ------------------------------------------------------------------ 상세 (Container Transform)
  // key → 보여 줄 기존 상세 화면 + 선택 대상. 기존 화면을 옮겨 쓰므로 그 화면의 조회 · 선택 · 로그 연결이 그대로 동작한다
  const STAGE_KEYS = STAGE_IDS;
  // 연결 관계 (상세의 '연결된 구성 요소' · Semantic Zoom). 데이터 흐름 · 배치 · 제어를 구분해 둔다
  const EDGES = [['lines', 'detector', 'proc'], ['detector', 'res-normal', 'proc'], ['detector', 'classifier', 'proc'], ['classifier', 'res-defect', 'proc'], ['classifier', 'review', 'proc'],
    ['lines', 'intake', 'proc'], ['network', 'web', 'host'], ['web', 'intake', 'host'], ['intake', 'outbox', 'data'], ['outbox', 'publisher', 'data'], ['publisher', 'queue', 'data'],
    ['queue', 'consumer', 'data'], ['consumer', 'model', 'data'], ['model', 'result', 'data'], ['db', 'outbox', 'host'], ['train', 'registry', 'ml'], ['registry', 'm-detector', 'ml'],
    ['registry', 'm-classifier', 'ml'], ['m-detector', 'model', 'ml'], ['m-classifier', 'model', 'ml']];
  const DETAIL = {
    lines: {kicker: '생산 공정', title: '검사 이미지 수신 · 생산라인', sections: []},
    detector: {kicker: '검사 모델', title: '1차 이상치 탐지', sections: ['pipeline-monitor'], select: {view: 'pipeline', type: 'stage', id: 'model'}},
    classifier: {kicker: '검사 모델', title: '2차 결함 분류', sections: ['pipeline-monitor'], select: {view: 'pipeline', type: 'stage', id: 'model'}},
    'res-normal': {kicker: '생산 공정', title: '정상 경로 · 결과 저장', sections: ['pipeline-monitor'], select: {view: 'pipeline', type: 'stage', id: 'result'}},
    'res-defect': {kicker: '생산 공정', title: '불량 경로 · 결과 저장', sections: ['pipeline-monitor'], select: {view: 'pipeline', type: 'stage', id: 'result'}},
    'm-detector': {kicker: '검사 모델', title: '이상치 탐지 모델', sections: []}, 'm-classifier': {kicker: '검사 모델', title: '결함 분류 모델', sections: []},
    review: {kicker: '생산 공정', title: '작업자 최종 판정 (재검토 · 미분류)', sections: []},
    network: {kicker: '실행 인프라', title: '네트워크', sections: ['infra-monitor'], infraView: 'network'},
    nodes: {kicker: '실행 인프라', title: 'Node', sections: ['infra-monitor']},
    web: {kicker: '실행 인프라', title: 'Web / API (NGINX · FastAPI)', sections: ['infra-monitor', 'log-monitor'], logService: 'web'},
    pod: {kicker: '실행 인프라', title: 'Prometheus 수집 대상', sections: ['infra-monitor']},
    control: {kicker: '실행 인프라', title: 'Control Plane', sections: ['infra-monitor']},
    pods: {kicker: '실행 인프라', title: '워크로드 · Pod', sections: ['infra-monitor'], infraView: 'list'},
    db: {kicker: '실행 인프라', title: 'PostgreSQL', sections: ['pipeline-monitor'], select: {view: 'pipeline', type: 'stage', id: 'outbox'}},
    storage: {kicker: '실행 인프라', title: '스토리지', sections: ['infra-monitor'], infraView: 'list', open: 'rm-storage-section'},
    observe: {kicker: '실행 인프라', title: '관측성', sections: ['log-monitor', 'infra-monitor'], infraView: 'list'},
    train: {kicker: 'MLOps', title: '학습 · 검증', sections: []}, registry: {kicker: 'MLOps', title: 'MLflow Registry', sections: []},
    ci: {kicker: 'MLOps', title: '이미지 빌드 · 배포 (CI · Registry · GitOps)', sections: []}, gitops: {kicker: 'MLOps', title: 'GitOps 배포', sections: []},
    incidents: {kicker: '장애 대응', title: '장애 · 복구', sections: ['incident-monitor']},
    logs: {kicker: '관측성', title: '로그 (Loki)', sections: ['log-monitor']},
    grafana: {kicker: '관측성', title: '시계열 분석 (Grafana)', sections: ['admin-monitor-dashboard']},
    trend: {kicker: '관측성', title: '처리량 · 지연 시계열', sections: ['admin-monitor-dashboard']},
    resources: {kicker: '실행 인프라', title: '리소스 목록', sections: ['infra-monitor'], infraView: 'list'},
  };
  for (const id of STAGE_KEYS) DETAIL[id] = {kicker: '비동기 검사 파이프라인', sections: ['pipeline-monitor'], select: {view: 'pipeline', type: 'stage', id}};
  const VIEW_KEY = {pipeline: 'intake', infra: 'pod', topology: 'pod', logs: 'logs', incidents: 'incidents', admin: 'grafana'};
  let current = null, source0 = null, closing = false;

  function fillSummary(key) {
    const info = DETAIL[key], b = NODES.get(key);
    dTitle.textContent = info.title || stageOf(key)?.label || SHORT[key] || key;
    dKicker.textContent = `${info.kicker}${sim ? ' · 시뮬레이션' : ''}`;
    const st = b?.dataset.state, rows = [];
    // 결과 카드(정상 · 불량 · 판정 대기)의 상태 값은 경로 색일 뿐 장애 여부가 아니다 → 상태 줄을 만들지 않는다 (저장 단계의 실제 상태는 아래 파이프라인에 나온다)
    if (b && (sim || !RESULT_KIND[key])) rows.push(el('div', {className: 'noc-d-state', 'data-state': st}, el('i'), el('b', {textContent: STATE[st] || ''}), sim ? el('span', {className: 'noc-sim-flag', textContent: '시뮬레이션 · 실제 상태 아님'}) : ''));
    rows.push(...summaryFor(key));
    if (!sim) { const go = goLinks(key); if (go) rows.push(go); const t = toolLinks(key); if (t) rows.push(t); }
    if (sim?.detail) rows.push(...sim.detail(key));
    dSummary.replaceChildren(...rows);
    // Semantic Zoom: 연결된 구성 요소로 상세 안에서 이동
    const near = EDGES.filter(([a, b2]) => a === key || b2 === key).map(([a, b2]) => a === key ? ['다음', b2] : ['이전', a]).filter(([, k]) => NODES.get(k)?.isConnected);
    dRelated.replaceChildren(...(near.length ? [el('span', {className: 'hint', textContent: '연결된 구성 요소'}), ...near.map(([dir, k]) => {
      const n = NODES.get(k);
      return el('button', {type: 'button', className: 'noc-rel', 'data-state': n.dataset.state, onclick: () => showDetail(k)}, `${dir} · ${(n.querySelector('b, strong')?.textContent || k)}`, el('i'));
    })] : []));
  }
  // 결과 카드 · 이미지 수신 상세의 최근 검사 목록: 고르면 같은 검사 ID 의 흐름을 연다
  const RESULT_KIND = {'res-normal': 'normal', 'res-defect': 'defect', review: 'review'};
  function recentList(key) {
    const kind = RESULT_KIND[key], recs = (feed.records || []).filter(r => !kind || (KIND[r.status] || 'review') === kind).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)).slice(0, 10);
    const scope = selLine === 'all' ? '전체 허용 라인' : selLine;
    if (!recs.length) return el('p', {className: 'hint', textContent: `최근 ${data.lines?.window_minutes ?? 10}분 ${scope}의 해당 검사가 없습니다.`});
    return el('table', {className: 'noc-table'}, el('caption', {className: 'hint', textContent: `최근 검사 · ${scope} · 최신순 ${recs.length}건`}),
      el('thead', {}, el('tr', {}, ...['시각', '라인', '파일', 'AI 판정', '현재 상태', 'AI 유형', '검사 흐름'].map(x => el('th', {textContent: x})))),
      el('tbody', {}, ...recs.map(r => el('tr', {}, el('td', {textContent: time(r.created_at)}), el('td', {textContent: r.line}), el('td', {textContent: (r.filename || '').split('/').pop()}),
        el('td', {textContent: r.ai_prediction === 'defect' ? '이상' : '정상'}), el('td', {textContent: STATUS_KO[r.status]?.[1] || r.status}), el('td', {textContent: DEFECT_KO[r.ai_defect_type] || r.ai_defect_type || (r.ai_prediction === 'normal' ? '분류 생략' : '유형 없음')}),
        el('td', {}, el('button', {type: 'button', className: 'noc-link', 'aria-label': `${r.line} ${(r.filename || '').split('/').pop()} 검사 흐름 보기`, textContent: '보기 →', onclick: () => openTrace([r.id])}))))));
  }
  const fact = (label, value, note) => el('div', {className: 'noc-fact'}, el('small', {textContent: label}), el('b', {textContent: value}), note ? el('small', {className: 'hint', textContent: note}) : '');
  function summaryFor(key) {
    const facts = [];
    const m = data.models?.models?.find(x => x.id === 'champion');
    if (key === 'detector' || key === 'classifier') {
      facts.push(el('div', {className: 'noc-facts'},
        fact('처리 순서 (run_inference.py)', '이상치 탐지 → 이상일 때만 결함 분류', '정상 판정이면 분류를 호출하지 않고 종료'),
        fact('입력', '같은 원본 이미지 전체', '결함 영역을 잘라 넘기지 않음'),
        fact('출력', key === 'detector' ? '이상 점수 · 임계값 · 이상 여부' : '결함 유형 · 신뢰도 · 위치(박스)', key === 'classifier' ? '박스가 없거나 유형이 정해지지 않으면 재검토(유형 없음 = 미분류). 분류 모델 오류 · 미적재도 재검토로 저장' : '이상이면 같은 원본으로 2차 분류 호출'),
        fact('처리 실패와 구분', '작업 실패 (재검토 아님)', '이미지 오류 · 모델 서버 통신 실패는 재시도 후 실패로 남고 검사 결과를 만들지 않음'),
        fact('운영 모델', key === 'detector' ? (m?.model_name || NA) : (m?.classifier_name || NA), 'MLflow champion 별칭 · 검사 시 선택 가능')));
    } else if (key === 'train' || key === 'registry' || key === 'm-detector' || key === 'm-classifier') {
      const ms = data.training?.models?.models || [];
      facts.push(el('div', {className: 'noc-facts'}, ...ms.map(x => fact(x.label, x.aliases?.champion ? `champion v${x.aliases.champion.version}` : '운영 모델 없음',
        `최신 v${x.latest_version ?? NA} · 서빙 v${x.serving_version ?? NA}${x.serving_in_sync === false ? ' · 불일치' : ''}`)),
        fact('승격 방식', '수동 (재학습 화면)', '자동 승격 · 자동 롤백 없음')));
      const jobs = (data.jobs || []).slice(0, 5);
      if (jobs.length) facts.push(el('table', {className: 'noc-table'}, el('caption', {className: 'hint', textContent: '최근 학습 실행'}),
        el('thead', {}, el('tr', {}, ...['시작', '모델', '상태', '소요', '등록'].map(t => el('th', {textContent: t})))),
        el('tbody', {}, ...jobs.map(j => el('tr', {}, el('td', {textContent: time(j.started_at)}), el('td', {textContent: j.model}), el('td', {textContent: j.status}),
          el('td', {textContent: secs(j.duration_seconds, '—')}), el('td', {textContent: j.registered_model_version ? `v${j.registered_model_version}` : '—'}))))));
      facts.push(el('button', {type: 'button', className: 'secondary', textContent: '재학습 화면으로 이동', onclick: () => { closeDetail(true); window.ZeroDefectNav?.go({tab: 'training', type: 'training-job'}) || document.querySelector('[data-tab="training"]')?.click(); }}));
    } else if (key === 'review') {
      const ls = data.lines?.lines || [];
      facts.push(el('div', {className: 'noc-facts'},
        fact('대기 건수 (전체 허용 라인)', data.lines ? `${ls.reduce((n, l) => n + (l.reviews || 0), 0)}건` : NA, '라인 현황 집계 = 최근 24시간 · 이미지 검사 대기열은 최근 7일 범위'),
        fact('들어오는 조건', '1차 이상 + 2차 분류 미확정', '유형 없음(분류 오류 · 미적재 포함) = 미분류, 박스 없음 · 미정의 유형 = 재검토 · 동시에 적용되지 않음'),
        fact('처리', '작업자 최종 판정', '이미지 검사 화면에서 확정 · 자동 재검사(모델 재투입) 없음')));
      facts.push(el('button', {type: 'button', className: 'secondary', textContent: '이미지 검사 화면으로 이동', onclick: () => { closeDetail(true); document.querySelector('[data-tab="inspect"]')?.click(); }}));
    } else if (key === 'ci' || key === 'gitops') {
      facts.push(el('div', {className: 'noc-facts'},
        fact('저장소 구성', key === 'ci' ? 'ci/tekton (Tekton 파이프라인 · Gitea 저장소)' : 'deploy/argocd · overlays (Argo CD)', 'K8s 환경 배포용 매니페스트'),
        fact('상태 조회', '미연동', '이 콘솔에 빌드 · 동기화 상태 API 가 없습니다. 실패 위치는 해당 도구에서 확인합니다.'),
        fact('범위', key === 'ci' ? '앱 · 서빙 이미지 빌드' : '앱 이미지 배포', '모델 등록(MLflow)과 다른 과정입니다')));
    } else if (key === 'lines') {
      const ls = data.lines?.lines || [];
      facts.push(el('table', {className: 'noc-table'}, el('caption', {className: 'hint', textContent: `최근 ${data.lines?.window_minutes ?? 10}분 · 검사 수신 기록 기준 (설비 상태 아님)`}),
        el('thead', {}, el('tr', {}, ...['라인', '상태', '마지막 수신', '처리', '불량', '재검토', '실패'].map(t => el('th', {textContent: t})))),
        el('tbody', {}, ...ls.map(l => el('tr', {}, el('td', {textContent: l.name}), el('td', {textContent: l.stopped ? '정지' : l.last_seen ? '수신 기록 있음' : '수신 없음'}),
          el('td', {textContent: l.last_seen ? time(l.last_seen) : '—'}), ...['processed', 'defects', 'reviews', 'failed'].map(f => el('td', {textContent: num(l[f], 0)})))))));
      facts.push(el('p', {className: 'hint', textContent: '라인 상태는 최근 수신 기록 기준입니다 (설비 · 카메라 · PLC 미연동). 수신 없음 판단은 서버 기준(LINE_SILENT_SECONDS)이며, 전송 주기가 이보다 길면 정상 라인도 잠깐 수신 없음으로 보일 수 있습니다.'}));
      facts.push(recentList(key));
    } else if (key === 'pod' && data.overview) {
      const t = data.overview.prometheus?.targets || [], cpu = Object.fromEntries((data.overview.prometheus?.vectors?.process_cpu_cores || []).map(v => [v.labels.job, v.value]));
      const mem = Object.fromEntries((data.overview.prometheus?.vectors?.process_memory_bytes || []).map(v => [v.labels.job, v.value]));
      facts.push(el('table', {className: 'noc-table'}, el('caption', {className: 'hint', textContent: 'Podman Pod ksdd2 · Prometheus 수집 대상 기준 (프로세스 지표, 컨테이너 cgroup 아님)'}),
        el('thead', {}, el('tr', {}, ...['구성 요소', '수집', 'CPU', '메모리', '마지막 오류'].map(x => el('th', {textContent: x})))),
        el('tbody', {}, ...t.map(x => el('tr', {}, el('td', {textContent: x.component}), el('td', {textContent: x.health}), el('td', {textContent: cpu[x.job] == null ? '—' : `${num(cpu[x.job] * 1000, 0)}m`}),
          el('td', {textContent: mem[x.job] == null ? '—' : bytes(mem[x.job])}), el('td', {textContent: x.last_error || '—'}))))));
    }
    if (RESULT_KIND[key] && !sim) facts.push(recentList(key));
    return facts;
  }

  // 외부 운영 도구 (상세 화면에서만, 새 탭). 확인된 접속 경로만 쓴다:
  // Grafana = 같은 출처 /grafana/ (기존 관리자 인증 프록시 그대로), Prometheus = Grafana Explore (기본 데이터 소스 Prometheus),
  // MLflow = DEV Podman 이 127.0.0.1 에만 연 포트(5001) → 이 콘솔을 같은 호스트에서 열었을 때만 링크.
  // Loki = Grafana '서비스 로그' 대시보드 (DEV Podman 에서 데이터 소스 등록 · 조회 확인). Grafana Explore 는 콘솔 관리자(Grafana Viewer)에게
  // 열리지 않아 링크하지 않는다. Gitea · Tekton · Argo CD 는 확인된 접속 주소가 없어 링크를 만들지 않는다
  const LOG_SERVICE = {intake: ['api'], outbox: ['db'], publisher: ['publisher'], queue: ['rabbitmq'], consumer: ['consumer'], model: ['model-server'],
    detector: ['model-server'], classifier: ['model-server'], result: ['db'], 'res-normal': ['consumer'], 'res-defect': ['consumer'], db: ['db'], web: ['web'], get lines() { return (data.lines?.lines || []).map(l => l.line); }};
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  function toolsFor(key) {
    const podman = data.overview?.environment && data.overview.environment !== 'kubernetes';
    const T = {
      grafana: ['Grafana 대시보드', '/grafana/d/pipeline-dashboard'],
      prometheus: [null, 'Prometheus: 지표는 Grafana 대시보드에서 조회 (Explore 는 Viewer 권한 밖)'],
      mlflow: podman && local ? ['MLflow', `${location.protocol}//${location.hostname}:5001/`] : [null, 'MLflow: 이 환경의 접속 주소가 확인되지 않음 (DEV 는 같은 호스트에서만 127.0.0.1:5001)'],
      loki: podman ? [`서비스 로그 (Grafana · Loki)${LOG_SERVICE[key] ? ` · ${LOG_SERVICE[key].join(', ')}` : ''}`,
        '/grafana/d/service-logs?' + new URLSearchParams((LOG_SERVICE[key] || []).map(v => ['var-service', v]))]
        : [null, 'Loki: 이 환경의 Grafana 로그 데이터 소스 미확인 · 로그는 이 상세의 로그 화면에서 조회'],
      tekton: [null, 'Tekton · Gitea: 접속 주소 미설정 (DEV 환경에 없음)'], argocd: [null, 'Argo CD: 접속 주소 미설정 (DEV 환경에 없음)'],
    };
    const MAP = {detector: ['mlflow', 'loki'], classifier: ['mlflow', 'loki'], model: ['mlflow', 'grafana', 'loki'], registry: ['mlflow'], train: ['mlflow'],
      observe: ['grafana', 'loki', 'prometheus'], grafana: ['grafana', 'prometheus'], trend: ['grafana', 'prometheus'], logs: ['loki'], web: ['grafana', 'loki'], pod: ['grafana', 'loki'],
      ci: ['tekton'], gitops: ['argocd'], 'm-detector': ['mlflow'], 'm-classifier': ['mlflow'], 'res-normal': ['grafana', 'loki'], 'res-defect': ['grafana', 'loki'], intake: ['grafana', 'loki'], outbox: ['grafana', 'loki'], publisher: ['grafana', 'loki'], queue: ['grafana', 'loki'], consumer: ['grafana', 'loki'],
      result: ['grafana', 'loki'], lines: ['loki'], db: ['loki']};
    return (MAP[key] || []).map(k => T[k]).filter(Boolean);
  }
  // 상세 → 관련 업무 화면 (같은 라인 · 같은 기간 조건 유지). 목적지 화면이 없거나 권한이 없으면 링크를 만들지 않는다
  function goLinks(key) {
    const line = selLine.startsWith('sim-') ? 'all' : selLine, w = data.lines?.window_minutes ?? 10, scope = line === 'all' ? '전체 허용 라인' : line;
    const hist = (text, q) => window.ZeroDefectMonitorPanels?.openHistory && !document.querySelector('[data-tab="history"]')?.hidden
      ? el('button', {type: 'button', className: 'noc-tool', textContent: text, onclick: () => { closeDetail(true); window.ZeroDefectMonitorPanels.openHistory(q); }}) : null;
    const L = {
      'res-normal': [hist(`검사 이력 · 정상 · ${scope} · 최근 ${w}분`, {line, state: 'normal', minutes: w})],
      'res-defect': [hist(`검사 이력 · 불량 · ${scope} · 최근 ${w}분`, {line, state: 'defect', minutes: w})],
      review: [hist(`판정 대기 목록 · ${scope}`, {line, state: 'pending'})],
      lines: [hist(`검사 이력 · ${scope} · 최근 ${w}분`, {line, minutes: w}),
        window.ZeroDefectNav && !document.querySelector('[data-tab="invite"]')?.hidden ? el('button', {type: 'button', className: 'noc-tool', textContent: '라인 설정 (입력 방식 · 상태 보고)',
          onclick: () => { closeDetail(true); window.ZeroDefectNav.go({tab: 'lines', type: 'lines'}); }}) : null],
    }[key]?.filter(Boolean);
    return L?.length ? el('div', {className: 'noc-tools noc-go'}, el('span', {className: 'hint', textContent: '관련 화면'}), ...L) : '';
  }
  function toolLinks(key) {
    const list = toolsFor(key); if (!list.length) return '';
    return el('div', {className: 'noc-tools'}, el('span', {className: 'hint', textContent: '운영 도구'}),
      ...list.map(([text, href]) => text ? el('a', {className: 'noc-tool', href, target: '_blank', rel: 'noopener noreferrer', textContent: `${text} ↗`, 'aria-label': `${text} (새 탭)`})
        : el('span', {className: 'noc-tool off', textContent: href})));
  }

  function placeSections(ids) {
    for (const s of [...dBody.children]) { if (!SECTIONS.includes(s.id)) { s.remove(); continue; } s.hidden = true; store.append(s); s.hidden = false; }   // hidden 변경으로 기존 조회를 멈춘다
    for (const id of ids) { const s = document.getElementById(id); if (!s) continue; s.hidden = true; dBody.append(s); s.hidden = false; }
    document.dispatchEvent(new Event('zerodefect:monitor-layout'));   // Grafana iframe 붙이기 · 떼기 (session.js)
  }
  function showDetail(key, {select = true} = {}) {
    const info = DETAIL[key]; if (!info) return;
    current = key;
    fillSummary(key);
    placeSections(sim ? [] : info.sections);   // 시연 중에는 실제 상세를 열지 않는다 (가상 상태와 실제 값을 섞지 않음)
    if (sim) { dBody.append(el('p', {className: 'hint', textContent: '시연 중에는 실제 지표 · 로그 상세를 함께 표시하지 않습니다. 시연을 끝내면 실제 상세를 볼 수 있습니다.'})); return; }
    if (info.infraView) document.querySelector(`[data-infra-view="${info.infraView}"]`)?.click();
    if (info.open) { const d = document.getElementById(info.open); if (d) d.open = true; }
    if (info.logService) { const s = $('lg-service'); if (s && [...s.options].some(o => o.value === info.logService)) { s.value = info.logService; s.dispatchEvent(new Event('change')); } }
    if (select && info.select) { syncing = true; window.ZeroDefectNav?.go({tab: 'monitor', ...info.select}); syncing = false; }
    dialog.scrollTop = 0;
  }
  let syncing = false;
  function openDetail(key, from) {
    if (!DETAIL[key]) return;
    source0 = from || NODES.get(key) || null;
    if (!dialog.open) dialog.showModal();
    showDetail(key);
    dClose.focus();
    const a = source0?.getBoundingClientRect(), b = dialog.getBoundingClientRect();
    if (a?.width && b.width && !reduce.matches) dialog.animate([
      {transformOrigin: 'top left', transform: `translate(${a.left - b.left}px, ${a.top - b.top}px) scale(${a.width / b.width}, ${a.height / b.height})`, opacity: .35},
      {transformOrigin: 'top left', transform: 'none', opacity: 1}], {duration: 260, easing: 'cubic-bezier(.2, 0, 0, 1)'});
  }
  function closeDetail(instant = false) {
    if (!dialog.open || closing) return;
    const finish = () => { dialog.close(); closing = false; placeSections([]); current = null; if (!instant) (source0?.isConnected ? source0 : NODES.get('intake'))?.focus(); };
    const a = dialog.getBoundingClientRect(), b = source0?.isConnected ? source0.getBoundingClientRect() : null;
    if (instant || !b?.width || reduce.matches) return finish();
    closing = true;
    const anim = dialog.animate([{transformOrigin: 'top left', transform: 'none', opacity: 1},
      {transformOrigin: 'top left', transform: `translate(${b.left - a.left}px, ${b.top - a.top}px) scale(${b.width / a.width}, ${b.height / a.height})`, opacity: .2}], {duration: 200, easing: 'cubic-bezier(.4, 0, 1, 1)'});
    anim.onfinish = anim.oncancel = finish;
  }
  dClose.addEventListener('click', () => closeDetail());
  dialog.addEventListener('cancel', e => { e.preventDefault(); closeDetail(); });
  dialog.addEventListener('click', e => { if (e.target === dialog) { const r = dialog.getBoundingClientRect(); if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeDetail(); } });
  for (const b of root.querySelectorAll('.noc-qtile, .noc-qfoot > [data-key], .noc-incidents .noc-panel-head [data-key]')) b.addEventListener('click', () => openDetail(b.dataset.key, b));
  // 다른 화면으로 가거나 로그아웃하면 상세를 닫고 기존 화면을 보관함으로 되돌린다
  new MutationObserver(() => { if (root.hidden || root.closest('[hidden]')) closeDetail(true); }).observe(document.getElementById('panel-monitor'), {attributes: true, attributeFilter: ['hidden']});
  new MutationObserver(() => { if (root.hidden) closeDetail(true); }).observe(root, {attributes: true, attributeFilter: ['hidden']});

  // 알림 · 장애 기록 이동(session.js navigate): 대상 보기를 상세로 연다
  function openView(view) {
    if (syncing || root.hidden) return;
    const key = VIEW_KEY[view === 'topology' ? 'infra' : view];
    if (!key) return;
    if (dialog.open && DETAIL[current]?.sections.includes(DETAIL[key].sections[0])) return;
    openDetail(key, null);
  }
  document.addEventListener('zerodefect:monitor-view', e => openView(e.detail?.view));
  const pendingView = window.ZeroDefectNav?.takeView?.();
  if (pendingView) setTimeout(() => openView(pendingView), 0);

  // ------------------------------------------------------------------ 다른 화면에 그림 빌려주기 (패널 등록부, docs/monitoring-panel-contract.md)
  // 복사하지 않고 실제 요소를 옮겨 보여 주고 unmount() 때 제자리로 돌려놓는다 → 값 · 모양 · 동작이 이 화면과 늘 같다
  // parts: 필요한 조각만 보인다 (없으면 전부). 나머지는 data-off 로 가렸다가 돌려줄 때 푼다
  const PARTS = {line: {lines: [lineCards], flow: [procMode, stage]}, infra: {stage: [flow, tDetail]}};
  const partsOf = v => v === 'line' ? [procMode, lineTabs, ctxBar, lineCards, stage, stageStrip.parentElement, steps] : [topoPanel.querySelector('.noc-topology-note'), flow, tDetail, tChart];
  function lend(v, panel, host, {stage: wanted, lines} = {}, parts) {
    lent.get(v)?.();
    const mark = document.createComment(`${v} 그림 빌려줌`), before = v === 'line' ? selLine : selStage;
    panel.before(mark); host.classList.add('noc'); host.append(panel);
    const shown = parts?.length ? parts.flatMap(name => PARTS[v][name] || []) : [];
    if (shown.length) for (const node of partsOf(v)) node.toggleAttribute('data-off', !shown.includes(node));
    if (v === 'line') lentLines = lines?.length ? lines : null;
    const giveBack = () => {
      if (lent.get(v) !== giveBack) return;
      lent.delete(v); mark.replaceWith(panel); host.classList.remove('noc');
      for (const node of partsOf(v)) node.removeAttribute('data-off');
      if (v === 'line') lentLines = null;
      if (v === 'line') selectLine(before); else selectStage(before);
      leave(); if (!onScreen()) for (const p of commonPolls) p.stop();
      render();
    };
    lent.set(v, giveBack);
    if (v === 'line') selectLine('all'); else if (STAGE_IDS.includes(wanted)) selectStage(wanted);
    leave(); render();
    const got = () => v === 'line' ? data.lines : data.overview;
    const only = v === 'line' && parts?.includes('lines') ? codes => { if (lent.get(v) === giveBack) { lentLines = codes; renderLines(); } } : undefined;
    return {unmount: giveBack, only, async ready() {
      for (let i = 0; i < 80 && !got() && lent.get(v) === giveBack; i++) await new Promise(done => setTimeout(done, 100));
      await new Promise(done => setTimeout(done, 60));   // render() 는 다음 프레임에 그린다
      return {rendered: !!got()};
    }};
  }
  window.ZeroDefectPanels?.register({key: 'production-process', title: '생산라인 · 검사 흐름', topics: ['공정', '공정도', '검사 흐름', '이상치 탐지', '결함 분류', 'p95', '설비'],
    anchors: ['stage.receive', 'stage.anomaly', 'stage.classify'], target: {tab: 'monitor', view: 'overview', type: 'lines'}, render: (host, {selection, parts} = {}) => lend('line', procPanel, host, selection, parts)});
  window.ZeroDefectPanels?.register({key: 'infra-pipeline', title: '비동기 검사 파이프라인', topics: ['큐', 'queue', '대기열', '지연', '병목', '처리량', '파이프라인'],
    anchors: ['pipe.queue', 'pipe.consumer', 'pipe.detail'], target: {tab: 'monitor', view: 'pipeline', type: 'stage'}, render: (host, {selection, parts} = {}) => lend('infra', topoPanel, host, selection, parts)});

  // 시연 도구 연동 (noc-demo.js 가 없으면 버튼도 없다 = 운영 배포에서 파일을 빼면 제외)
  window.ZeroDefectNoc = {
    anchor: demoAnchor, nodes: () => [...NODES.keys()], label: k => NODES.get(k)?.querySelector('b, strong')?.textContent || SHORT[k] || k, visible,
    setSimulation(s) { const was = !!sim; sim = s; if (was !== !!s) { clearTokens(); selLine = 'all'; feed.records = null; feed.line = null; } syncSimFlow(); render(); }, render, openDetail, toast: o => window.ZeroDefectToast?.show({...o, simulated: true}),
  };
  ZeroDefectQuery.script('./assets/zerodefect-ui/noc-demo.js').catch(() => {});
  ZeroDefectQuery.script('./assets/zerodefect-ui/noc-chaos.js').catch(() => {});   // 실제 장애 주입 (chaos-console 이 있는 stage 에서만 버튼이 보인다)
  render();
})();
