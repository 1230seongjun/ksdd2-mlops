// 통합 운영 관제 (관리자 모니터링 첫 화면). 기존 API 만 읽는다: /api/monitoring/overview · incidents · resources · kubernetes,
// /api/lines, /api/models, /api/training/overview · jobs. 가상 데이터를 만들지 않고 0 · 미수집 · 조회 실패 · 오래됨 · 미연동을 나눈다.
// 상세는 구성 요소를 누를 때만 대화상자로 확대해 보여 준다(Container Transform). 기존 상세 화면(파이프라인 · 인프라 · 로그 ·
// 장애 · 장치 · Grafana)은 DOM 을 옮겨 그대로 쓰므로 기존 조회 · 선택 · 알림 이동이 유지된다. 시연 도구는 noc-demo.js (분리 배포).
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
    n.append(...children.filter(c => c !== '' && c != null));
    return n;
  };
  const TECH = window.ZeroDefectTech || {};
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const night = () => document.documentElement.dataset.theme === 'night';
  const data = {overview: null, incidents: null, resources: null, k8s: null, lines: null, models: null, training: null, jobs: null};
  const fresh = new Map();   // 출처별 마지막 성공 시각 · 실패 여부
  const trend = [];          // 이 화면을 연 뒤 받은 실제 값 (최대 60개 = 10분)
  let sim = null;            // noc-demo.js 가 넣는 시뮬레이션 상태 (실제 값과 섞지 않는다)

  // ------------------------------------------------------------------ 기본 골격
  const logo = slug => { const t = TECH[slug]; if (!t) return null;
    const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg'), path = document.createElementNS(ns, 'path');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); path.setAttribute('d', t.path); path.setAttribute('fill', t.hex);
    svg.append(path); return el('span', {className: 'noc-logo', title: t.title}, svg); };
  const logos = slugs => slugs?.length ? el('span', {className: 'noc-logos'}, ...slugs.map(logo).filter(Boolean)) : '';
  const STATE = {ok: '정상', warn: '지연 · 경고', fault: '장애', impact: '영향 의심', recovery: '복구 확인 중', neutral: '미수집', off: '미연동', idle: '처리 없음'};
  const STAGE_STATE = {normal: 'ok', delayed: 'warn', failed: 'fault', unavailable: 'neutral', disconnected: 'off'};

  // 상단 통합 상태 바: 운영 상태 · 활성 장애 | 환경 · 마지막 수집 | 접수/완료 | Queue | 실패율 | E2E p95 (한 줄)
  const bar = el('div', {className: 'noc-bar', id: 'noc-status', role: 'group', 'aria-label': '운영 상태 · 핵심 지표'});
  const wires = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  wires.setAttribute('class', 'noc-wires'); wires.setAttribute('aria-hidden', 'true');
  const zone = (id, title, sub, ...body) => el('section', {className: 'noc-zone', id, 'aria-labelledby': id + '-t'},
    el('h4', {className: 'noc-zone-title', id: id + '-t'}, title, el('small', {textContent: sub})), ...body);
  const infra = el('div', {className: 'noc-infra'});
  const pipe = el('ol', {className: 'noc-pipe', 'aria-label': '비동기 검사 단계 (순서대로)'}), mlops = el('div', {className: 'noc-mlops'});
  const arch = el('div', {className: 'noc-arch', id: 'noc-arch'}, wires,
    zone('noc-z-infra', '실행 인프라', '', infra),
    zone('noc-z-ai', '비동기 검사 파이프라인', '데이터 경로', pipe,
      el('h4', {className: 'noc-zone-title noc-sub', id: 'noc-ml-t'}, 'AI 모델 · MLOps', el('small', {textContent: '제어 경로'})), mlops));
  // 생산 공정: 라인 선택 줄 + 선택 라인의 컨베이어 공정 (SVG) + 실제 기록 요약
  const lineStrip = el('div', {className: 'noc-lines', role: 'group', 'aria-label': '생산라인 선택'});
  const procMode = el('span', {className: 'noc-proc-mode'});
  const stageBox = el('div', {className: 'noc-stage'}), stations = el('div', {className: 'noc-stations'});
  const procFacts = el('div', {className: 'noc-proc-facts', 'aria-live': 'polite'});
  const recent = el('div', {className: 'noc-recent', 'aria-labelledby': 'noc-recent-t'});
  const procPanel = el('section', {className: 'noc-panel noc-proc', 'aria-labelledby': 'noc-proc-t'},
    el('div', {className: 'noc-panel-head'}, el('h4', {id: 'noc-proc-t', textContent: '생산 공정 · 검사 흐름'}), procMode,
      el('div', {className: 'noc-legend', 'aria-label': '판정 경로'}, ...[['ok', '정상'], ['fault', '불량'], ['warn', '재검토 · 미분류']].map(([st, t]) => el('span', {'data-state': st}, el('i'), t)))),
    lineStrip, stageBox, procFacts, recent);
  const trendT = el('button', {type: 'button', className: 'noc-trend', 'data-key': 'trend'}),
        trendQ = el('button', {type: 'button', className: 'noc-trend', 'data-key': 'trend'});
  const incidentBox = el('section', {className: 'noc-incidents', 'aria-labelledby': 'noc-inc-t'});
  const more = el('nav', {className: 'noc-more', 'aria-label': '상세 화면'}, el('span', {className: 'hint', textContent: '상세 열기'}),
    ...[['logs', '로그 (Loki)'], ['grafana', '시계열 분석 (Grafana)'], ['incidents', '장애 이력'], ['resources', '리소스 목록'], ['devices', '장치 연결']]
      .map(([key, text]) => el('button', {type: 'button', className: 'noc-link', 'data-key': key, textContent: text})));
  const demoAnchor = el('div', {className: 'noc-demo-anchor', id: 'noc-demo-anchor'});
  root.replaceChildren(bar, el('div', {className: 'noc-main'}, procPanel,
    el('section', {className: 'noc-panel noc-side', 'aria-labelledby': 'noc-side-t'},
      el('div', {className: 'noc-panel-head'}, el('h4', {id: 'noc-side-t', textContent: '실행 인프라 · 데이터 흐름'}), el('div', {className: 'noc-legend', 'aria-label': '범례'},
        ...[['ok', '정상'], ['warn', '경고'], ['fault', '장애'], ['neutral', '미수집 · 미연동']].map(([st, t]) => el('span', {'data-state': st}, el('i'), t)),
        el('span', {className: 'noc-legend-line'}, el('i', {className: 'dash'}), '배치 · 제어'))), arch)),
    el('div', {className: 'noc-bottom'}, trendT, trendQ, incidentBox), el('div', {className: 'noc-foot'}, more, demoAnchor));

  // 상세 대화상자 + 기존 상세 화면 보관함 (숨김. 보관함 안에서는 기존 조회가 멈춘다)
  const store = el('div', {id: 'noc-store', hidden: true});
  const dTitle = el('h3', {id: 'noc-detail-title'}), dKicker = el('small', {id: 'noc-detail-kicker'});
  const dClose = el('button', {type: 'button', className: 'secondary', textContent: '닫기'});
  const dSummary = el('div', {className: 'noc-d-summary'}), dRelated = el('nav', {className: 'noc-d-related', 'aria-label': '연결된 구성 요소'}), dBody = el('div', {className: 'noc-d-body'});
  const dialog = el('dialog', {className: 'noc-detail', id: 'noc-detail', 'aria-labelledby': 'noc-detail-title'},
    el('div', {className: 'noc-d-head'}, el('div', {}, dKicker, dTitle), dClose), el('div', {className: 'noc-d-content'}, dSummary, dRelated, dBody));
  root.after(store);
  document.body.append(dialog);
  const SECTIONS = ['pipeline-monitor', 'infra-monitor', 'iot-monitor', 'log-monitor', 'incident-monitor', 'admin-monitor-dashboard'];
  for (const id of SECTIONS) { const s = document.getElementById(id); if (s) store.append(s); }
  document.getElementById('panel-monitor').classList.add('noc-ready');
  document.dispatchEvent(new Event('zerodefect:monitor-layout'));   // 보관함으로 옮긴 Grafana iframe 을 뗀다

  // ------------------------------------------------------------------ 상태 계산
  const stages = () => data.overview?.pipeline?.status === 'ok' ? data.overview.pipeline.stages : [];
  const stage = id => stages().find(s => s.id === id);
  const openIncidents = () => data.incidents?.incidents || [];
  // 실제 상태: 장애 기록 · 경보 단계 → fault, 장애 기록의 영향 단계 → impact(의심). 시뮬레이션 중이면 시뮬레이션 상태만 쓴다
  function stateOf(key, base) {
    if (sim) return sim.state(key) || (base === 'off' || base === 'neutral' ? base : 'ok');
    const inc = openIncidents();
    if (inc.some(i => i.stage === key || i.target?.id === key)) return 'fault';
    if (base === 'fault' || base === 'warn') return base;
    if (inc.some(i => (i.impact?.stages || []).includes(key))) return 'impact';
    return base;
  }

  // 노드: key 는 상세 · 연결선 · 시연 상태가 함께 쓰는 식별자
  const NODES = new Map();
  function node(key, {title, sub, value, base = 'neutral', tech, note, compact}) {
    let b = NODES.get(key);
    if (!b) { b = el('button', {type: 'button', className: 'noc-node'}); b.dataset.key = key; b.addEventListener('click', () => openDetail(key, b)); NODES.set(key, b); }
    const state = stateOf(key, base);
    b.dataset.state = state;
    b.classList.toggle('compact', !!compact);
    b.replaceChildren(el('span', {className: 'noc-node-head'}, logos(tech), el('strong', {textContent: title}), el('span', {className: 'noc-expand', 'aria-hidden': 'true', textContent: '↗'})),
      sub ? el('small', {textContent: sub}) : '', sim ? '' : value ? el('span', {className: 'noc-node-value', textContent: value}) : '',
      el('span', {className: 'noc-node-state'}, el('i'), note || STATE[state]));
    b.setAttribute('aria-label', `${title}: ${note || STATE[state]}${value && !sim ? ', ' + value : ''} — 상세 열기`);
    return b;
  }

  // ------------------------------------------------------------------ 렌더링
  const ago = ms => ms < 60000 ? `${Math.max(0, Math.round(ms / 1000))}초 전` : `${Math.round(ms / 60000)}분 전`;
  function renderBar() {
    const env = data.overview?.environment, k8s = env === 'kubernetes';
    const sts = stages(), inc = openIncidents();
    const failing = [...fresh].filter(([, f]) => f.failed).map(([name]) => name);
    const last = Math.max(0, ...[...fresh.values()].map(f => f.at || 0));
    const age = last ? Date.now() - last : null;
    let state = 'neutral', head = '상태 확인 중';
    if (sim) { state = sim.overall(); head = sim.headline(); }
    else if (data.overview) {
      const critical = inc.some(i => i.severity === 'critical') || sts.some(s => s.status === 'failed');
      const warning = inc.length || sts.some(s => s.status === 'delayed');
      state = critical ? 'fault' : warning ? 'warn' : 'ok';
      head = critical ? '장애 발생 · 대응 필요' : warning ? '경고 · 확인 필요' : '정상 운영';
    } else if (failing.length) { head = '상태 조회 실패'; }
    const live = !last ? '수집 전' : failing.length ? `일부 조회 실패 (${failing.join(' · ')}) · ${ago(age)}` : age > 30000 ? `지연 · 마지막 ${time(new Date(last).toISOString())}` : `${time(new Date(last).toISOString())} (${ago(age)})`;
    // KPI 계산 · 단위 · 기준은 이전과 같다 (overview.pipeline.kpis, 집계 기간 window_minutes)
    const cell = (label, value, sub, tone = '') => el('div', {className: 'noc-bar-kpi', 'data-tone': tone, title: sub || ''},
      el('small', {textContent: label}), el('b', {textContent: value}), sub ? el('small', {className: 'noc-bar-sub', textContent: sub}) : '');
    const p = data.overview?.pipeline, k = p?.status === 'ok' ? p.kpis : null, w = k?.window_minutes;
    let cells;
    if (sim) cells = sim.kpis().map(([l, v, sub, tone]) => cell(l, v, `${sub} · 가상`, tone));
    else if (!k) cells = [cell('핵심 지표', !p ? (fresh.get('파이프라인')?.failed ? '조회 실패' : '불러오는 중') : '미수집', p?.reason || (p ? '파이프라인 지표 없음' : ''), 'neutral')];
    else cells = [
      cell(`검사 접수 / 완료 · ${w}분`, `${num(k.submitted, 0)} / ${num(k.completed, 0)}`, `${num(k.intake_per_min)} / ${num(k.throughput_per_min)} 건/분`),
      cell('Queue 대기 / 최장 대기', `${num(k.queue_ready, 0)}건 · ${k.oldest_wait_seconds === 0 ? '대기 없음' : secs(k.oldest_wait_seconds)}`, `처리 중 ${num(k.queue_unacked, 0)}`,
        k.oldest_wait_seconds > 60 ? 'fault' : k.queue_ready > 100 ? 'warn' : ''),
      cell(`처리 실패율 · ${w}분`, pct(k.failure_rate, 1, '처리 없음'), `실패 ${num(k.failed, 0)}건 · 검사 불량률과 별개`, k.failure_rate == null ? 'neutral' : k.failure_rate > 0.2 ? 'fault' : ''),
      cell('E2E 지연 p95', secs(k.e2e_p95_seconds, '완료 없음'), `접수→결과 저장 · p50 ${secs(k.e2e_p50_seconds, '—')}`, k.e2e_p95_seconds == null ? 'neutral' : '')];
    bar.dataset.state = state;
    bar.replaceChildren(
      el('div', {className: 'noc-bar-state'}, el('span', {className: 'noc-overall'}, el('i'), el('b', {textContent: head})),
        el('button', {type: 'button', className: 'noc-chip', 'data-key': 'incidents', onclick: e => openDetail('incidents', e.currentTarget)},
          '활성 장애 ', el('b', {textContent: sim ? String(sim.active()) : data.incidents ? String(inc.length) : NA}), sim ? ' (가상)' : ''),
        sim ? el('span', {className: 'noc-sim-flag', textContent: '시뮬레이션 · 실제 상태 아님'}) : ''),
      el('div', {className: 'noc-bar-env'}, el('span', {className: 'noc-env'}, logo(k8s ? 'kubernetes' : 'podman') || '', k8s ? 'Kubernetes' : env ? 'DEV · Podman' : '환경 확인 중'),
        el('span', {className: 'noc-live', 'data-live': failing.length ? 'fail' : age > 30000 ? 'stale' : last ? 'live' : ''}, el('i'), live)),
      ...cells);
  }

  // ------------------------------------------------------------------ 생산 공정 (컨베이어)
  // 실제 흐름 (run_inference.py · inspection_consumer.py): 원본 이미지 전체 → 1차 이상치 탐지 → 정상이면 분류 없이 저장 /
  // 이상이면 같은 원본으로 2차 결함 분류 → 유형 · 박스가 확정되면 불량 저장, 박스가 없거나 유형이 정해지지 않으면 재검토(유형 없음 = 미분류) 대기열 →
  // 작업자 최종 판정. 처리 실패(이미지 오류 · 모델 서버 통신 등)는 작업 실패로 따로 남고 재검토가 아니다. 재검토 뒤 자동 재검사는 없다.
  const SVGNS = 'http://www.w3.org/2000/svg';
  const sv = (tag, attrs = {}, ...kids) => { const e = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); e.append(...kids); return e; };
  // 좌표계 1000 × 500. 이동 경로 = 벨트 중심선. 분기점: 1차 탐지 뒤 x=380, 2차 분류 뒤 x=600
  const ROUTE = {
    normal: 'M40 260 L380 260 C435 260 435 110 490 110 L870 110',
    defect: 'M40 260 L870 260',
    review: 'M40 260 L600 260 C655 260 655 380 710 380 L870 380',
  };
  const BELT = {main: 'M40 260 L600 260', normal: ROUTE.normal.slice(ROUTE.normal.indexOf('L380 260')).replace('L380 260', 'M380 260'), defect: 'M600 260 L870 260',
    review: 'M600 260 C655 260 655 380 710 380 L870 380'};
  const SPLIT = {normal: 340, defect: 560, review: 560};   // 이 거리(중심선 길이)를 지나면 결과 색으로 바뀐다
  const KIND = {normal: 'normal', defect: 'defect', review: 'review', untyped: 'review'};
  const svg = sv('svg', {viewBox: '0 0 1000 500', class: 'noc-conveyor', 'aria-hidden': 'true', preserveAspectRatio: 'xMidYMid meet'});
  const belts = {}, routes = {}, labels = {};
  const belt = (key, d) => { const g = sv('g', {class: `belt belt-${key}`}, sv('path', {d, class: 'belt-side', transform: 'translate(0 9)'}), sv('path', {d, class: 'belt-top'}), sv('path', {d, class: 'belt-run'})); belts[key] = g; return g; };
  // 검사 장치 (개념도): 벨트를 가로지르는 게이트 + 렌즈 + 촬영 빔. 실제 설비 모양이 아니다
  const gate = (cx, cy, cls) => sv('g', {class: `gate ${cls}`},
    sv('rect', {x: cx - 52, y: cy - 44, width: 9, height: 60, class: 'gate-leg'}), sv('rect', {x: cx + 43, y: cy - 44, width: 9, height: 60, class: 'gate-leg'}),
    sv('polygon', {points: `${cx - 52},${cy - 74} ${cx + 52},${cy - 74} ${cx + 66},${cy - 88} ${cx - 38},${cy - 88}`, class: 'gate-top'}),
    sv('rect', {x: cx - 52, y: cy - 74, width: 104, height: 30, class: 'gate-front'}),
    sv('polygon', {points: `${cx + 52},${cy - 74} ${cx + 66},${cy - 88} ${cx + 66},${cy - 58} ${cx + 52},${cy - 44}`, class: 'gate-side'}),
    sv('polygon', {points: `${cx - 6},${cy - 44} ${cx + 6},${cy - 44} ${cx + 30},${cy + 4} ${cx - 30},${cy + 4}`, class: 'gate-beam'}),
    sv('circle', {cx, cy: cy - 50, r: 6, class: 'gate-lens'}));
  const bin = (x, y, cls) => sv('g', {class: `bin ${cls}`},
    sv('polygon', {points: `${x},${y - 24} ${x + 62},${y - 24} ${x + 76},${y - 38} ${x + 14},${y - 38}`, class: 'bin-top'}),
    sv('rect', {x, y: y - 24, width: 62, height: 40, class: 'bin-front'}),
    sv('polygon', {points: `${x + 62},${y - 24} ${x + 76},${y - 38} ${x + 76},${y + 2} ${x + 62},${y + 16}`, class: 'bin-side'}));
  const camera = sv('g', {class: 'gate camera'}, sv('rect', {x: 74, y: 170, width: 6, height: 74, class: 'gate-leg'}),
    sv('rect', {x: 60, y: 156, width: 46, height: 22, rx: 3, class: 'gate-front'}), sv('circle', {cx: 100, cy: 167, r: 5, class: 'gate-lens'}),
    sv('polygon', {points: '96,178 104,178 122,256 78,256', class: 'gate-beam'}));
  const label = (key, x, y, anchor = 'middle') => (labels[key] = sv('text', {x, y, 'text-anchor': anchor, class: `belt-label ${key}`}));
  const tokLayer = sv('g', {class: 'tokens'});
  svg.append(sv('rect', {x: 0, y: 0, width: 1000, height: 500, class: 'floor'}),
    belt('normal', BELT.normal), belt('review', BELT.review), belt('defect', BELT.defect), belt('main', BELT.main),
    camera, gate(260, 260, 'g-detector'), gate(500, 260, 'g-classifier'),
    bin(880, 126, 'bin-normal'), bin(880, 276, 'bin-defect'), bin(880, 396, 'bin-review'),
    label('normal', 660, 90), label('defect', 740, 242), label('review', 780, 362), label('anom', 448, 242), tokLayer);
  for (const [key, d] of Object.entries(ROUTE)) { routes[key] = sv('path', {d, class: 'route'}); svg.append(routes[key]); }
  stageBox.append(svg, stations);

  // 선택 라인 · 실제 기록 (GET /api/lines/feed?line= · 최근 10분 · 최대 100건, 서버 권한 범위)
  let selLine = null;
  const feed = {line: null, records: null, seen: new Set(), failed: false, at: 0};
  const lineState = l => l.state === 'stopped' ? ['warn', '정지'] : l.state === 'running' ? ['ok', '수신 중'] : ['idle', '수신 없음'];
  function pickLine() {
    const ls = data.lines?.lines || [];
    if (!ls.length) { selLine = null; return; }
    if (!ls.some(l => l.line === selLine)) selLine = (ls.find(l => l.state === 'running') || ls[0]).line;
  }
  function selectLine(code) {
    if (code === selLine) return;
    selLine = code; clearTokens(); feed.records = null; feed.line = null; feed.failed = false;
    renderProcess(); feedPoll.refresh();
  }
  function renderLines() {
    const ls = data.lines?.lines || [];
    if (!data.lines) { lineStrip.replaceChildren(el('p', {className: 'hint', textContent: fresh.get('생산라인')?.failed ? '생산라인 조회 실패' : '생산라인 불러오는 중'})); return; }
    if (!ls.length) { lineStrip.replaceChildren(el('p', {className: 'hint', textContent: '등록된 활성 생산라인이 없습니다 (계정 관리 › 라인 설정)'})); return; }
    lineStrip.replaceChildren(...ls.map(l => {
      const [st, txt] = lineState(l);
      const b = el('button', {type: 'button', className: 'noc-line', 'data-state': st, 'aria-pressed': String(l.line === selLine), onclick: () => selectLine(l.line)},
        el('span', {className: 'noc-line-head'}, el('b', {textContent: l.name}), el('span', {className: 'noc-line-st'}, el('i'), txt)),
        el('span', {className: 'noc-line-nums'}, el('span', {textContent: `검사 ${num(l.processed, 0)}`}), el('span', {className: 'bad', textContent: `불량 ${num(l.defects, 0)}`}), el('span', {className: 'warn', textContent: `재검토 대기 ${num(l.reviews, 0)}`})),
        el('small', {textContent: l.last_seen ? `마지막 수신 ${ago(Date.now() - Date.parse(l.last_seen))}` : '수신 기록 없음'}));
      b.setAttribute('aria-label', `${l.name} · ${txt} · 최근 ${data.lines.window_minutes}분 검사 ${l.processed}, 불량 ${l.defects}, 재검토 대기 ${l.reviews}`);
      return b;
    }));
  }
  function counts() {
    const c = {normal: 0, defect: 0, review: 0, untyped: 0, total: 0};
    for (const r of feed.records || []) { if (c[r.status] != null) c[r.status]++; c.total++; }
    return c;
  }
  function renderProcess() {
    pickLine();
    renderLines();
    renderRecent();
    const ls = data.lines?.lines || [], l = ls.find(x => x.line === selLine);
    const models = data.models?.models?.find(m => m.id === 'champion');
    const ver = uri => uri ? uri.replace(/^models:\//, '').replace('/', ' v') : '운영 모델 없음';
    const model = stage('model'), modelBase = model ? STAGE_STATE[model.status] : 'neutral';
    const c = counts(), share = n => c.total ? ` · ${Math.round(100 * n / c.total)}%` : '';
    const [lst, ltxt] = l ? lineState(l) : ['neutral', '라인 없음'];
    const showCounts = !sim && feed.records && feed.line === selLine;
    labels.normal.textContent = sim ? '정상 (시연)' : showCounts ? `정상 ${c.normal}${share(c.normal)}` : '정상';
    labels.defect.textContent = sim ? '불량 (시연)' : showCounts ? `불량 ${c.defect}${share(c.defect)}` : '불량';
    labels.review.textContent = sim ? '재검토 (시연)' : showCounts ? `재검토 ${c.review} · 미분류 ${c.untyped}` : '재검토 · 미분류';
    labels.anom.textContent = '이상 → 2차 분류';
    stations.replaceChildren(
      node('lines', {title: '이미지 수신', value: l ? `${l.name} · ${ltxt}` : '', base: lst === 'idle' ? 'idle' : lst, compact: true}),
      node('detector', {title: '1차 이상치 탐지', value: models ? ver(models.model_name) : '', base: modelBase, note: model ? undefined : '미수집', compact: true}),
      node('classifier', {title: '2차 결함 분류', value: models?.classifier_name ? ver(models.classifier_name) : '분류 모델 없음', base: modelBase, note: model ? undefined : '미수집', compact: true}),
      node('verdict', {title: '판정 · 결과 저장', value: stage('result') ? `실패율 ${pct(stage('result').metrics?.failure_rate, 1, '처리 없음')}` : '', base: stage('result') ? STAGE_STATE[stage('result').status] : 'neutral', compact: true}),
      node('review', {title: '작업자 최종 판정', value: l ? `대기 ${num(l.reviews, 0)}건` : '', base: data.lines ? 'ok' : 'neutral', note: data.lines ? '대기열' : undefined, compact: true}));
    procMode.textContent = sim ? '시연 · 가상 흐름' : reduce.matches ? '실제 기록 · 모션 감소' : '실제 완료 기록 재현';
    procMode.dataset.mode = sim ? 'sim' : 'live';
    lineStrip.dataset.sim = String(!!sim); lineStrip.title = sim ? '라인 값은 실제 수신 기록입니다 (시연 흐름과 무관)' : '';
    const failed = l?.failed || 0;
    procFacts.replaceChildren(...(sim ? [el('span', {className: 'noc-sim-flag', textContent: '시연 값 · 실제 기록과 섞지 않음'})] : [
      el('span', {}, el('b', {textContent: l?.name || '라인 없음'}), ` 최근 ${data.lines?.window_minutes ?? 10}분 기록 `,
        el('b', {textContent: feed.failed ? '조회 실패' : feed.records && feed.line === selLine ? `${c.total}건${c.total >= 100 ? ' (최근 100건)' : ''}` : '불러오는 중'})),
      el('span', {className: failed ? 'bad' : '', textContent: `처리 실패 ${num(failed, 0)}건 (작업 실패 · 불량과 별개)`}),
      el('span', {className: 'hint', textContent: '움직이는 표시는 새로 완료된 검사 기록을 판정 경로대로 다시 보여 주는 것입니다 (단계별 실시간 이벤트 아님). 센서 · PLC는 미연동, 라인 상태는 검사 수신 기록 기준입니다.'})]));
  }

  const STATUS = {normal: ['ok', '정상'], defect: ['fault', '불량'], review: ['warn', '재검토'], untyped: ['warn', '미분류']};
  function renderRecent() {
    const rows = sim ? [] : (feed.line === selLine && feed.records ? feed.records.slice(0, 8) : []);
    recent.replaceChildren(el('h5', {id: 'noc-recent-t', textContent: '최근 판정 기록'}, el('small', {textContent: sim ? '시연 중 숨김' : ' · 선택 라인 · 최신순'})),
      sim ? el('p', {className: 'hint', textContent: '시연 중에는 실제 기록을 표시하지 않습니다.'})
      : !rows.length ? el('p', {className: 'hint', textContent: feed.failed ? '기록 조회 실패' : feed.records ? '최근 10분 기록 없음' : '불러오는 중'})
      : el('ol', {}, ...rows.map(r => { const [st, txt] = STATUS[r.status] || ['neutral', r.status];
          return el('li', {}, el('time', {textContent: time(r.created_at)}), el('span', {className: 'noc-recent-file', textContent: (r.filename || '').split('/').pop()}),
            el('span', {className: 'noc-recent-st', 'data-state': st}, el('i'), txt), el('small', {textContent: r.ai_defect_type ? `AI ${r.ai_defect_type}` : r.status === 'normal' ? '분류 생략' : '유형 없음'})); })));
  }

  // 이동 표시: 실제 = 새로 받은 완료 기록 1건당 1개, 시연 = 가상 흐름. 모션 감소면 경로 강조만, 화면을 떠나면 모두 정리한다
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
    const g = sv('g', {class: `token${simulated ? ' sim' : ''}`}, sv('polygon', {points: '-11,-4 0,-9 11,-4 0,1', class: 'tok-top'}), sv('polygon', {points: '-11,-4 0,1 0,7 -11,2', class: 'tok-left'}), sv('polygon', {points: '11,-4 0,1 0,7 11,2', class: 'tok-right'}));
    tokLayer.append(g);
    tokens.push({g, route, len, kind, t0: performance.now(), dur: len * (night() ? 6.5 : 5.2)});
    if (!raf) raf = requestAnimationFrame(step);
  }
  function step(now) {
    raf = 0;
    if (!visible()) { clearTokens(); return; }
    for (let i = tokens.length - 1; i >= 0; i--) {
      const t = tokens[i], p = (now - t.t0) / t.dur;
      if (p >= 1) { t.g.remove(); tokens.splice(i, 1); flash(t.kind); continue; }
      const at = t.route.getPointAtLength(p * t.len);
      t.g.setAttribute('transform', `translate(${at.x.toFixed(1)} ${(at.y - 6).toFixed(1)})`);
      t.g.dataset.kind = p * t.len > SPLIT[t.kind] ? t.kind : '';
    }
    if (tokens.length) raf = requestAnimationFrame(step);
  }
  function clearTokens() { for (const t of tokens) t.g.remove(); tokens.length = 0; if (raf) cancelAnimationFrame(raf); raf = 0; }
  function syncSimFlow() {
    clearInterval(simTimer); simTimer = 0;
    if (!sim) return;
    simTimer = setInterval(() => { if (!sim) return; const r = Math.random(); spawn(r < 0.84 ? 'normal' : r < 0.92 ? 'defect' : 'review', true); }, 900);
  }
  function onFeed(body) {
    if (!body) return;
    const recs = (body.records || []).filter(r => r.line === selLine);
    if (feed.line !== selLine) { feed.line = selLine; feed.seen = new Set(recs.map(r => r.id)); }   // 처음 받은 기록은 이미 끝난 것이므로 움직이지 않는다
    else if (!sim) {
      const fresh0 = recs.filter(r => !feed.seen.has(r.id)).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
      fresh0.forEach((r, n) => { feed.seen.add(r.id); setTimeout(() => { if (feed.line === selLine) spawn(KIND[r.status] || 'review'); }, n * 450); });
    }
    feed.records = recs; feed.failed = false; feed.at = Date.now();
    if (feed.seen.size > 2000) feed.seen = new Set(recs.map(r => r.id));
    renderProcess();
  }
  const feedPoll = ZeroDefectQuery.poll({interval: () => 5000,
    read: signal => selLine ? ZeroDefectQuery.json(`/api/lines/feed?line=${encodeURIComponent(selLine)}`, {signal}) : Promise.resolve(null),
    success: onFeed, failure() { feed.failed = true; renderProcess(); }});

  function renderInfra() {
    const o = data.overview, k8s = o?.environment === 'kubernetes', prom = o?.prometheus;
    $('noc-z-infra-t').lastChild.textContent = k8s ? 'Kubernetes' : o ? 'DEV · Podman' : '';
    const targets = prom?.targets || [], up = targets.filter(t => t.health === 'up').length;
    const mem = Object.fromEntries((prom?.vectors?.process_memory_bytes || []).map(v => [v.labels.job, v.value]));
    const res = data.resources, fs = res?.storage?.filesystem?.status === 'ok' ? res.storage.filesystem.filesystems?.[0] : null;
    const ext = res?.pod_network?.status === 'ok' ? res.pod_network.interfaces?.find(i => i.scope === 'external') : null;
    const outbox = stage('outbox'), dbUp = outbox?.metrics?.db_snapshot_up;
    const items = [];
    items.push(node('network', {title: k8s ? 'Ingress · 네트워크' : 'Pod 네트워크', tech: k8s ? ['cilium'] : [],
      sub: k8s ? `Hubble ${res?.hubble?.status === 'ok' ? '연결' : '미연결'}` : '외부 인터페이스 (/proc/net/dev)',
      value: ext ? `수신 ${rate(ext.rx_bps)} · 송신 ${rate(ext.tx_bps)}` : '', base: ext || res?.hubble?.status === 'ok' ? 'ok' : 'neutral'}));
    items.push(node('web', {title: '웹 · 프록시', tech: ['nginx'], sub: '정적 화면 · /api · /grafana 프록시', base: o ? 'ok' : 'neutral', note: o ? '응답 중' : undefined}));
    if (k8s && data.k8s?.status === 'ok') {
      const nodes = data.k8s.nodes || [], pods = (data.k8s.pods || []).filter(p => p.health !== 'succeeded');
      const cp = nodes.filter(n => (n.roles || []).some(r => /control/.test(r)));
      items.push(node('control', {title: 'Control Plane', tech: ['kubernetes'], value: `Ready ${cp.filter(n => n.ready).length} / ${cp.length}`, base: cp.length && cp.every(n => n.ready) ? 'ok' : cp.length ? 'fault' : 'neutral'}));
      const workers = nodes.filter(n => !cp.includes(n));
      items.push(node('nodes', {title: 'Worker Node', tech: ['kubernetes'], value: `Ready ${workers.filter(n => n.ready).length} / ${workers.length}`, base: workers.every(n => n.ready) ? 'ok' : 'fault'}));
      items.push(node('pods', {title: '워크로드 · Pod', value: `Ready ${pods.filter(p => p.all_ready).length} / ${pods.length}`, sub: `재시작 반복 ${pods.filter(p => p.health === 'crashloop').length}`, base: pods.every(p => p.all_ready) ? 'ok' : 'warn'}));
    } else {
      const chips = sim ? '' : el('span', {className: 'noc-chips'}, ...targets.filter(t => !['alloy', 'loki'].includes(t.component)).map(t =>
        el('span', {className: 'noc-mini', 'data-state': stateOf(t.component, t.health === 'up' ? 'ok' : 'fault'), title: t.last_error || ''}, el('i'), t.component, mem[t.job] ? ` ${bytes(mem[t.job])}` : '')));
      const b = node('pod', {title: k8s ? '워크로드 (K8s API 미연결)' : '실행 컨테이너', tech: ['podman'], sub: `Prometheus 수집 대상 ${up}/${targets.length} up`, base: !targets.length ? 'neutral' : up === targets.length ? 'ok' : 'fault'});
      if (chips) b.append(chips); items.push(b);
    }
    items.push(el('div', {className: 'noc-pair'},
      node('db', {title: 'PostgreSQL', tech: ['postgresql'], sub: '검사 기록 · 작업 큐 · Outbox', value: dbUp == null ? '' : dbUp ? 'Publisher 조회 성공' : 'Publisher 조회 실패', base: dbUp == null ? 'neutral' : dbUp ? 'ok' : 'fault', compact: true}),
      node('storage', {title: '스토리지', sub: fs ? fs.mounts.join(' · ') : (res?.storage?.pvc?.status === 'ok' ? 'PVC' : '파일시스템'), value: fs ? `사용 ${pct(fs.used_ratio, 1)} · 여유 ${bytes(fs.available_bytes)}` : '', base: fs ? (fs.used_ratio > 0.9 ? 'fault' : fs.used_ratio > 0.8 ? 'warn' : 'ok') : 'neutral', compact: true})));
    items.push(node('observe', {title: '관측성', tech: ['prometheus', 'grafana'], sub: 'Prometheus · Loki · Alloy · Grafana', value: prom ? `경보 규칙 ${prom.alert_rules ?? NA} · 발생 ${(prom.alerts || []).filter(a => a.state === 'firing').length}` : '',
      base: prom?.source?.status === 'ok' ? 'ok' : prom ? 'fault' : 'neutral'}));
    infra.replaceChildren(...items);
  }

  const KEY = {intake: ['intake_per_min', v => `접수 ${num(v)}건/분`], outbox: ['outbox_unpublished', v => `미전송 ${num(v, 0)}`], publisher: ['published_per_min', v => `발행 ${num(v)}건/분`],
    queue: ['rabbitmq_ready', v => `대기 ${num(v, 0)}`], consumer: ['throughput_per_min', v => `처리 ${num(v)}건/분`], model: ['predict_p95_seconds', v => `추론 p95 ${secs(v, '요청 없음')}`],
    result: ['failure_rate', v => `실패율 ${pct(v, 1, '처리 없음')}`]};
  const STAGE_TECH = {intake: ['fastapi'], outbox: ['postgresql'], queue: ['rabbitmq'], model: ['mlflow'], result: ['postgresql']};
  function renderPipe() {
    const p = data.overview?.pipeline;
    if (!p || p.status !== 'ok') { pipe.replaceChildren(el('li', {className: 'noc-empty'}, !data.overview ? (fresh.get('파이프라인')?.failed ? '파이프라인 조회 실패' : '불러오는 중') : `미수집 · ${p?.reason || '지표 없음'}`)); return; }
    pipe.replaceChildren(...p.stages.map((s, i) => { const [k, f] = KEY[s.id] || [];
      return el('li', {}, node(s.id, {title: `${i + 1}. ${s.label}`, tech: STAGE_TECH[s.id], value: k ? f(s.metrics?.[k]) : '', base: STAGE_STATE[s.status],
        note: s.suspect ? '병목 의심 (추정)' : s.impacted && s.status === 'normal' ? undefined : undefined})); }));
  }

  function renderMlops() {
    const ms = data.training?.models?.status === 'ok' ? data.training.models.models : null;
    const job = (data.jobs || [])[0], running = (data.jobs || []).filter(j => j.status === 'running').length;
    const champ = m => m?.aliases?.champion ? `v${m.aliases.champion.version}` : '없음';
    mlops.replaceChildren(
      node('train', {title: '학습 · 검증', sub: data.training ? `학습 서버 ${data.training.trainer?.status === 'ok' ? '연결' : '미연결'}` : '', value: running ? `실행 중 ${running}` : job ? `최근 ${job.model} ${({succeeded: '성공', failed: '실패', cancelled: '중지'})[job.status] || job.status}` : '',
        base: !data.training ? 'neutral' : data.training.trainer?.status !== 'ok' ? 'warn' : job?.status === 'failed' ? 'warn' : 'ok', compact: true}),
      node('registry', {title: 'MLflow Registry', tech: ['mlflow'], sub: '운영 모델 (champion)', value: ms ? ms.map(m => `${m.label} ${champ(m)}`).join(' · ') : '',
        base: !ms ? 'neutral' : ms.every(m => m.serving_in_sync !== false) ? 'ok' : 'warn', note: ms && ms.some(m => m.serving_in_sync === false) ? '서빙 버전 불일치' : undefined, compact: true}),
      node('ci', {title: 'CI · 이미지 Registry', tech: ['tekton', 'gitea'], sub: 'Tekton · Buildah · Zot (K8s)', base: 'off', note: '상태 API 미연동', compact: true}),
      node('gitops', {title: 'GitOps 배포', tech: ['argo'], sub: 'Argo CD · 앱 이미지 배포 (모델 등록과 별개)', base: 'off', note: '상태 API 미연동', compact: true}));
  }

  function chart(svg, series, max) {
    const pts = trend.slice(-60), w = 400, h = 64, y0 = 6, y1 = 50;
    svg.replaceChildren();
    const ns = 'http://www.w3.org/2000/svg', add = (tag, attrs) => { const e = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); svg.append(e); return e; };
    for (const y of [y0, (y0 + y1) / 2, y1]) add('path', {d: `M0 ${y}H${w}`, class: 'grid'});
    series.forEach(([field, cls]) => {
      const vals = pts.map(p => p[field]), top = Math.max(max(vals), 1e-9);
      if (vals.filter(v => v != null).length < 2) return;
      const d = vals.map((v, i) => v == null ? null : `${i ? 'L' : 'M'}${(i / Math.max(1, vals.length - 1)) * w} ${y1 - (v / top) * (y1 - y0)}`).filter(Boolean).join(' ');
      add('path', {d, class: 'line ' + cls, 'vector-effect': 'non-scaling-stroke'});
    });
  }
  function trendCard(button, title, legend, series) {
    if (sim) { button.replaceChildren(el('span', {className: 'noc-trend-head'}, el('b', {textContent: title})), el('p', {className: 'hint', textContent: '시연 중에는 실제 추세를 숨깁니다 (가상 값과 섞지 않음)'})); return; }
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 400 64'); svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('aria-hidden', 'true');
    chart(svg, series, vals => Math.max(...vals.filter(v => v != null), 0));
    const last = trend[trend.length - 1];
    button.replaceChildren(el('span', {className: 'noc-trend-head'}, el('b', {textContent: title}), el('small', {textContent: '시계열 상세 ↗'})), svg,
      el('span', {className: 'noc-trend-legend'}, ...legend.map(([cls, label, f]) => el('span', {className: cls}, el('i'), `${label} ${last ? f(last) : NA}`))),
      el('small', {className: 'hint', textContent: trend.length < 2 ? '표본 수집 중 · 이 화면을 연 뒤의 실제 값만 그립니다' : `이 화면에서 수집한 실제 값 ${trend.length}개 · 10초 간격 · 각 선의 최댓값 기준`}));
    button.setAttribute('aria-label', `${title} — Grafana 시계열 상세 열기`);
  }
  function renderBottom() {
    trendCard(trendT, '처리량 추세', [['s1', '접수', p => `${num(p.intake)}건/분`], ['s2', '완료', p => `${num(p.done)}건/분`]], [['intake', 's1'], ['done', 's2']]);
    trendCard(trendQ, 'Queue · E2E 지연 추세', [['s3', 'Queue', p => `${num(p.queue, 0)}건`], ['s1', 'E2E p95', p => secs(p.e2e, '—')]], [['queue', 's3'], ['e2e', 's1']]);
    const inc = openIncidents();
    if (sim) { incidentBox.replaceChildren(el('div', {className: 'noc-inc-head'}, el('h4', {id: 'noc-inc-t', textContent: '활성 장애'})), el('p', {className: 'hint', textContent: '시연 중 · 실제 장애 기록은 시연 종료 후 다시 표시합니다'})); return; }
    incidentBox.replaceChildren(el('div', {className: 'noc-inc-head'}, el('h4', {id: 'noc-inc-t', textContent: '활성 장애'}), el('button', {type: 'button', className: 'noc-link', textContent: '장애 이력 ↗', onclick: e => openDetail('incidents', e.currentTarget)})),
      !data.incidents ? el('p', {className: 'hint', textContent: fresh.get('장애')?.failed ? '장애 기록 조회 실패' : '불러오는 중'})
      : !inc.length ? el('p', {className: 'noc-calm'}, el('i'), '진행 중인 장애 없음 (기록 기준)')
      : el('ul', {}, ...inc.slice(0, 4).map(i => el('li', {}, el('button', {type: 'button', className: 'noc-inc', 'data-severity': i.severity,
          onclick: () => window.ZeroDefectNav?.go({tab: 'monitor', view: 'incidents', type: 'incident', id: String(i.id)})},
          el('b', {textContent: i.title}), el('small', {textContent: `${i.severity === 'critical' ? '심각' : '경고'} · ${time(i.started_at)}부터 · ${i.acknowledged_at ? '확인됨' : '미확인'}${i.impact?.stages?.length ? ` · 영향 의심 ${i.impact.stages.length}단계` : ''}`}))))));
  }

  // ------------------------------------------------------------------ 연결선
  const EDGES = [['lines', 'detector', 'proc'], ['detector', 'verdict', 'proc'], ['detector', 'classifier', 'proc'], ['classifier', 'verdict', 'proc'], ['classifier', 'review', 'proc'],
    ['lines', 'intake', 'proc'], ['network', 'web', 'host'], ['web', 'intake', 'host'], ['intake', 'outbox', 'data'], ['outbox', 'publisher', 'data'], ['publisher', 'queue', 'data'],
    ['queue', 'consumer', 'data'], ['consumer', 'model', 'data'], ['model', 'result', 'data'], ['db', 'outbox', 'host'], ['train', 'registry', 'ml'], ['registry', 'model', 'ml'], ['ci', 'gitops', 'ml']];
  let drawQueued = false;
  const queueDraw = () => { if (!drawQueued) { drawQueued = true; requestAnimationFrame(() => { drawQueued = false; drawWires(); }); } };
  function drawWires() {
    const r = arch.getBoundingClientRect();
    wires.replaceChildren();
    if (!r.width || getComputedStyle(wires).display === 'none') return;
    wires.setAttribute('viewBox', `0 0 ${r.width} ${r.height}`);
    const flowing = sim ? sim.flowing() : (data.overview?.pipeline?.kpis?.throughput_per_min || 0) > 0;
    arch.classList.toggle('flowing', flowing && !reduce.matches);
    for (const [a, b, type] of EDGES) {
      if (type === 'proc') continue;   // 생산 공정 관계는 컨베이어 그림이 보여 준다
      const A = NODES.get(a), B = NODES.get(b);
      if (!A?.isConnected || !B?.isConnected) continue;
      const x = A.getBoundingClientRect(), y = B.getBoundingClientRect();
      const sameCol = Math.abs((x.left + x.right) / 2 - (y.left + y.right) / 2) < Math.min(x.width, y.width) / 2 && A.closest('.noc-zone') === B.closest('.noc-zone');
      let d;
      if (sameCol || (A.closest('.noc-zone') === B.closest('.noc-zone') && y.top >= x.bottom - 2)) {
        const sx = (x.left + x.right) / 2 - r.left, ex = (y.left + y.right) / 2 - r.left, down = y.top >= x.bottom;
        const sy = (down ? x.bottom : x.top) - r.top, ey = (down ? y.top : y.bottom) - r.top, mid = (sy + ey) / 2;
        d = `M${sx} ${sy}V${mid}H${ex}V${ey}`;
      } else {
        const right = y.left >= x.right - 2, sx = (right ? x.right : x.left) - r.left, ex = (right ? y.left : y.right) - r.left;
        const sy = (x.top + x.bottom) / 2 - r.top, ey = (y.top + y.bottom) / 2 - r.top, mid = (sx + ex) / 2;
        d = `M${sx} ${sy}H${mid}V${ey}H${ex}`;
      }
      const sa = A.dataset.state, sb = B.dataset.state;
      const tone = [sa, sb].includes('fault') ? 'fault' : [sa, sb].includes('impact') ? 'impact' : [sa, sb].includes('recovery') ? 'recovery' : type;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d); path.setAttribute('class', `wire ${type} ${tone}`);
      wires.append(path);
    }
  }
  new ResizeObserver(queueDraw).observe(arch);

  function render() {
    renderBar(); renderProcess(); renderInfra(); renderPipe(); renderMlops(); renderBottom();
    queueDraw();
    if (dialog.open && current) fillSummary(current);
  }

  // ------------------------------------------------------------------ 조회 (화면이 보일 때만)
  const source = (name, url, interval, key, after) => ZeroDefectQuery.poll({interval: () => interval,
    read: signal => ZeroDefectQuery.json(url, {signal}),
    success(body) { data[key] = body; fresh.set(name, {at: Date.now(), failed: false}); after?.(body); render(); },
    failure() { fresh.set(name, {...fresh.get(name), failed: true}); render(); }});   // 실패해도 이전 값을 지우지 않는다
  const resolvedToast = new Set();
  let knownOpen = null;
  const polls = [
    source('파이프라인', '/api/monitoring/overview', 10000, 'overview', body => {
      const k = body.pipeline?.kpis;
      if (k) { trend.push({at: Date.now(), intake: k.intake_per_min, done: k.throughput_per_min, queue: k.queue_ready, e2e: k.e2e_p95_seconds}); if (trend.length > 60) trend.shift(); }
    }),
    source('장애', '/api/monitoring/incidents?status=open', 15000, 'incidents', body => {
      // 해결 알림: 화면을 보는 동안 열린 장애가 목록에서 빠지면 한 번 알린다 (발생 알림은 종 알림이 담당)
      const ids = new Map((body.incidents || []).map(i => [i.id, i]));
      if (knownOpen) for (const [id, i] of knownOpen) if (!ids.has(id) && !resolvedToast.has(id)) {
        resolvedToast.add(id);
        window.ZeroDefectToast?.show({level: 'success', title: '장애 해결 기록', text: `${i.title} · 조건 해소가 기록되었습니다. 복구 검증은 장애 상세에서 확인하세요.`,
          action: {label: '장애 상세', run: () => window.ZeroDefectNav?.go({tab: 'monitor', view: 'incidents', type: 'incident', id: String(id)})}});
      }
      knownOpen = ids;
    }),
    source('자원', '/api/monitoring/resources', 15000, 'resources'),
    source('K8s', '/api/monitoring/kubernetes', 15000, 'k8s'),
    source('생산라인', '/api/lines', 10000, 'lines'),
    source('모델', '/api/models', 60000, 'models'),
    source('학습', '/api/training/overview', 60000, 'training'),
    source('학습 이력', '/api/training/jobs', 30000, 'jobs'),
  ];
  polls.push(feedPoll);
  whenVisible(root, polls);
  setInterval(() => { if (visible()) renderBar(); }, 1000);
  // 화면을 떠나면 이동 표시를 정리한다 (다시 오면 새 기록부터 다시 보여 준다)
  const leave = () => { if (!visible()) { clearTokens(); feed.line = null; } };
  new MutationObserver(leave).observe(document.getElementById('panel-monitor'), {attributes: true, attributeFilter: ['hidden']});
  document.addEventListener('visibilitychange', leave);
  new MutationObserver(queueDraw).observe(document.documentElement, {attributes: true, attributeFilter: ['data-theme']});

  // ------------------------------------------------------------------ 상세 (Container Transform)
  // key → 보여 줄 기존 상세 화면 + 선택 대상. 기존 화면을 옮겨 쓰므로 그 화면의 조회 · 선택 · 로그 연결이 그대로 동작한다
  const STAGE_KEYS = ['intake', 'outbox', 'publisher', 'queue', 'consumer', 'model', 'result'];
  const DETAIL = {
    lines: {kicker: '생산 공정', title: '검사 이미지 수신 · 생산라인', sections: ['iot-monitor']},
    detector: {kicker: 'AI 모델', title: '1차 이상치 탐지', sections: ['pipeline-monitor'], select: {view: 'pipeline', type: 'stage', id: 'model'}},
    classifier: {kicker: 'AI 모델', title: '2차 결함 분류', sections: ['pipeline-monitor'], select: {view: 'pipeline', type: 'stage', id: 'model'}},
    verdict: {kicker: '생산 공정', title: '판정 · 결과 저장', sections: ['pipeline-monitor'], select: {view: 'pipeline', type: 'stage', id: 'result'}},
    review: {kicker: '생산 공정', title: '작업자 최종 판정 (재검토 · 미분류)', sections: []},
    network: {kicker: '실행 인프라', title: '네트워크', sections: ['infra-monitor'], infraView: 'network'},
    web: {kicker: '실행 인프라', title: '웹 · 프록시 (NGINX)', sections: ['infra-monitor', 'log-monitor'], logService: 'web'},
    pod: {kicker: '실행 인프라', title: '실행 컨테이너', sections: ['infra-monitor']},
    control: {kicker: '실행 인프라', title: 'Control Plane', sections: ['infra-monitor']},
    nodes: {kicker: '실행 인프라', title: 'Worker Node', sections: ['infra-monitor']},
    pods: {kicker: '실행 인프라', title: '워크로드 · Pod', sections: ['infra-monitor'], infraView: 'list'},
    db: {kicker: '실행 인프라', title: 'PostgreSQL', sections: ['pipeline-monitor'], select: {view: 'pipeline', type: 'stage', id: 'outbox'}},
    storage: {kicker: '실행 인프라', title: '스토리지', sections: ['infra-monitor'], infraView: 'list', open: 'rm-storage-section'},
    observe: {kicker: '실행 인프라', title: '관측성', sections: ['log-monitor', 'infra-monitor'], infraView: 'list'},
    train: {kicker: 'MLOps', title: '학습 · 검증', sections: []}, registry: {kicker: 'MLOps', title: 'MLflow Registry', sections: []},
    ci: {kicker: 'MLOps', title: 'CI · 이미지 Registry', sections: []}, gitops: {kicker: 'MLOps', title: 'GitOps 배포', sections: []},
    incidents: {kicker: '장애 대응', title: '장애 · 복구', sections: ['incident-monitor']},
    logs: {kicker: '관측성', title: '로그 (Loki)', sections: ['log-monitor']},
    grafana: {kicker: '관측성', title: '시계열 분석 (Grafana)', sections: ['admin-monitor-dashboard']},
    trend: {kicker: '관측성', title: '처리량 · 지연 시계열', sections: ['admin-monitor-dashboard']},
    resources: {kicker: '실행 인프라', title: '리소스 목록', sections: ['infra-monitor'], infraView: 'list'},
    devices: {kicker: '생산 공정', title: '장치 연결 (미연동)', sections: ['iot-monitor']},
  };
  for (const id of STAGE_KEYS) DETAIL[id] = {kicker: '비동기 검사 파이프라인', sections: ['pipeline-monitor'], select: {view: 'pipeline', type: 'stage', id}};
  const VIEW_KEY = {pipeline: 'intake', infra: 'pod', topology: 'pod', iot: 'devices', logs: 'logs', incidents: 'incidents', admin: 'grafana'};
  let current = null, source0 = null, closing = false;

  function fillSummary(key) {
    const info = DETAIL[key], b = NODES.get(key);
    dTitle.textContent = info.title || stage(key)?.label || key;
    dKicker.textContent = `${info.kicker}${sim ? ' · 시뮬레이션' : ''}`;
    const st = b?.dataset.state, rows = [];
    if (b) rows.push(el('div', {className: 'noc-d-state', 'data-state': st}, el('i'), el('b', {textContent: b.querySelector('.noc-node-state')?.textContent || ''}), sim ? el('span', {className: 'noc-sim-flag', textContent: '시뮬레이션 · 실제 상태 아님'}) : ''));
    rows.push(...summaryFor(key));
    if (!sim) { const t = toolLinks(key); if (t) rows.push(t); }
    if (sim?.detail) rows.push(...sim.detail(key));
    dSummary.replaceChildren(...rows);
    // Semantic Zoom: 연결된 구성 요소로 상세 안에서 이동
    const near = EDGES.filter(([a, b2]) => a === key || b2 === key).map(([a, b2]) => a === key ? ['다음', b2] : ['이전', a]).filter(([, k]) => NODES.get(k)?.isConnected);
    dRelated.replaceChildren(...(near.length ? [el('span', {className: 'hint', textContent: '연결된 구성 요소'}), ...near.map(([dir, k]) => {
      const n = NODES.get(k);
      return el('button', {type: 'button', className: 'noc-rel', 'data-state': n.dataset.state, onclick: () => showDetail(k)}, `${dir} · ${n.querySelector('strong').textContent}`, el('i'));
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
    } else if (key === 'train' || key === 'registry') {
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
        fact('대기 건수 (전체 허용 라인)', data.lines ? `${ls.reduce((n, l) => n + (l.reviews || 0), 0)}건` : NA, '최근 7일 · 최종 판정 전까지 대기열에 유지'),
        fact('들어오는 조건', '이상 판정 + 분류 미확정', '박스 없음 · 유형 미확정 = 재검토, 유형 정보 없음 = 미분류'),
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
  // MLflow · 실험 대시보드 = DEV Podman 이 127.0.0.1 에만 연 포트(5001 · 8502) → 이 콘솔을 같은 호스트에서 열었을 때만 링크.
  // Loki 는 Grafana 데이터 소스로 등록돼 있지 않고, Gitea · Tekton · Argo CD 는 확인된 접속 주소가 없어 링크를 만들지 않는다
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  function toolsFor(key) {
    const podman = data.overview?.environment && data.overview.environment !== 'kubernetes';
    const T = {
      grafana: ['Grafana 대시보드', '/grafana/d/pipeline-dashboard'],
      prometheus: ['Prometheus (Grafana Explore)', '/grafana/explore'],
      mlflow: podman && local ? ['MLflow', `${location.protocol}//${location.hostname}:5001/`] : [null, 'MLflow: 이 환경의 접속 주소가 확인되지 않음 (DEV 는 같은 호스트에서만 127.0.0.1:5001)'],
      experiments: podman && local ? ['실험 대시보드', `${location.protocol}//${location.hostname}:8502/`] : null,
      loki: [null, 'Loki: Grafana 데이터 소스 미등록 · 로그는 이 상세의 로그 화면에서 조회'],
      tekton: [null, 'Tekton · Gitea: 접속 주소 미설정 (DEV 환경에 없음)'], argocd: [null, 'Argo CD: 접속 주소 미설정 (DEV 환경에 없음)'],
    };
    const MAP = {detector: ['mlflow'], classifier: ['mlflow'], model: ['mlflow', 'grafana'], registry: ['mlflow'], train: ['mlflow', 'experiments'],
      observe: ['grafana', 'prometheus', 'loki'], grafana: ['grafana', 'prometheus'], trend: ['grafana', 'prometheus'], logs: ['loki'], web: ['grafana'], pod: ['prometheus', 'grafana'],
      ci: ['tekton'], gitops: ['argocd'], intake: ['grafana'], outbox: ['grafana'], publisher: ['grafana'], queue: ['grafana'], consumer: ['grafana'], result: ['grafana']};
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
  for (const b of [trendT, trendQ, ...more.querySelectorAll('[data-key]')]) b.addEventListener('click', () => openDetail(b.dataset.key || b.getAttribute('data-key'), b));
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
    anchor: demoAnchor, nodes: () => [...NODES.keys()], label: k => NODES.get(k)?.querySelector('strong')?.textContent || k,
    setSimulation(s) { sim = s; clearTokens(); syncSimFlow(); render(); }, render, openDetail, toast: o => window.ZeroDefectToast?.show({...o, simulated: true}),
  };
  ZeroDefectQuery.script('./assets/zerodefect-ui/noc-demo.js').catch(() => {});
  render();
})();
