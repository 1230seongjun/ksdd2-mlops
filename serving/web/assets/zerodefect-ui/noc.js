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
  const data = {overview: null, incidents: null, resources: null, k8s: null, lines: null, models: null, training: null, jobs: null, alerts: null};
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
  const incChip = el('button', {type: 'button', className: 'noc-chip', 'data-key': 'incidents'});
  const simFlag = el('span', {className: 'noc-sim-flag', hidden: true, textContent: '시연 중 · 가상 값'});
  const headTools = el('div', {className: 'noc-head-tools', role: 'group', 'aria-label': '관제 상태'}, envChip, simFlag, el('span', {className: 'noc-head-sep'}), updated, refreshBtn, incChip);
  const pageTools = document.getElementById('console-page-tools');
  (pageTools || root).append(headTools);

  // 핵심 지표 7칸 (한 줄, 칸 사이 구분선). 기간 · 단위 · 분모를 각 칸에 적는다
  const bar = el('div', {className: 'noc-bar', id: 'noc-status', role: 'group', 'aria-label': '운영 상태 · 핵심 지표'});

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
  const topoTag = el('span', {className: 'noc-tag', textContent: '실제 지표'});
  const procPanel = el('section', {className: 'noc-panel noc-proc', 'aria-labelledby': 'noc-proc-t'},
    el('div', {className: 'noc-panel-head'}, el('h4', {id: 'noc-proc-t'}, icon(ICON.intake), '생산라인 · 검사 흐름'), procMode, lineTabs),
    lineCards, stage, stageStrip, procNote);

  // 비동기 검사 파이프라인 (40%): 7개 노드 한 줄 + 선택 노드 상세 · 시계열
  const flow = el('ol', {className: 'noc-flow', 'aria-label': '비동기 검사 단계 (데이터 흐름 순서)'});
  const tDetail = el('div', {className: 'noc-tdetail', 'aria-live': 'polite'});
  const tChart = el('div', {className: 'noc-tchart'});
  const topoPanel = el('section', {className: 'noc-panel noc-topo', 'aria-labelledby': 'noc-topo-t'},
    el('div', {className: 'noc-panel-head'}, el('h4', {id: 'noc-topo-t'}, icon(ICON.queue), '비동기 검사 파이프라인'), topoTag),
    flow, el('div', {className: 'noc-tbody'}, tDetail, tChart));

  // 하단 1행
  const infraRows = el('div', {className: 'noc-rows', role: 'list'});
  const infraEnv = el('small', {className: 'noc-panel-sub'});
  const infraPanel = el('section', {className: 'noc-panel noc-infra', 'aria-labelledby': 'noc-infra-t'},
    el('div', {className: 'noc-panel-head'}, el('h4', {id: 'noc-infra-t'}, icon(ICON.infra), '실행 인프라'), infraEnv), infraRows);
  const mlRows = el('div', {className: 'noc-rows', role: 'list'});
  const mlPanel = el('section', {className: 'noc-panel noc-ml', 'aria-labelledby': 'noc-ml-t'},
    el('div', {className: 'noc-panel-head'}, el('h4', {id: 'noc-ml-t'}, icon(ICON.model), '검사 모델 · MLOps'), el('small', {className: 'noc-panel-sub', textContent: '자동 승격 · 롤백 없음'})), mlRows);
  const incBody = el('div', {className: 'noc-inc-body'});
  const incPanel = el('section', {className: 'noc-panel noc-incidents', 'aria-labelledby': 'noc-inc-t'},
    el('div', {className: 'noc-panel-head'}, el('h4', {id: 'noc-inc-t'}, icon(ICON.alert), '활성 장애'),
      el('button', {type: 'button', className: 'noc-link', 'data-key': 'incidents', textContent: '장애 이력 ›'})), incBody);

  // 하단 2행
  const trendT = el('section', {className: 'noc-panel noc-trend', 'aria-labelledby': 'noc-tt-t'});
  const trendQ = el('section', {className: 'noc-panel noc-trend', 'aria-labelledby': 'noc-tq-t'});
  const demoAnchor = el('div', {className: 'noc-demo-anchor', id: 'noc-demo-anchor'});
  const QUICK = [['logs', '로그', 'Loki', ICON.log], ['incidents', '장애 이력', 'Incident', ICON.alert], ['resources', '리소스', '', ICON.cube], ['grafana', 'Grafana', '대시보드', ICON.chart]];
  const quick = el('section', {className: 'noc-panel noc-quick', 'aria-labelledby': 'noc-q-t'},
    el('div', {className: 'noc-panel-head'}, el('h4', {id: 'noc-q-t'}, icon(ICON.grid), '빠른 이동')),
    el('nav', {className: 'noc-qgrid', 'aria-label': '상세 화면 바로가기'}, ...QUICK.map(([key, t, sub, d]) =>
      el('button', {type: 'button', className: 'noc-qtile', 'data-key': key}, icon(d), el('b', {textContent: t}), el('small', {className: `noc-q-sub-${key}`, textContent: sub})))),
    el('div', {className: 'noc-qfoot'}, demoAnchor));

  // 보기 3개: 생산라인 (기본) · 실행 인프라 · 장애 및 성능. 보이는 보기의 조회만 돌고, 머리 KPI 조회는 공통
  // 보기 2개 = 사이드바 메뉴 2개 (생산라인 모니터링 · 인프라 모니터링, session.js 의 data-monitor-view). 화면 안 탭은 두지 않는다.
  // 보이는 보기의 조회 · 그리기만 돈다. 머리 KPI(bar)는 인프라 보기에서만, 생산라인 보기는 공통 패널(monitor-panels.js)의 생산 KPI 를 쓴다
  const VIEWS = ['line', 'infra'];
  let view = document.querySelector('[data-monitor-view][aria-pressed="true"]')?.dataset.monitorView === 'infra' ? 'infra' : 'line';
  const kpiHost = el('div', {className: 'noc-prod-kpi'}), trendHost = el('div'), pendHost = el('div');
  const viewBox = {
    line: el('div', {className: 'noc-view noc-view-line', id: 'noc-view-line'}, kpiHost, procPanel, el('div', {className: 'noc-prod-row'}, trendHost, pendHost), quick),
    infra: el('div', {className: 'noc-view', id: 'noc-view-infra'}, bar, el('div', {className: 'noc-main'}, topoPanel, el('div', {className: 'noc-stack'}, infraPanel, mlPanel)),
      el('div', {className: 'noc-row1'}, incPanel, trendT, trendQ)),
  };
  // 공통 패널: 라인 선택(selLine)을 외부 옵션으로 넘긴다. 같은 패널을 LLM 화면 등 다른 컨테이너에도 붙일 수 있다
  const P = window.ZeroDefectMonitorPanels;
  const prodPanels = P ? [P.render('production.kpi', kpiHost), P.render('production.quality-trend', trendHost), P.render('production.pending', pendHost)] : [];
  function setView(k) {
    view = VIEWS.includes(k) ? k : 'line';
    for (const v of VIEWS) viewBox[v].hidden = v !== view;
    syncViews?.(); render();
  }
  document.addEventListener('zerodefect:monitor-menu', e => setView(e.detail));
  // 단계 지표: 생산라인 보기가 보일 때만 구독 (공통 패널과 같은 조회 · 같은 스냅샷)
  let stageWatch = null, stageData = null, stageState = 'loading';
  const watchStage = () => P && view === 'line' && !root.hidden && !root.closest('[hidden]')
    ? P.watch('metrics', {line: selLine.startsWith('sim-') ? 'all' : selLine, trendMinutes: 60}, (d, st) => { stageData = d; stageState = st; render(); }) : null;
  function renderStageStrip() {
    const m = stageData?.stages, ms = v => v == null ? '미수집' : `${Math.round(v)} ms`, sec = v => v == null ? '미수집' : `${v < 10 ? v.toFixed(1) : Math.round(v)}초`;
    const item = (anchor, k, v, sub) => el('div', {'data-anchor': anchor}, el('dt', {textContent: k}), el('dd', {textContent: v}), el('small', {textContent: sub}));
    const items = sim ? [item('stage.note', '단계 지표', '시연 중', '실제 값 숨김')] : !m ? [item('stage.note', '단계 지표', stageState === 'failed' ? '조회 실패' : '불러오는 중', '')] : [
      item('stage.receive', '접수 → 처리 시작', sec(m.queue_wait?.p95_seconds), m.queue_wait ? `p95 · ${m.queue_wait.count}건` : '비동기 접수 기록 없음'),
      item('stage.anomaly', '1차 이상치 탐지', ms(m.detector.p95_ms), `p95 · ${m.detector.count}건 처리`),
      item('stage.classify', '2차 결함 분류', m.classifier.count ? ms(m.classifier.p95_ms) : '호출 없음', `p95 · 이상 후보만 호출 ${m.classifier.count}건`),
      item('stage.e2e', '전체 (접수 → 완료)', sec(m.e2e?.p95_seconds), m.e2e ? `p95 · ${m.e2e.count}건 · 단계 합 아님` : '비동기 접수 기록 없음')];
    if (unchanged(stageStrip, JSON.stringify(m), stageState, sim)) return;
    stageStrip.replaceChildren(...items);
    stageStrip.title = `최근 ${stageData?.window_minutes ?? 10}분 · 1차 · 2차 = 결과 테이블의 추론 시간, 접수 · 전체 = 비동기 작업 시각 (inspection_jobs). 정상 판정은 2차를 호출하지 않는다 (run_inference.py)`;
  }
  root.replaceChildren(viewBox.line, viewBox.infra);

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
  const stages = () => data.overview?.pipeline?.status === 'ok' ? data.overview.pipeline.stages : [];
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
  function station(key, {title, sub, base = 'neutral', note}) {
    const b = holder(key, 'noc-station', openDetail), state = stateOf(key, base);
    if (unchanged(b, title, sub, state, note)) return b;
    b.dataset.state = state;
    b.replaceChildren(el('b', {textContent: title}), sub ? el('small', {textContent: sub}) : '', pill(state, note));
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
  function renderBar() {
    renderHead();
    const sts = stages(), inc = openIncidents();
    let state = 'neutral', head = '상태 확인 중', why = '장애 기록 · 파이프라인 단계 기준';
    if (sim) { state = sim.overall(); head = sim.headline(); why = '시연 · 실제 상태 아님'; }
    else if (data.overview) {
      const critical = inc.some(i => i.severity === 'critical') || sts.some(s => s.status === 'failed');
      const warning = inc.length || sts.some(s => s.status === 'delayed');
      const incomplete = data.overview.pipeline?.status !== 'ok' || !sts.length ||
        sts.some(s => ['unavailable', 'disconnected'].includes(s.status)) || !data.incidents ||
        fresh.get('파이프라인')?.failed || fresh.get('장애')?.failed;
      state = critical ? 'fault' : warning ? 'warn' : incomplete ? 'neutral' : 'ok';
      head = critical ? '장애 · 대응 필요' : warning ? '경고 · 확인 필요' : incomplete ? '상태 확인 필요' : '정상 운영';
      if (incomplete) why = '일부 지표 또는 장애 기록 미확인';
    } else if (fresh.get('파이프라인')?.failed) head = '상태 조회 실패';
    // 실데이터 KPI 색: 화면이 임계치를 따로 두지 않고 서버 판단을 그대로 쓴다 (observability.build_pipeline 단계 상태 · alerts 불량률 경보).
    // 근거가 없거나(미수집 · 조회 실패) 판단 결과가 정상이면 색을 올리지 않는다
    const stageOf = id => sts.find(s => s.id === id);
    const toneOf = s => s?.status === 'failed' ? 'fault' : s?.status === 'delayed' ? 'warn' : '';
    const basis = s => s && toneOf(s) && s.reasons?.length ? `서버 판단: ${s.reasons.join(' · ')}` : '';
    const defectAlert = Array.isArray(data.alerts) ? data.alerts.find(a => a.kind === 'defect_rate') : null;
    const cell = (glyph, label, value, sub, tone = '', tip = '') => el('div', {className: 'noc-kpi', 'data-tone': tone, title: [label, sub, tip].filter(Boolean).join(' · ')},
      el('span', {className: 'noc-kpi-icon'}, icon(glyph)), el('span', {className: 'noc-kpi-text'}, el('small', {textContent: label}), el('b', {textContent: value}), sub ? el('small', {className: 'noc-kpi-sub', textContent: sub}) : ''));
    const p = data.overview?.pipeline, k = p?.status === 'ok' ? p.kpis : null, w = k?.window_minutes;
    const ls = data.lines?.lines || [], lw = data.lines?.window_minutes ?? 10;
    const processed = ls.reduce((s, l) => s + (l.processed || 0), 0), defects = ls.reduce((s, l) => s + (l.defects || 0), 0), reviews = ls.reduce((s, l) => s + (l.reviews || 0), 0);
    const status = el('div', {className: 'noc-kpi noc-kpi-state', 'data-state': state},
      el('span', {className: 'noc-kpi-icon'}, icon(ICON.status)), el('span', {className: 'noc-kpi-text'}, el('small', {textContent: '시스템 상태'}), el('b', {}, el('i'), head), el('small', {className: 'noc-kpi-sub', textContent: why})));
    status.title = `시스템 상태 · ${head}${why ? ' · ' + why : ''}`;
    let cells;
    if (sim) cells = sim.kpis().map(([l, v, sub, tone], i) => cell([ICON.intake, ICON.rate, ICON.review, ICON.queue, ICON.e2e, ICON.fail][i] || ICON.intake, l, v, `${sub} · 가상`, tone));
    else {
      const lineCell = !data.lines ? cell(ICON.rate, '불량률', fresh.get('생산라인')?.failed ? '조회 실패' : '—', `최근 ${lw}분`, 'neutral', '라인 수신 기록 기준')
        : cell(ICON.rate, '불량률', processed ? pct(defects / processed, 2) : '처리 없음', processed ? `최근 ${lw}분 · ${num(defects, 0)} / ${num(processed, 0)}건` : `최근 ${lw}분 · 수신 없음`, processed ? (defectAlert ? 'warn' : '') : 'neutral',
          ['확정 불량 ÷ 수신 전체 (판정 대기 포함 · 처리 실패 제외)', defectAlert ? `불량률 경보: 최근 ${defectAlert.data.minutes}분 ${pct(defectAlert.data.rate, 1)} (기준 ${pct(defectAlert.data.limit, 0)} 이상)` : ''].filter(Boolean).join(' · '));
      const reviewCell = !data.lines ? cell(ICON.review, '판정 대기', '—', '', 'neutral')
        : cell(ICON.review, '판정 대기', `${num(reviews, 0)}건`, '최근 24시간 · 미분류 + 재검토', reviews ? 'warn' : '', '최근 24시간 · 메시지 Queue 대기와 별개');
      if (!k) {
        const na = !p ? (fresh.get('파이프라인')?.failed ? '조회 실패' : '불러오는 중') : '미수집';
        cells = [cell(ICON.intake, '검사 접수 / 완료', na, p?.reason || '', 'neutral'), lineCell, reviewCell,
          cell(ICON.queue, 'Queue / 최장 대기', na, '', 'neutral'), cell(ICON.e2e, 'E2E 지연 p95', na, '', 'neutral'), cell(ICON.fail, '처리 실패율', na, '', 'neutral')];
      } else cells = [
        cell(ICON.intake, '검사 접수 / 완료', `${num(k.submitted, 0)} / ${num(k.completed, 0)}`, `최근 ${w}분`, '', `${num(k.intake_per_min)} / ${num(k.throughput_per_min)} 건/분`),
        lineCell, reviewCell,
        cell(ICON.queue, 'Queue / 최장 대기', `${num(k.queue_ready, 0)}건 / ${k.oldest_wait_seconds === 0 ? '없음' : secs(k.oldest_wait_seconds)}`, `처리 중 ${num(k.queue_unacked, 0)}`,
          toneOf(stageOf('queue')) || (k.oldest_wait_seconds > WAIT_LIMIT ? 'warn' : ''),
          ['RabbitMQ Ready · Unacked · 가장 오래 기다린 작업', basis(stageOf('queue')), k.oldest_wait_seconds > WAIT_LIMIT ? `최장 대기 ${WAIT_LIMIT}초 초과 (서버 지연 기준)` : ''].filter(Boolean).join(' · ')),
        cell(ICON.e2e, 'E2E 지연 p95', secs(k.e2e_p95_seconds, '완료 없음'), `p50 ${secs(k.e2e_p50_seconds, '—')}`, k.e2e_p95_seconds == null ? 'neutral' : toneOf(stageOf('result')),
          [`접수 → 결과 저장 · 최근 ${w}분`, basis(stageOf('result')) || 'E2E 자체 임계치 없음 · 결과 단계 상태를 따름'].join(' · ')),
        cell(ICON.fail, '처리 실패율', pct(k.failure_rate, 1, '처리 없음'), `최근 ${w}분 · ${num(k.failed, 0)}건`, k.failure_rate == null ? 'neutral' : k.failure_rate > FAIL_LIMIT ? 'fault' : '', '작업 처리 실패 (재시도 후 FAILED) · 불량률과 별개')];
    }
    bar.dataset.state = state;
    bar.replaceChildren(status, ...cells);
  }

  // ------------------------------------------------------------------ 생산라인 선택 · 카드
  // 'all' = 허용된 전체 라인 (피드를 라인 조건 없이 조회). 개별 라인은 그 라인의 기록만. 등록 · 활성 · 수신 · 설비 상태를 섞지 않는다:
  // 목록 = 서버의 활성 등록 라인(+ 등록 없이 기록만 있는 라인), 상태 = 최근 수신 기록 기준(설비 · PLC 미연동)
  let selLine = 'all';
  const lineState = l => l.state === 'stopped' ? ['warn', '정지'] : l.state === 'running' ? ['ok', '수신 중'] : ['idle', '수신 없음'];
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
      if (!c) { c = el('button', {type: 'button', className: 'noc-line', onclick: () => selectLine(selLine === l.line ? 'all' : l.line)}); CARDS.set(l.line, c); }
      if (unchanged(c, l, selLine, !!sim)) return c;   // 같은 응답 · 같은 선택이면 다시 만들지 않는다
      const [st, txt] = lineState(l), rateTxt = l.processed ? pct((l.defects || 0) / l.processed, 1) : '—';
      c.dataset.state = st; c.setAttribute('aria-pressed', String(selLine === l.line)); c.classList.toggle('sim', !!l.virtual);
      const proc = PROC[l.processing_state];
      c.title = lineTip(l);
      c.replaceChildren(el('span', {className: 'noc-line-head'}, el('b', {textContent: l.name}), pill(st, txt), proc ? pill(proc[0], proc[1]) : '', l.registered === false ? el('small', {className: 'warn', textContent: '미등록'}) : ''),
        el('dl', {}, el('div', {}, el('dt', {textContent: `검사 · ${data.lines?.window_minutes ?? 10}분`}), el('dd', {textContent: `${num(l.processed, 0)}건`})),
          el('div', {}, el('dt', {textContent: `불량률 · ${data.lines?.window_minutes ?? 10}분`}), el('dd', {textContent: rateTxt})),
          el('div', {}, el('dt', {textContent: '판정 대기 · 24시간', title: '최근 24시간 · 작업자 판정이 필요한 건 (미분류 + 재검토). 검사·불량률은 최근 10분 기준'}), el('dd', {className: l.reviews ? 'warn' : '', textContent: `${num(l.reviews, 0)}건`})),
          el('div', {}, el('dt', {textContent: '입력 방식'}), el('dd', {className: l.effective_mode && !l.heartbeat_fresh ? 'warn' : '', textContent: !l.effective_mode ? '확인 불가' : `${INPUT_MODE[l.effective_mode] || l.effective_mode}${l.heartbeat_fresh ? '' : ' · 끊김'}`,
            title: !l.effective_mode ? '시뮬레이터 상태 보고 없음 (보고하지 않는 이전 버전이거나 프로세스 미실행). 접수 일시정지 · 최종 수신과 별개' : `마지막 값 · 설정 ${INPUT_MODE[l.configured_mode] || '—'} → 실제 ${INPUT_MODE[l.effective_mode]}`})),
          el('div', {}, el('dt', {textContent: '상태 보고'}), el('dd', {className: l.heartbeat_at && !l.heartbeat_fresh ? 'warn' : '', textContent: l.heartbeat_at ? hms(l.heartbeat_at) : '보고 없음',
            title: l.heartbeat_at ? `${ago(Date.now() - Date.parse(l.heartbeat_at))} · ${l.heartbeat_fresh ? '정상 (30초 주기)' : `${l.heartbeat_fresh_seconds || 90}초 넘게 보고 없음 · 프로세스 중단 의심`}${l.process_started_at ? ` · 프로세스 시작 ${hms(l.process_started_at)}` : ''}` : '시뮬레이터 상태 보고 없음'})),
          el('div', {}, el('dt', {textContent: '최종 수신'}), el('dd', {textContent: lastIn(l) ? hms(lastIn(l)) : '기록 없음', title: lastIn(l) ? ago(Date.now() - Date.parse(lastIn(l))) : ''}))));
      c.setAttribute('aria-label', `${l.name}${l.virtual ? ' (가상)' : ''} · ${txt}${proc ? ` · ${proc[1]}` : ''} · 최근 ${data.lines?.window_minutes ?? 10}분 검사 ${l.processed}건, 불량률 ${rateTxt}, 재검토 대기 ${l.reviews}건, 최종 수신 ${l.last_seen ? ago(Date.now() - Date.parse(l.last_seen)) : '없음'}${selLine === l.line ? ' · 선택됨, 다시 누르면 전체' : ''}`);
      return c;
    });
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
  const ROUTE = {
    normal: 'M20 190 L375 190 C430 190 430 82 485 82 L800 82',
    defect: 'M20 190 L800 190',
    review: 'M20 190 L600 190 C650 190 650 284 700 284 L800 284',
  };
  const BELT = {main: 'M20 190 L600 190', normal: 'M375 190 C430 190 430 82 485 82 L800 82', defect: 'M600 190 L800 190', review: 'M600 190 C650 190 650 284 700 284 L800 284'};
  const SPLIT = {normal: 330, defect: 555, review: 555};   // 이 거리(중심선 길이)를 지나면 결과 색으로 바뀐다
  const KIND = {normal: 'normal', defect: 'defect', review: 'review', untyped: 'review'};
  // 경로 강조: 장치 카드 · 장비에 올리면 관련 벨트를 밝힌다
  const FOCUS = {lines: ['main'], detector: ['main', 'normal'], classifier: ['main', 'defect', 'review'], 'res-normal': ['normal'], 'res-defect': ['defect'], review: ['review']};
  const svg = sv('svg', {viewBox: '0 0 1000 320', class: 'noc-conveyor', 'aria-hidden': 'true', preserveAspectRatio: 'xMidYMid meet'});
  const defs = sv('defs');
  defs.innerHTML = `<linearGradient id="noc-beam" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="beam-a"/><stop offset="1" class="beam-b"/></linearGradient>
    <linearGradient id="noc-glass" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="glass-a"/><stop offset="1" class="glass-b"/></linearGradient>
    <radialGradient id="noc-glow" cx=".5" cy=".9" r=".7"><stop offset="0" class="glow-a"/><stop offset="1" class="glow-b"/></radialGradient>`;
  const belts = {}, routes = {}, equip = {};
  const belt = (key, d) => { const g = sv('g', {class: `belt belt-${key}`}, sv('path', {d, class: 'belt-side', transform: 'translate(0 8)'}), sv('path', {d, class: 'belt-top'}), sv('path', {d, class: 'belt-edge'}), sv('path', {d, class: 'belt-run'})); belts[key] = g; return g; };
  const rollers = sv('g', {class: 'rollers'}, ...Array.from({length: 15}, (_, i) => sv('ellipse', {cx: 34 + i * 40, cy: 203, rx: 5, ry: 3})));
  // 검사 장비 (터널형 하우징): 내부(벨트 뒤) · 앞판(구멍) · 윗면 · 옆면 · 창 · 상태 표시등 · 스캔 빔
  const DX = 18, DY = -14;
  function housing(key, cx) {
    const x0 = cx - 52, x1 = cx + 52, y0 = 112, y1 = 190;
    const back = sv('g', {class: `equip-back e-${key}`}, sv('rect', {x: x0 + 10, y: y0 + 26, width: 84, height: y1 - y0 - 22, class: 'equip-inside'}),
      sv('rect', {x: x0 + 10, y: y0 + 26, width: 84, height: y1 - y0 - 22, class: 'equip-glow', fill: 'url(#noc-glow)'}));
    const front = sv('g', {class: `equip e-${key}`, 'data-key': key},
      sv('polygon', {points: `${x0},${y0} ${x1},${y0} ${x1 + DX},${y0 + DY} ${x0 + DX},${y0 + DY}`, class: 'equip-top'}),
      sv('polygon', {points: `${x1},${y0} ${x1 + DX},${y0 + DY} ${x1 + DX},${y1 + DY + 8} ${x1},${y1 + 8}`, class: 'equip-side'}),
      sv('path', {d: `M${x0} ${y0}H${x1}V${y1 + 8}H${x0}Z M${x0 + 10} ${y0 + 26}V${y1 + 8}H${x1 - 10}V${y0 + 26}Z`, class: 'equip-front', 'fill-rule': 'evenodd'}),
      sv('rect', {x: x0 + 14, y: y0 + 7, width: 58, height: 11, rx: 2, class: 'equip-window', fill: 'url(#noc-glass)'}),
      sv('circle', {cx: x1 - 13, cy: y0 + 12.5, r: 4, class: 'equip-led'}),
      sv('polygon', {points: `${cx - 6},${y0 + 28} ${cx + 6},${y0 + 28} ${cx + 30},${y1 - 2} ${cx - 30},${y1 - 2}`, class: 'equip-beam', fill: 'url(#noc-beam)'}),
      sv('ellipse', {cx, cy: y1 - 1, rx: 30, ry: 4, class: 'equip-scan'}));
    equip[key] = front;
    return [back, front];
  }
  const camera = sv('g', {class: 'equip camera e-lines', 'data-key': 'lines'},
    sv('rect', {x: 95, y: 62, width: 5, height: 128, class: 'cam-post'}),
    sv('polygon', {points: `78,46 122,46 ${122 + 10},38 ${78 + 10},38`, class: 'equip-top'}),
    sv('polygon', {points: `122,46 132,38 132,58 122,66`, class: 'equip-side'}),
    sv('rect', {x: 78, y: 46, width: 44, height: 20, rx: 2, class: 'equip-front'}),
    sv('circle', {cx: 100, cy: 68, r: 5, class: 'cam-lens'}),
    sv('circle', {cx: 113, cy: 52, r: 2.6, class: 'equip-led'}),
    sv('polygon', {points: '95,72 105,72 132,189 68,189', class: 'equip-beam', fill: 'url(#noc-beam)'}),
    sv('ellipse', {cx: 100, cy: 190, rx: 32, ry: 4, class: 'equip-scan'}));
  equip.lines = camera;
  const cube = (y, cls) => sv('g', {class: `bin ${cls}`},
    sv('polygon', {points: `808,${y - 20} 846,${y - 20} ${846 + 12},${y - 30} ${808 + 12},${y - 30}`, class: 'bin-top'}),
    sv('rect', {x: 808, y: y - 20, width: 38, height: 32, class: 'bin-front'}),
    sv('polygon', {points: `846,${y - 20} ${846 + 12},${y - 30} ${846 + 12},${y + 2} 846,${y + 12}`, class: 'bin-side'}));
  const [detBack, detFront] = housing('detector', 290), [clsBack, clsFront] = housing('classifier', 520);
  const tokLayer = sv('g', {class: 'tokens'});
  svg.append(defs, sv('ellipse', {cx: 430, cy: 230, rx: 430, ry: 60, class: 'floor'}), detBack, clsBack,
    belt('normal', BELT.normal), belt('review', BELT.review), belt('defect', BELT.defect), belt('main', BELT.main), rollers,
    tokLayer, camera, detFront, clsFront, cube(82, 'bin-normal'), cube(190, 'bin-defect'), cube(284, 'bin-review'));
  for (const [key, d] of Object.entries(ROUTE)) { routes[key] = sv('path', {d, class: 'route'}); svg.append(routes[key]); }
  // 결과 카드 (오른쪽) · 장치 카드 (장비 아래): 위치는 좌표계 비율(%), 좁은 화면에서는 그림 아래로 흐른다
  const results = el('div', {className: 'noc-results'});
  stage.append(svg, results, stations);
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
  function counts() {
    const c = {normal: 0, defect: 0, review: 0, untyped: 0, total: 0};
    for (const r of feed.records || []) { if (c[r.status] != null) c[r.status]++; c.total++; }
    return c;
  }
  const resultCard = (key, kind, title, sub, value) => {
    const b = holder(key, 'noc-result', openDetail);
    if (unchanged(b, kind, title, sub, value)) return b;
    b.dataset.kind = kind; b.dataset.state = kind === 'normal' ? 'ok' : kind === 'defect' ? 'fault' : 'warn';
    b.replaceChildren(el('span', {className: 'noc-result-head'}, icon(kind === 'normal' ? ICON.check : kind === 'defect' ? '<circle cx="12" cy="12" r="9"/><path d="M12 7v6M12 16.5h.01"/>' : ICON.refresh), el('b', {textContent: title})),
      el('small', {textContent: sub}), value ? el('strong', {textContent: value}) : '');
    b.setAttribute('aria-label', `${title} 경로 · ${sub}${value ? ' · ' + value : ''} — 상세 열기`);
    return b;
  };
  function renderProcess() {
    renderLines();
    const ls = lineList(), l = ls.find(x => x.line === selLine);
    const model = data.models?.models?.find(m => m.id === 'champion');
    const ver = uri => uri ? uri.replace(/^models:\//, '').replace('/', ' v') : '운영 모델 없음';
    const mst = stageOf('model'), modelBase = mst ? STAGE_STATE[mst.status] : 'neutral';
    const c = counts(), share = n => c.total ? `${Math.round(100 * n / c.total)}%` : '';
    const showCounts = !sim && feed.records && feed.line === selLine;
    const scope = selLine === 'all' ? '전체 허용 라인' : l?.name || selLine;
    const running = selLine === 'all' ? ls.filter(x => x.state === 'running').length : null;
    const [lst, ltxt] = selLine === 'all' ? (running ? ['ok', `수신 중 ${running}/${ls.length}`] : ['idle', ls.length ? '수신 없음' : '라인 없음']) : l ? lineState(l) : ['neutral', '라인 없음'];
    // 시뮬레이터 상태 보고(030): 보고 중인 라인 수. 보고 기능이 없는 서버 응답이면 표시하지 않는다
    const beatLs = (selLine === 'all' ? ls : l ? [l] : []).filter(x => 'heartbeat_at' in x);
    const procTxt = sim || !beatLs.length ? '' : ` · 보고 ${beatLs.filter(x => x.heartbeat_fresh).length}/${beatLs.length}`;
    const pendingN = selLine === 'all' ? ls.reduce((n, x) => n + (x.reviews || 0), 0) : l?.reviews;
    place(results,
      resultCard('res-normal', 'normal', '정상', sim ? '시연 흐름' : '판정 · 결과 저장', sim ? '가상' : showCounts ? `${c.normal}건 · ${share(c.normal)}` : ''),
      resultCard('res-defect', 'defect', '불량', sim ? '시연 흐름' : '유형 · 위치 확정', sim ? '가상' : showCounts ? `${c.defect}건 · ${share(c.defect)}` : ''),
      resultCard('review', 'review', '판정 대기', sim ? '시연 흐름' : '미분류 · 재검토', sim ? '가상' : pendingN != null ? `${num(pendingN, 0)}건 · 24시간` : ''));
    place(stations,
      station('lines', {title: '이미지 수신', sub: `${scope} · ${ltxt}${procTxt}`, base: lst === 'idle' ? 'idle' : lst, note: lst === 'idle' ? '수신 없음' : undefined}),
      station('detector', {title: '1차 이상치 탐지', sub: sim ? '시연 · 가상' : model ? ver(model.model_name) : (data.models ? '운영 모델 없음' : '확인 중'), base: modelBase, note: mst ? undefined : '미수집'}),
      station('classifier', {title: '2차 결함 분류', sub: sim ? '시연 · 가상' : model?.classifier_name ? ver(model.classifier_name) : '분류 모델 없음', base: modelBase, note: mst ? undefined : '미수집'}));
    for (const [k, g] of Object.entries(equip)) g.dataset.state = NODES.get(k)?.dataset.state || 'neutral';
    procMode.textContent = sim ? '시연 · 가상 흐름' : reduce.matches ? '실제 기록 · 모션 감소' : '실제 완료 기록 재현';
    procMode.dataset.mode = sim ? 'sim' : 'live';
    const failed = selLine === 'all' ? ls.reduce((n, x) => n + (x.failed || 0), 0) : l?.failed || 0;
    procNote.replaceChildren(icon(ICON.info), sim ? '시연 중 · 제품 이동과 수치는 가상이며 실제 기록과 섞지 않습니다.'
      : `${scope} 최근 ${data.lines?.window_minutes ?? 10}분 기록 ${feed.failed ? '조회 실패' : feed.records && feed.line === selLine ? `${c.total}건${c.total >= 100 ? ' (최근 100건)' : ''}` : '불러오는 중'} · 미분류 ${c.untyped} 포함 · 처리 실패 ${num(failed, 0)}건 · 완료 기록 재현 (실시간 설비 제어 아님)`);
    procNote.title = '움직이는 표시는 새로 완료된 기록을 판정 경로대로 재현한 것입니다. 실시간 단계 이벤트 · 설비 제어가 아니며 카메라 · 장비 그림은 개념도입니다 (IoT · PLC 미연동). 처리 실패는 작업 실패로 불량과 별개입니다.';
  }

  // 이동 표시: 실제 = 새로 받은 완료 기록 1건당 1개(한 번에 최대 6개, 나머지는 집계만), 시연 = 가상 흐름. 모션 감소면 경로 강조만, 화면을 떠나면 모두 정리한다
  const tokens = [];
  let raf = 0, simTimer = 0;
  const visible = () => !root.hidden && !root.closest('[hidden]') && !document.hidden;
  function flash(kind) {
    const g = belts[kind]; if (!g) return;
    g.classList.remove('hit'); void g.getBoundingClientRect(); g.classList.add('hit');
    clearTimeout(g._t); g._t = setTimeout(() => g.classList.remove('hit'), 1400);
  }
  function spawn(kind, simulated = false) {
    if (!visible()) return;
    if (reduce.matches) { flash(kind); return; }
    if (tokens.length >= 10) return;
    const route = routes[kind], len = route.getTotalLength();
    const g = sv('g', {class: `token${simulated ? ' sim' : ''}`}, sv('ellipse', {cx: 0, cy: 7, rx: 11, ry: 3, class: 'tok-shadow'}), sv('polygon', {points: '-11,-4 0,-9 11,-4 0,1', class: 'tok-top'}), sv('polygon', {points: '-11,-4 0,1 0,7 -11,2', class: 'tok-left'}), sv('polygon', {points: '11,-4 0,1 0,7 11,2', class: 'tok-right'}));
    tokLayer.append(g);
    tokens.push({g, route, len, kind, t0: performance.now(), dur: len * (night() ? 6.2 : 5.2)});
    if (!raf) raf = requestAnimationFrame(step);
  }
  function step(now) {
    raf = 0;
    if (!visible()) { clearTokens(); return; }
    for (let i = tokens.length - 1; i >= 0; i--) {
      const t = tokens[i], p = (now - t.t0) / t.dur;
      if (p >= 1) { t.g.remove(); tokens.splice(i, 1); flash(t.kind); continue; }
      const at = t.route.getPointAtLength(p * t.len);
      t.g.setAttribute('transform', `translate(${at.x.toFixed(1)} ${(at.y - 5).toFixed(1)})`);
      const k = p * t.len > SPLIT[t.kind] ? t.kind : '';
      if (t.g.dataset.kind !== k) t.g.dataset.kind = k;
    }
    if (tokens.length) raf = requestAnimationFrame(step);
  }
  const pendingSpawns = new Set();
  function clearTokens() { for (const t of tokens) t.g.remove(); tokens.length = 0; if (raf) cancelAnimationFrame(raf); raf = 0; for (const h of pendingSpawns) clearTimeout(h); pendingSpawns.clear(); }
  function syncSimFlow() {
    clearInterval(simTimer); simTimer = 0;
    if (!sim) return;
    simTimer = setInterval(() => { if (!sim || sim.paused?.()) return; const k = sim.nextToken?.(); if (k) spawn(k, true); }, 900);
  }
  function onFeed(body) {
    if (!body) return;
    const recs = (body.records || []).filter(r => selLine === 'all' || r.line === selLine);
    if (feed.line !== selLine) { feed.line = selLine; feed.seen = new Set(recs.map(r => r.id)); }   // 처음 받은 기록은 이미 끝난 것이므로 움직이지 않는다
    else if (!sim) {
      const fresh0 = recs.filter(r => !feed.seen.has(r.id)).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
      for (const r of fresh0) feed.seen.add(r.id);
      fresh0.slice(-6).forEach((r, n) => { const line = selLine; const h = setTimeout(() => { pendingSpawns.delete(h); if (feed.line === line) spawn(KIND[r.status] || 'review'); }, n * 450); pendingSpawns.add(h); });
    }
    feed.records = recs; feed.failed = false; feed.at = Date.now();
    if (feed.seen.size > 2000) feed.seen = new Set(recs.map(r => r.id));
    render();
  }
  const feedPoll = ZeroDefectQuery.poll({interval: () => 5000,
    read: signal => ZeroDefectQuery.json(selLine === 'all' || selLine.startsWith('sim-') ? '/api/lines/feed' : `/api/lines/feed?line=${encodeURIComponent(selLine)}`, {signal}),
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
        ['요청 실패 (5xx)', v(m.predict_5xx_per_min, perMin, '미수집')], ['라인 검사 경로 (/infer)', '미수집']],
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
    topoTag.textContent = sim ? '시연 · 가상' : '실제 지표'; topoTag.dataset.mode = sim ? 'sim' : 'live';
    if (!sim && (!p || p.status !== 'ok')) {
      flow.replaceChildren(el('li', {className: 'noc-empty'}, !data.overview ? (fresh.get('파이프라인')?.failed ? '파이프라인 조회 실패' : '불러오는 중') : `미수집 · ${p?.reason || '지표 없음'}`));
      tDetail.replaceChildren(); tChart.replaceChildren(); return;
    }
    const items = STAGE_IDS.map(id => {
      const s = stageOf(id), b = holder(id, 'noc-tnode', key => selectStage(key, true)), state = stateOf(id, s ? STAGE_STATE[s.status] : 'neutral');
      const stTxt = s?.suspect && !sim ? '병목 의심' : STATE[state];
      if (!unchanged(b, state, id === selStage, stTxt)) {
      b.dataset.state = state; b.setAttribute('aria-pressed', String(id === selStage));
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
    tChart.replaceChildren(el('div', {className: 'noc-chart-head'}, el('b', {textContent: `${series.map(x => x[1]).join(' · ')}`}), el('small', {textContent: sim ? '가상 (시연)' : '이 화면을 연 뒤 · 10초 간격'})),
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
    if (!usable.length) {
      const allNull = pts.length >= 2 && series.every(s => pts.every(p => p[s.field] == null));
      svgC.append(sv('text', {x: (x0 + x1) / 2, y: (y0 + y1) / 2 + 4, 'text-anchor': 'middle', class: 'empty'}, document.createTextNode(allNull ? '미수집 · 값 없음' : '표본 수집 중 (10초 간격 · 2개 이상 필요)')));
    }
    return svgC;
  }
  function trendPanel(box, id, title, series, units) {
    const head = el('div', {className: 'noc-panel-head'}, el('h4', {id}, icon(ICON.trend), title), el('small', {className: 'noc-panel-sub', textContent: sim ? '가상 (시연)' : '이 화면을 연 뒤 · 10초 간격'}),
      el('div', {className: 'noc-legend'}, ...series.map(s => el('span', {className: s.cls}, el('i'), `${s.label}${s.unit ? ` (${s.unit})` : ''}`))));
    const pts = sim ? (sim.series?.() || []) : trend.slice(-60);
    const open = el('button', {type: 'button', className: 'noc-chart-btn', 'data-key': 'trend', 'aria-label': `${title} — Grafana 시계열 상세 열기`, onclick: e => openDetail('trend', e.currentTarget)},
      chart(pts, series, {...units, w: chartW.get(box) || 420, h: 116}), el('small', {className: 'hint', textContent: sim ? '시연 값 · 실제 추세와 섞지 않음' : `서버 시계열 API 없음 · 실제 값 ${trend.length}개 · 긴 기간은 Grafana ↗`}));
    box.replaceChildren(head, open);
  }
  function renderTrends() {
    trendPanel(trendT, 'noc-tt-t', '검사 처리량 추세', [{field: 'intake', label: '접수', cls: 's1', unit: '건/분'}, {field: 'done', label: '완료', cls: 's2', unit: '건/분', area: true}], {unit: '건/분'});
    trendPanel(trendQ, 'noc-tq-t', 'Queue · E2E 지연 추세', [{field: 'queue', label: 'Queue 대기', cls: 's3', unit: '건'}, {field: 'e2e', label: 'E2E p95', cls: 's1', unit: '초', right: true}], {unit: '건', unitR: '초'});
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
  const redrawCharts = () => { chartTimer = 0; if (root.hidden || !data.overview && !sim) return; renderTrends(); if (sim || data.overview?.pipeline?.status === 'ok') renderStageDetail(); };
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
    if (view === 'line') { renderProcess(); renderStageStrip(); } else { renderBar(); renderTopo(); renderInfra(); renderMlops(); renderBottom(); }
    placeTabSlider(false);
    if (dialog.open && current) fillSummary(current);
  }
  // 화면 진입 때 여러 조회가 따로 도착해도 다음 프레임에 한 번만 그린다
  let renderQueued = false, syncViews = null;
  function render() { if (!renderQueued) { renderQueued = true; requestAnimationFrame(renderNow); } }

  // resume: 관제 화면을 잠깐 떠났다 오면 주기 안의 값은 다시 받지 않는다
  const source = (name, url, interval, key, after) => ZeroDefectQuery.poll({interval: () => interval, resume: true,
    read: signal => ZeroDefectQuery.json(url, {signal}),
    success(body) { data[key] = body; fresh.set(name, {at: Date.now(), failed: false}); after?.(body); render(); },
    failure() { fresh.set(name, {...fresh.get(name), failed: true}); render(); }});   // 실패해도 이전 값을 지우지 않는다
  const resolvedToast = new Set();
  let knownOpen = null;
  const polls = [
    source('파이프라인', '/api/monitoring/overview', 10000, 'overview', body => {
      const k = body.pipeline?.kpis;
      if (k) {
        trend.push({at: Date.now(), intake: k.intake_per_min, done: k.throughput_per_min, queue: k.queue_ready, e2e: k.e2e_p95_seconds,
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
    source('생산라인', '/api/lines', 10000, 'lines'),
    source('모델', '/api/models', 60000, 'models'),
    source('알림', '/api/alerts', 30000, 'alerts'),   // 불량률 경보 (서버 alerts.defect_rate_alert 기준)
  ];
  whenVisible(root, polls);
  // 보기별 조회: 해당 보기가 보일 때만 (생산라인 = 선택 라인 기록, 실행 인프라 = 자원 · K8s · 학습)
  const viewPolls = {line: [feedPoll], infra: [
    source('자원', '/api/monitoring/resources', 15000, 'resources'),
    source('K8s', '/api/monitoring/kubernetes', 15000, 'k8s'),
    source('학습', '/api/training/overview', 60000, 'training'),
    source('학습 이력', '/api/training/jobs', 30000, 'jobs')], perf: []};
  syncViews = () => { stageWatch?.off(); stageWatch = watchStage(); const on = !root.hidden && !root.closest('[hidden]'); for (const [k, ps] of Object.entries(viewPolls)) for (const p of ps) on && k === view ? p.start() : p.stop(); };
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
    clearTokens();
    selLine = 'all';
    feed.line = null;
    feed.records = null;
    feed.seen.clear();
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
    if (b) rows.push(el('div', {className: 'noc-d-state', 'data-state': st}, el('i'), el('b', {textContent: STATE[st] || ''}), sim ? el('span', {className: 'noc-sim-flag', textContent: '시뮬레이션 · 실제 상태 아님'}) : ''));
    rows.push(...summaryFor(key));
    if (!sim) { const t = toolLinks(key); if (t) rows.push(t); }
    if (sim?.detail) rows.push(...sim.detail(key));
    dSummary.replaceChildren(...rows);
    // Semantic Zoom: 연결된 구성 요소로 상세 안에서 이동
    const near = EDGES.filter(([a, b2]) => a === key || b2 === key).map(([a, b2]) => a === key ? ['다음', b2] : ['이전', a]).filter(([, k]) => NODES.get(k)?.isConnected);
    dRelated.replaceChildren(...(near.length ? [el('span', {className: 'hint', textContent: '연결된 구성 요소'}), ...near.map(([dir, k]) => {
      const n = NODES.get(k);
      return el('button', {type: 'button', className: 'noc-rel', 'data-state': n.dataset.state, onclick: () => showDetail(k)}, `${dir} · ${(n.querySelector('b, strong')?.textContent || k)}`, el('i'));
    })] : []));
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
      const STATUS = {normal: '정상', defect: '불량', review: '재검토', untyped: '미분류'};
      const recs = (feed.records || []).slice(0, 10);
      if (recs.length) facts.push(el('table', {className: 'noc-table'}, el('caption', {className: 'hint', textContent: `최근 판정 기록 · ${selLine === 'all' ? '전체 허용 라인' : selLine} · 최신순`}),
        el('thead', {}, el('tr', {}, ...['시각', '라인', '파일', 'AI 판정', '현재 상태', 'AI 유형'].map(x => el('th', {textContent: x})))),
        el('tbody', {}, ...recs.map(r => el('tr', {}, el('td', {textContent: time(r.created_at)}), el('td', {textContent: r.line}), el('td', {textContent: (r.filename || '').split('/').pop()}),
          el('td', {textContent: r.ai_prediction === 'defect' ? '이상' : '정상'}), el('td', {textContent: STATUS[r.status] || r.status}), el('td', {textContent: r.ai_defect_type || (r.ai_prediction === 'normal' ? '분류 생략' : '유형 없음')}))))));
    } else if (key === 'pod' && data.overview) {
      const t = data.overview.prometheus?.targets || [], cpu = Object.fromEntries((data.overview.prometheus?.vectors?.process_cpu_cores || []).map(v => [v.labels.job, v.value]));
      const mem = Object.fromEntries((data.overview.prometheus?.vectors?.process_memory_bytes || []).map(v => [v.labels.job, v.value]));
      facts.push(el('table', {className: 'noc-table'}, el('caption', {className: 'hint', textContent: 'Podman Pod ksdd2 · Prometheus 수집 대상 기준 (프로세스 지표, 컨테이너 cgroup 아님)'}),
        el('thead', {}, el('tr', {}, ...['구성 요소', '수집', 'CPU', '메모리', '마지막 오류'].map(x => el('th', {textContent: x})))),
        el('tbody', {}, ...t.map(x => el('tr', {}, el('td', {textContent: x.component}), el('td', {textContent: x.health}), el('td', {textContent: cpu[x.job] == null ? '—' : `${num(cpu[x.job] * 1000, 0)}m`}),
          el('td', {textContent: mem[x.job] == null ? '—' : bytes(mem[x.job])}), el('td', {textContent: x.last_error || '—'}))))));
    }
    return facts;
  }

  // 외부 운영 도구 (상세 화면에서만, 새 탭). 확인된 접속 경로만 쓴다:
  // Grafana = 같은 출처 /grafana/ (기존 관리자 인증 프록시 그대로), Prometheus = Grafana Explore (기본 데이터 소스 Prometheus),
  // MLflow = DEV Podman 이 127.0.0.1 에만 연 포트(5001) → 이 콘솔을 같은 호스트에서 열었을 때만 링크.
  // Loki = Grafana '서비스 로그' 대시보드 (DEV Podman 에서 데이터 소스 등록 · 조회 확인). Grafana Explore 는 콘솔 관리자(Grafana Viewer)에게
  // 열리지 않아 링크하지 않는다. Gitea · Tekton · Argo CD 는 확인된 접속 주소가 없어 링크를 만들지 않는다
  const LOG_SERVICE = {intake: ['api'], outbox: ['db'], publisher: ['publisher'], queue: ['rabbitmq'], consumer: ['consumer'], model: ['model-server'],
    detector: ['model-server'], classifier: ['model-server'], result: ['db'], 'res-normal': ['consumer'], 'res-defect': ['consumer'], db: ['db'], web: ['web'], lines: ['line-0', 'line-1']};
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  function toolsFor(key) {
    const podman = data.overview?.environment && data.overview.environment !== 'kubernetes';
    const T = {
      grafana: ['Grafana 대시보드', '/grafana/d/pipeline-dashboard'],
      prometheus: [null, 'Prometheus: 지표는 Grafana 대시보드에서 조회 (Explore 는 Viewer 권한 밖)'],
      mlflow: podman && local ? ['MLflow', `${location.protocol}//${location.hostname}:5001/`] : [null, 'MLflow: 이 환경의 접속 주소가 확인되지 않음 (DEV 는 같은 호스트에서만 127.0.0.1:5001)'],
      airflow: podman ? null : ['Airflow 주기적 재학습', '/airflow/'],
      loki: podman ? [`서비스 로그 (Grafana · Loki)${LOG_SERVICE[key] ? ` · ${LOG_SERVICE[key].join(', ')}` : ''}`,
        '/grafana/d/service-logs?' + new URLSearchParams((LOG_SERVICE[key] || []).map(v => ['var-service', v]))]
        : [null, 'Loki: 이 환경의 Grafana 로그 데이터 소스 미확인 · 로그는 이 상세의 로그 화면에서 조회'],
      tekton: [null, 'Tekton · Gitea: 접속 주소 미설정 (DEV 환경에 없음)'], argocd: [null, 'Argo CD: 접속 주소 미설정 (DEV 환경에 없음)'],
    };
    const MAP = {detector: ['mlflow', 'loki'], classifier: ['mlflow', 'loki'], model: ['mlflow', 'grafana', 'loki'], registry: ['mlflow'], train: ['airflow', 'mlflow'],
      observe: ['grafana', 'loki', 'prometheus'], grafana: ['grafana', 'prometheus'], trend: ['grafana', 'prometheus'], logs: ['loki'], web: ['grafana', 'loki'], pod: ['grafana', 'loki'],
      ci: ['tekton'], gitops: ['argocd'], 'm-detector': ['mlflow'], 'm-classifier': ['mlflow'], 'res-normal': ['grafana', 'loki'], 'res-defect': ['grafana', 'loki'], intake: ['grafana', 'loki'], outbox: ['grafana', 'loki'], publisher: ['grafana', 'loki'], queue: ['grafana', 'loki'], consumer: ['grafana', 'loki'],
      result: ['grafana', 'loki'], lines: ['loki'], db: ['loki']};
    return (MAP[key] || []).map(k => T[k]).filter(Boolean);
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

  // 시연 도구 연동 (noc-demo.js 가 없으면 버튼도 없다 = 운영 배포에서 파일을 빼면 제외)
  window.ZeroDefectNoc = {
    anchor: demoAnchor, nodes: () => [...NODES.keys()], label: k => NODES.get(k)?.querySelector('b, strong')?.textContent || SHORT[k] || k, visible,
    setSimulation(s) { const was = !!sim; sim = s; if (was !== !!s) { clearTokens(); selLine = 'all'; feed.records = null; feed.line = null; } syncSimFlow(); render(); }, render, openDetail, toast: o => window.ZeroDefectToast?.show({...o, simulated: true}),
  };
  ZeroDefectQuery.script('./assets/zerodefect-ui/noc-demo.js').catch(() => {});
  ZeroDefectQuery.script('./assets/zerodefect-ui/noc-chaos.js').catch(() => {});   // 실제 장애 주입 (chaos-console 이 있는 stage 에서만 버튼이 보인다)
  render();
})();
