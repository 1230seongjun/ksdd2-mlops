// 운영 콘솔 공통 렌더링 (모니터링 · 인프라 · 재학습 상세가 같이 쓴다). 사용 시점에 web-query.js 의 script() 로 먼저 불러온다.
// 값이 없으면 '수집 불가' 등 상태 문구로만 표시하고 0 이나 예시 값을 만들지 않는다.
window.ZeroDefectUI = (() => {
  const NA = '수집 불가';
  const $ = id => document.getElementById(id);
  const el = (tag, props = {}, ...children) => { const n = Object.assign(document.createElement(tag), props); n.append(...children); return n; };
  const badge = (text, tone = '') => { const b = el('span', {className: 'badge', textContent: text}); b.dataset.tone = tone; return b; };
  const kv = (k, v) => el('div', {}, el('small', {textContent: k}), el('b', {}, v ?? '—'));
  const num = (v, d = 1, na = NA) => v == null ? na : Number(v).toLocaleString('ko-KR', {maximumFractionDigits: d});
  const bytes = v => v == null ? NA : v >= 1024 ** 4 ? `${num(v / 1024 ** 4, 2)} TiB` : v >= 1024 ** 3 ? `${num(v / 1024 ** 3, 1)} GiB`
    : v >= 1024 ** 2 ? `${num(v / 1024 ** 2, 0)} MiB` : `${num(v / 1024, 0)} KiB`;
  const rate = v => { if (v == null) return NA; const b = v * 8; return b >= 1e9 ? `${num(b / 1e9, 2)} Gbps` : b >= 1e6 ? `${num(b / 1e6, 2)} Mbps` : b >= 1e3 ? `${num(b / 1e3, 1)} kbps` : `${num(b, 0)} bps`; };   // 바이트/초 → 비트/초
  const cores = v => v == null ? NA : v < 1 ? `${num(v * 1000, 0)}m` : `${num(v, 2)} 코어`;
  const secs = (v, na = NA) => v == null ? na : v < 1 ? `${Math.round(v * 1000)}ms` : v < 120 ? `${num(v)}초` : v < 7200 ? `${num(v / 60)}분` : `${num(v / 3600)}시간`;
  const pct = (v, d = 1, na = NA) => v == null ? na : `${num(v * 100, d)}%`;
  const age = s => s == null ? '—' : s < 3600 ? `${Math.floor(s / 60)}분` : s < 86400 ? `${Math.floor(s / 3600)}시간` : `${Math.floor(s / 86400)}일`;
  const time = v => v ? new Date(v).toLocaleTimeString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false}) : '—';
  const when = v => v ? new Date(v).toLocaleString('ko-KR', {timeZone: 'Asia/Seoul', dateStyle: 'short', timeStyle: 'medium'}) : '—';
  const failed = e => `조회 실패 (${e.status === 403 ? '권한 없음' : e.status ? 'HTTP ' + e.status : '연결 오류'})`;

  // 출처 상태: ok · partial · disconnected(미연결) · auth_failed(인증 실패) · 그 밖(수집 실패)
  const SOURCE = {ok: ['연결', 'normal'], partial: ['일부 수집', 'untyped'], disconnected: ['미연결', ''], auth_failed: ['인증 실패', 'defect']};
  const sourceBadge = (label, src) => {
    const [text, tone] = SOURCE[src?.status] || [NA, 'defect'];
    return el('span', {className: 'rm-source'}, el('b', {textContent: label}), ' ', badge(text, tone),
      src?.reason ? el('small', {className: 'hint', textContent: ` ${src.reason}`}) : '');
  };
  const unavailable = (src, label) => el('p', {className: 'sm-na'}, badge(label || (SOURCE[src?.status] || [NA])[0], src?.status === 'disconnected' ? '' : 'defect'), ' ', src?.reason || '');

  // rows: 셀 배열 또는 {cells, problem, selected, key}. onRow 가 있으면 행 선택(클릭 · Enter)
  function table(headers, rows, onRow) {
    const body = el('tbody');
    for (const r of rows) {
      const row = Array.isArray(r) ? {cells: r} : r;
      const tr = el('tr', {}, ...row.cells.map(c => el('td', {}, c)));
      if (row.problem) tr.dataset.problem = 'true';
      if (row.key != null) tr.dataset.key = row.key;
      if (row.selected) tr.setAttribute('aria-selected', 'true');
      if (onRow) { tr.tabIndex = 0; tr.className = 'rm-row'; tr.onclick = () => onRow(row); tr.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onRow(row); } }; }
      body.append(tr);
    }
    return el('div', {className: 'sm-scroll'}, el('table', {className: 'sm-table'},
      el('thead', {}, el('tr', {}, ...headers.map(h => el('th', {scope: 'col', textContent: h})))), body));
  }

  // 핵심 지표 한 칸. tone '' = 값 없음(흐리게), undefined = 기본. extra = 사용률 막대 등
  function metric(label, value, note, tone, extra) {
    const strong = el('strong', {textContent: value});
    if (value === NA) tone = '';
    if (tone != null) strong.dataset.tone = tone;
    return el('div', {className: 'hr-metric'}, el('small', {textContent: label}), strong, extra || '', el('small', {textContent: note}));
  }

  // 사용률 막대 (네이티브 meter: 80% 이상 주의, 90% 이상 위험 색은 브라우저가 칠한다)
  function usage(ratio, label = '사용률') {
    const m = el('meter', {min: 0, max: 1, low: 0.8, high: 0.9, optimum: 0, value: ratio ?? 0});
    m.setAttribute('aria-label', `${label} ${pct(ratio)}`);
    return el('span', {className: 'rm-usage'}, m, ` ${pct(ratio, 0)}`);
  }

  // 리소스 종류 아이콘 (24px 선 아이콘, 장식이 아니라 종류 구분용 → 옆에 항상 글자 라벨을 둔다)
  const ICONS = {
    node: 'M3 4h18v7H3zM3 13h18v7H3zM7 7.5h.01M7 16.5h.01', pod: 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9',
    service: 'M12 3v6M5 21v-5h14v5M12 9a2 2 0 1 0 0 .01M5 16l7-7 7 7', pvc: 'M3 8h18v8H3zM7 12h.01M11 12h6',
    storage: 'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3v12c0 1.7-3.6 3-8 3s-8-1.3-8-3zM4 6c0 1.7 3.6 3 8 3s8-1.3 8-3M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3',
    api: 'M4 7h16M4 12h16M4 17h10M18 15l3 2-3 2', model: 'M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4',
    consumer: 'M3 13h5l2 3h4l2-3h5M5 5h14l2 8v6H3v-6z', publisher: 'M3 11l18-8-8 18-2-8z', queue: 'M4 6h16M4 12h16M4 18h16M17 4v4M17 10v4',
    db: 'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3v12c0 1.7-3.6 3-8 3s-8-1.3-8-3zM4 6c0 1.7 3.6 3 8 3s8-1.3 8-3', metrics: 'M4 19V5M4 19h16M8 15l3-4 3 2 4-6',
    web: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18', workload: 'M12 3l9 5-9 5-9-5zM3 13l9 5 9-5',
    camera: 'M3 8h4l2-3h6l2 3h4v11H3zM12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', sensor: 'M12 12h.01M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.6 5.6a9 9 0 0 0 0 12.8M18.4 5.6a9 9 0 0 1 0 12.8',
    encoder: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 3', gateway: 'M4 14h16v6H4zM8 17h.01M12 14V8M8 6l4-3 4 3',
  };
  // 앱 이름 → 아이콘 (위에서부터 처음 맞는 것)
  const APP_ICON = [[/model/, 'model'], [/consumer/, 'consumer'], [/publisher/, 'publisher'], [/rabbit|mq/, 'queue'],
                    [/postgres|pg|cnpg|mlflow-db|^db/, 'db'], [/seaweed|minio|storage|s3/, 'storage'],
                    [/prometheus|grafana|loki|alloy|metric/, 'metrics'], [/web|nginx|ingress/, 'web'], [/api/, 'api']];
  const appIcon = app => APP_ICON.find(([re]) => re.test(app || ''))?.[1] || 'pod';
  function icon(kind) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('ix-icon');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', ICONS[kind] || ICONS.pod);
    svg.append(path);
    return svg;
  }

  // 화면(section)이 보일 때만 폴링한다. 보기 전환은 session.js 가 hidden 을 바꾸고, 여기서는 관찰만 한다 (루프 방지).
  function whenVisible(section, pollers) {
    const sync = () => { const on = !section.hidden && !section.closest('[hidden]'); for (const p of pollers) on ? p.start() : p.stop(); };
    new MutationObserver(sync).observe(section, {attributes: true, attributeFilter: ['hidden']});
    const panel = section.closest('[id^="panel-"]');
    if (panel && panel !== section) new MutationObserver(sync).observe(panel, {attributes: true, attributeFilter: ['hidden']});
    sync();
  }

  return {NA, $, el, badge, kv, num, bytes, rate, cores, secs, pct, age, time, when, failed, sourceBadge, unavailable, table, whenVisible,
          metric, usage, icon, appIcon};
})();
