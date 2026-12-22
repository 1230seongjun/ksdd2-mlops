// 관리 > 알림 관리 (관리자 · 읽기 전용). 경보 조건 · 지금 상태 · 장애 기록 · 전달 경로를 한 화면에서 본다.
// 데이터: 기존 조회 API만 — /api/monitoring/alert-rules (Prometheus 규칙 · Alertmanager 연결), /api/monitoring/overview (발생 경보),
//         /api/alerts (앱이 계산하는 업무 알림 = 상단 종 알림함과 같은 원본), /api/monitoring/incidents (장애 기록).
// 규칙 수정 · 무음 · 억제 · 확인(ACK) 기록 · 교대 인수인계는 서버 기능이 없거나 승인 전이라 화면에 '미연동'으로만 적는다 (동작하는 척하지 않음).
(() => {
  const root = document.getElementById('alert-admin-root'), panel = document.getElementById('panel-alerts');
  if (!root || !panel || root.dataset.ready) return;
  root.dataset.ready = '1';
  const Q = window.ZeroDefectQuery;
  const h = (tag, props = {}, ...kids) => { const e = document.createElement(tag); for (const [k, v] of Object.entries(props)) { if (v == null) continue; if (k in e && k !== 'role' && !k.startsWith('data')) e[k] = v; else e.setAttribute(k, v); } e.append(...kids.flat().filter(x => x != null && x !== '')); return e; };
  const t = v => v ? new Date(v).toLocaleString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'}) : '—';
  const dur = s => s == null ? '—' : !s ? '바로' : s >= 60 ? `${Math.round(s / 60)}분` : `${s}초`;
  const SEV = {critical: ['심각', 'fault'], warning: ['경고', 'warn'], error: ['심각', 'fault'], info: ['정보', 'neutral']};
  const KIND = {defect_rate: '불량률', review: '판정 대기', training: '재학습', storage: '저장 공간', incident: '장애', model: '검사 모델'};
  const data = {rules: null, overview: null, app: null, incidents: null}, failed = {};
  const SRC = [['rules', '/api/monitoring/alert-rules', 30000], ['overview', '/api/monitoring/overview', 15000], ['app', '/api/alerts', 30000], ['incidents', '/api/monitoring/incidents?limit=10', 30000]];
  const share = window.ZeroDefectMonitorPanels?.poll;   // 모니터링 화면이 불러와져 있으면 같은 주소 조회를 나눠 쓴다
  const polls = SRC.map(([k, url, interval]) => {
    const success = body => { data[k] = body; failed[k] = false; render(); }, failure = () => { failed[k] = true; render(); };
    return share ? share({url, interval, success, failure}) : Q.poll({interval: () => interval, resume: true, read: signal => Q.json(url, {signal}), success, failure});
  });
  const sync = () => { const on = !panel.hidden && !document.hidden; for (const p of polls) on ? p.start() : p.stop(); };
  new MutationObserver(sync).observe(panel, {attributes: true, attributeFilter: ['hidden']});
  document.addEventListener('visibilitychange', sync);

  const badge = (sev, text) => { const [ko, st] = SEV[sev] || ['미지정', 'neutral']; return h('span', {className: `aa-badge st-${st}`}, text || ko); };
  const state = k => failed[k] && !data[k] ? '조회 실패' : !data[k] ? '불러오는 중' : null;
  const section = (title, sub, ...body) => h('section', {className: 'aa-card'}, h('div', {className: 'aa-head'}, h('h3', {textContent: title}), sub ? h('small', {textContent: sub}) : ''), ...body);
  const empty = text => h('p', {className: 'aa-empty', textContent: text});

  function render() {
    if (panel.hidden) return;
    const rules = data.rules?.rules || [], prom = (data.overview?.prometheus?.alerts || []), app = data.app?.alerts || [], inc = data.incidents?.incidents || [];
    const firing = prom.filter(a => a.state === 'firing'), pending = prom.filter(a => a.state === 'pending');
    const am = data.rules?.alertmanagers, open = inc.filter(i => i.status !== 'resolved');
    const tile = (k, v, s, tone = '') => h('div', {className: `aa-tile ${tone}`}, h('small', {textContent: k}), h('strong', {textContent: v}), h('span', {textContent: s}));
    const tiles = h('div', {className: 'aa-tiles'},
      tile('시스템 경보 발생', data.overview ? `${firing.length}건` : '—', `대기(pending) ${pending.length}건 · Prometheus`, firing.length ? 'fault' : ''),
      tile('업무 · 앱 알림', data.app ? `${app.length}건` : '—', '불량률 · 판정 대기 · 재학습 · 저장 공간 · 장애 (이 계정 기준)', app.length ? 'warn' : ''),
      tile('열린 장애', data.incidents ? `${open.length}건` : '—', '장애 기록 (incidents)', open.length ? 'fault' : ''),
      tile('경보 전달 경로', am == null ? '—' : am.active ? `Alertmanager ${am.active}대` : 'Alertmanager 없음', am?.active ? '연결됨' : '경보는 화면 · 종 알림으로만 전달', am?.active ? '' : 'warn'));

    // 1. 지금 울리는 경보: 시스템(Prometheus) · 업무(앱 계산)를 나눠 보인다. 무음 · 억제 상태는 Alertmanager 가 없어 판단하지 않는다
    const activeRows = [
      ...prom.map(a => h('tr', {}, h('td', {}, badge(a.severity)), h('td', {textContent: '시스템'}), h('td', {}, h('b', {textContent: a.name}), h('div', {className: 'aa-sub', textContent: a.summary || ''})),
        h('td', {textContent: a.state === 'firing' ? '발생' : '대기 (지속 시간 전)'}), h('td', {textContent: t(a.active_at)}))),
      ...app.map(a => h('tr', {}, h('td', {}, badge(a.level === 'error' ? 'critical' : a.level === 'warning' ? 'warning' : 'info')), h('td', {textContent: a.kind === 'incident' || a.kind === 'storage' || a.kind === 'model' ? '시스템 (앱)' : '업무'}),
        h('td', {}, h('b', {textContent: KIND[a.kind] || a.kind}), h('div', {className: 'aa-sub', textContent: Object.entries(a.data || {}).filter(([, v]) => typeof v !== 'object').map(([k, v]) => `${k} ${v}`).join(' · ')})),
        h('td', {textContent: '조건 충족 중'}), h('td', {textContent: t(a.at)})))];
    const active = section('지금 울리는 경보', '확인(ACK) · 무음 · 억제 상태는 미연동 (Alertmanager · 확인 기록 없음)',
      state('overview') && state('app') ? empty(state('overview')) : activeRows.length ? h('div', {className: 'aa-scroll'}, h('table', {className: 'aa-table'},
        h('thead', {}, h('tr', {}, ...['등급', '구분', '경보', '상태', '시작'].map(x => h('th', {scope: 'col', textContent: x})))), h('tbody', {}, ...activeRows))) : empty('지금 울리는 경보가 없습니다'));

    // 2. 경보 규칙: Git 원본 규칙을 그대로 보인다 (수식 · 지속 시간 · 등급). 화면에서 바꾸지 않는다
    const ruleRows = rules.map(r => h('tr', {className: r.health !== 'ok' ? 'aa-bad' : ''},
      h('td', {}, h('b', {textContent: r.name}), h('div', {className: 'aa-sub', textContent: (r.summary || '').replace(/\{\{[^}]*\}\}/g, '…')})),
      h('td', {}, badge(r.severity)), h('td', {}, h('code', {textContent: r.expr || ''})), h('td', {textContent: dur(r.for_seconds)}),
      h('td', {textContent: r.state === 'firing' ? `발생 ${r.active.length}` : r.state === 'pending' ? '대기' : '정상'}),
      h('td', {textContent: r.health === 'ok' ? `정상 · ${t(r.last_evaluation)}` : `계산 실패${r.last_error ? ' · ' + r.last_error : ''}`})));
    const rulesCard = section(`경보 규칙 ${data.rules ? rules.length : ''}`, `원본: Git ${rules[0]?.file?.split('/').pop() || 'alert-rules.yml'} · 기준값 · 지속 시간 · 켜기 변경은 미연동 (승인 필요)`,
      !data.rules ? empty(state('rules') || '') : data.rules.source?.status !== 'ok' ? empty(data.rules.source?.reason || 'Prometheus 조회 불가')
        : h('div', {className: 'aa-scroll'}, h('table', {className: 'aa-table'}, h('thead', {}, h('tr', {}, ...['규칙', '등급', '조건 (PromQL)', '지속', '지금', '계산'].map(x => h('th', {scope: 'col', textContent: x})))), h('tbody', {}, ...ruleRows))),
      h('p', {className: 'aa-note', textContent: '업무 알림(불량률 · 판정 대기 등)은 Prometheus 규칙이 아니라 api 가 조회 때 계산한다 (alerts.py · 환경변수 기준값). 두 원본을 화면에서 합쳐 고치지 않는다.'}));

    // 3. 장애 기록 (최근)
    const incCard = section('최근 장애 기록', '원인 · 영향 · 정상화 상세는 인프라 모니터링',
      !data.incidents ? empty(state('incidents') || '') : inc.length ? h('ul', {className: 'aa-list'}, ...inc.map(i => h('li', {},
        badge(i.severity, i.status === 'resolved' ? '해소' : i.severity === 'critical' ? '심각' : '경고'), h('b', {textContent: `#${i.id} ${i.title}`}),
        h('small', {textContent: `${t(i.started_at)} 시작${i.resolved_at ? ` · ${t(i.resolved_at)} 해소` : ''} · ${(i.rules || []).join(', ')}`}),
        h('button', {type: 'button', className: 'aa-link', textContent: '상세 →', onclick: () => window.ZeroDefectNav?.go({tab: 'monitor', view: 'incidents', type: 'incident', id: String(i.id)})})))) : empty('장애 기록 없음'));

    // 4. 전달 경로 · 기능 범위 (구현 / 미연동 / 승인 필요)
    const path = section('경보 전달 경로', '',
      h('ol', {className: 'aa-path'},
        h('li', {}, h('b', {textContent: 'Prometheus'}), h('span', {textContent: data.rules ? `규칙 ${rules.length}개 · 계산 실패 ${rules.filter(r => r.health !== 'ok').length}` : '—'})),
        h('li', {className: am?.active ? '' : 'off'}, h('b', {textContent: 'Alertmanager'}), h('span', {textContent: am == null ? '—' : am.active ? `${am.active}대 연결` : '구성 없음 → 무음 · 억제 · 팀별 전달 없음'})),
        h('li', {}, h('b', {textContent: 'api /alerts'}), h('span', {textContent: '업무 알림 계산 · 30초마다 화면이 조회'})),
        h('li', {}, h('b', {textContent: '화면'}), h('span', {textContent: '상단 종 알림함 (개인 확인) · 이 화면 (관리)'}))));
    const scope = section('기능 범위', '목업 기능 대비 지금 상태',
      h('ul', {className: 'aa-scope'}, ...[
        ['구현', '규칙 · 지속 시간 · 등급 조회, 지금 울리는 경보, 업무 알림, 장애 기록, 전달 경로 연결 상태'],
        ['미연동', '작업자 확인(ACK) 현황 · 경보 건강도(반복 · 폭주 통계) · 교대 인수인계: 저장 위치(테이블 · API) 없음'],
        ['승인 필요', '무음 만들기 · 억제 정책 · 기준값 / 지속 시간 변경 (Alertmanager 도입 · GitOps 정합성 · 권한 설계 필요)'],
        ['승인 필요', '역할 분리 (공장 관리자 · 인프라 관리자): 지금 역할은 관리자 · 작업자 2개'],
      ].map(([k, v]) => h('li', {}, h('span', {className: `aa-badge st-${k === '구현' ? 'ok' : k === '미연동' ? 'neutral' : 'warn'}`, textContent: k}), h('span', {textContent: v})))));
    const asOf = h('p', {className: 'aa-asof', role: 'status', textContent: `기준 시각 · 규칙 ${t(data.rules?.generated_at)} · 경보 ${t(data.overview?.generated_at)}${Object.values(failed).some(Boolean) ? ' · 일부 조회 실패 (마지막 값 표시)' : ''}`});
    const sig = JSON.stringify([data, failed]);
    if (root.__sig === sig) return; root.__sig = sig;
    root.replaceChildren(asOf, tiles, active, h('div', {className: 'aa-grid'}, rulesCard, h('div', {className: 'aa-col'}, incCard, path, scope)));
  }
  sync(); render();
})();
