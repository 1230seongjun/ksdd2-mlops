// 관리 > 알림 관리. 공장 관리자(업무 경보)와 인프라 관리자(시스템 경보)를 탭으로 나눈다. 서버: serving/api/alerts.py
// 보기: 지금(조치할 경보 · 무음) / 경보 기준(추가 · 수정 · 켜기) / 기록(건강도 · 변경 이력) / 인수인계(인프라만)
// - 무음은 경보 옆 버튼에서 시간과 이유만 고른다. 조건은 서버가 만들고 team 이 항상 들어간다.
// - 알리지 않는 경보(무음 · 보류 · 가려짐)도 이유와 함께 보인다. 숨겨서 정상처럼 보이게 하지 않는다.
// - 값을 못 읽으면 "확인 불가"로 적는다. 0 이나 정상으로 채우지 않는다.
(() => {
  const root = document.getElementById('alert-admin-root'), panel = document.getElementById('panel-alerts');
  if (!root || !panel || root.dataset.ready) return;
  root.dataset.ready = '1';
  const Q = window.ZeroDefectQuery, API = '/api/monitoring/alarms';
  const h = (tag, props = {}, ...kids) => { const e = document.createElement(tag); for (const [k, v] of Object.entries(props)) { if (v == null || v === false) continue; if (k in e && k !== 'role' && !k.startsWith('data')) e[k] = v; else e.setAttribute(k, v); } e.append(...kids.flat().filter(x => x != null && x !== '' && x !== false)); return e; };
  const seoul = (v, opt) => new Date(v).toLocaleString('ko-KR', {timeZone: 'Asia/Seoul', hour12: false, hour: '2-digit', minute: '2-digit', ...opt});
  const clock = v => v ? seoul(v) : '—', stamp = v => v ? seoul(v, {month: 'numeric', day: 'numeric'}) : '—';
  const span = ms => { const m = Math.max(0, Math.round(ms / 60000)); return m < 1 ? '1분 미만' : m < 60 ? `${m}분` : m < 1440 ? `${Math.floor(m / 60)}시간${m % 60 ? ` ${m % 60}분` : ''}` : `${Math.floor(m / 1440)}일`; };
  const since = v => Date.now() - Date.parse(v) < 60000 ? '방금' : `${span(Date.now() - Date.parse(v))}째`, until = v => span(Date.parse(v) - Date.now());
  const num = v => Number(v).toLocaleString('ko-KR', {maximumFractionDigits: 1});
  const store = (k, v) => { try { if (v === undefined) return sessionStorage.getItem(k); sessionStorage.setItem(k, v); } catch { /* 저장은 선택 */ } return null; };

  const TEAMS = {factory: '공장 관리자', infra: '인프라 관리자'};
  const VIEWS = {now: '지금', rules: '경보 기준', history: '기록', handover: '인수인계'};
  const viewsOf = team => Object.keys(VIEWS).filter(v => v !== 'handover' || team === 'infra');
  let team = store('zerodefect.alarm-team') in TEAMS ? store('zerodefect.alarm-team') : 'factory', view = 'now';
  const data = {}, failed = {}, opened = new Set();   // opened: 펼쳐 둔 항목 (다시 그려도 유지)

  // ---------------------------------------------------------------- 조회. 보이는 탭의 것만 읽는다
  const url = {now: t => `${API}?team=${t}`, rules: t => `${API}/rules?team=${t}`, history: t => `${API}/history?team=${t}`, handover: () => `${API}/handover`};
  const key = (t = team, v = view) => `${t}/${v}`;
  const poller = v => {
    let at;
    return Q.poll({interval: () => v === 'now' ? 10000 : 30000,
      read: signal => { at = key(team, v); return Q.json(url[v](team), {signal}); },
      success: body => { data[at] = body; failed[at] = false; render(); },
      failure: () => { failed[at] = true; render(); }});
  };
  const polls = Object.fromEntries(Object.keys(VIEWS).map(v => [v, poller(v)]));
  const visible = () => !panel.hidden && !document.hidden;
  const sync = () => { for (const [v, p] of Object.entries(polls)) visible() && (v === 'now' || v === view) ? p.start() : p.stop(); };
  const reload = () => { for (const p of Object.values(polls)) p.refresh(); };
  new MutationObserver(sync).observe(panel, {attributes: true, attributeFilter: ['hidden']});
  document.addEventListener('visibilitychange', sync);
  function show(nextTeam, nextView = 'now') {
    team = nextTeam; view = viewsOf(team).includes(nextView) ? nextView : 'now';
    store('zerodefect.alarm-team', team);
    sync(); reload(); render();
  }
  // 종 알림에서 경보를 누르면 그 경보를 맡은 탭의 '지금'으로 연다 (id = team)
  document.addEventListener('zerodefect:select', e => { if (e.detail?.type === 'lines' && !panel.hidden) { window.ZeroDefectNav?.take(['lines']); show(e.detail.id === 'infra' ? 'infra' : 'factory'); } });
  const first = panel.hidden ? null : window.ZeroDefectNav?.take(['lines']);   // 이 화면을 처음 여는 이동
  if (first) team = first.id === 'infra' ? 'infra' : 'factory';

  async function send(method, path, body) {
    const response = await fetch(path.startsWith('/api/') ? path : API + path, {method, cache: 'no-store', signal: AbortSignal.timeout(15000), headers: body ? {'Content-Type': 'application/json'} : {}, body: body ? JSON.stringify(body) : undefined});
    const out = await response.json().catch(() => ({}));
    if (response.ok) return out;
    throw new Error(typeof out.detail === 'string' ? out.detail : response.status === 422 ? '입력값을 확인하세요.' : `요청에 실패했습니다 (HTTP ${response.status}).`);
  }
  const toast = text => window.ZeroDefectToast?.show({level: 'info', title: '알림 관리', text});
  async function run(button, work, done) {
    button.disabled = true; button.setAttribute('aria-busy', 'true');
    try { await work(); toast(done); reload(); return null; }
    catch (error) { return error.name === 'TimeoutError' ? '응답이 늦습니다. 반영됐는지 확인한 뒤 다시 시도하세요.' : error.message; }
    finally { button.disabled = false; button.removeAttribute('aria-busy'); }
  }

  // ---------------------------------------------------------------- 공통 조각
  const badge = (tone, text) => h('span', {className: `aa-badge st-${tone}`, textContent: text});
  const severity = s => s === 'critical' ? badge('fault', '심각') : badge('warn', '경고');
  const btn = (text, onclick, cls = 'secondary', more = {}) => h('button', {type: 'button', className: `${cls} aa-btn`, textContent: text, onclick, ...more});
  const card = (title, sub, ...body) => h('section', {className: 'aa-card'}, title && h('div', {className: 'aa-head'}, h('h3', {textContent: title}), sub && (sub instanceof Node ? sub : h('small', {textContent: sub}))), ...body);
  const empty = (text, sub) => h('div', {className: 'aa-empty'}, h('b', {textContent: text}), sub && h('span', {textContent: sub}));
  const fold = (id, title, ...body) => h('details', {className: 'aa-fold', open: opened.has(id), ontoggle: e => { e.target.open ? opened.add(id) : opened.delete(id); }}, h('summary', {textContent: title}), ...body);

  // ---------------------------------------------------------------- 대화상자
  function dialog(title, body, {submit, label, danger, extra}) {
    const error = h('p', {className: 'aa-error', role: 'alert', hidden: true}), ok = h('button', {type: 'submit', className: danger ? 'danger aa-btn' : 'primary aa-btn', textContent: label});
    const box = h('dialog', {className: 'aa-dialog', 'aria-label': title});
    const form = h('form', {onsubmit: async e => {
      e.preventDefault();
      const message = await submit(ok);
      if (message == null) box.close(); else { error.textContent = message; error.hidden = false; }
    }}, h('h3', {textContent: title}), ...body.filter(Boolean), error, h('div', {className: 'aa-actions'}, extra?.(box), h('span', {className: 'aa-grow'}), btn('취소', () => box.close()), ok));
    box.append(form);
    box.addEventListener('close', () => box.remove());
    document.body.append(box);
    box.showModal();
    return box;
  }
  const field = (label, control, hint) => h('label', {className: 'aa-field'}, h('span', {textContent: label}), control, hint && h('small', {textContent: hint}));
  const reasonBox = (placeholder, value = '') => h('input', {type: 'text', required: true, minLength: 2, maxLength: 200, placeholder, value});
  function choice(name, options, value, onchange) {
    return h('div', {className: 'aa-choice', role: 'radiogroup'}, options.map(([v, text, sub]) => h('label', {},
      h('input', {type: 'radio', name, value: v, checked: v === value, onchange: () => onchange(v)}), h('span', {}, h('b', {textContent: text}), sub && h('small', {textContent: sub})))));
  }

  function silenceDialog(target, title, only = null) {   // only: 대상 하나(파드 · 노드 · 서비스). 없으면 규칙 전체
    const same = team === 'infra' ? data['infra/now']?.alarms?.filter(a => a.name === target).length || 0 : 0;
    let minutes = 60, scope = only;
    const reason = reasonBox(team === 'infra' ? '예: 파드 교체 작업 중' : '예: 2라인 점검 중'), end = h('p', {className: 'aa-hint'});
    const tell = () => { end.textContent = `${clock(Date.now() + minutes * 60000)}에 자동으로 풀립니다. 그때도 문제가 남아 있으면 다시 울립니다.`; };
    tell();
    dialog(`무음 · ${title}`, [
      choice('minutes', [[30, '30분'], [60, '1시간'], [120, '2시간'], [240, '4시간']], minutes, v => { minutes = v; tell(); }), end,
      only ? choice('scope', [[only, `${only}만`, '다른 대상에서 생기면 그대로 울립니다'], ['', '이 경보 전체', same > 1 ? `지금 울리는 ${same}건이 모두 무음됩니다` : '모든 대상이 무음됩니다']], only, v => { scope = v || null; })
        : same > 1 && h('p', {className: 'aa-hint', textContent: `같은 경보 ${same}건이 모두 무음됩니다.`}), field('이유', reason, '변경 이력에 남습니다.'),
    ], {label: '무음 시작', submit: button => run(button, () => send('POST', '/silences', {team, target: String(target), minutes, reason: reason.value, only: scope}), `${title} 무음을 시작했습니다.`)});
  }

  function reasonDialog(title, text, label, work, done, danger = false) {
    const reason = reasonBox('예: 기준을 다시 정하는 중');
    dialog(title, [h('p', {className: 'aa-hint', textContent: text}), field('이유', reason, '변경 이력에 남습니다.')],
      {label, danger, submit: button => run(button, () => work(reason.value), done)});
  }

  // 경보 추가 · 수정 (공장 = 라인 지표, 인프라 = 시스템 지표): 문장을 채우듯 고르고, 저장하기 전에 지금 값으로 울리는지 보여 준다
  function ruleDialog(rule) {
    const infra = team === 'infra', {metrics} = infra ? data['infra/rules'].custom : data['factory/rules'], lines = infra ? [] : data['factory/rules'].lines;
    const START = {defect: 30, volume: 0, review: 50, fail: 20, latency: 5, queue: 500, wait: 120, outbox: 60, job_fail: 30, job_p95: 10, predict_error: 20, predict_p95: 5};
    const cfg = {metric: infra ? 'queue' : 'defect', line: 'all', value: START[infra ? 'queue' : 'defect'], window: 30, hold: 0, min_count: 20, severity: 'warning', action: '', ...rule?.config};
    const lineName = () => cfg.line === 'all' ? '전체 라인' : lines.find(l => l.code === cfg.line)?.name || cfg.line;
    const autoName = () => `${infra ? '' : `${lineName()} `}${metrics[cfg.metric].label} ${metrics[cfg.metric].op === '<=' ? '낮음' : '높음'}`;
    let named = !!rule, timer = null, turn = 0;
    const lineOptions = [['all', '전체 라인'], ...lines.map(l => [l.code, l.name])];
    if (!lineOptions.some(([v]) => v === cfg.line)) lineOptions.push([cfg.line, `${cfg.line} (사용 안 함)`]);
    const pick = (label, options, k, number) => h('select', {'aria-label': label, onchange: e => { cfg[k] = number ? Number(e.target.value) : e.target.value; changed(k); }},
      options.map(([v, text]) => h('option', {value: v, textContent: text, selected: v === cfg[k]})));
    const name = h('input', {type: 'text', required: true, maxLength: 60, value: rule?.name || autoName(), oninput: () => { named = true; }});
    const value = h('input', {type: 'number', required: true, min: 0, step: 'any', value: cfg.value, 'aria-label': '기준값', oninput: () => { cfg.value = value.valueAsNumber; check(); }});
    const windowPick = pick('기간', [[10, '최근 10분'], [30, '최근 30분'], [60, '최근 60분']], 'window', true), nowText = h('span', {textContent: '지금'});
    const unit = h('span'), action = h('input', {type: 'text', required: true, minLength: 2, maxLength: 200, value: cfg.action, placeholder: infra ? '예: Consumer 개수를 늘리고 로그 확인' : '예: 카메라와 조명 상태 확인', oninput: () => { cfg.action = action.value; }});
    const minCount = h('input', {type: 'number', required: true, min: 1, max: 1000, value: cfg.min_count || 20, oninput: () => { cfg.min_count = minCount.valueAsNumber; check(); }});
    const minField = field('최소 검사 건수', minCount, '이보다 적으면 비율이 크게 흔들려 판단하지 않습니다.');
    const hold = pick('지속 시간', [[0, '넘으면 바로'], [5, '5분 이어지면'], [10, '10분 이어지면'], [30, '30분 이어지면']], 'hold', true);
    const reason = reasonBox(infra ? '예: 야간 배치 적체를 빨리 알기 위해' : '예: 품질팀 요청'), preview = h('div', {className: 'aa-preview', role: 'status'});
    cfg.min_count = cfg.min_count || 20;

    function changed(k) {
      if (k === 'metric') { cfg.value = START[cfg.metric]; value.value = cfg.value; }
      if (!named) name.value = autoName();
      layout(); check();
    }
    function layout() {
      const m = metrics[cfg.metric];
      unit.textContent = `${m.unit} ${m.op === '<=' ? '이하이면' : '이상이면'}`;
      windowPick.hidden = !!m.now; nowText.hidden = !m.now; minField.hidden = !m.ratio; minCount.disabled = !m.ratio;
    }
    function check() {
      clearTimeout(timer);
      const mine = ++turn;
      timer = setTimeout(async () => {
        if (!Number.isFinite(cfg.value) || !Number.isFinite(cfg.min_count)) { preview.className = 'aa-preview'; preview.textContent = '기준값을 입력하면 지금 값과 비교해 보여 줍니다.'; return; }
        try {
          const p = await send('POST', '/rules/preview', {...cfg, action: cfg.action.trim().length > 1 ? cfg.action : '미리 보기'});
          if (mine !== turn) return;
          const u = metrics[cfg.metric].unit;
          preview.className = `aa-preview ${p.breached ? 'st-warn' : ''}`;
          preview.replaceChildren(h('b', {textContent: p.value == null ? '지금은 판단하지 않습니다' : p.breached ? '저장하면 울립니다' : '지금은 울리지 않습니다'}),
            h('span', {textContent: p.value == null ? p.reason : `지금 값 ${num(p.value)}${u} · 기준 ${num(cfg.value)}${u}`}));
        } catch (error) { if (mine === turn) { preview.className = 'aa-preview st-fault'; preview.textContent = error.message; } }
      }, 300);
    }
    dialog(`${infra ? '시스템' : '업무'} 경보 ${rule ? '수정' : '추가'}`, [
      h('div', {className: 'aa-sentence'}, ...(infra ? [] : [pick('라인', lineOptions, 'line'), h('span', {textContent: '의'})]), windowPick, nowText,
        pick('지표', Object.entries(metrics).map(([k, m]) => [k, m.label]), 'metric'), h('span', {textContent: '값이'}), value, unit),
      preview,
      choice('severity', [['critical', '심각', '30분 안에 대응하지 않으면 피해가 커짐'], ['warning', '경고', '오늘 안에 확인하면 됨']], cfg.severity, v => { cfg.severity = v; }),
      field('받으면 할 일', action), field('경보 이름', name),
      fold('rule-more', '세부 조건', h('div', {className: 'aa-two'}, field('울리는 시점', hold), minField)),
      field('이유', reason, '변경 이력에 남습니다.'),
    ], {label: rule ? '저장' : '추가',
      extra: box => rule && btn('삭제', () => { box.close(); reasonDialog(`삭제 · ${rule.name}`, '이 경보가 더 이상 울리지 않습니다. 지금까지의 기록은 남습니다.', '삭제',
        why => send('DELETE', `/rules/${rule.id}?reason=${encodeURIComponent(why)}`), `${rule.name} 경보를 삭제했습니다.`, true); }, 'secondary danger-text'),
      submit: button => run(button, () => send(rule ? 'PUT' : 'POST', rule ? `/rules/${rule.id}` : '/rules', {name: name.value, config: cfg, reason: reason.value}), `${name.value} 경보를 저장했습니다.`)});
    layout(); check();
  }

  function limitDialog(rule) {
    const spec = rule.limit, reason = reasonBox('예: 야간 배치 때 정상 대기가 더 길어짐');
    const value = spec && h('input', {type: 'number', required: true, min: spec.min, max: spec.max, step: 'any', value: spec.value});
    const enabled = h('input', {type: 'checkbox', checked: rule.enabled});
    dialog(`기준 조정 · ${rule.title}`, [
      h('p', {className: 'aa-hint', textContent: rule.now == null ? '지금 값은 확인할 수 없습니다.' : `지금 값 ${num(rule.now)}${spec?.unit || ''}`}),
      spec ? field(`기준값 (${spec.unit})`, value, `${spec.min}~${spec.max}${spec.unit}. Git 기본값은 ${spec.default}${spec.unit}입니다.`) : h('p', {className: 'aa-hint', textContent: '숫자 기준이 없는 규칙이라 켜고 끄기만 할 수 있습니다.'}),
      h('label', {className: 'aa-check'}, enabled, h('span', {textContent: '이 경보 켜기'})),
      h('p', {className: 'aa-hint', textContent: `지속 시간 ${rule.for_seconds ? span(rule.for_seconds * 1000) : '바로'}은 Git에서만 바꿀 수 있습니다. 바꾼 값은 1분 안에 적용됩니다.`}),
      field('이유', reason, '변경 이력에 남습니다.'),
    ], {label: '저장', extra: () => spec?.changed && btn('기본값으로', () => { value.value = spec.default; }),
      submit: button => run(button, () => send('PUT', `/system/${rule.name}`, {threshold: spec ? value.valueAsNumber : null, enabled: enabled.checked, reason: reason.value}), `${rule.title} 기준을 바꿨습니다.`)});
  }

  // ---------------------------------------------------------------- 지금
  const go = target => { if (!window.ZeroDefectNav?.go(target)) toast('이 화면을 열 수 없습니다.'); };
  const ackLine = ack => h('p', {className: 'aa-ack'}, badge('ok', '확인함'), `${ack.by} · ${clock(ack.at)}`);
  const ackButton = a => a.ack?.mine ? '' : btn(a.ack ? '이어받기' : '확인', async e => {
    const m = await run(e.currentTarget, () => send('POST', '/ack', {team, alarm: a.id}), `${a.title} 경보를 맡았습니다.`); if (m) toast(m);
  }, a.ack ? 'secondary' : 'primary', {'data-key': `ack-${a.id}`, title: a.ack ? '내가 이어서 대응합니다' : '내가 대응한다고 알립니다. 경보는 계속 표시됩니다'});
  function steps(a) {   // 확인 순서와 조회 명령 (규칙 파일의 steps). 상태를 바꾸는 명령은 없다
    return fold(`steps-${a.id}`, `확인 순서 ${a.steps.length}단계`, h('ol', {className: 'aa-steps'}, a.steps.map(s => h('li', {}, h('span', {textContent: s.text}),
      s.command && h('div', {className: 'aa-cmd'}, h('code', {textContent: s.command, translate: false}), btn('복사', async e => {
        const button = e.currentTarget;
        try { await navigator.clipboard.writeText(s.command); } catch { getSelection().selectAllChildren(button.previousSibling); return toast('복사할 수 없어 명령을 선택해 두었습니다. Ctrl+C를 누르세요.'); }
        button.textContent = '복사됨'; setTimeout(() => { button.textContent = '복사'; }, 1500);
      }))))));
  }
  function alarmRow(a, hidden = []) {
    const target = a.rule_id ?? a.name;   // 화면에서 만든 경보는 번호, Prometheus 규칙은 이름
    return h('li', {className: `aa-alarm ${a.severity === 'critical' ? 'st-fault' : 'st-warn'}`},
      h('div', {className: 'aa-alarm-main'},
        h('div', {className: 'aa-alarm-title'}, severity(a.severity), h('b', {textContent: a.title}), h('small', {textContent: `${since(a.started_at)} · ${clock(a.started_at)}부터${a.stage_label ? ` · ${a.stage_label}` : ''}`})),
        h('p', {textContent: a.summary}),
        a.action && h('p', {className: 'aa-do'}, h('b', {textContent: '할 일'}), a.action),
        a.ack && ackLine(a.ack),
        a.steps?.length ? steps(a) : '',
        a.unmuted_at && h('p', {className: 'aa-again', textContent: `${clock(a.unmuted_at)}에 무음이 끝났지만 계속 울리고 있습니다. 원인을 확인하세요.`}),
        hidden.length ? fold(`hidden-${a.id}`, `이 경보 때문에 알리지 않는 경고 ${hidden.length}건`, h('ul', {className: 'aa-plain'}, hidden.map(x => h('li', {textContent: `${x.title} · ${x.summary}`})))) : ''),
      h('div', {className: 'aa-alarm-side'}, ackButton(a),
        team === 'factory' ? btn('검사 이력', () => go({tab: 'history', type: 'lines'}))
          : a.stage ? btn('단계 상세', () => go({tab: 'monitor', view: 'pipeline', type: 'stage', id: a.stage})) : a.link ? btn('인프라 보기', () => go(a.link)) : '',
        btn('무음', () => silenceDialog(target, a.title, a.only), 'secondary', {'data-key': `mute-${a.id}`, disabled: a.state === 'unknown'})));
  }

  const incidentButton = i => btn('장애 상세', () => go({tab: 'monitor', view: 'incidents', type: 'incident', id: String(i.id)}), 'secondary', {'data-key': `inc-${i.id}`});
  function incidentCard(list) {   // 경보 기준에는 없지만 시스템이 기록한 열린 장애 (인프라만). 종에도 같은 것이 뜬다
    return card(`열린 장애 ${list.length}`, '경보 기준에는 없지만 시스템이 감지한 문제', h('ul', {className: 'aa-rows'}, list.map(i => h('li', {},
      h('div', {}, h('span', {className: 'aa-alarm-title'}, severity(i.severity), h('b', {textContent: i.title}), h('small', {textContent: `${since(i.started_at)} · ${clock(i.started_at)}부터`})), h('small', {textContent: i.summary}), i.acknowledged_at && ackLine({by: i.acknowledged_by || '알 수 없음', at: i.acknowledged_at})),
      h('div', {className: 'aa-alarm-side'}, !i.acknowledged_at && btn('확인', async e => { const m = await run(e.currentTarget, () => send('POST', `/api/monitoring/incidents/${i.id}/acknowledge`), `${i.title} 장애를 맡았습니다.`); if (m) toast(m); }, 'secondary', {'data-key': `iack-${i.id}`}), incidentButton(i))))), list.some(i => i.source === 'kubernetes') ? h('p', {className: 'aa-hint', textContent: '쿠버네티스 이벤트는 배포 중에도 생깁니다. 10분 동안 다시 발생하지 않으면 해결로 바뀝니다.'}) : '');
  }

  function headline(body, active) {
    const free = active.filter(a => !a.ack).length, open = body.incidents || [], critical = active.filter(a => a.severity === 'critical').length;
    const tone = critical || (!active.length && open.some(i => i.severity === 'critical')) ? 'fault' : active.length || open.length ? 'warn' : 'ok';
    const lines = active.length && open.length ? [['warn', `경보와 별도로 열린 장애가 ${open.length}건 있습니다.`]] : [];
    if (team === 'factory') {
      const s = body.system, held = body.alarms.filter(a => a.state === 'held').length;
      lines.push({ok: ['ok', '검사 시스템 정상'], degraded: ['warn', `검사 시스템에 이상이 있습니다 (${clock(s.since)}부터). 인프라 관리자가 확인할 일입니다.`],
        down: ['fault', `검사 시스템 일부가 멈췄습니다 (${clock(s.since)}부터).${held ? ` 그 영향을 받는 경보 ${held}건은 보류했습니다.` : ''} 불량률 경보는 그대로 울립니다.`],
        unknown: ['neutral', '검사 시스템 상태를 확인할 수 없습니다.']}[s.status]);
    } else {
      const f = body.factory;
      if (f.held.length) lines.push(['warn', `공장 쪽 경보 ${f.held.length}건이 시스템 장애 때문에 보류 중입니다: ${f.held.join(', ')}`]);
      else lines.push(['neutral', f.active ? `공장 업무 경보 ${f.active}건은 공장 관리자 화면에 있습니다.` : '공장 업무 경보 없음']);
      const beat = body.watchdog_at && Date.now() - Date.parse(body.watchdog_at);
      lines.push(!body.alertmanager.readable ? null : beat != null && beat < 300000 ? ['ok', '경보 경로 정상 (Prometheus → Alertmanager → 화면)'] : ['fault', 'Prometheus의 확인 신호가 5분 넘게 오지 않았습니다. 새 경보가 빠질 수 있습니다.']);
    }
    const am = body.alertmanager;
    if (!am.readable) lines.push(['fault', 'Alertmanager에 연결할 수 없습니다. 경보는 보이지만 무음과 보류 상태는 확인할 수 없습니다.']);
    else if (am.up < am.total) lines.push(['warn', `Alertmanager ${am.total}대 중 ${am.up}대만 연결됐습니다.`]);
    return h('section', {className: `aa-hero st-${tone}`},
      h('strong', {textContent: active.length ? `지금 확인할 경보 ${active.length}건` : open.length ? `울리는 경보는 없지만 열린 장애가 ${open.length}건 있습니다` : '지금 확인할 경보가 없습니다'}),
      critical ? h('span', {className: 'aa-hero-sub', textContent: `심각 ${critical}건부터 확인하세요`}) : '',
      active.length ? h('span', {className: 'aa-hero-sub', textContent: free ? `아직 아무도 맡지 않은 경보 ${free}건` : '모든 경보에 담당자가 있습니다'}) : '',
      h('ul', {className: 'aa-status'}, lines.filter(Boolean).map(([t, text]) => h('li', {className: `st-${t}`, textContent: text}))));
  }

  function nowView(body) {
    if (body.alarms == null) return [card('', '', empty('시스템 경보를 확인할 수 없습니다', 'Prometheus에 연결되지 않습니다. 경보가 없다는 뜻이 아닙니다.')), body.incidents?.length ? incidentCard(body.incidents) : ''];
    const by = s => body.alarms.filter(a => a.state === s), active = body.alarms.filter(a => a.state === 'active' || a.state === 'unknown');
    const used = new Set();
    const rows = active.map(a => { const hidden = by('inhibited').filter(x => !used.has(x.id) && x.because.includes(a.name)); hidden.forEach(x => used.add(x.id)); return alarmRow(a, hidden); });
    const quiet = [...by('held').map(a => [a, '시스템 장애 때문일 수 있어 보류']), ...by('inhibited').filter(a => !used.has(a.id)).map(a => [a, '더 큰 경보에 가려짐'])];
    const waiting = by('pending');
    const nameOf = s => body.alarms.find(a => s.rule_id ? a.rule_id === s.rule_id : a.name === s.alertname && (!s.only || a.only === s.only));
    return [headline(body, active),
      active.length ? h('ul', {className: 'aa-alarms'}, rows) : '',
      body.incidents?.length ? incidentCard(body.incidents) : '',
      quiet.length ? card(`알리지 않는 경보 ${quiet.length}`, '조건은 넘었지만 알림을 보내지 않습니다', h('ul', {className: 'aa-rows'}, quiet.map(([a, why]) => h('li', {}, h('div', {}, h('b', {textContent: a.title}), h('small', {textContent: a.summary})), badge('neutral', why))))) : '',
      body.silences.length ? card(`무음 중 ${body.silences.length}`, '시간이 지나면 자동으로 풀립니다', h('ul', {className: 'aa-rows'}, body.silences.map(s => {
        const firing = nameOf(s), title = s.title;
        const act = (text, method, path, done) => btn(text, async e => { const m = await run(e.currentTarget, () => send(method, path), done); if (m) toast(m); });
        return h('li', {}, h('div', {}, h('b', {textContent: title}), h('small', {textContent: `${until(s.ends_at)} 남음 (${clock(s.ends_at)}까지) · ${s.by} · ${s.reason}`}), h('small', {textContent: firing ? '지금도 조건을 넘고 있습니다' : '지금은 울리는 조건이 아닙니다'})),
          h('div', {className: 'aa-alarm-side'}, s.can_extend && act('1시간 연장', 'POST', `/silences/${s.id}/extend?team=${team}`, `${title} 무음을 1시간 연장했습니다.`), act('지금 해제', 'DELETE', `/silences/${s.id}?team=${team}`, `${title} 무음을 해제했습니다.`)));
      }))) : '',
      waiting.length ? card(`곧 울릴 경보 ${waiting.length}`, '조건은 넘었고, 그전에 회복되면 울리지 않습니다', h('ul', {className: 'aa-rows'}, waiting.map(a => h('li', {},
        h('div', {}, h('span', {className: 'aa-alarm-title'}, severity(a.severity), h('b', {textContent: a.title})), h('small', {textContent: a.summary})),
        a.due_at && h('small', {textContent: Date.parse(a.due_at) - Date.now() < 60000 ? '1분 안에 울림' : `약 ${until(a.due_at)} 뒤 울림`}))))) : ''];
  }

  // ---------------------------------------------------------------- 경보 기준
  // 막대: 기준선 위치를 고정(75%)하고 지금 값이 어디까지 찼는지 보인다. '이하' 조건은 넘침 방향이 반대라 막대 없이 숫자만
  function gauge(value, limit, unit, over, soon) {
    const ratio = limit > 0 && value != null ? Math.min(value / limit * 75, 100) : null;
    return h('div', {className: `aa-gauge ${over ? 'st-fault' : soon ? 'st-warn' : ''}`}, h('span', {textContent: value == null ? '확인 불가' : `${num(value)}${unit}`}),
      ratio == null ? '' : h('i', {'aria-hidden': 'true'}, h('b', {style: `width:${ratio}%`})));
  }
  function customCard(title, body, hint) {   // 화면에서 추가 · 수정 · 삭제하는 경보 (두 팀 공용)
    const list = body.rules.map(r => {
      const m = body.metrics[r.config.metric];
      const flip = h('input', {type: 'checkbox', role: 'switch', checked: r.enabled, 'aria-label': `${r.name} 켜기`, 'data-key': `switch-${r.id}`, onclick: e => {
        e.preventDefault();   // 저장된 뒤 다시 읽은 값으로만 바뀐다
        const next = !r.enabled;
        reasonDialog(`${next ? '켜기' : '끄기'} · ${r.name}`, next ? '조건을 넘으면 다시 울립니다.' : '다시 켤 때까지 울리지 않습니다. 잠시만 끄려면 무음을 쓰세요.', next ? '켜기' : '끄기',
          why => send('POST', `/rules/${r.id}/switch`, {enabled: next, reason: why}), `${r.name} 경보를 ${next ? '켰습니다' : '껐습니다'}.`);
      }});
      return h('li', {className: r.enabled ? '' : 'aa-off'}, h('div', {}, h('b', {textContent: r.name}), h('small', {textContent: r.condition}), h('small', {textContent: `할 일: ${r.config.action}`})),
        h('div', {className: 'aa-now'}, r.now.value == null ? h('small', {textContent: `판단 안 함 · ${r.now.reason}`}) : gauge(r.now.value, m.op === '<=' ? 0 : r.config.value, m.unit, r.enabled && r.breached)),
        h('label', {className: 'aa-switch'}, flip), h('div', {className: 'aa-alarm-side'}, btn('무음', () => silenceDialog(r.id, r.name), 'secondary', {'data-key': `rmute-${r.id}`, disabled: !r.enabled}), btn('수정', () => ruleDialog(r), 'secondary', {'data-key': `edit-${r.id}`})));
    });
    return card(`${title} ${body.rules.length}`, btn('경보 추가', () => ruleDialog(), 'primary', {'data-key': 'add'}), list.length ? h('ul', {className: 'aa-rows aa-rules'}, list) : empty(`${title}가 없습니다`, hint));
  }
  function rulesView(body) {
    if (team === 'factory') return [customCard('업무 경보', body, '경보 추가를 눌러 첫 기준을 만드세요.'),
      h('p', {className: 'aa-hint', textContent: '일시정지한 라인은 검사 건수 경보를 울리지 않습니다. 검사 건수, 판정 대기, 처리 실패율, 처리 시간은 검사 시스템이 멈추면 보류합니다.'})];
    const own = customCard('직접 추가한 경보', body.custom, '기본 경보보다 높은 기준이나 다른 등급이 필요할 때 추가하세요.');
    if (body.source?.status !== 'ok') return [own, card('', '', empty('기본 경보를 확인할 수 없습니다', body.source?.reason))];
    const row = r => h('li', {className: r.enabled ? '' : 'aa-off'}, h('div', {}, h('span', {className: 'aa-alarm-title'}, h('b', {textContent: r.title}), severity(r.severity), r.limit?.changed && badge('neutral', '기본값과 다름'), r.limit && !r.enabled && badge('neutral', '꺼짐')),
        h('small', {textContent: `${r.stage_label} · ${r.limit ? `${num(r.limit.value)}${r.limit.unit}${r.name === 'PodRestartsFrequent' ? '/시간' : ''} 초과` : '상태 감지'} · ${r.for_seconds ? `${span(r.for_seconds * 1000)} 지속` : '바로'}`}), r.action && h('small', {textContent: `할 일: ${r.action}`}),
        r.health !== 'ok' && h('small', {className: 'aa-again', textContent: `계산 실패${r.last_error ? ` · ${r.last_error}` : ''}`})),
      h('div', {className: 'aa-now'}, r.limit ? gauge(r.now, r.limit.value, r.limit.unit, r.state === 'firing', r.state === 'pending') : '', r.state === 'firing' ? badge('fault', '울림') : r.state === 'pending' ? badge('warn', '곧 울림') : r.limit ? '' : badge(r.enabled ? 'ok' : 'neutral', r.enabled ? '정상' : '꺼짐')),
      h('div', {className: 'aa-alarm-side'}, btn('무음', () => silenceDialog(r.name, r.title), 'secondary', {'data-key': `rmute-${r.name}`, disabled: !r.enabled}), btn('조정', () => limitDialog(r), 'secondary', {'data-key': `limit-${r.name}`})));
    const order = {firing: 0, pending: 1};   // 울리는 것부터
    const ready = body.rules.filter(r => r.ready).sort((a, b) => (order[a.state] ?? 2) - (order[b.state] ?? 2)), later = body.rules.filter(r => !r.ready), tuned = ready.filter(r => r.limit), fixed = ready.filter(r => !r.limit);
    const names = list => h('ul', {className: 'aa-rows'}, list);
    return [own, card(`기준값을 정하는 경보 ${tuned.length}`, '지금 값이 기준에 얼마나 가까운지 보고 정합니다', h('ul', {className: 'aa-rows aa-rules'}, tuned.map(row))),
      card(`상태를 감지하는 경보 ${fixed.length}`, '숫자 기준 없이 이상이 생기면 울립니다', h('ul', {className: 'aa-rows aa-rules'}, fixed.map(row))),
later.length ? fold('not-ready', `수집 준비 전 ${later.length}`, h('p', {className: 'aa-hint', textContent: '규칙은 들어 있고 값이 들어오면 자동으로 동작합니다. 파드 · HPA · DB 상태는 쿠버네티스에서만, 노드와 디스크는 권한이나 수집기(node-exporter, kubelet 지표)가 있어야 나옵니다.'}),
        names(later.map(r => h('li', {}, h('div', {}, h('b', {textContent: r.title}), h('small', {textContent: `${r.stage_label} · ${r.limit ? `${num(r.limit.value)}${r.limit.unit}${r.name === 'PodRestartsFrequent' ? '/시간' : ''} 초과 · ` : ''}${r.for_seconds ? `${span(r.for_seconds * 1000)} 지속` : '바로'} · 할 일: ${r.action}`})), badge('neutral', '수집 준비 전'))))) : '',
      body.elsewhere.length ? fold('elsewhere', `이 환경에 없는 서비스의 경보 ${body.elsewhere.length}`, h('p', {className: 'aa-hint', textContent: `stage에서만 켜집니다: ${body.elsewhere.join(', ')}`})) : ''];
  }

  // ---------------------------------------------------------------- 기록 · 인수인계
  function historyView(body) {
    const g = body.health, days = g?.since ? Math.max(1, Math.round((Date.now() - Date.parse(g.since)) / 86400000)) : null;
    const max = Math.max(1, ...(g?.top || []).map(t => t.count));
    const times = i => i.resolved_at ? `${stamp(i.started_at)} 발생 → ${stamp(i.resolved_at)} 해결 (${span(Date.parse(i.resolved_at) - Date.parse(i.started_at))})` : `${stamp(i.started_at)} 발생, 진행 중 (${since(i.started_at)})`;
    const past = body.occurrences.map(i => h('li', {}, h('div', {}, h('span', {className: 'aa-alarm-title'}, i.resolved_at ? badge('ok', '해결') : badge('fault', '진행 중'), severity(i.severity), h('b', {textContent: i.title})),
      h('span', {textContent: times(i)}), h('small', {textContent: i.summary})), i.source === 'business' ? '' : incidentButton(i)));
    return [card('발생 기록', team === 'factory' ? '업무 경보가 울린 때와 풀린 때 · 최근 50건' : '장애가 발생한 때와 해결된 때 · 최근 50건', past.length ? h('ul', {className: 'aa-rows', style: 'max-height:26rem;overflow-y:auto', tabIndex: 0, 'data-key': `past-${team}`, 'aria-label': '발생 기록'}, past) : empty('발생 기록이 없습니다')),
      h('div', {className: 'aa-grid'},
      card('자주 울린 경보', g ? `최근 ${body.days}일${days && days < body.days ? ` 중 기록이 있는 ${days}일` : ''} · 모두 ${g.total}번` : '', !g ? empty('기록을 확인할 수 없습니다', 'Prometheus에 연결되지 않습니다.')
        : g.top.length ? h('ol', {className: 'aa-top'}, g.top.map(t => h('li', {}, h('span', {}, h('b', {textContent: t.title}), t.avg_seconds != null && h('small', {textContent: `평균 ${span(t.avg_seconds * 1000)} 동안 울림`})), h('i', {'aria-hidden': 'true'}, h('b', {style: `width:${t.count / max * 100}%`})), h('strong', {textContent: `${t.count}번`})))) : empty('울린 경보가 없습니다'),
        g?.top.length ? h('p', {className: 'aa-hint', textContent: '자주 울리는데 할 일이 없었다면 기준을 다시 정하세요.'}) : ''),
      card('변경 이력', '고치거나 지울 수 없습니다', body.events.length ? h('ol', {className: 'aa-log'}, body.events.map(e => h('li', {}, h('time', {textContent: stamp(e.at)}), h('div', {}, h('b', {textContent: e.what}), e.change && h('span', {textContent: e.change}), h('small', {textContent: [e.by || '알 수 없음', e.reason].filter(Boolean).join(' · ')}))))) : empty('변경 이력이 없습니다')))];
  }

  const note = h('textarea', {rows: 4, maxLength: 1000, placeholder: '예: RabbitMQ 점검 끝. 대기열 기준은 내일 다시 확인', 'aria-label': '다음 근무자에게 남길 메모', 'data-key': 'note'});   // 다시 그려도 쓰던 글이 남도록 한 번만 만든다
  function handoverView(body) {
    const s = body.shift, f = body.facts;
    const fact = (label, list) => h('li', {}, h('b', {textContent: label}), list == null ? badge('neutral', '확인 불가') : list.length ? h('ul', {className: 'aa-plain'}, [...new Set(list)].map(x => { const n = list.filter(y => y === x).length; return h('li', {textContent: n > 1 ? `${x} (${n}건)` : x}); })) : h('small', {textContent: '없음'}));
    const facts = x => h('ul', {className: 'aa-facts'}, fact('지금 울리는 경보', x.firing), fact('근무 중 끝나는 무음', x.silences), fact('근무 중 바뀐 기준', x.changes), fact('그 밖의 열린 장애', x.incidents));
    const waiting = body.last.find(e => !e.accepted), error = h('p', {className: 'aa-error', role: 'alert', hidden: true});
    const guard = async (e, work, done, after) => { const m = await run(e.currentTarget, work, done); error.hidden = !m; error.textContent = m || ''; if (!m) after?.(); };
    return [waiting ? h('section', {className: 'aa-hero st-warn'}, h('strong', {textContent: '인수하지 않은 인계가 있습니다'}), h('span', {className: 'aa-hero-sub', textContent: `${stamp(waiting.at)} · ${waiting.by || '알 수 없음'} · ${waiting.what}`}),
        h('p', {className: 'aa-note-text', textContent: waiting.reason}), waiting.facts && fold(`facts-${waiting.id}`, '인계 당시 상태', facts(waiting.facts)),
        h('div', {}, btn('인수 확인', e => guard(e, () => send('POST', `/handover/${waiting.id}/accept`), '인계를 인수했습니다.'), 'primary', {'data-key': 'accept'}))) : '',
      h('div', {className: 'aa-grid'},
        card(`${s.name} → ${s.next}`, `${clock(s.end)} 교대 · ${until(s.end)} 남음`, h('p', {className: 'aa-hint', textContent: '아래 상태는 메모와 함께 자동으로 넘어갑니다.'}), facts(f), note, error,
          h('div', {className: 'aa-actions'}, h('span', {className: 'aa-grow'}), btn('인계 보내기', e => note.value.trim().length < 2 ? (error.hidden = false, error.textContent = '메모를 적어 주세요.', note.focus()) : guard(e, () => send('POST', '/handover', {note: note.value}), '인계를 보냈습니다.', () => { note.value = ''; }), 'primary', {'data-key': 'send'}))),
        card('지난 인계', '', body.last.length ? h('ol', {className: 'aa-log'}, body.last.map(e => h('li', {}, h('time', {textContent: stamp(e.at)}), h('div', {}, h('b', {textContent: e.what}), h('span', {textContent: e.reason}),
          h('small', {textContent: `${e.by || '알 수 없음'} · ${e.accepted ? `${e.accepted.by} 인수 (${clock(e.accepted.at)})` : '인수 전'}`}))))) : empty('지난 인계가 없습니다')))];
  }

  // ---------------------------------------------------------------- 그리기
  const DRAW = {now: nowView, rules: rulesView, history: historyView, handover: handoverView};
  function tabs(label, options, current, pick, cls) {
    return h('div', {className: cls, role: 'tablist', 'aria-label': label, onkeydown: e => {
      const step = {ArrowRight: 1, ArrowLeft: -1}[e.key];
      if (!step) return;
      e.preventDefault();
      const at = options.findIndex(([v]) => v === current), next = options[(at + step + options.length) % options.length][0];
      pick(next); root.querySelector(`[data-key="tab-${next}"]`)?.focus();
    }}, options.map(([v, text]) => h('button', {type: 'button', role: 'tab', 'aria-selected': String(v === current), tabIndex: v === current ? 0 : -1, 'data-key': `tab-${v}`, textContent: text, onclick: () => pick(v)})));
  }
  function render() {
    if (panel.hidden) return;
    const body = data[key()], bad = failed[key()], minute = Math.floor(Date.now() / 60000);
    const sig = JSON.stringify([team, view, body && {...body, generated_at: null}, bad, minute]);
    if (root.__sig === sig) return;
    root.__sig = sig;
    const focus = root.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const list = root.querySelector('[data-key^="past-"]'), top = list?.scrollTop;   // 1분마다 다시 그려도 읽던 자리를 지킨다
    root.replaceChildren(
      h('div', {className: 'aa-bar'}, tabs('관리자 구분', Object.entries(TEAMS), team, t => show(t, view), 'aa-teams'), tabs('보기', viewsOf(team).map(v => [v, VIEWS[v]]), view, v => show(team, v), 'aa-views')),
      bad ? h('p', {className: 'aa-error', role: 'status'}, body ? '새 값을 불러오지 못해 마지막 값을 보여 줍니다. ' : '불러오지 못했습니다. ', btn('다시 시도', reload)) : '',
      ...(body ? DRAW[view](body).filter(Boolean) : bad ? [] : [h('p', {className: 'hint', textContent: '불러오는 중'})]));
    if (focus) root.querySelector(`[data-key="${CSS.escape(focus)}"]`)?.focus({preventScroll: true});
    const again = top && root.querySelector(`[data-key="${list.dataset.key}"]`);
    if (again) again.scrollTop = top;
  }
  sync(); render();
})();
