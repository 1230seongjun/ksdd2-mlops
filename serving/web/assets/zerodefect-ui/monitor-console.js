// 모니터링 운영 콘솔. 관리자: 파이프라인 · 인프라 · 리소스 · 토폴로지 · 장애 기록 · 로그 · 시계열 분석(Grafana 단일 대시보드).
// 작업자: 배정 라인 현황 (Grafana iframe 대신 /api/lines — 서버가 배정 라인만 돌려준다). 보이는 보기의 조회만 돈다.
// 모니터링 탭을 처음 열 때 불러온다 (session.js LAZY). 공통 렌더링은 console-ui.js.
// 조회 주기 = 실제 갱신 주기: 파이프라인 10초(overview 캐시 5초), K8s 오브젝트 10초(API 캐시 10초),
// 자원 · 트래픽 · 저장 공간 15초(스크레이프 15초), 로그 15초, Grafana 30초. 보기가 숨겨지거나 탭이 비활성이면 멈춘다.
(() => {
  if (!window.ZeroDefectQuery || !window.ZeroDefectUI) return;
  const {NA, $, el, badge, kv, num, bytes, rate, cores, secs, pct, age, time, when, failed, sourceBadge, unavailable, table, whenVisible} = ZeroDefectUI;
  const take = types => window.ZeroDefectNav?.take(types);
  const HEALTH = {running: ['정상', 'normal'], not_ready: ['준비 안 됨', 'untyped'], pending: ['대기', 'untyped'], crashloop: ['재시작 반복', 'defect'], failed: ['실패', 'defect'], succeeded: ['완료', '']};
  const STATUS = {normal: ['정상', 'normal'], delayed: ['지연', 'untyped'], failed: ['장애', 'defect'], unavailable: ['미수집', ''], disconnected: ['미연결', '']};
  const COMPONENT = {'defectcatch-api': 'API', 'model-server': '모델 서버', 'inspection-consumer': 'Consumer', 'inspection-publisher': 'Publisher',
                     'rabbitmq': 'RabbitMQ', 'loki': 'Loki (로그 저장)', 'alloy': 'Alloy (로그 수집)'};
  const refreshers = {};
  const poll = (url, interval, success, status) => ZeroDefectQuery.poll({read: s => ZeroDefectQuery.json(url(), {signal: s}), interval,
    success, failure(e) { if (status) $(status).textContent = failed(e); }});
  for (const button of document.querySelectorAll('#panel-monitor [data-refresh]')) button.addEventListener('click', () => refreshers[button.dataset.refresh]?.());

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
  const pl = {body: null, selected: null, logs: new Map()};

  function kpi(label, value, note, tone) {   // tone '' = 값 없음(흐리게), undefined = 기본
    const strong = el('strong', {textContent: value});
    if (value === NA) tone = '';
    if (tone != null) strong.dataset.tone = tone;
    return el('div', {className: 'hr-metric'}, el('small', {textContent: label}), strong, el('small', {textContent: note}));
  }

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
      kpi(`접수량 (${k.window_minutes}분)`, num(k.submitted, 0), `${num(k.intake_per_min)}건/분`),
      kpi(`처리 완료 (${k.window_minutes}분)`, num(k.completed, 0), `${num(k.throughput_per_min)}건/분`),
      kpi('큐 대기', num(k.queue_ready, 0), `처리 중 ${num(k.queue_unacked, 0)}`, k.queue_ready > 100 ? 'untyped' : undefined),
      kpi('최장 대기', k.oldest_wait_seconds === 0 ? '대기 없음' : secs(k.oldest_wait_seconds), '아직 끝나지 않은 작업', k.oldest_wait_seconds > 60 ? 'defect' : undefined),
      kpi(`실패율 (${k.window_minutes}분)`, pct(k.failure_rate, 1, '처리 없음'), `실패 ${num(k.failed, 0)}건`, k.failure_rate == null ? '' : k.failure_rate > 0.2 ? 'defect' : undefined),
      kpi('E2E 지연 p95', secs(k.e2e_p95_seconds, '완료 없음'), `p50 ${secs(k.e2e_p50_seconds, '—')}`, k.e2e_p95_seconds == null ? '' : undefined));
    $('pl-flow').replaceChildren(...p.stages.map(s => {
      const [label, tone] = STATUS[s.status], key = KEY_METRIC[s.id], [name, fmt] = METRIC[key];
      const button = el('button', {type: 'button', className: 'pl-stage'},
        el('span', {className: 'pl-stage-head'}, el('b', {textContent: s.label}), badge(label, tone)),
        el('small', {textContent: `${name} ${fmt(s.metrics[key])}`}),
        s.suspect ? badge('병목 의심 (추정)', 'defect') : s.impacted ? el('small', {className: 'hint', textContent: '앞 단계 영향 가능'}) : '');
      button.dataset.status = s.status;
      button.dataset.stage = s.id;
      button.setAttribute('aria-pressed', String(pl.selected === s.id));
      button.setAttribute('aria-label', `${s.label}: ${label}${s.suspect ? ', 병목 의심' : ''}`);
      button.onclick = () => selectStage(s.id);
      return el('li', {}, button);
    }));
    renderStage();
  }

  function selectStage(id) {
    pl.selected = id;
    for (const b of $('pl-flow').querySelectorAll('.pl-stage')) b.setAttribute('aria-pressed', String(b.dataset.stage === id));
    renderStage();
    loadStageLogs(id);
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
    const logs = pl.logs.get(id);
    box.replaceChildren(
      el('h4', {}, `${s.label} `, badge(label, tone), s.suspect ? badge('병목 의심 (추정)', 'defect') : ''),
      s.reasons.length ? el('ul', {className: 'sm-alert-list'}, ...s.reasons.map(r => el('li', {textContent: r})))
        : el('p', {className: 'hint', textContent: s.status === 'normal' ? '이상 징후 없음 (아래 지표 근거)' : '근거 지표 없음'}),
      table(['지표', '값'], Object.entries(s.metrics).map(([k, v]) => [METRIC[k]?.[0] ?? k, (METRIC[k]?.[1] ?? num)(v)])),
      el('h4', {textContent: '수집 대상 · 프로세스 자원'}),
      s.targets.length ? table(['인스턴스', '상태', 'CPU', '메모리(RSS)', '오류'], s.targets.map(t => ({problem: t.health !== 'up', cells: [
        t.instance, badge(t.health === 'up' ? '수집 중' : '수집 실패', t.health === 'up' ? 'normal' : 'defect'), cores(cpu[t.instance]), bytes(mem[t.instance]), t.last_error || '—']})))
        : el('p', {className: 'hint', textContent: '전용 수집 대상 없음: 공유 DB 지표(Publisher 가 수집)로 판단합니다.'}),
      el('p', {className: 'hint', textContent: `발생 중 경보: ${s.alerts.join(', ') || '없음'} · K8s 앱: ${s.app} (인프라 · 리소스 보기에서 검색)`}),
      el('h4', {textContent: '최근 오류 로그 (1시간)'}),
      !logs ? el('p', {className: 'hint', textContent: '불러오는 중'}) : logs.status !== 'ok' ? unavailable(logs)
        : logs.entries.length ? el('ul', {className: 'sm-alert-list'}, ...logs.entries.map(e => el('li', {}, el('small', {className: 'hint', textContent: `${time(e.ts)} ${e.service} `}), e.line.trimEnd().slice(0, 300))))
        : el('p', {className: 'hint', textContent: logs.service ? `오류 로그 없음 (${logs.service})` : '이 단계의 서비스 로그가 수집되지 않습니다.'}));
  }

  async function loadStageLogs(id) {
    const s = pl.body?.pipeline?.stages?.find(x => x.id === id);
    if (!s) return;
    pl.logs.delete(id);
    try {   // Loki 서비스 이름은 환경마다 다르다 (DEV 컨테이너 · K8s 앱): 후보 중 실제 있는 것
      const query = service => ZeroDefectQuery.json(`/api/monitoring/logs?${new URLSearchParams({service, level: 'error', minutes: '60', limit: '20'})}`);
      let body = await query(s.logs[0]);
      const found = body.services?.find(x => s.logs.includes(x));
      if (found && found !== s.logs[0]) body = await query(found);
      pl.logs.set(id, {...body, service: found});
    } catch (e) { pl.logs.set(id, {status: 'unavailable', reason: failed(e)}); }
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

  // ------------------------------------------------------------------ 인프라 · 리소스 (수집 대상 · 저장 공간 · Node · Pod · 오브젝트)
  const rm = {inv: null, res: null, selected: null, notice: null};
  const rmFilters = () => ({q: $('rm-search').value.trim().toLowerCase(), state: $('rm-state').value, node: $('rm-node').value});
  const usageCell = ratio => {
    const m = el('meter', {min: 0, max: 1, low: 0.8, high: 0.9, optimum: 0, value: ratio ?? 0});
    m.setAttribute('aria-label', `사용률 ${pct(ratio)}`);
    return el('span', {className: 'rm-usage'}, m, ` ${pct(ratio)}`);
  };

  function renderTargets(prom) {
    if (!prom || prom.source?.status !== 'ok') { $('rm-targets').replaceChildren(unavailable(prom?.source || {}, 'Prometheus 미연결')); return; }
    $('rm-targets').replaceChildren(table(['구성 요소', '상태', '마지막 수집', '오류'], prom.targets.map(t => ({problem: t.health !== 'up', cells: [
      COMPONENT[t.job] || t.job, badge(t.health === 'up' ? '수집 중' : t.health === 'down' ? '수집 실패' : '확인 중', t.health === 'up' ? 'normal' : 'defect'),
      time(t.last_scrape), t.last_error || '—']}))));
  }

  function renderStorage(st) {
    const fs = st?.filesystem, pvc = st?.pvc;
    $('rm-storage').replaceChildren(
      fs?.status === 'ok' ? table(['위치 (같은 파일시스템은 한 줄)', '전체', '사용', '가용', '사용률'], fs.filesystems.map(f => ({problem: f.used_ratio >= 0.9, cells: [
        f.mounts.join(', '), bytes(f.total_bytes), bytes(f.used_bytes), bytes(f.available_bytes), usageCell(f.used_ratio)]}))) : unavailable(fs || {}),
      el('p', {className: 'hint', textContent: `출처: ${fs?.source || NA}. 같은 장치(st_dev)에 있는 경로는 한 번만 셉니다.`}),
      pvc?.status === 'ok' ? table(['PVC', '전체', '사용', '가용', '사용률'], pvc.pvcs.map(v => {
        const r = v.used_bytes != null && v.capacity_bytes ? v.used_bytes / v.capacity_bytes : null;
        return {problem: r >= 0.9, cells: [v.name, bytes(v.capacity_bytes), bytes(v.used_bytes), bytes(v.available_bytes), usageCell(r)]};
      })) : el('p', {className: 'hint'}, 'PVC 사용량 ', badge(pvc?.status === 'disconnected' ? '미연결' : NA, pvc?.status === 'disconnected' ? '' : 'defect'), ` ${pvc?.reason || ''}`));
  }

  function renderDev(inv, res) {   // DEV · 미연결 · 인증 실패 · 수집 실패: Node/Pod 대신 프로세스 자원과 Pod 공유 네트워크
    const net = res?.pod_network, proc = res?.prometheus?.process || {}, key = x => `${x.labels.job}|${x.labels.instance}`;
    const cpuOf = Object.fromEntries((proc.process_cpu_cores || []).map(x => [key(x), x.value]));
    const procRows = (proc.process_memory_bytes || []).map(x => [COMPONENT[x.labels.job] || x.labels.job, cores(cpuOf[key(x)]), bytes(x.value)])
      .concat((proc.rabbitmq_memory_bytes || []).map(r => ['RabbitMQ', NA, bytes(r.value)]));
    const netRows = net?.status === 'ok' ? net.interfaces.map(i => [i.interface, i.scope === 'internal' ? 'Pod 안 (컨테이너 간)' : 'Pod 밖',
      i.rx_bps == null ? '다음 측정 후 표시' : rate(i.rx_bps), i.tx_bps == null ? '다음 측정 후 표시' : rate(i.tx_bps), bytes(i.rx_total_bytes), bytes(i.tx_total_bytes)]) : [];
    $('rm-nodes-title').textContent = 'Node · Pod';
    $('rm-nodes').replaceChildren(unavailable(inv || {}, inv ? null : '조회 전'),
      el('p', {className: 'hint', textContent: 'Node · Pod · Service · PVC · HPA · Event 는 Kubernetes API 에 연결되면 표시됩니다.'}));
    $('rm-pods-title').textContent = 'DEV 자원 (Podman)';
    $('rm-pods').replaceChildren(
      el('h4', {textContent: '프로세스 자원'}), procRows.length ? table(['구성 요소', 'CPU', '메모리(RSS)'], procRows) : unavailable({reason: '자원 지표 없음'}),
      el('p', {className: 'hint', textContent: '출처: Prometheus process_* (프로세스 기준, 컨테이너 cgroup 사용량 아님)'}),
      el('h4', {textContent: 'Pod 공유 네트워크 (ksdd2 Pod 전체)'}), netRows.length ? table(['인터페이스', '구분', '수신 속도', '송신 속도', '누적 수신', '누적 송신'], netRows) : unavailable(net || {}),
      el('p', {className: 'hint', textContent: `출처: ${net?.source || NA}${net?.interval_seconds ? ` · ${net.interval_seconds}초 간격` : ''}. 컨테이너가 네트워크 네임스페이스를 공유하므로 컨테이너별 트래픽이 아닙니다.`}));
    $('rm-objects').replaceChildren();
    if (rm.notice) $('rm-detail').replaceChildren(el('h4', {textContent: '상세'}), el('p', {className: 'hint', textContent: rm.notice}));
  }

  function renderResources() {
    const inv = rm.inv, res = rm.res;
    $('rm-sources').replaceChildren(sourceBadge('Prometheus', res?.prometheus?.source), sourceBadge('Kubernetes API', inv),
      sourceBadge('Metrics API', res?.usage), sourceBadge('트래픽', res?.traffic));
    renderTargets(res?.prometheus);
    renderStorage(res?.storage);
    $('rm-filter').hidden = inv?.status !== 'ok';
    if (inv?.status !== 'ok') { renderDev(inv, res); return; }
    $('rm-nodes-title').textContent = 'Node';
    const {q, state, node} = rmFilters();
    const nodeSelect = $('rm-node'), names = inv.nodes.map(n => n.name);
    if ([...nodeSelect.options].slice(1).map(o => o.value).join() !== names.join()) {
      nodeSelect.replaceChildren(new Option('전체 Node', ''), ...names.map(n => new Option(n, n)));
      nodeSelect.value = names.includes(node) ? node : '';
    }
    const usage = res?.usage?.status === 'ok' ? res.usage : null, traffic = res?.traffic;
    const podCount = Object.fromEntries(names.map(n => [n, inv.pods.filter(p => p.node === n).length]));
    const nodes = inv.nodes.filter(n => (!q || n.name.toLowerCase().includes(q)) && (!node || n.name === node));
    $('rm-nodes').replaceChildren(table(['Node', '상태', '역할', 'CPU 사용 / 할당', '메모리 사용 / 할당', '수신', '송신', 'Pod'], nodes.map(n => {
      const u = usage?.nodes?.[n.name], t = traffic?.nodes?.[n.name], problem = !n.ready || n.pressure.length > 0;
      return {kind: 'node', item: n, key: `node/${n.name}`, problem, selected: rm.selected?.kind === 'node' && rm.selected.name === n.name, cells: [
        n.name, badge(!n.ready ? 'NotReady' : n.pressure.length ? n.pressure.join(',') : n.unschedulable ? '스케줄 중지' : 'Ready', problem ? 'defect' : n.unschedulable ? 'untyped' : 'normal'),
        n.roles.join(','), `${u ? cores(u.cpu_cores) : NA} / ${n.allocatable.cpu ?? '—'}`, `${u ? bytes(u.memory_bytes) : NA} / ${n.allocatable.memory ?? '—'}`,
        rate(t?.rx_bps), rate(t?.tx_bps), String(podCount[n.name] ?? 0)]};
    }), r => { rm.selected = {kind: 'node', name: r.item.name}; $('rm-node').value = r.item.name; renderResources(); }));
    const pods = inv.pods.filter(p => (!q || [p.name, p.app, p.node].some(v => v && v.toLowerCase().includes(q))) && (!state || p.health === state) && (!node || p.node === node));
    $('rm-pods-title').textContent = `Pod (${pods.length} / ${inv.pods.length})`;
    $('rm-pods').replaceChildren(table(['Pod', '앱', 'Node', '상태', '준비', '재시작', 'CPU', '메모리', '수신', '송신'], pods.map(p => {
      const u = usage?.pods?.[p.name], t = traffic?.pods?.[`${p.namespace}/${p.name}`], [label, tone] = HEALTH[p.health] || [p.health, ''];
      return {kind: 'pod', item: p, key: `pod/${p.name}`, problem: ['crashloop', 'failed', 'not_ready'].includes(p.health), selected: rm.selected?.kind === 'pod' && rm.selected.name === p.name, cells: [
        p.name, p.app || '—', p.node || '미배치', badge(p.reason && p.health !== 'running' ? `${label} · ${p.reason}` : label, tone),
        p.ready, String(p.restarts), u ? cores(u.cpu_cores) : NA, u ? bytes(u.memory_bytes) : NA, rate(t?.rx_bps), rate(t?.tx_bps)]};
    }), r => { rm.selected = {kind: 'pod', name: r.item.name}; renderResources(); $('rm-detail').focus({preventScroll: true}); }));
    renderObjects(inv);
    renderDetail();
  }

  function renderObjects(inv) {
    const section = (title, count, content, open) => el('details', {className: 'hr-more', open: !!open}, el('summary', {textContent: `${title} (${count})`}), content);
    const warn = inv.events.filter(e => e.type === 'Warning');
    $('rm-objects').replaceChildren(
      section('워크로드 · Replica', inv.workloads.length, table(['종류', '이름', '준비 / 목표', '업데이트', '현재 ReplicaSet'], inv.workloads.map(w => ({problem: w.ready < w.desired, cells: [
        w.kind, w.name, badge(`${w.ready} / ${w.desired}`, w.ready >= w.desired ? 'normal' : 'defect'), String(w.updated),
        inv.replicasets.filter(r => r.owner === w.name).map(r => `${r.name} (${r.ready}/${r.desired})`).join(', ') || '—']})))),
      section('Service · EndpointSlice', inv.services.length, table(['Service', '유형', 'Cluster IP', '포트', '준비 endpoint'], inv.services.map(s => ({problem: Object.keys(s.selector).length && !s.ready_endpoints, cells: [
        s.name, s.type, s.cluster_ip || '—', s.ports.join(', '), badge(`${s.ready_endpoints} / ${s.endpoints.length}`, s.ready_endpoints ? 'normal' : Object.keys(s.selector).length ? 'defect' : '')]})))),
      section('PVC', inv.pvcs.length, table(['PVC', '상태', '용량', '요청', 'StorageClass', '접근'], inv.pvcs.map(p => ({problem: p.phase !== 'Bound', cells: [
        p.name, badge(p.phase || '—', p.phase === 'Bound' ? 'normal' : 'defect'), p.capacity || '—', p.requested || '—', p.storage_class || '—', p.access_modes.join(',')]})))),
      section('HPA', inv.hpa.length, table(['HPA', '대상', '현재 / 희망', '범위', 'CPU'], inv.hpa.map(h => [
        h.name, h.target, `${h.current ?? '—'} / ${h.desired ?? '—'}`, `${h.min}~${h.max}`, h.cpu_utilization == null ? NA : `${h.cpu_utilization}%`]))),
      section(`이벤트 · 경고 ${warn.length}`, inv.events.length, table(['시각', '유형', '대상', '사유', '횟수', '메시지'], inv.events.map(e => ({problem: e.type === 'Warning', cells: [
        time(e.last_seen), badge(e.type, e.type === 'Warning' ? 'defect' : ''), e.object, e.reason || '—', String(e.count), e.message || '']}))), warn.length > 0),
      ...Object.keys(inv.errors || {}).length ? [el('p', {className: 'hint', textContent: `권한 또는 API 오류로 수집 불가: ${Object.entries(inv.errors).map(([k, v]) => `${k}(${v})`).join(', ')}`})] : [],
    );
  }

  function renderDetail() {
    const box = $('rm-detail'), sel = rm.selected, inv = rm.inv;
    if (!sel || !inv) return;
    const kind = sel.kind === 'pod' ? 'Pod' : 'Node';
    const item = (sel.kind === 'pod' ? inv.pods : inv.nodes).find(x => x.name === sel.name);
    if (!item) { box.replaceChildren(el('h4', {textContent: '상세'}), el('p', {className: 'hint', textContent: `${kind} ${sel.name} 을(를) 찾을 수 없습니다 (삭제됐거나 교체됨).`})); return; }
    const events = inv.events.filter(e => e.object === `${kind}/${sel.name}`);
    const eventList = events.length ? el('ul', {className: 'sm-alert-list'}, ...events.slice(0, 8).map(e => el('li', {}, badge(e.type, e.type === 'Warning' ? 'defect' : ''), ` ${e.reason}: ${e.message}`)))
      : el('p', {className: 'hint', textContent: '관련 이벤트 없음'});
    if (sel.kind === 'pod') {
      const p = item;
      box.replaceChildren(el('h4', {textContent: `Pod ${p.name}`}),
        el('div', {className: 'ii-keyval'}, kv('Node', p.node), kv('Pod IP', p.pod_ip), kv('소유', p.owner ? `${p.owner.kind}/${p.owner.name}` : null),
          kv('상태', `${p.phase}${p.reason ? ' · ' + p.reason : ''}`), kv('실행 시간', age(p.age_seconds)), kv('스케줄', p.unschedulable_reason || '배치됨')),
        el('h4', {textContent: '컨테이너'}),
        table(['이름', '상태', '준비', '재시작', '마지막 종료'], p.containers.map(c => ({problem: !c.ready, cells: [c.name, `${c.state}${c.reason ? ' · ' + c.reason : ''}`, c.ready ? '예' : '아니오', String(c.restarts), c.last_terminated_reason || '—']}))),
        el('h4', {textContent: '이벤트'}), eventList);
    } else {
      const n = item;
      box.replaceChildren(el('h4', {textContent: `Node ${n.name}`}),
        el('div', {className: 'ii-keyval'}, kv('상태', n.ready ? 'Ready' : 'NotReady'), kv('압박', n.pressure.join(', ') || '없음'), kv('내부 IP', n.internal_ip),
          kv('kubelet', n.kubelet), kv('OS', n.os_image), kv('용량 CPU · 메모리 · Pod', `${n.capacity.cpu} · ${n.capacity.memory} · ${n.capacity.pods}`)),
        el('h4', {textContent: `배치된 Pod (${inv.pods.filter(p => p.node === n.name).length})`}),
        el('p', {className: 'hint', textContent: 'Pod 표가 이 Node 로 걸러졌습니다.'}),
        el('h4', {textContent: '이벤트'}), eventList);
    }
  }

  function applyInfraSelection() {
    const want = take(['node', 'pod', 'storage']);
    if (!want) return;
    if (want.type === 'storage') { const s = $('rm-storage-section'); s.scrollIntoView({block: 'start'}); s.focus({preventScroll: true}); return; }
    rm.notice = null;
    if (rm.inv?.status !== 'ok') { rm.notice = `${want.type === 'pod' ? 'Pod' : 'Node'} ${want.id}: Kubernetes API ${rm.inv?.reason || '미연결'} — 대상을 표시할 수 없습니다.`; return; }
    rm.selected = {kind: want.type, name: want.id};
    if (want.type === 'node') $('rm-node').value = want.id;
    requestAnimationFrame(() => document.querySelector(`#infra-monitor tr[data-key="${CSS.escape(`${want.type}/${want.id}`)}"]`)?.scrollIntoView({block: 'center'}));
  }

  const rmInv = poll(() => '/api/monitoring/kubernetes', () => 10000, body => {
    rm.inv = body; applyInfraSelection(); renderResources();
    $('rm-updated').textContent = `오브젝트 ${time(body.generated_at)} · 10초 / 자원 · 저장 공간 15초`;
  }, 'rm-updated');
  const rmRes = poll(() => '/api/monitoring/resources', () => 15000, body => { rm.res = body; renderResources(); });
  // ------------------------------------------------------------------ 가용성 (TX25 SPOF · N-1, TX26 변화 · 복구 시간)
  const RISK = {spof: ['SPOF', 'defect'], warn: ['주의', 'untyped'], ok: ['이상 없음', 'normal']};
  const PLACEMENT = {hard: '노드 분산 (필수)', soft: '노드 분산 (선호)', none: '분산 설정 없음'};
  const at = s => s == null ? '—' : time(s * 1000);
  const kpiLine = k => k ? `처리 ${num(k.throughput_per_min)}건/분 · 큐 ${num(k.rabbitmq_ready, 0)} · 최장 대기 ${secs(k.oldest_wait_seconds, '—')}` : '—';
  function renderResilience(body) {
    const sp = body.spof, n1 = body.n_minus_1;
    $('rm-spof').replaceChildren(sp.status !== 'ok' ? unavailable(sp, 'SPOF 분석 · 미연결')
      : el('div', {},
        el('p', {className: 'hint', textContent: `SPOF ${sp.summary.spof} · 주의 ${sp.summary.warn} · 이상 없음 ${sp.summary.ok} (출처: ${sp.source})`}),
        table(['워크로드', '위험', '복제본', '배치', 'PDB', 'Ready Pod 노드', '근거'], sp.workloads.map(w => ({problem: w.level === 'spof', cells: [
          `${w.kind} ${w.name}`, badge(...RISK[w.level]), w.replicas.max ? `${w.replicas.min}~${w.replicas.max} (HPA)` : String(w.replicas.min),
          PLACEMENT[w.placement], w.pdb || '없음', w.nodes ? w.nodes.join(', ') || '없음' : '—',
          w.findings.length ? el('ul', {className: 'sm-alert-list'}, ...w.findings.map(f => el('li', {}, `${f.text} `, el('small', {className: 'hint', textContent: `(${f.basis})`})))) : '—']}))),
        n1.status === 'ok' ? table(['N-1 시나리오 (추정)', '옮겨야 할 요청 CPU · 메모리', '남는 여유 CPU · 메모리', '판정'], n1.scenarios.map(s => ({problem: s.fits.cpu === false || s.fits.memory === false, cells: [
          s.name, `${cores(s.need.cpu)} · ${bytes(s.need.memory)}`, `${cores(s.left.cpu)} · ${bytes(s.left.memory)}`,
          s.fits.cpu === false || s.fits.memory === false ? badge('부족', 'defect') : s.fits.cpu == null || s.fits.memory == null ? badge('일부 미확인', '') : badge('수용 가능', 'normal')]})))
          : unavailable(n1, 'N-1 · 미계산')));
    if (body.quorum?.length) $('rm-spof').append(el('h5', {textContent: '합의 · 장애 격리'}),
      table(['구성 요소', '위험', '근거', '장애 영향 · 격리'], body.quorum.map(q => [q.component,
        badge(...(RISK[q.level] || ['미확인', ''])), q.basis || '미확인',
        [q.impact, q.split_brain].filter(Boolean).join(' · ')])));
    const rows = [
      ...body.ongoing.map(r => ({problem: true, cells: [`${r.kind} ${r.object}`, r.stage || '—', at(r.failed_at), badge('진행 중', 'defect'), secs(r.seconds), '—',
        kpiLine(r.impact?.before), `최대 큐 ${num(r.impact?.peak?.rabbitmq_ready, 0)} · 최장 대기 ${secs(r.impact?.peak?.oldest_wait_seconds, '—')}`, '—']})),
      ...body.recovered.slice().reverse().map(r => ({cells: [`${r.kind} ${r.object}`, r.stage || '—', at(r.failed_at), at(r.recovered_at), secs(r.seconds), r.by + (r.replacement ? ` → ${r.replacement}` : ''),
        kpiLine(r.impact?.before), `최대 큐 ${num(r.impact?.peak?.rabbitmq_ready, 0)} · 최장 대기 ${secs(r.impact?.peak?.oldest_wait_seconds, '—')}`,
        r.impact?.after ? kpiLine(r.impact.after) : r.impact?.after_note || '—']})),
    ];
    $('rm-recovery').replaceChildren(el('h5', {textContent: `최근 ${Math.round(body.window_seconds / 60)}분 장애 · 복구`}),
      rows.length ? table(['대상', '단계', '장애', '회복', '소요', '복구 주체', '직전', '장애 중 최대', '회복 후'], rows)
        : el('p', {className: 'hint', textContent: `기록된 장애 없음 (변화 ${body.changes.length}건 · ${body.tracking})`}));
  }
  const rmRel = poll(() => '/api/monitoring/resilience', () => 15000, renderResilience);
  refreshers.infra = () => { rmInv.refresh(); rmRes.refresh(); rmRel.refresh(); };
  for (const id of ['rm-search', 'rm-state', 'rm-node']) $(id).addEventListener('input', renderResources);
  $('rm-filter').addEventListener('submit', e => e.preventDefault());
  whenVisible($('infra-monitor'), [rmInv, rmRes, rmRel]);

  // ------------------------------------------------------------------ 토폴로지
  let tpFocus = null;
  function renderTopology(body) {
    const g = body.graph, hubble = body.hubble, out = $('tp-body');
    const want = take(['topology']);
    if (want) tpFocus = want.id;
    const sources = el('div', {className: 'rm-sources'}, sourceBadge('Kubernetes API', g), sourceBadge('Hubble Flow', hubble));
    if (g.status !== 'ok') { out.replaceChildren(sources, tpFocus ? el('p', {className: 'hint', textContent: `${tpFocus}: Kubernetes 에 연결되지 않아 토폴로지를 표시할 수 없습니다.`}) : ''); return; }
    const byId = Object.fromEntries(g.nodes.map(n => [n.id, n]));
    const chip = n => { const c = el('span', {className: 'tp-chip', textContent: n.app ? `${n.app} · ${n.label.split('-').slice(-1)}` : n.label, title: n.problem ? `${n.label}: ${n.problem}` : n.label});
      c.dataset.id = n.id; if (n.problem) c.dataset.problem = 'true'; if (n.id === tpFocus) c.classList.add('tp-hl'); return c; };
    const columns = g.nodes.filter(n => n.kind === 'Node').map(node => {
      const pods = g.edges.filter(e => e.type === 'placement' && e.from === node.id).map(e => byId[e.to]).filter(Boolean);
      const col = el('section', {className: 'tp-node'}, el('h4', {textContent: node.label}), ...pods.map(chip));
      if (node.problem) col.dataset.problem = 'true';
      return col;
    });
    const unplaced = g.nodes.filter(n => n.kind === 'Pod' && !n.node);
    if (unplaced.length) { const col = el('section', {className: 'tp-node'}, el('h4', {textContent: '미배치 Pod'}), ...unplaced.map(chip)); col.dataset.problem = 'true'; columns.push(col); }
    const highlight = (ids, on) => { for (const c of out.querySelectorAll('.tp-chip')) c.classList.toggle('tp-hl', on && ids.includes(c.dataset.id)); };
    const services = g.nodes.filter(n => n.kind === 'Service').map(s => {
      const eps = g.edges.filter(e => e.type === 'endpointslice' && e.from === s.id);
      const row = el('li', {tabIndex: 0}, el('b', {textContent: s.label}), ' ', badge(`${eps.filter(e => e.ready).length}/${eps.length} endpoint`, s.problem ? 'defect' : 'normal'),
        el('span', {className: 'tp-dashed', textContent: ' ⇢ '}), eps.map(e => byId[e.to]?.label || e.to).join(', ') || '연결 Pod 없음');
      if (s.problem) row.dataset.problem = 'true';
      const ids = eps.map(e => e.to);
      row.onmouseenter = row.onfocus = () => highlight(ids, true);
      row.onmouseleave = row.onblur = () => highlight(ids, false);
      return row;
    });
    const flows = g.edges.filter(e => e.type === 'hubble_flow' || e.type === 'hubble_drop');
    out.replaceChildren(sources,
      tpFocus && !byId[tpFocus] ? el('p', {className: 'hint', textContent: `${tpFocus} 을(를) 찾을 수 없습니다 (삭제됐거나 교체됨).`}) : '',
      g.problems.length ? el('ul', {className: 'sm-alert-list'}, ...g.problems.map(p => el('li', {}, badge(p.kind, 'defect'), ` ${p.label}: ${p.problem}`))) : el('p', {}, badge('장애 리소스 없음', 'normal')),
      el('h4', {textContent: 'Node 배치'}), el('div', {className: 'tp-grid'}, ...columns),
      el('h4', {textContent: 'Service → Pod (EndpointSlice, 설정상 연결)'}), el('ul', {className: 'tp-services'}, ...services),
      el('h4', {textContent: '실제 통신 (Hubble Flow)'}),
      hubble.status !== 'ok' ? unavailable(hubble)
        : table(['출발', '도착', '판정', '초당 흐름'], flows.map(f => ({problem: f.type === 'hubble_drop' || f.verdict === 'DROPPED', cells: [
          f.from.replace('workload/', ''), f.to.replace('workload/', ''), f.type === 'hubble_drop' ? badge(`차단 · ${f.reason}`, 'defect') : badge(f.verdict, f.verdict === 'FORWARDED' ? 'normal' : 'defect'), num(f.rate, 2)]}))));
    if (want) out.querySelector('.tp-hl')?.scrollIntoView({block: 'center'});
  }
  const tp = poll(() => '/api/monitoring/topology', () => 10000, body => { renderTopology(body); $('tp-updated').textContent = `${time(body.generated_at)} · 10초`; }, 'tp-updated');
  whenVisible($('topology-monitor'), [tp]);

  // ------------------------------------------------------------------ 로그 (Alloy · Loki. Incident 상세 · 이후 LLM 분석도 같은 /api/monitoring/logs)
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
  const lg = poll(logUrl, () => $('lg-auto').checked ? 15000 : 0, body => { renderLogs(body); $('lg-updated').textContent = `${time(Date.now())} 조회`; }, 'lg-updated');
  // 조건이 바뀌면 진행 중인 요청을 버리고 새 조건으로 다시 조회 (refresh 는 요청 중이면 무시되므로 stop → start)
  const reload = () => { const sec = $('log-monitor'); if (!sec.hidden && !sec.closest('[hidden]')) { lg.stop(); lg.start(); } };
  let typing;
  for (const id of ['lg-service', 'lg-level', 'lg-minutes', 'lg-auto']) $(id).addEventListener('change', reload);
  $('lg-text').addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(reload, 400); });
  $('lg-filter').addEventListener('submit', e => { e.preventDefault(); reload(); });
  whenVisible($('log-monitor'), [lg]);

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
        textContent: `${time(r.created_at)} · ${r.line} · ${r.filename.split('/').pop()}`, onclick: () => window.ZeroDefectNav?.go({tab: 'inspect', type: 'inspection', id: r.id, filename: r.filename})})))
        : [el('li', {className: 'hint', textContent: '검토 대기 검사가 없습니다.'})]));
    }});
  $('wm-refresh').addEventListener('click', () => wm.refresh());
  whenVisible($('worker-monitor'), [wm]);

  // ------------------------------------------------------------------ 시계열 분석: 단일 Grafana 대시보드 (session.js 가 보기를 열 때만 src 를 붙이고 떠나면 뗀다)
  const frame = $('monitor-dashboard');
  $('grafana-dashboard').addEventListener('change', e => { frame.dataset.src = e.target.value; frame.src = e.target.value; });

  // 알림 내비게이션: 이미 불러온 데이터가 있으면 바로 적용 (없으면 다음 조회 성공 때 적용)
  // ------------------------------------------------------------------ 장애 기록 (TX27)
  const SEV = {critical: ['심각', 'defect'], warning: ['경고', 'untyped']};
  const IC_STATUS = {open: ['진행 중', 'defect'], acknowledged: ['확인함', 'untyped'], resolved: ['해결', 'normal']};
  const IC_EVENT = {opened: '발생 기록', repeated: '관련 경보 추가', escalated: '심각도 상승', acknowledged: '확인 처리', resolved: '해결', reopened: '재발 (다시 열림)', change: '변화', recovery: '정책 복구', note: '개선 기록'};
  const ic = {list: null, selected: null, detail: null};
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
  const eventText = e => e.kind === 'recovery' ? `${e.detail.runbook} · ${e.detail.phase} · ${e.detail.recovered ?? e.detail.ok ?? ''}`
    : e.kind === 'note' ? Object.entries(e.detail.dmaic || {}).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join(' · ')
    : e.kind === 'change' ? `${e.detail.kind} ${e.detail.object}: ${e.detail.from ?? '—'} → ${e.detail.to}`
    : e.detail.rules ? e.detail.rules.join(', ') : e.detail.severity || e.detail.reason || '';
  async function saveIncident(button, path, body) {
    button.disabled = true;
    try {
      const res = await fetch(`/api/monitoring/incidents/${ic.detail.id}/${path}`, {method: 'POST',
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
      const result = await res.json();
      if (!res.ok || result.ok === false) throw new Error(typeof result.detail === 'string' ? result.detail : `실행 실패 (${res.status})`);
      await selectIncident(String(ic.detail.id)); icPoll.refresh(); qualityPoll.refresh();
    } catch (e) { button.disabled = false; button.textContent = e.message; }
  }
  function recoveryControls(d) {
    return el('section', {}, el('h5', {textContent: '정책 복구'}), ...(d.recovery?.runbooks || []).map(r => {
      const approve = el('input', {type: 'checkbox', disabled: !r.ready});
      const button = el('button', {type: 'button', textContent: '복구 실행', disabled: true});
      approve.onchange = () => { button.disabled = !approve.checked; };
      button.onclick = () => saveIncident(button, 'recovery', {runbook: r.id, confirm: approve.checked, recommended_by: 'operator'});
      return el('details', {}, el('summary', {textContent: r.title}),
        el('ol', {}, ...r.steps.map(step => el('li', {textContent: step}))),
        table(['사전 조건', '결과'], r.checks.map(c => [c.name, `${c.ok ? '충족' : '차단'} · ${c.detail}`])),
        r.action ? el('div', {className: 'row'}, el('label', {}, approve, ' 조건과 영향을 확인하고 실행 승인'), button) : '');
    }));
  }
  function improvementForm() {
    const fields = [['define', '문제 정의'], ['measure', '측정'], ['analyze', '원인 분석'], ['improve', '개선'], ['control', '관리']];
    const inputs = fields.map(([name, title]) => [name, el('textarea', {name, maxLength: 500, required: name === 'define', ariaLabel: title})]);
    const save = el('button', {type: 'submit', textContent: '개선 기록 저장'});
    const form = el('form', {}, ...inputs.map(([name, input], i) => el('label', {}, fields[i][1], input)), save);
    form.onsubmit = e => { e.preventDefault(); saveIncident(save, 'notes', Object.fromEntries(inputs.map(([name, input]) => [name, input.value]))); };
    return el('details', {}, el('summary', {textContent: 'DMAIC 개선 기록'}), form);
  }
  function renderIncident() {
    const d = ic.detail, rel = d.related, imp = rel.impact || {}, logs = rel.logs || {};
    const go = el('button', {type: 'button', className: 'secondary', textContent: '관련 화면 열기'});
    go.onclick = () => window.ZeroDefectNav?.go(d.target) || (go.textContent = '열 수 없는 대상');
    const actions = [go];
    if (d.status === 'open') {
      const ack = el('button', {type: 'button', className: 'secondary', textContent: '확인 처리'});
      ack.onclick = () => saveIncident(ack, 'acknowledge', {});
      actions.push(ack);
    }
    const impact = [...(d.impact.stages || []).map(stageName), ...(d.impact.pods || []), ...(d.impact.mounts || [])].join(', ') || '—';
    const kpiRow = (label, k) => [label, num(k?.throughput_per_min), num(k?.rabbitmq_ready, 0), secs(k?.oldest_wait_seconds, '—'), num(k?.window_failed, 0), secs(k?.e2e_p95_seconds, '—')];
    $('ic-detail').replaceChildren(
      el('h4', {textContent: `#${d.id} ${d.title}`}),
      el('div', {className: 'row'}, badge(...IC_STATUS[d.status]), badge(...SEV[d.severity]), ...actions),
      el('div', {className: 'ii-keyval'}, kv('발생', when(d.started_at)), kv('탐지', when(d.detected_at)), kv('확인', when(d.acknowledged_at)),
        kv('해결', when(d.resolved_at)), kv('지속', span(d.started_at, d.resolved_at)), kv('반복', `${d.occurrences}회`),
        kv('규칙', d.rules.join(', ')), kv('영향', impact)),
      el('div', {className: 'ic-cols'}, items('관측 사실', d.facts), items('추정 원인', d.suspected, '규칙 기반 추정입니다. 사실로 확인되지 않았습니다.'), items('미확인', d.unverified)),
      recoveryControls(d), improvementForm(),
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
  const qualityBox = el('section', {id: 'ic-quality', ariaLabel: '운영 품질'});
  $('incident-monitor').append(qualityBox);
  const qualityPoll = poll(() => '/api/monitoring/quality', () => 60000, body => {
    const labels = {availability: 'API 수집 가용률', success_rate: '처리 성공률', e2e_p95_seconds: 'E2E p95', mttd_seconds: '평균 탐지', rto_seconds: '최대 복구', rpo_seconds: '데이터 손실'};
    const fmt = (k, v) => v == null ? '미측정' : ['availability', 'success_rate'].includes(k) ? pct(v, 2) : secs(v);
    qualityBox.replaceChildren(el('h4', {textContent: '운영 품질 · 최근 7일'}),
      table(['지표', '실측', '목표', '판정'], Object.entries(body.sli).map(([k, v]) => [labels[k] || k, fmt(k, v.actual), fmt(k, v.target),
        v.met == null ? '미측정' : badge(v.met ? '충족' : '미달', v.met ? 'normal' : 'defect')])),
      el('p', {className: 'hint', textContent: '가용률은 Prometheus 수집 구간 기준입니다. RPO는 백업 복원 검증 전까지 미측정입니다.'}));
  });
  whenVisible($('incident-monitor'), [icPoll, qualityPoll]);

  document.addEventListener('zerodefect:select', () => {
    if (ic.list) applyIncidentSelection();
    if (pl.body) applyStageSelection();
    if (rm.inv) { applyInfraSelection(); renderResources(); }
    tp.refresh();   // 토폴로지는 다음 조회에서 강조 (보이는 중일 때만 실제로 요청)
  });
})();
