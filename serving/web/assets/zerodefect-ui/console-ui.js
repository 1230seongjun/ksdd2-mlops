// 운영 콘솔 공통 렌더링 (모니터링 · 재학습 상세가 같이 쓴다). 사용 시점에 web-query.js 의 script() 로 먼저 불러온다.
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
  const time = v => v ? new Date(v).toLocaleTimeString('ko-KR', {hour12: false}) : '—';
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
      if (onRow) { tr.tabIndex = 0; tr.className = 'rm-row'; tr.onclick = () => onRow(row); tr.onkeydown = e => { if (e.key === 'Enter') onRow(row); }; }
      body.append(tr);
    }
    return el('div', {className: 'sm-scroll'}, el('table', {className: 'sm-table'},
      el('thead', {}, el('tr', {}, ...headers.map(h => el('th', {scope: 'col', textContent: h})))), body));
  }

  // 화면(section)이 보일 때만 폴링한다. 보기 전환은 session.js 가 hidden 을 바꾸고, 여기서는 관찰만 한다 (루프 방지).
  function whenVisible(section, pollers) {
    const sync = () => { const on = !section.hidden && !section.closest('[hidden]'); for (const p of pollers) on ? p.start() : p.stop(); };
    new MutationObserver(sync).observe(section, {attributes: true, attributeFilter: ['hidden']});
    const panel = section.closest('[id^="panel-"]');
    if (panel && panel !== section) new MutationObserver(sync).observe(panel, {attributes: true, attributeFilter: ['hidden']});
    sync();
  }

  return {NA, $, el, badge, kv, num, bytes, rate, cores, secs, pct, age, time, when, failed, sourceBadge, unavailable, table, whenVisible};
})();
