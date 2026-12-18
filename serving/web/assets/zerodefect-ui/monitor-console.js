// 모니터링 운영 콘솔. 관리자: 파이프라인 · IoT(데모) · 로그 · 장애·복구 · 시계열 분석(Grafana 단일 대시보드). 인프라는 infra-console.js.
// 작업자: 배정 라인 현황 (/api/lines — 서버가 배정 라인만 돌려준다). 보이는 보기의 조회만 돈다.
// 모니터링 탭을 처음 열 때 불러온다 (session.js LAZY). 공통 렌더링은 console-ui.js.
// 조회 주기 = 실제 갱신 주기: 파이프라인 10초(overview 캐시 5초), 로그 15초, 장애 15초, Grafana 30초. 보기가 숨겨지거나 탭이 비활성이면 멈춘다.
(() => {
  if (!window.ZeroDefectQuery || !window.ZeroDefectUI) return;
  const {NA, $, el, badge, kv, num, bytes, cores, secs, pct, time, when, failed, unavailable, table, whenVisible, metric, icon} = ZeroDefectUI;
  const nav = target => window.ZeroDefectNav?.go(target);
  const take = types => window.ZeroDefectNav?.take(types);
  const STATUS = {normal: ['정상', 'normal'], delayed: ['지연', 'untyped'], failed: ['장애', 'defect'], unavailable: ['미수집', ''], disconnected: ['미연결', '']};
  const refreshers = {};
  const poll = (url, interval, success, status) => ZeroDefectQuery.poll({read: s => ZeroDefectQuery.json(url(), {signal: s}), interval,
    success, failure(e) { if (status) $(status).textContent = failed(e); }});
  for (const button of document.querySelectorAll('#panel-monitor [data-refresh]')) button.addEventListener('click', () => refreshers[button.dataset.refresh]?.());
  const linkButton = (text, onclick) => el('button', {type: 'button', className: 'secondary', textContent: text, onclick});

  // ------------------------------------------------------------------ 파이프라인 (접수 API → DB/Outbox → Publisher → RabbitMQ → Consumer → Model Server → 결과 저장)
  const METRIC = {
    intake_per_min: ['접수 (건/분)', num], rejected_per_min: ['거절 (건/분)', num], window_submitted: ['접수 (최근 5분, DB)', v => num(v, 0)],
    outbox_unpublished: ['Outbox 미전송', v => num(v, 0)], outbox_oldest_seconds: ['Outbox 최장 미전송', v => v === 0 ? '없음' : secs(v)],
    db_snapshot_up: ['DB 상태 조회 (Publisher)', v => v == null ? NA : v ? '성공' : '실패'], published_per_min: ['발행 (건/분)', num],
    rabbitmq_ready: ['대기 메시지', v => num(v, 0)], rabbitmq_unacked: ['처리 중 메시지', v => num(v, 0)],
    throughput_per_min: ['처리 완료 (건/분)', num], consumer_errors_per_min: ['처리 오류 (건/분)', num], process_p95_seconds: ['처리 시간 p95', v => secs(v, '처리 없음')],
    consumer_states: ['Consumer 상태', v => v ? `처리 중 ${v.busy || 0} · 대기 ${v.idle || 0} · 모델 대기 ${v.waiting_model || 0}` : '상태 지표 없음'],
    consumer_targets_up: ['수집 중 Consumer', v => num(v, 0)],
    predict_per_min: ['추론 요청 (건/분)', num], predict_p95_seconds: ['추론 시간 p95', v => secs(v, '최근 요청 없음')], predict_5xx_per_min: ['5xx (건/분)', num],
    window_completed: ['완료 (최근 5분)', v => num(v, 0)], window_failed: ['실패 (최근 5분)', v => num(v, 0)], failure_rate: ['실패율 (최근 5분)', v => pct(v, 1, '처리 없음')],
    e2e_p95_seconds: ['E2E 지연 p95', v => secs(v, '완료 없음')], oldest_wait_seconds: ['최장 대기', v => v === 0 ? '대기 없음' : secs(v)],
  };
  const KEY_METRIC = {intake: 'intake_per_min', outbox: 'outbox_unpublished', publisher: 'published_per_min', queue: 'rabbitmq_ready',
                      consumer: 'throughput_per_min', model: 'predict_p95_seconds', result: 'failure_rate'};
  const pl = {body: null, selected: null, related: new Map()};

  function renderPipeline() {
    const body = pl.body, p = body.pipeline, prom = body.prometheus;
    $('pl-updated').textContent = `${body.environment === 'kubernetes' ? 'K8s' : 'DEV (Podman)'} · ${time(body.generated_at)} 수집${body.cached ? ' (캐시)' : ''} · 10초`;
    const active = (prom.alerts || []).filter(a => a.state === 'firing' || a.state === 'pending');
    const stageOf = name => (p.stages || []).find(s => s.alerts.includes(name));
    $('pl-alerts').replaceChildren(prom.source?.status !== 'ok' ? unavailable(prom.source, 'Prometheus 미연결')
      : prom.alerts == null ? el('p', {className: 'hint', textContent: `경보 상태 ${NA}`})
      : !active.length ? el('p', {className: 'sm-ok'}, badge('경보 없음', 'normal'), ` 감시 규칙 ${prom.alert_rules ?? NA}개`)
      : el('ul', {className: 'sm-alert-list'}, ...active.map(a => el('li', {}, badge(a.state === 'firing' ? (a.severity === 'critical' ? '심각' : '경고') : '확인 중', a.state === 'firing' ? 'defect' : 'untyped'),
          ' ', el('b', {textContent: a.summary || a.name}), el('small', {className: 'hint', textContent: ` ${a.name}${stageOf(a.name) ? ' · ' + stageOf(a.name).label : ''} · ${time(a.active_at)}부터`})))));
    if (p.status !== 'ok') { $('pl-kpis').replaceChildren(unavailable(p)); $('pl-flow').replaceChildren(); return; }
    const k = p.kpis;
    $('pl-kpis').replaceChildren(
      metric(`접수량 (${k.window_minutes}분)`, num(k.submitted, 0), `${num(k.intake_per_min)}건/분`),
      metric(`처리 완료 (${k.window_minutes}분)`, num(k.completed, 0), `${num(k.throughput_per_min)}건/분`),
      metric('큐 대기', num(k.queue_ready, 0), `처리 중 ${num(k.queue_unacked, 0)}`, k.queue_ready > 100 ? 'untyped' : undefined),
      metric('최장 대기', k.oldest_wait_seconds === 0 ? '대기 없음' : secs(k.oldest_wait_seconds), '아직 끝나지 않은 작업', k.oldest_wait_seconds > 60 ? 'defect' : undefined),
      metric(`실패율 (${k.window_minutes}분)`, pct(k.failure_rate, 1, '처리 없음'), `실패 ${num(k.failed, 0)}건`, k.failure_rate == null ? '' : k.failure_rate > 0.2 ? 'defect' : undefined),
      metric('E2E 지연 p95', secs(k.e2e_p95_seconds, '완료 없음'), `p50 ${secs(k.e2e_p50_seconds, '—')}`, k.e2e_p95_seconds == null ? '' : undefined));
    $('pl-flow').replaceChildren(...p.stages.map(s => {
      const [label, tone] = STATUS[s.status], key = KEY_METRIC[s.id], [name, fmt] = METRIC[key];
      const button = el('button', {type: 'button', className: 'pl-stage'},
        el('span', {className: 'pl-stage-head'}, el('b', {textContent: s.label}), badge(label, tone)),
        el('small', {textContent: `${name} ${fmt(s.metrics[key])}`}),
        s.suspect ? badge('병목 의심 (추정)', 'defect') : s.impacted ? el('small', {className: 'pl-impact', textContent: '영향 범위 (앞 단계 문제)'}) : '');
      button.dataset.status = s.status;
      button.dataset.stage = s.id;
      if (s.impacted && !s.suspect) button.dataset.impacted = 'true';
      button.setAttribute('aria-pressed', String(pl.selected === s.id));
      button.setAttribute('aria-label', `${s.label}: ${label}${s.suspect ? ', 병목 의심' : s.impacted ? ', 영향 범위' : ''}`);
      button.onclick = () => selectStage(s.id);
      return el('li', {}, button);
    }));
    renderStage();
  }

  function selectStage(id) {
    pl.selected = id;
    for (const b of $('pl-flow').querySelectorAll('.pl-stage')) b.setAttribute('aria-pressed', String(b.dataset.stage === id));
    renderStage();
    loadStageRelated(id);
  }

  function renderStage() {
    const box = $('pl-detail'), id = pl.selected;
    if (!id || !pl.body) return;
    const s = pl.body.pipeline.stages?.find(x => x.id === id);
    if (!s) { box.replaceChildren(el('h4', {textContent: '단계 상세'}), el('p', {className: 'hint', textContent: `알 수 없는 단계입니다 (${id}).`})); return; }
    const [label, tone] = STATUS[s.status];
    const vectors = pl.body.prometheus.vectors || {}, mine = x => s.targets.some(t => t.instance === x.labels.instance);
    const cpu = Object.fromEntries((vectors.process_cpu_cores || []).filter(mine).map(x => [x.labels.instance, x.value]));
    const mem = Object.fromEntries((vectors.process_memory_bytes || []).filter(mine).map(x => [x.labels.instance, x.value]));
    const rel = pl.related.get(id), logs = rel?.logs, incidents = rel?.incidents;
    box.replaceChildren(
      el('h4', {}, `${s.label} `, badge(label, tone), s.suspect ? badge('병목 의심 (추정)', 'defect') : ''),
      s.reasons.length ? el('ul', {className: 'sm-alert-list'}, ...s.reasons.map(r => el('li', {textContent: r})))
        : el('p', {className: 'hint', textContent: s.status === 'normal' ? '이상 징후 없음 (아래 지표 근거)' : '근거 지표 없음'}),
      // 관련 화면으로 이동: 로그(이 단계 서비스) · 리소스(K8s 앱) · 열린 장애
      el('div', {className: 'row'},
        linkButton('관련 로그', () => nav({tab: 'monitor', view: 'logs', type: 'log', id: logs?.service || s.logs.join(',')})),
        linkButton(`리소스 (${s.app})`, () => nav({tab: 'monitor', view: 'infra', type: 'topology', id: s.app})),
        ...(incidents || []).map(i => linkButton(`장애 #${i.id} ${i.title}`, () => nav({tab: 'monitor', view: 'incidents', type: 'incident', id: i.id})))),
      !incidents ? '' : incidents.length ? '' : el('p', {className: 'hint', textContent: '이 단계의 진행 중 장애 없음'}),
      table(['지표', '값'], Object.entries(s.metrics).map(([k, v]) => [METRIC[k]?.[0] ?? k, (METRIC[k]?.[1] ?? num)(v)])),
      el('h4', {textContent: '최근 오류 로그 (1시간)'}),
      !logs ? el('p', {className: 'hint', textContent: '불러오는 중'}) : logs.status !== 'ok' ? unavailable(logs)
        : logs.entries.length ? el('ul', {className: 'sm-alert-list'}, ...logs.entries.map(e => el('li', {}, el('small', {className: 'hint', textContent: `${time(e.ts)} ${e.service} `}), e.line.trimEnd().slice(0, 300))))
        : el('p', {className: 'hint', textContent: logs.service ? `오류 로그 없음 (${logs.service})` : '이 단계의 서비스 로그가 수집되지 않습니다.'}),
      el('details', {className: 'hr-more'}, el('summary', {textContent: `수집 대상 · 프로세스 자원 (${s.targets.length})`}),
        s.targets.length ? table(['인스턴스', '상태', 'CPU', '메모리(RSS)', '오류'], s.targets.map(t => ({problem: t.health !== 'up', cells: [
          t.instance, badge(t.health === 'up' ? '수집 중' : '수집 실패', t.health === 'up' ? 'normal' : 'defect'), cores(cpu[t.instance]), bytes(mem[t.instance]), t.last_error || '—']})))
          : el('p', {className: 'hint', textContent: '전용 수집 대상 없음: 공유 DB 지표(Publisher 가 수집)로 판단합니다.'}),
        el('p', {className: 'hint', textContent: `발생 중 경보: ${s.alerts.join(', ') || '없음'}`})));
  }

  async function stageLogs(s) {   // Loki 서비스 이름은 환경마다 다르다 (DEV 컨테이너 · K8s 앱): 후보 중 실제 있는 것
    try {
      const query = service => ZeroDefectQuery.json(`/api/monitoring/logs?${new URLSearchParams({service, level: 'error', minutes: '60', limit: '20'})}`);
      let body = await query(s.logs[0]);
      const found = body.services?.find(x => s.logs.includes(x));
      if (found && found !== s.logs[0]) body = await query(found);
      return {...body, service: found};
    } catch (e) { return {status: 'unavailable', reason: failed(e)}; }
  }
  async function loadStageRelated(id) {
    const s = pl.body?.pipeline?.stages?.find(x => x.id === id);
    if (!s) return;
    pl.related.delete(id);
    const [logs, open] = await Promise.all([stageLogs(s), ZeroDefectQuery.json('/api/monitoring/incidents?status=open').catch(() => null)]);
    pl.related.set(id, {logs, incidents: open ? open.incidents.filter(i => i.stage === id) : null});
    if (pl.selected === id) renderStage();
  }

  function applyStageSelection() {
    const want = take(['stage']);
    if (!want) return;
    selectStage(want.id);
    $('pl-detail').scrollIntoView({block: 'nearest'});
    $('pl-detail').focus({preventScroll: true});
  }
  const plPoll = poll(() => '/api/monitoring/overview', () => 10000, body => { pl.body = body; renderPipeline(); applyStageSelection(); }, 'pl-updated');
  refreshers.pipeline = () => plPoll.refresh();
  whenVisible($('pipeline-monitor'), [plPoll]);

  // ------------------------------------------------------------------ IoT (DEMO: 실제 장치 미연결, 담당 팀원 연동 예정)
  // 데이터 입력 지점: 실제 장치를 연결할 때 iotSource 를 담당자 API 조회 함수로 바꾼다. null 이면 장치 칸은 '미연동'만 그린다 (가짜 상태 · 값 없음).
  //   제안 응답: {devices: [{line, type: 'camera'|'sensor'|'encoder', id, connected, heartbeat_at, last_image_at}], events: [{at, line, device, kind, message}]}
  const iotSource = null;
  const IOT_DEVICES = [['camera', '라인 스캔 카메라'], ['sensor', '광전 센서 (트리거)'], ['encoder', '엔코더 (속도)']];
  function renderIot(lines, data) {
    const device = (line, type) => data?.devices.find(d => d.line === line && d.type === type);
    const chain = el('ol', {className: 'iot-chain', ariaLabel: '라인당 장치 구성 (왼쪽부터 데이터 흐름)'},
      ...IOT_DEVICES.map(([type, label]) => el('li', {}, icon(type), el('span', {textContent: label}))),
      el('li', {}, icon('gateway'), el('span', {textContent: '엣지 게이트웨이 (미정)'})),
      el('li', {}, icon('api'), el('span', {textContent: '검사 접수 API (기존)'})));
    const cell = d => d ? [badge(d.connected ? '연결' : '끊김', d.connected ? 'normal' : 'defect'), when(d.heartbeat_at), when(d.last_image_at)]
      : [badge('미연동', ''), '—', '—'];
    $('iot-body').replaceChildren(
      el('h4', {textContent: '장치 구성 (라인당)'}), chain,
      el('h4', {textContent: `생산라인 · 장치 (${lines.length}개 라인, 라인 목록만 실제 등록 정보)`}),
      lines.length ? table(['생산라인', '장치', '연결 상태', 'Heartbeat', '마지막 이미지 수신'], lines.flatMap(l => IOT_DEVICES.map(([type, label], i) => [
        i ? '' : `${l.code}${l.name && l.name !== l.code ? ' · ' + l.name : ''}`, el('span', {className: 'iot-device'}, icon(type), label), ...cell(device(l.code, type))])))
        : el('p', {className: 'hint', textContent: '등록된 생산라인이 없습니다 (생산라인 관리에서 등록).'}),
      el('h4', {textContent: '장치 이벤트'}),
      data?.events?.length ? table(['시각', '라인', '장치', '이벤트'], data.events.map(e => [when(e.at), e.line, e.device, `${e.kind} ${e.message || ''}`]))
        : el('p', {className: 'hint', textContent: '수신한 장치 이벤트 없음 (장치 미연동)'}));
  }
  const iotPoll = ZeroDefectQuery.poll({interval: () => 60000,
    read: signal => Promise.all([ZeroDefectQuery.json('/api/lines/registry', {signal}), iotSource ? iotSource(signal) : null]),
    success([registry, data]) { renderIot(registry.lines || [], data); $('iot-updated').textContent = `${time(Date.now())} 라인 목록 조회`; },
    failure(e) { $('iot-updated').textContent = failed(e); }});
  whenVisible($('iot-monitor'), [iotPoll]);

  // ------------------------------------------------------------------ 로그 (Alloy · Loki. 장애 상세 · 파이프라인 · Pod 상세가 같은 /api/monitoring/logs)
  let wantService = null;   // 다른 화면에서 '관련 로그'로 넘어온 서비스 후보 (쉼표 구분, 환경마다 이름이 다름). 서비스 목록을 받은 뒤 적용
  function logUrl() {
    const p = new URLSearchParams({minutes: $('lg-minutes').value, limit: '200'});
    for (const [k, id] of [['service', 'lg-service'], ['level', 'lg-level'], ['q', 'lg-text']]) if ($(id).value.trim()) p.set(k, $(id).value.trim());
    return `/api/monitoring/logs?${p}`;
  }
  function renderLogs(body) {
    if (body.status !== 'ok') { $('lg-body').replaceChildren(unavailable(body)); $('lg-counts').replaceChildren(); return; }
    const select = $('lg-service'), current = select.value;
    if ([...select.options].slice(1).map(o => o.value).join() !== body.services.join()) {
      select.replaceChildren(new Option('전체', ''), ...body.services.map(s => new Option(s, s)));
      select.value = body.services.includes(current) ? current : '';
    }
    if (wantService) {
      const found = wantService.split(',').find(w => body.services.includes(w));
      $('lg-updated').textContent = found ? `${found} 로그` : `${wantService}: 수집된 로그 서비스 없음 (전체 표시)`;
      wantService = null;
      if (found && select.value !== found) { select.value = found; reload(); return; }
    }
    const per = {};
    for (const c of body.counts) (per[c.service] ??= {})[c.level] = c.count;
    $('lg-counts').replaceChildren(el('p', {className: 'hint'}, `출처: ${body.source} · 최근 ${body.window_minutes}분 `,
      ...Object.entries(per).filter(([, v]) => v.error || v.critical || v.warning).map(([s, v]) =>
        el('span', {className: 'lg-count'}, badge(`${s} 오류 ${(v.error || 0) + (v.critical || 0)} · 경고 ${v.warning || 0}`, v.error || v.critical ? 'defect' : 'untyped')))));
    const tone = {error: 'defect', critical: 'defect', fatal: 'defect', warning: 'untyped'};
    $('lg-body').replaceChildren(body.entries.length ? el('div', {className: 'sm-scroll lg-scroll'}, el('table', {className: 'sm-table lg-table'},
      el('thead', {}, el('tr', {}, ...['시각', '서비스', '수준', '메시지'].map(h => el('th', {scope: 'col', textContent: h})))),
      el('tbody', {}, ...body.entries.map(e => el('tr', {}, el('td', {textContent: new Date(e.ts).toLocaleString('ko-KR', {hour12: false})}),
        el('td', {textContent: e.service}), el('td', {}, badge(e.level, tone[e.level] || '')), el('td', {className: 'lg-line', textContent: e.line.trimEnd()}))))))
      : el('p', {className: 'hint', textContent: '조건에 맞는 로그가 없습니다.'}),
      body.truncated ? el('p', {className: 'hint', textContent: '최근 200줄까지만 표시합니다. 조건을 좁혀 보세요.'}) : '');
  }
  const lg = poll(logUrl, () => $('lg-auto').checked ? 15000 : 0, body => { if (!wantService) $('lg-updated').textContent = `${time(Date.now())} 조회`; renderLogs(body); }, 'lg-updated');
  // 조건이 바뀌면 진행 중인 요청을 버리고 새 조건으로 다시 조회 (refresh 는 요청 중이면 무시되므로 stop → start)
  const reload = () => { const sec = $('log-monitor'); if (!sec.hidden && !sec.closest('[hidden]')) { lg.stop(); lg.start(); } };
  let typing;
  for (const id of ['lg-service', 'lg-level', 'lg-minutes', 'lg-auto']) $(id).addEventListener('change', reload);
  $('lg-text').addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(reload, 400); });
  $('lg-filter').addEventListener('submit', e => { e.preventDefault(); reload(); });
  function applyLogSelection() {
    const want = take(['log']);
    if (!want) return;
    wantService = want.id;
    for (const id of ['lg-level', 'lg-text']) $(id).value = '';
    $('lg-minutes').value = '360';   // 서비스 목록은 조회 기간 안에 로그가 있는 것만 → 최근 6시간으로 넓혀 찾는다
    reload();
  }
  whenVisible($('log-monitor'), [lg]);
  applyLogSelection();   // 이 파일을 처음 불러온 계기가 '관련 로그' 이동이었으면 바로 적용

  // ------------------------------------------------------------------ 작업자: 배정 라인 현황 (처리량 · 정상/불량률 · 검토 대기 · 처리 지연 · 라인 상태)
  const LINE_STATE = {stopped: ['정지', ''], running: ['가동 중', 'normal'], silent: ['수신 없음', 'untyped']};
  const waited = v => v == null ? '대기 없음' : secs(v);
  const wm = ZeroDefectQuery.poll({interval: () => 10000,
    read: signal => Promise.all(['/api/lines', '/api/lines/reviews'].map(url => ZeroDefectQuery.json(url, {signal}))),
    failure(e) { $('wm-updated').textContent = failed(e); },
    success([summary, {records}]) {
      $('wm-updated').textContent = `최근 ${summary.window_minutes}분 기준 · ${time(Date.now())} 갱신 · 10초`;
      $('wm-lines').replaceChildren(!summary.lines.length ? el('p', {className: 'hint', textContent: summary.allowed?.length === 0
        ? '배정된 라인이 없습니다. 관리자에게 라인 배정을 요청하세요.' : '최근 하루 동안 신호를 보낸 라인이 없습니다.'})
        : table(['라인', '상태', `처리 (${summary.window_minutes}분)`, '정상 · 불량', '불량률', '검토 대기', '검사 대기', '최장 대기', '실패 (24시간)', '마지막 수신'],
          summary.lines.map(l => { const [label, tone] = LINE_STATE[l.state] || LINE_STATE.silent;
            return {problem: l.state !== 'running' || l.failed > 0 || l.oldest_wait_seconds > 60, cells: [
              l.name && l.name !== l.line ? `${l.line} · ${l.name}` : l.line, badge(label, tone), num(l.processed, 0), `${num(l.processed - l.defects, 0)} · ${num(l.defects, 0)}`,
              l.processed ? pct(l.defects / l.processed) : '처리 없음', num(l.reviews, 0), num(l.waiting, 0), waited(l.oldest_wait_seconds), num(l.failed, 0), when(l.last_seen)]}; })));
      // 검토 대기: 누르면 실시간 검사의 판정 화면으로 (알림과 같은 내비게이션)
      $('wm-reviews').replaceChildren(...(records.length ? records.slice(0, 20).map(r => el('li', {}, el('button', {type: 'button', className: 'history-view-button',
        textContent: `${time(r.created_at)} · ${r.line} · ${r.filename.split('/').pop()}`, onclick: () => nav({tab: 'inspect', type: 'inspection', id: r.id, filename: r.filename})})))
        : [el('li', {className: 'hint', textContent: '검토 대기 검사가 없습니다.'})]));
    }});
  $('wm-refresh').addEventListener('click', () => wm.refresh());
  whenVisible($('worker-monitor'), [wm]);

  // ------------------------------------------------------------------ 시계열 분석: 단일 Grafana 대시보드 (session.js 가 보기를 열 때만 src 를 붙이고 떠나면 뗀다)
  const frame = $('monitor-dashboard');
  $('grafana-dashboard').addEventListener('change', e => { frame.dataset.src = e.target.value; frame.src = e.target.value; });

  // ------------------------------------------------------------------ 장애·복구 (TX27 실제 기록 + LLM 분석 연동 예정 + 정책 복구 흐름 DEMO)
  const SEV = {critical: ['심각', 'defect'], warning: ['경고', 'untyped']};
  const IC_STATUS = {open: ['진행 중', 'defect'], acknowledged: ['확인함', 'untyped'], resolved: ['해결', 'normal']};
  const IC_EVENT = {opened: '발생 기록', repeated: '관련 경보 추가', escalated: '심각도 상승', acknowledged: '확인 처리', resolved: '해결', reopened: '재발 (다시 열림)', change: '변화'};
  const ic = {list: null, selected: null, detail: null, approved: new Set()};   // approved: 데모 승인 표시 (브라우저 안에서만, 서버에 보내지 않음)
  const stageName = id => pl.body?.pipeline?.stages?.find(s => s.id === id)?.label || id || '—';
  const span = (a, b) => secs((Date.parse(b || new Date().toISOString()) - Date.parse(a)) / 1000);
  function renderIncidents() {
    const body = ic.list, rows = body.incidents;
    $('ic-updated').textContent = `${time(Date.now())} 조회 · 동기화 ${body.sync_seconds ? `${body.sync_seconds}초마다` : '조회 시'}${body.sync.last_error ? ` · 동기화 실패 (${body.sync.last_error})` : ''}`;
    $('ic-list').replaceChildren(rows.length ? table(['상태', '심각도', '장애', '단계', '발생', '해결', '지속', '반복'], rows.map(i => ({
      item: i, key: `incident/${i.id}`, selected: String(i.id) === ic.selected, problem: i.status === 'open', cells: [
        badge(...IC_STATUS[i.status]), badge(...SEV[i.severity]), i.title, i.stage_label || '—', when(i.started_at),
        i.resolved_at ? when(i.resolved_at) : '—', span(i.started_at, i.resolved_at), `${i.occurrences}회`]})), r => selectIncident(String(r.item.id)))
      : el('p', {className: 'hint', textContent: $('ic-status').value === 'open' ? '진행 중인 장애 없음' : '기록된 장애 없음'}));
  }
  async function selectIncident(id) {
    ic.selected = id;
    if (ic.list) renderIncidents();
    const box = $('ic-detail');
    box.replaceChildren(el('h4', {textContent: '장애 상세'}), el('p', {className: 'hint', textContent: '불러오는 중'}));
    try { ic.detail = await ZeroDefectQuery.json(`/api/monitoring/incidents/${encodeURIComponent(id)}`); renderIncident(); }
    catch (e) { box.replaceChildren(el('h4', {textContent: '장애 상세'}), el('p', {className: 'hint', textContent: e.status === 404 ? `장애 #${id} 기록을 찾을 수 없습니다 (잘못된 링크이거나 삭제됨).` : failed(e)})); }
  }
  const items = (title, list, note) => el('section', {className: 'ic-col'}, el('h5', {textContent: title}),
    list.length ? el('ul', {className: 'sm-alert-list'}, ...list.map(x => el('li', {textContent: x}))) : el('p', {className: 'hint', textContent: '없음'}),
    note ? el('small', {className: 'hint', textContent: note}) : '');
  const eventText = e => e.kind === 'change' ? `${e.detail.kind} ${e.detail.object}: ${e.detail.from ?? '—'} → ${e.detail.to}`
    : e.detail.rules ? e.detail.rules.join(', ') : e.detail.severity || e.detail.reason || '';
  async function acknowledge(button) {
    button.disabled = true;
    try {
      const res = await fetch(`/api/monitoring/incidents/${ic.detail.id}/acknowledge`, {method: 'POST'});
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || `확인 처리 실패 (${res.status})`);
      await selectIncident(String(ic.detail.id)); icPoll.refresh();
    } catch (e) { button.disabled = false; button.textContent = e.message; }
  }

  // 정책 복구 DEMO: 단계별 흐름만 보여 준다. 장애 확인 · 원인 분석 · 결과 확인은 실제 기록, 복구 절차 · 승인은 데모 (서버 호출 없음)
  const DEMO_RUNBOOKS = [
    [d => ['consumer', 'model', 'result'].includes(d.stage), ['Consumer · Model Server 상태와 임대 만료 작업 수 확인', '임대 만료 작업 재예약 (앱 자체 복구가 주기적으로 수행)', '계속되면 Consumer 재시작 (rollout restart)']],
    [d => ['intake', 'outbox', 'publisher', 'queue'].includes(d.stage), ['RabbitMQ 대기 · Outbox 미전송 확인', '큐에서 사라진 작업 재발행 (requeue)', 'Publisher 재시작']],
    [d => d.fingerprint.startsWith('k8s:Node/'), ['Node 상태 · kubelet 확인', 'cordon · drain 후 점검', 'Pod 재배치 · 서비스 회복 확인']],
    [d => d.target?.type === 'storage', ['사용량 상위 경로 확인', '보관 기간 지난 이미지 · 로그 정리', 'PVC 확장 검토']],
    [() => true, ['관련 로그 · 지표 확인', '담당자 판단으로 조치']],
  ];
  function recoveryFlow(d) {
    const steps = DEMO_RUNBOOKS.find(([match]) => match(d))[1], approved = ic.approved.has(d.id);
    const flow = [
      ['장애 확인', d.status === 'open' ? 'current' : 'done', d.acknowledged_at ? `확인 ${when(d.acknowledged_at)}` : d.status === 'resolved' ? '해결됨 (확인 없이)' : '확인 처리 대기'],
      ['원인 분석', d.suspected.length ? 'done' : 'current', d.suspected.length ? `규칙 기반 추정 ${d.suspected.length}건` : '추정 원인 없음'],
      ['복구 절차', 'demo', `Runbook ${steps.length}단계 · DEMO`],
      ['관리자 승인', 'demo', approved ? '승인 표시 · DEMO (실행 안 함)' : '승인 대기 · DEMO'],
      ['결과 확인', d.status === 'resolved' ? 'done' : 'pending', d.status === 'resolved' ? `해결 ${when(d.resolved_at)} · 아래 전후 지표` : '해결 전'],
    ];
    const approve = el('button', {type: 'button', className: 'secondary', textContent: approved ? '데모 승인 취소' : '승인 (데모 · 실행하지 않음)'});
    approve.setAttribute('aria-pressed', String(approved));
    approve.onclick = () => { approved ? ic.approved.delete(d.id) : ic.approved.add(d.id); renderIncident(); };
    return el('section', {className: 'ic-recovery'},
      el('h5', {}, '정책 복구 흐름 ', badge('DEMO', 'untyped')),
      el('ol', {className: 'ic-steps'}, ...flow.map(([title, state, note]) => { const li = el('li', {}, el('b', {textContent: title}), el('small', {textContent: note})); li.dataset.state = state; return li; })),
      el('details', {className: 'hr-more'}, el('summary', {textContent: '복구 절차 (DEMO Runbook)'}), el('ol', {}, ...steps.map(t => el('li', {textContent: t})))),
      el('div', {className: 'row'}, approve, el('small', {className: 'hint', textContent: '실제 복구 명령은 실행하지 않습니다. 팀원 복구 기능 연동 시 이 장애의 id · status 를 그대로 씁니다.'})));
  }

  function renderIncident() {
    const d = ic.detail, rel = d.related, imp = rel.impact || {}, logs = rel.logs || {};
    const actions = [linkButton('관련 화면 열기', ev => nav(d.target) || (ev.target.textContent = '열 수 없는 대상'))];
    if (d.status === 'open') { const ack = linkButton('확인 처리', () => acknowledge(ack)); actions.push(ack); }
    const impact = [...(d.impact.stages || []).map(stageName), ...(d.impact.pods || []), ...(d.impact.mounts || [])].join(', ') || '—';
    const kpiRow = (label, k) => [label, num(k?.throughput_per_min), num(k?.rabbitmq_ready, 0), secs(k?.oldest_wait_seconds, '—'), num(k?.window_failed, 0), secs(k?.e2e_p95_seconds, '—')];
    $('ic-detail').replaceChildren(
      el('h4', {textContent: `#${d.id} ${d.title}`}),
      el('div', {className: 'row'}, badge(...IC_STATUS[d.status]), badge(...SEV[d.severity]), ...actions),
      el('div', {className: 'ii-keyval'}, kv('발생', when(d.started_at)), kv('탐지', when(d.detected_at)), kv('확인', when(d.acknowledged_at)),
        kv('해결', when(d.resolved_at)), kv('지속', span(d.started_at, d.resolved_at)), kv('반복', `${d.occurrences}회`),
        kv('규칙', d.rules.join(', ')), kv('영향', impact)),
      el('div', {className: 'ic-cols'}, items('관측 사실', d.facts), items('추정 원인', d.suspected, '규칙 기반 추정입니다. 사실로 확인되지 않았습니다.'), items('미확인', d.unverified)),
      el('section', {className: 'ic-llm'}, el('h5', {}, 'LLM 분석 ', badge('팀원 연동 예정', '')),
        el('p', {className: 'hint', textContent: '분석 결과는 아직 표시하지 않습니다. 입력은 이 장애의 기록 · 타임라인 · 관련 로그(같은 상세 API)입니다.'})),
      recoveryFlow(d),
      el('h5', {textContent: '타임라인'}), table(['시각', '기록', '내용'], d.events.map(e => [when(e.at), IC_EVENT[e.kind] || e.kind, eventText(e)])),
      el('h5', {textContent: '장애 전후 지표 (Prometheus)'}),
      table(['시점', '처리 (건/분)', '큐', '최장 대기', '실패 (5분)', 'E2E p95'], [kpiRow('직전 (-60초)', imp.before),
        ['장애 중 최대', '—', num(imp.peak?.rabbitmq_ready, 0), secs(imp.peak?.oldest_wait_seconds, '—'), '—', '—'],
        imp.after ? kpiRow('회복 120초 뒤', imp.after) : ['회복 후', imp.after_note || '—', '', '', '', '']]),
      el('h5', {textContent: `관련 로그${logs.service ? ` · ${logs.service}` : ''}${logs.window_minutes ? ` · 발생 2분 전부터 ${logs.window_minutes}분` : ''}`}),
      logs.status !== 'ok' ? unavailable(logs, 'Loki') : logs.entries.length
        ? table(['시각', '수준', '내용'], logs.entries.slice(0, 30).map(x => [time(x.ts), x.level || '—', x.line.slice(0, 300)]))
        : el('p', {className: 'hint', textContent: '이 기간의 로그 없음'}));
  }
  const icPoll = poll(() => `/api/monitoring/incidents?status=${$('ic-status').value}`, () => 15000, body => { ic.list = body; renderIncidents(); applyIncidentSelection(); }, 'ic-updated');
  function applyIncidentSelection() {
    const want = take(['incident']);
    if (!want) return;
    selectIncident(want.id).then(() => { $('ic-detail').scrollIntoView({block: 'nearest'}); $('ic-detail').focus({preventScroll: true}); });
  }
  $('ic-status').addEventListener('change', () => icPoll.refresh());
  refreshers.incidents = () => icPoll.refresh();
  whenVisible($('incident-monitor'), [icPoll]);

  // 알림 내비게이션: 이미 불러온 데이터가 있으면 바로 적용 (없으면 다음 조회 성공 때 적용). 인프라는 infra-console.js 가 받는다
  document.addEventListener('zerodefect:select', () => {
    if (ic.list) applyIncidentSelection();
    if (pl.body) applyStageSelection();
    applyLogSelection();
  });
})();
