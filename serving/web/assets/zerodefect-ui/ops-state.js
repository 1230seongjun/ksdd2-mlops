// OPS 통합 관제의 상태 판정 (화면 · 조회 없음, 순수 함수). 시험: node serving/tests/test_ops_state.cjs
// 종합 상태는 여기 한 곳에서만 정한다. 화면(ops-console.js)은 결과를 그리기만 한다.
//   fault 장애   핵심 서비스가 멈춰 처리에 영향이 있음 · 처리 중단 · 공급 예정 라인이 모두 끊김
//   warn  주의   일부 라인 끊김 · 관측을 확인할 수 없음 · 후속 조치 없는 처리 실패 · 지연과 적체
//   ok    정상   필요한 관측을 모두 읽었고 예정 라인이 정상이며 문제가 없음
//   idle  정지   문제는 없고 모든 라인이 계획 정지
//   expired · offline · loading   화면 쪽 사정(로그인 만료 · 연결 끊김 · 첫 조회)이라 서비스 장애로 부르지 않는다
window.ZeroDefectOpsState = (() => {
  const STALL_SECONDS = 300, WAIT_SECONDS = 60;   // routes/lines.py PROCESS_STALL_SECONDS · observability.WAIT_LIMIT 와 같은 기준
  const FLOW_SECONDS = 150;                       // 이 안에 검사 완료가 있었으면 처리가 이어지는 것으로 본다 (공급 간격 60초 + 여유)
  const CORE = /^(zd-pg.*|(defectcatch-)?api|inspection-publisher|rabbitmq|inspection-consumer|model-server)$/;
  const RANK = {ok: 0, neutral: 0, warn: 1, fault: 2};
  const worst = xs => xs.reduce((a, x) => RANK[x.sev] > RANK[a] ? x.sev : a, 'ok');
  const http = e => /HTTP (\d+)/.exec(e || '')?.[1];
  const age = (iso, now) => { const t = Date.parse(iso); return Number.isFinite(t) ? Math.max(0, (now - t) / 1000) : null; };

  // 화면 연결 상태. 조회가 하나라도 401 · 403 이면 로그인 문제, 모두 실패했고 서버 응답 자체가 없으면 연결 끊김
  function link(meta) {
    const states = Object.values(meta.states || {}).filter(x => x !== 'uncollected'), errs = Object.values(meta.errors || {}).filter(Boolean);
    const at = Math.max(0, ...Object.values(meta.at || {}).map(x => x || 0)) || null;
    if (errs.some(e => ['401', '403'].includes(http(e)))) return {state: 'expired', at};
    if (states.length && states.every(s => s === 'failed') && errs.every(e => !http(e))) return {state: 'offline', at};
    return {state: 'ok', at};
  }

  function environment(d) {
    const ns = d.k8s?.namespace, env = d.overview?.environment;
    if (env === 'dev-podman') return 'DEV';
    return ns ? ({stage: 'STAGE', prod: 'PROD'}[ns] || ns) : env === 'kubernetes' ? 'Kubernetes' : null;
  }

  function lines(d) {
    const all = d.lines?.lines || [], state = l => l.supply_state || 'unknown', by = s => all.filter(l => state(l) === s);
    const planned = all.filter(l => l.plan === 'run'), lost = by('lost'), receiving = by('receiving');
    return {known: !!d.lines, all, planned, receiving, lost, unknown: by('unknown'), stopped: by('planned_stop'),
      allLost: lost.length > 0 && !receiving.length && !by('starting').length && !by('waiting_input').length};
  }

  // 처리가 실제로 이어지는가: 검사 완료 시각과 최장 대기만 본다. 수집 대상 상태는 보지 않는다. 모르면 null
  function flowing(d, now) {
    const ls = d.lines?.lines;
    if (!ls) return null;
    const done = ls.map(l => age(l.last_seen, now)).filter(x => x != null), wait = Math.max(0, ...ls.map(l => l.oldest_wait_seconds || 0));
    return done.length > 0 && Math.min(...done) <= FLOW_SECONDS && wait <= WAIT_SECONDS;
  }

  // 단계가 정말 멈췄다는 근거 (경보만으로 failed 가 된 단계와 구분). 복제본이 하나라도 살아 있으면 멈춘 것이 아니다
  function hard(s) {
    const m = s.metrics || {}, ts = s.targets || [];
    if (ts.length && ts.every(t => t.health === 'down')) return '응답 없음';
    if (s.id === 'model' && m.model_ready === 0) return '운영 모델 미적재';
    if (s.id === 'outbox' && m.db_snapshot_up === 0) return 'DB 상태 조회 실패';
    return null;
  }

  // 단계 이상과 처리 중단. blocked = 단계 id → fault | warn (공정 지도 · 장애 기록의 심각도가 함께 쓴다)
  function stageProblems(c, put) {
    const {k, stages, L, flow, incidents} = c, blocked = {}, recorded = new Set(incidents.map(i => i.stage).filter(Boolean));
    for (const s of stages) {
      const why = hard(s), rate = s.id === 'result' && s.status === 'failed' && s.metrics?.failure_rate > .2;
      if (!why && !rate && !['failed', 'delayed'].includes(s.status)) continue;
      // 이 화면의 응답이 접수 API 에서 왔다. 수집만 실패한 것이므로 멈춤으로 보지 않는다
      const sev = s.status === 'failed' && (rate || (why ? s.id !== 'intake' && flow !== true : flow === false)) ? 'fault' : 'warn';
      blocked[s.id] = sev;
      // 같은 내용이 장애 기록 · 경보로 이미 있으면 줄을 늘리지 않는다 (심각도는 아래에서 단계 판정을 따른다)
      if (recorded.has(s.id) || !why && !rate && s.alerts?.length) continue;
      put(sev, why ? (sev === 'fault' ? why : `${why} · 처리는 이어짐`) : rate ? '처리 실패율 높음' : '처리 지연', s.label, why === '응답 없음' ? '지표를 읽지 못함' : s.reasons?.[0] || '', {kind: '단계', stage: s.id, tab: 'pipe'});
    }
    const wait = Math.max(k?.oldest_wait_seconds || 0, ...L.all.map(l => l.oldest_wait_seconds || 0));
    if (wait >= STALL_SECONDS && (k ? !k.completed : flow === false)) put('fault', '처리 중단', '검사 처리', `최장 ${Math.round(wait / 60)}분 대기 · 최근 ${k?.window_minutes ?? 5}분 완료 없음`, {kind: '단계', tab: 'pipe'});
    return blocked;
  }

  // 장애 기록 · 경보 · 노드 · 서비스의 심각도를 실제 처리 영향으로 다시 정한다
  function rejudge(issues, {stages, flow, incidents, old}, blocked) {
    const out = [];
    for (const x of issues) {
      const rec = x.incident && incidents.find(i => String(i.id) === x.incident), stage = rec?.stage && stages.find(s => s.id === rec.stage);
      let sev = x.sev;
      if (x.kind === '서비스') sev = x.sev === 'fault' && CORE.test(x.where) && flow !== true ? 'fault' : 'warn';
      else if (x.kind === '노드') sev = 'warn';   // 노드 한 대로 처리가 멈췄다면 단계 · 서비스 쪽에서 장애로 잡힌다
      else if (stage && !old('overview')) sev = blocked[rec.stage] || 'warn';
      else if (x.sev === 'fault' && flow === true) sev = 'warn';
      out.push({...x, sev});
    }
    return out;
  }

  // 지금 읽지 못하는 관측. 비어 있지 않으면 '정상'이라고 하지 않는다
  function blindSpots(d, {stages, old}, blocked) {
    const blind = [];
    if (old('overview') || !d.overview || d.overview.prometheus?.source?.status !== 'ok') blind.push('파이프라인 지표');
    if (old('incidents') || !d.incidents) blind.push('장애 기록');
    if (old('ops') || !d.ops) blind.push('판정 대기 · 처리 실패');
    if (old('lines') || !d.lines) blind.push('생산라인');
    if (d.overview?.environment === 'kubernetes' && (old('k8s') || !['ok', 'partial'].includes(d.k8s?.status))) blind.push('Kubernetes');
    // DB · 결과 지표는 Publisher 가 내보낸다. 같은 원인을 두 번 말하지 않는다
    for (const s of stages) if (s.status === 'disconnected' || s.status === 'unavailable' && !(s.targets || []).some(t => t.health === 'up') && !(blocked.publisher && ['outbox', 'result'].includes(s.id))) blind.push(s.label);
    return [...new Set(blind)];
  }

  function lineProblems(L, put) {
    const name = l => l.name || l.line;
    for (const l of L.lost) put(L.allLost ? 'fault' : 'warn', '수신 끊김', name(l), l.received_age_seconds == null ? '접수 기록 없음' : '', {kind: '라인', line: l.line, at: l.last_received || l.last_seen, heartbeat: l.heartbeat_fresh});
    if (L.unknown.length) put('warn', '가동 계획 미확인', L.unknown.map(name).join(', '), '가동 예정인지 확인할 수 없어 수신 상태를 판정하지 않음', {kind: '라인', plan: true});
  }

  // 위에서부터 먼저 맞는 상태 하나. 순서가 우선순위다
  function verdict({conn, level, confirmed, loading, blind, L}) {
    if (conn.state === 'expired') return {state: 'expired', tone: 'warn', title: '로그인 만료'};
    if (conn.state === 'offline') return {state: 'offline', tone: confirmed ? 'fault' : 'warn', title: '화면 연결 끊김'};
    if (level === 'fault') return {state: 'fault', tone: 'fault', title: '장애'};   // 일부 조회가 실패해도 확인된 장애는 숨기지 않는다
    if (loading) return {state: 'loading', tone: 'neutral', title: '확인 중'};
    if (blind.length && level === 'ok') return {state: 'warn', tone: 'warn', title: '상태 확인 불가'};
    if (level === 'warn') return {state: 'warn', tone: 'warn', title: '주의'};
    if (L.all.length && L.stopped.length === L.all.length) return {state: 'idle', tone: 'neutral', title: '생산 계획 정지'};
    return {state: 'ok', tone: 'ok', title: '정상'};
  }

  // issues = ZeroDefectInfraView.issues(d) (장애 기록 · 경보 · 노드 · 서비스). meta = {states, errors, at}. now = ms
  function judge(d, meta = {}, issues = [], now = Date.now()) {
    const conn = link(meta), st = k => meta.states?.[k], old = k => ['failed', 'stale'].includes(st(k));
    const p = d.overview?.pipeline?.status === 'ok' ? d.overview.pipeline : null, L = lines(d), flow = flowing(d, now);
    const c = {k: p?.kpis, stages: p?.stages || [], L, flow, incidents: d.incidents?.incidents || [], old};
    const problems = [], put = (sev, what, where, detail, more = {}) => problems.push({sev, what, where, now: detail, ...more});
    const blocked = stageProblems(c, put);
    problems.push(...rejudge(issues, c, blocked));
    if (d.ops?.failures?.open) put('warn', `처리 실패 ${d.ops.failures.open}건 · 재검사 없음`, '검사 처리', `최근 ${d.ops.failures.hours}시간`, {kind: '처리 실패', tab: 'pipe'});
    const blind = blindSpots(d, c, blocked), system = worst(problems);   // 라인 문제는 빼고 정한다
    const systemState = system === 'ok' && blind.some(x => x !== '생산라인') ? 'unknown' : system;
    lineProblems(L, put);
    problems.sort((a, b) => RANK[b.sev] - RANK[a.sev]);
    const level = worst(problems), confirmed = level === 'fault';
    const loading = conn.state === 'ok' && ['overview', 'incidents', 'ops', 'lines'].some(x => st(x) === 'loading' && !d[x]);
    return {problems, blind, blocked, lines: L, system: systemState, link: conn, env: environment(d), confirmed, flowing: flow, ...verdict({conn, level, confirmed, loading, blind, L})};
  }
  return {judge, lines, link, environment};
})();
