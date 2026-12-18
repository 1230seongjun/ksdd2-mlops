// 인프라 화면: 클러스터 배치 · 네트워크 · 리소스 목록 (관리자). monitor-console.js 와 함께 모니터링 탭을 처음 열 때 불러온다.
// 세 보기는 같은 조회 결과(ix.inv · ix.res · ix.rel)와 같은 선택 상태(ix.selected)를 나눠 쓴다. 조회는 하나(15초)뿐이며
// /kubernetes(서버 캐시 10초) · /resources(15초, Hubble 포함) · /resilience(15초)를 함께 읽는다. 화면이 숨겨지면 멈춘다.
// 실측만 그린다: Hubble 지표가 없으면 통신 관계를 그리지 않고, EndpointSlice(설정상 연결)는 관측과 나눠 표시한다.
(() => {
  if (!window.ZeroDefectQuery || !window.ZeroDefectUI) return;
  const {NA, $, el, badge, kv, num, bytes, rate, cores, secs, pct, age, time, failed, sourceBadge, unavailable, table, whenVisible,
         metric, usage, icon, appIcon} = ZeroDefectUI;
  const take = types => window.ZeroDefectNav?.take(types);
  const HEALTH = {running: ['정상', 'normal'], not_ready: ['준비 안 됨', 'untyped'], pending: ['대기', 'untyped'], crashloop: ['재시작 반복', 'defect'], failed: ['실패', 'defect'], succeeded: ['완료', '']};
  const COMPONENT = {'defectcatch-api': 'API', 'model-server': '모델 서버', 'inspection-consumer': 'Consumer', 'inspection-publisher': 'Publisher',
                     'rabbitmq': 'RabbitMQ', 'loki': 'Loki (로그 저장)', 'alloy': 'Alloy (로그 수집)'};
  const ix = {inv: null, res: null, rel: null, view: 'layout', selected: null, notice: null};
  const k8s = () => ix.inv?.status === 'ok';
  const key = (kind, name) => `${kind}/${name}`;

  // ---------------------------------------------------------------- 상태 판정 · 관계 (세 보기 공통)
  const podProblem = p => ['crashloop', 'failed', 'not_ready', 'pending'].includes(p.health);
  const nodeProblem = n => !n.ready || n.pressure.length > 0;
  const nodeStatus = n => !n.ready ? 'NotReady' : n.pressure.length ? n.pressure.join(',') : n.unschedulable ? '스케줄 중지' : 'Ready';
  const nodeTone = n => nodeProblem(n) ? 'defect' : n.unschedulable ? 'untyped' : 'normal';
  const serviceProblem = s => Object.keys(s.selector).length > 0 && !s.ready_endpoints;   // selector 가 있는데 준비된 endpoint 가 없음
  const isControlPlane = n => n.roles.some(r => r === 'control-plane' || r === 'master');
  function workloadOf(pod) {   // Deployment Pod 의 소유자는 ReplicaSet → 그 위의 Deployment 이름
    const owner = pod.owner || {};
    if (owner.kind !== 'ReplicaSet') return owner.name || null;
    return ix.inv.replicasets.find(r => r.name === owner.name)?.owner || owner.name;
  }
  const servicesOf = pod => ix.inv.services.filter(s => s.endpoints.some(e => e.pod === pod.name));

  // 선택한 리소스와 연결된 것들의 key 집합 (강조용). 선택이 없으면 빈 집합
  function relatedKeys() {
    const sel = ix.selected, inv = ix.inv, out = new Set();
    if (!sel || !k8s()) return out;
    out.add(key(sel.kind, sel.name));
    const addPod = p => {
      out.add(key('pod', p.name));
      if (p.node) out.add(key('node', p.node));
      for (const c of p.pvcs || []) out.add(key('pvc', c));
      for (const s of servicesOf(p)) out.add(key('service', s.name));
      const w = workloadOf(p);
      if (w) out.add(key('workload', w));
    };
    const pods = sel.kind === 'node' ? inv.pods.filter(p => p.node === sel.name)
      : sel.kind === 'pod' ? inv.pods.filter(p => p.name === sel.name)
      : sel.kind === 'pvc' ? inv.pods.filter(p => (p.pvcs || []).includes(sel.name))
      : sel.kind === 'workload' ? inv.pods.filter(p => workloadOf(p) === sel.name)
      : sel.kind === 'service' ? inv.pods.filter(p => servicesOf(p).some(s => s.name === sel.name)) : [];
    pods.forEach(addPod);
    if (sel.kind === 'node') out.add(key('node', sel.name));   // 다른 Node 는 강조하지 않는다
    return out;
  }

  // 장애 리소스와 영향 범위: 문제 Node 위의 Pod, 문제 Pod 를 endpoint 로 가진 Service
  function impact() {
    const inv = ix.inv;
    const badNodes = inv.nodes.filter(nodeProblem).map(n => n.name);
    const badPods = inv.pods.filter(p => podProblem(p) || badNodes.includes(p.node)).map(p => p.name);
    const services = inv.services.filter(s => serviceProblem(s) || s.endpoints.some(e => badPods.includes(e.pod))).map(s => s.name);
    return {badNodes, badPods, services};
  }

  function mark(node, k, problem, related) {   // data-* 로 상태 · 강조를 표시하고 CSS 가 칠한다
    node.dataset.key = k;
    if (problem) node.dataset.problem = 'true';
    if (related.size) node.dataset.related = String(related.has(k));
    if (ix.selected && key(ix.selected.kind, ix.selected.name) === k) node.setAttribute('aria-current', 'true');
    return node;
  }

  function select(kind, name) {
    ix.selected = {kind, name};
    render();
    $('rm-detail').focus({preventScroll: true});
  }

  // ---------------------------------------------------------------- 상단 핵심 지표
  function renderKpis() {
    if (!k8s()) {
      const note = ix.inv ? (ix.inv.reason || '미연결') : '조회 전';
      $('rm-kpis').replaceChildren(metric('Node Ready', NA, note), metric('Pod Ready', NA, note), metric('클러스터 CPU', NA, note), metric('클러스터 메모리', NA, note));
      return;
    }
    const inv = ix.inv, use = ix.res?.usage?.status === 'ok' ? ix.res.usage.nodes || {} : null;
    const pods = inv.pods.filter(p => p.health !== 'succeeded');
    const readyNodes = inv.nodes.filter(n => n.ready).length, readyPods = pods.filter(p => p.all_ready).length;
    const total = field => {   // 사용량 · 할당량이 모두 있는 Node 만 합산 (일부만 있으면 note 에 표시)
      const nodes = use ? inv.nodes.filter(n => use[n.name] && n[`allocatable_${field[1]}`] != null) : [];
      const used = nodes.reduce((a, n) => a + use[n.name][field[0]], 0), cap = nodes.reduce((a, n) => a + n[`allocatable_${field[1]}`], 0);
      return {ratio: cap ? used / cap : null, used, cap, counted: nodes.length};
    };
    const cpu = total(['cpu_cores', 'cpu_cores']), mem = total(['memory_bytes', 'memory_bytes']);
    const scope = t => t.counted === inv.nodes.length ? '' : `(Node ${t.counted}/${inv.nodes.length} 기준)`;
    $('rm-kpis').replaceChildren(
      metric('Node Ready', `${readyNodes} / ${inv.nodes.length}`, readyNodes < inv.nodes.length ? 'NotReady 있음' : '전체 Ready', readyNodes < inv.nodes.length ? 'defect' : 'normal'),
      metric('Pod Ready', `${readyPods} / ${pods.length}`, `재시작 반복 ${inv.pods.filter(p => p.health === 'crashloop').length} · 대기 ${inv.pods.filter(p => p.health === 'pending').length}`,
        readyPods < pods.length ? 'untyped' : 'normal'),
      metric('클러스터 CPU', cpu.ratio == null ? NA : pct(cpu.ratio, 0), cpu.ratio == null ? ix.res?.usage?.reason || 'Metrics API 없음' : `${cores(cpu.used)} / ${cores(cpu.cap)} ${scope(cpu)}`,
        cpu.ratio >= 0.9 ? 'defect' : undefined, cpu.ratio == null ? null : usage(cpu.ratio, 'CPU')),
      metric('클러스터 메모리', mem.ratio == null ? NA : pct(mem.ratio, 0), mem.ratio == null ? ix.res?.usage?.reason || 'Metrics API 없음' : `${bytes(mem.used)} / ${bytes(mem.cap)} ${scope(mem)}`,
        mem.ratio >= 0.9 ? 'defect' : undefined, mem.ratio == null ? null : usage(mem.ratio, '메모리')));
  }

  // ---------------------------------------------------------------- 클러스터 배치 (Control Plane · Worker · Node 안 Pod · 공유 스토리지)
  function bar(label, used, cap, fmt) {
    const ratio = used != null && cap ? used / cap : null;
    return el('div', {className: 'ix-bar', title: `${label} ${fmt(used)} / ${fmt(cap)}`}, el('small', {textContent: label}),
      ratio == null ? el('small', {className: 'hint', textContent: NA}) : usage(ratio, label));
  }

  function podTile(p, related) {
    const [label, tone] = HEALTH[p.health] || [p.health, ''];
    const tile = el('button', {type: 'button', className: 'ix-pod', title: `${p.name} · ${label}${p.reason ? ' · ' + p.reason : ''}`},
      icon(appIcon(p.app)), el('span', {textContent: p.app || p.name}));
    tile.dataset.health = tone || 'muted';
    tile.setAttribute('aria-label', `Pod ${p.name}: ${label}${p.reason ? ', ' + p.reason : ''}`);
    tile.onclick = () => select('pod', p.name);
    return mark(tile, key('pod', p.name), podProblem(p), related);
  }

  function nodeCard(n, related, use) {
    const pods = ix.inv.pods.filter(p => p.node === n.name), u = use?.[n.name];
    const status = nodeStatus(n);
    const head = el('button', {type: 'button', className: 'ix-node-head'}, icon('node'), el('b', {textContent: n.name}), badge(status, nodeTone(n)));
    head.setAttribute('aria-label', `Node ${n.name}: ${status}, Pod ${pods.length}개`);
    head.onclick = () => select('node', n.name);
    const card = el('article', {className: 'ix-node'}, head,
      el('small', {className: 'hint', textContent: `${n.roles.join(', ')} · Pod ${pods.length}`}),
      el('div', {className: 'ix-bars'}, bar('CPU', u?.cpu_cores, n.allocatable_cpu_cores, cores), bar('메모리', u?.memory_bytes, n.allocatable_memory_bytes, bytes)),
      el('div', {className: 'ix-pods'}, ...pods.map(p => podTile(p, related))));
    return mark(card, key('node', n.name), nodeProblem(n), related);
  }

  function storageStrip(related) {
    const stats = Object.fromEntries((ix.res?.storage?.pvc?.pvcs || []).map(v => [v.name, v]));
    const tiles = ix.inv.pvcs.map(v => {
      const users = ix.inv.pods.filter(p => (p.pvcs || []).includes(v.name));
      const nodes = [...new Set(users.map(p => p.node).filter(Boolean))];
      const s = stats[v.name], ratio = s?.used_bytes != null && s?.capacity_bytes ? s.used_bytes / s.capacity_bytes : null;
      const shared = v.access_modes.includes('ReadWriteMany');
      const summary = [shared ? '공유(RWX)' : v.access_modes.join(','), v.capacity || v.requested || '—', `Pod ${users.length}`, nodes.join(', ') || '사용 Node 없음'];
      const tile = el('button', {type: 'button', className: 'ix-pvc'}, icon(shared ? 'storage' : 'pvc'),
        el('span', {}, el('b', {textContent: v.name}), el('small', {className: 'hint', textContent: ` ${summary.join(' · ')}`})),
        ratio == null ? '' : usage(ratio, `${v.name} 사용률`));
      tile.onclick = () => select('pvc', v.name);
      return mark(tile, key('pvc', v.name), v.phase !== 'Bound' || ratio >= 0.9, related);
    });
    return el('section', {className: 'ix-group'}, el('h4', {textContent: `스토리지 · PVC (${tiles.length})`}),
      tiles.length ? el('div', {className: 'ix-storage'}, ...tiles) : el('p', {className: 'hint', textContent: '이 namespace 에 PVC 없음'}));
  }

  function renderLayout() {
    const box = $('ix-layout');
    if (!k8s()) { box.replaceChildren(devHost()); return; }
    const inv = ix.inv, related = relatedKeys(), use = ix.res?.usage?.status === 'ok' ? ix.res.usage.nodes : null;
    const imp = impact(), groups = [['Control Plane', inv.nodes.filter(isControlPlane)], ['Worker', inv.nodes.filter(n => !isControlPlane(n))]];
    const unplaced = inv.pods.filter(p => !p.node);
    box.replaceChildren(
      imp.badNodes.length || imp.badPods.length
        ? el('p', {className: 'ix-impact'}, badge('장애', 'defect'), ` Node ${imp.badNodes.join(', ') || '없음'} · Pod ${imp.badPods.length}개 → 영향 Service: ${imp.services.join(', ') || '없음'}`)
        : el('p', {}, badge('장애 리소스 없음', 'normal')),
      ...groups.filter(([, nodes]) => nodes.length).map(([title, nodes]) => el('section', {className: 'ix-group'},
        el('h4', {textContent: `${title} (${nodes.length})`}), el('div', {className: 'ix-nodes'}, ...nodes.map(n => nodeCard(n, related, use))))),
      unplaced.length ? el('section', {className: 'ix-group'}, el('h4', {textContent: `미배치 Pod (${unplaced.length})`}),
        el('div', {className: 'ix-pods'}, ...unplaced.map(p => podTile(p, related)))) : '',
      storageStrip(related),
      inv.nodes.some(isControlPlane) ? '' : el('p', {className: 'hint', textContent: 'Control Plane 역할 라벨이 있는 Node 가 목록에 없습니다 (권한 · 라벨 확인 필요).'}));
  }

  function devHost() {   // DEV(Podman): K8s 대신 같은 Pod 의 프로세스 지표 · 수집 대상
    const prom = ix.res?.prometheus, proc = prom?.process || {}, id = x => `${x.labels.job}|${x.labels.instance}`;
    const cpu = Object.fromEntries((proc.process_cpu_cores || []).map(x => [id(x), x.value]));
    const health = Object.fromEntries((prom?.targets || []).map(t => [t.job, t.health]));
    const tiles = (proc.process_memory_bytes || []).map(x => {
      const up = health[x.labels.job] !== 'down';
      const tile = el('div', {className: 'ix-pod ix-proc', title: x.labels.instance}, icon(appIcon(x.labels.job)),
        el('span', {textContent: COMPONENT[x.labels.job] || x.labels.job}), el('small', {className: 'hint', textContent: `${cores(cpu[id(x)])} · ${bytes(x.value)}`}));
      tile.dataset.health = up ? 'normal' : 'defect';
      return tile;
    });
    return el('div', {className: 'ix-group'},
      el('p', {className: 'hint'}, sourceBadge('Kubernetes API', ix.inv || {}), ' Node · Pod 배치는 Kubernetes 에 연결되면 표시됩니다.'),
      el('article', {className: 'ix-node'}, el('div', {className: 'ix-node-head'}, icon('node'), el('b', {textContent: 'DEV · Podman Pod (ksdd2)'}), badge('DEV', '')),
        el('small', {className: 'hint', textContent: '프로세스 지표(process_*) 기준 · 컨테이너 cgroup 사용량 아님'}),
        tiles.length ? el('div', {className: 'ix-pods'}, ...tiles) : unavailable(prom?.source || {}, '자원 지표 없음')));
  }

  // ---------------------------------------------------------------- 네트워크 (Hubble 관측 · EndpointSlice 설정 · RX/TX)
  function flowGraph(hub, related) {
    const NS = 'http://www.w3.org/2000/svg', svgEl = (tag, attrs = {}) => { const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); return n; };
    const edges = [...hub.flows.map(f => ({...f, drop: false})), ...hub.drops.map(d => ({...d, drop: true}))];
    const names = [...new Set(edges.flatMap(e => [e.source, e.destination]))];
    const W = 720, H = Math.max(260, 60 * Math.ceil(names.length / 2)), R = Math.min(W, H) / 2 - 48;
    const pos = Object.fromEntries(names.map((n, i) => [n, [W / 2 + R * Math.cos(2 * Math.PI * i / names.length - Math.PI / 2), H / 2 + R * Math.sin(2 * Math.PI * i / names.length - Math.PI / 2)]]));
    const svg = svgEl('svg', {viewBox: `0 0 ${W} ${H}`, class: 'ix-flow-graph', role: 'img', 'aria-label': `관측된 통신 ${edges.length}건 (표 참고)`});
    const defs = svgEl('defs');
    for (const id of ['ix-arrow', 'ix-arrow-drop']) {
      const m = svgEl('marker', {id, viewBox: '0 0 10 10', refX: 10, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse'});
      m.append(svgEl('path', {d: 'M0 0L10 5L0 10z', class: id}));
      defs.append(m);
    }
    svg.append(defs);
    for (const e of edges) {
      if (e.source === e.destination) continue;   // 같은 워크로드 안 통신은 표에만
      const [x1, y1] = pos[e.source], [x2, y2] = pos[e.destination], len = Math.hypot(x2 - x1, y2 - y1) || 1, r = 20;
      const line = svgEl('line', {x1: x1 + (x2 - x1) * r / len, y1: y1 + (y2 - y1) * r / len, x2: x2 - (x2 - x1) * r / len, y2: y2 - (y2 - y1) * r / len,
        class: e.drop ? 'ix-edge ix-drop' : 'ix-edge', 'stroke-width': Math.min(1 + Math.log2(1 + e.rate), 5), 'marker-end': `url(#${e.drop ? 'ix-arrow-drop' : 'ix-arrow'})`});
      const title = svgEl('title');
      title.textContent = `${e.source} → ${e.destination} · ${e.drop ? `차단 ${e.reason}` : e.verdict} · ${num(e.rate, 2)}/초`;
      line.append(title);
      if (related.size) line.dataset.related = String(related.has(key('workload', e.source)) || related.has(key('workload', e.destination)));
      svg.append(line);
    }
    for (const n of names) {
      const [x, y] = pos[n], known = ix.inv.workloads.some(w => w.name === n);
      const g = svgEl('g', {class: 'ix-gnode', transform: `translate(${x} ${y})`});
      g.append(svgEl('circle', {r: 18}));
      const label = svgEl('text', {y: 34, 'text-anchor': 'middle'});
      label.textContent = n;
      g.append(label);
      if (edges.some(e => e.drop && (e.source === n || e.destination === n))) g.dataset.problem = 'true';
      if (related.size) g.dataset.related = String(related.has(key('workload', n)));
      if (known) {   // 이 namespace 워크로드만 선택 가능 (world · 다른 namespace 는 표시만)
        g.setAttribute('tabindex', '0');
        g.setAttribute('role', 'button');
        g.setAttribute('aria-label', `워크로드 ${n} 선택`);
        g.onclick = () => select('workload', n);
        g.onkeydown = ev => { if (ev.key === 'Enter') select('workload', n); };
      }
      svg.append(g);
    }
    return el('div', {className: 'ix-graph-wrap'}, svg);
  }

  function flowTable(hub) {
    const forwarded = hub.flows.map(f => ({problem: f.verdict === 'DROPPED',
      cells: [f.source, f.destination, badge(f.verdict, f.verdict === 'FORWARDED' ? 'normal' : 'defect'), num(f.rate, 2)]}));
    const dropped = hub.drops.map(d => ({problem: true, cells: [d.source, d.destination, badge(`차단 · ${d.reason}`, 'defect'), num(d.rate, 2)]}));
    return table(['출발', '도착', '판정', '초당 흐름'], [...forwarded, ...dropped]);
  }

  function renderNetwork() {
    const box = $('ix-network'), hub = ix.res?.hubble, related = relatedKeys();
    if (!k8s()) {
      const net = ix.res?.pod_network;
      box.replaceChildren(el('h4', {textContent: '실제 통신 (Hubble Flow)'}), unavailable(hub || {}, 'Hubble 미수집'),
        el('h4', {textContent: 'Pod 공유 네트워크 (DEV ksdd2 Pod 전체)'}),
        net?.status === 'ok' ? table(['인터페이스', '구분', '수신 속도', '송신 속도', '누적 수신', '누적 송신'], net.interfaces.map(i => [i.interface, i.scope === 'internal' ? 'Pod 안 (컨테이너 간)' : 'Pod 밖',
          i.rx_bps == null ? '다음 측정 후 표시' : rate(i.rx_bps), i.tx_bps == null ? '다음 측정 후 표시' : rate(i.tx_bps), bytes(i.rx_total_bytes), bytes(i.tx_total_bytes)])) : unavailable(net || {}),
        el('p', {className: 'hint', textContent: `출처: ${net?.source || NA}. 컨테이너가 네트워크 네임스페이스를 공유하므로 컨테이너별 트래픽이 아닙니다.`}));
      return;
    }
    const inv = ix.inv, traffic = ix.res?.traffic || {};
    const services = inv.services.map(s => {
      const eps = s.endpoints, problem = serviceProblem(s);
      const row = el('li', {tabIndex: 0}, icon('service'), el('b', {textContent: s.name}), ' ', badge(`${s.ready_endpoints}/${eps.length} endpoint`, problem ? 'defect' : 'normal'),
        el('span', {className: 'tp-dashed', textContent: ' ⇢ '}), eps.map(e => e.pod || e.addresses.join(',')).join(', ') || '연결 Pod 없음');
      row.onclick = () => select('service', s.name);
      row.onkeydown = ev => { if (ev.key === 'Enter') select('service', s.name); };
      return mark(row, key('service', s.name), problem, related);
    });
    const pods = Object.entries(traffic.pods || {}).sort((a, b) => (b[1].rx_bps + b[1].tx_bps) - (a[1].rx_bps + a[1].tx_bps)).slice(0, 15);
    box.replaceChildren(
      el('h4', {textContent: '실제 통신 (Hubble Flow, 관측)'}),
      hub?.status === 'ok' ? el('div', {}, flowGraph(hub, related), flowTable(hub))
        : el('div', {}, unavailable(hub || {}, 'Hubble 미수집'), el('p', {className: 'hint', textContent: '관측되지 않은 통신은 그리지 않습니다. CNI 가 Cilium 이 아니면(Calico 등) Hubble 지표가 없습니다.'})),
      el('h4', {textContent: 'Service → Pod (EndpointSlice, 설정상 연결)'}), el('ul', {className: 'tp-services'}, ...services),
      el('h4', {textContent: 'Node · Pod 트래픽 (RX / TX, 2분 평균)'}),
      traffic.status === 'unavailable' ? unavailable(traffic) : el('div', {className: 'sm-grid'},
        table(['Node', '수신', '송신'], inv.nodes.map(n => [n.name, rate(traffic.nodes?.[n.name]?.rx_bps), rate(traffic.nodes?.[n.name]?.tx_bps)])),
        pods.length ? table(['Pod (상위 15)', '수신', '송신'], pods.map(([k, v]) => [k.split('/').pop(), rate(v.rx_bps), rate(v.tx_bps)]))
          : el('p', {className: 'hint', textContent: traffic.reason || 'Pod 트래픽 시계열 없음'})));
  }

  // ---------------------------------------------------------------- 리소스 목록 (검색 · 상태 필터 · 오브젝트 · 저장 공간 · 수집 대상)
  const filters = () => ({q: $('rm-search').value.trim().toLowerCase(), state: $('rm-state').value, node: $('rm-node').value});

  function renderTargets(prom) {
    if (!prom || prom.source?.status !== 'ok') return unavailable(prom?.source || {}, 'Prometheus 미연결');
    return table(['구성 요소', '상태', '마지막 수집', '오류'], prom.targets.map(t => ({problem: t.health !== 'up', cells: [
      COMPONENT[t.job] || t.job, badge(t.health === 'up' ? '수집 중' : t.health === 'down' ? '수집 실패' : '확인 중', t.health === 'up' ? 'normal' : 'defect'),
      time(t.last_scrape), t.last_error || '—']})));
  }

  function renderStorage(st) {
    const fs = st?.filesystem, pvc = st?.pvc;
    return el('div', {className: 'sm'},
      fs?.status === 'ok' ? table(['위치 (같은 파일시스템은 한 줄)', '전체', '사용', '가용', '사용률'], fs.filesystems.map(f => ({problem: f.used_ratio >= 0.9, cells: [
        f.mounts.join(', '), bytes(f.total_bytes), bytes(f.used_bytes), bytes(f.available_bytes), usage(f.used_ratio)]}))) : unavailable(fs || {}),
      el('p', {className: 'hint', textContent: `출처: ${fs?.source || NA}. 같은 장치(st_dev)에 있는 경로는 한 번만 셉니다.`}),
      pvc?.status === 'ok' ? table(['PVC', '전체', '사용', '가용', '사용률'], pvc.pvcs.map(v => {
        const r = v.used_bytes != null && v.capacity_bytes ? v.used_bytes / v.capacity_bytes : null;
        return {problem: r >= 0.9, cells: [v.name, bytes(v.capacity_bytes), bytes(v.used_bytes), bytes(v.available_bytes), usage(r)]};
      })) : el('p', {className: 'hint'}, 'PVC 사용량 ', badge(pvc?.status === 'disconnected' ? '미연결' : NA, pvc?.status === 'disconnected' ? '' : 'defect'), ` ${pvc?.reason || ''}`));
  }

  function renderObjects(inv) {
    const section = (title, count, content, open) => el('details', {className: 'hr-more', open: !!open}, el('summary', {textContent: `${title} (${count})`}), content);
    const warn = inv.events.filter(e => e.type === 'Warning');
    return [
      section('워크로드 · Replica', inv.workloads.length, table(['종류', '이름', '준비 / 목표', '업데이트', '현재 ReplicaSet'], inv.workloads.map(w => ({problem: w.ready < w.desired, cells: [
        w.kind, w.name, badge(`${w.ready} / ${w.desired}`, w.ready >= w.desired ? 'normal' : 'defect'), String(w.updated),
        inv.replicasets.filter(r => r.owner === w.name).map(r => `${r.name} (${r.ready}/${r.desired})`).join(', ') || '—']})))),
      section('HPA', inv.hpa.length, table(['HPA', '대상', '현재 / 희망', '범위', 'CPU'], inv.hpa.map(h => [
        h.name, h.target, `${h.current ?? '—'} / ${h.desired ?? '—'}`, `${h.min}~${h.max}`, h.cpu_utilization == null ? NA : `${h.cpu_utilization}%`]))),
      section('PDB', inv.pdbs.length, table(['PDB', '대상 라벨', '최소 가용 / 최대 중단', '지금 중단 허용'], inv.pdbs.map(d => ({problem: d.disruptions_allowed === 0, cells: [
        d.name, Object.entries(d.selector || {}).map(([k, v]) => `${k}=${v}`).join(', ') || '—', `${d.min_available ?? '—'} / ${d.max_unavailable ?? '—'}`, String(d.disruptions_allowed ?? '—')]})))),
      section('Service · EndpointSlice', inv.services.length, table(['Service', '유형', 'Cluster IP', '포트', '준비 endpoint'], inv.services.map(s => ({problem: serviceProblem(s), cells: [
        s.name, s.type, s.cluster_ip || '—', s.ports.join(', '),
        badge(`${s.ready_endpoints} / ${s.endpoints.length}`, s.ready_endpoints ? 'normal' : serviceProblem(s) ? 'defect' : '')]})))),
      section('PV · PVC', inv.pvcs.length, table(['PVC', '상태', '용량', '요청', 'StorageClass', '접근', 'PV'], inv.pvcs.map(p => ({problem: p.phase !== 'Bound', cells: [
        p.name, badge(p.phase || '—', p.phase === 'Bound' ? 'normal' : 'defect'), p.capacity || '—', p.requested || '—', p.storage_class || '—', p.access_modes.join(','), p.volume || '—']})))),
      section(`Kubernetes Event · 경고 ${warn.length}`, inv.events.length, table(['시각', '유형', '대상', '사유', '횟수', '메시지'], inv.events.map(e => ({problem: e.type === 'Warning', cells: [
        time(e.last_seen), badge(e.type, e.type === 'Warning' ? 'defect' : ''), e.object, e.reason || '—', String(e.count), e.message || '']}))), warn.length > 0),
      ...Object.keys(inv.errors || {}).length ? [el('p', {className: 'hint', textContent: `권한 또는 API 오류로 수집 불가: ${Object.entries(inv.errors).map(([k, v]) => `${k}(${v})`).join(', ')}`})] : [],
    ];
  }

  function renderList() {
    const inv = ix.inv, res = ix.res;
    $('rm-targets').replaceChildren(renderTargets(res?.prometheus));
    $('rm-storage').replaceChildren(renderStorage(res?.storage));
    $('rm-filter').hidden = !k8s();
    if (!k8s()) {
      $('rm-nodes').replaceChildren(unavailable(inv || {}, inv ? null : '조회 전'),
        el('p', {className: 'hint', textContent: 'Node · Pod · Service · PVC · HPA · PDB · Event 는 Kubernetes API 에 연결되면 표시됩니다.'}));
      $('rm-pods').replaceChildren();
      $('rm-objects').replaceChildren();
      return;
    }
    const {q, state, node} = filters(), names = inv.nodes.map(n => n.name), select_ = $('rm-node');
    if ([...select_.options].slice(1).map(o => o.value).join() !== names.join()) {
      select_.replaceChildren(new Option('전체 Node', ''), ...names.map(n => new Option(n, n)));
      select_.value = names.includes(node) ? node : '';
    }
    const use = res?.usage?.status === 'ok' ? res.usage : null, traffic = res?.traffic;
    const nodes = inv.nodes.filter(n => (!q || n.name.toLowerCase().includes(q)) && (!node || n.name === node));
    $('rm-nodes').replaceChildren(table(['Node', '상태', '역할', 'CPU 사용 / 할당', '메모리 사용 / 할당', '수신', '송신', 'Pod'], nodes.map(n => {
      const u = use?.nodes?.[n.name], t = traffic?.nodes?.[n.name];
      return {item: n, key: key('node', n.name), problem: nodeProblem(n), selected: ix.selected?.kind === 'node' && ix.selected.name === n.name, cells: [
        n.name, badge(nodeStatus(n), nodeTone(n)),
        n.roles.join(','), `${u ? cores(u.cpu_cores) : NA} / ${n.allocatable.cpu ?? '—'}`, `${u ? bytes(u.memory_bytes) : NA} / ${n.allocatable.memory ?? '—'}`,
        rate(t?.rx_bps), rate(t?.tx_bps), String(inv.pods.filter(p => p.node === n.name).length)]};
    }), r => { $('rm-node').value = r.item.name; select('node', r.item.name); }));
    const pods = inv.pods.filter(p => (!q || [p.name, p.app, p.node].some(v => v && v.toLowerCase().includes(q))) && (!state || p.health === state) && (!node || p.node === node));
    $('rm-pods-title').textContent = `Pod (${pods.length} / ${inv.pods.length})`;
    $('rm-pods').replaceChildren(table(['Pod', '앱', 'Node', '상태', '준비', '재시작', 'CPU', '메모리', '수신', '송신'], pods.map(p => {
      const u = use?.pods?.[p.name], t = traffic?.pods?.[`${p.namespace}/${p.name}`], [label, tone] = HEALTH[p.health] || [p.health, ''];
      return {item: p, key: key('pod', p.name), problem: podProblem(p), selected: ix.selected?.kind === 'pod' && ix.selected.name === p.name, cells: [
        p.name, p.app || '—', p.node || '미배치', badge(p.reason && p.health !== 'running' ? `${label} · ${p.reason}` : label, tone),
        p.ready, String(p.restarts), u ? cores(u.cpu_cores) : NA, u ? bytes(u.memory_bytes) : NA, rate(t?.rx_bps), rate(t?.tx_bps)]};
    }), r => select('pod', r.item.name)));
    $('rm-objects').replaceChildren(...renderObjects(inv));
  }

  // ---------------------------------------------------------------- 선택 상세 (세 보기 공통 패널)
  function renderDetail() {
    const box = $('rm-detail'), sel = ix.selected, inv = ix.inv;
    if (ix.notice) { box.replaceChildren(el('h4', {textContent: '상세'}), el('p', {className: 'hint', textContent: ix.notice})); return; }
    if (!sel || !k8s()) return;
    const list = {pod: inv.pods, node: inv.nodes, pvc: inv.pvcs, workload: inv.workloads, service: inv.services}[sel.kind];
    const item = list.find(x => x.name === sel.name);
    const label = {pod: 'Pod', node: 'Node', pvc: 'PVC', workload: '워크로드', service: 'Service'}[sel.kind];
    if (!item) { box.replaceChildren(el('h4', {textContent: '상세'}), el('p', {className: 'hint', textContent: `${label} ${sel.name} 을(를) 찾을 수 없습니다 (삭제됐거나 교체됨).`})); return; }
    const events = inv.events.filter(e => e.object === `${label}/${sel.name}`);
    const eventList = el('h4', {textContent: '이벤트'}), eventBody = events.length
      ? el('ul', {className: 'sm-alert-list'}, ...events.slice(0, 8).map(e => el('li', {}, badge(e.type, e.type === 'Warning' ? 'defect' : ''), ` ${e.reason}: ${e.message}`)))
      : el('p', {className: 'hint', textContent: '관련 이벤트 없음'});
    const podList = pods => pods.length ? el('ul', {className: 'sm-alert-list'}, ...pods.map(p => el('li', {}, el('button', {type: 'button', className: 'history-view-button',
      textContent: `${p.name} · ${(HEALTH[p.health] || [p.health])[0]}`, onclick: () => select('pod', p.name)})))) : el('p', {className: 'hint', textContent: '없음'});
    const head = el('h4', {}, icon(sel.kind === 'pod' ? appIcon(item.app) : sel.kind === 'workload' ? 'workload' : sel.kind), ` ${label} ${item.name}`);
    if (sel.kind === 'pod') {
      const p = item, logs = el('button', {type: 'button', className: 'secondary', textContent: '관련 로그'});
      logs.onclick = () => window.ZeroDefectNav?.go({tab: 'monitor', view: 'logs', type: 'log', id: p.app || p.name});
      box.replaceChildren(head,
        el('div', {className: 'ii-keyval'}, kv('Node', p.node), kv('Pod IP', p.pod_ip), kv('워크로드', workloadOf(p)),
          kv('상태', `${p.phase}${p.reason ? ' · ' + p.reason : ''}`), kv('실행 시간', age(p.age_seconds)), kv('스케줄', p.unschedulable_reason || '배치됨'),
          kv('Service', servicesOf(p).map(s => s.name).join(', ') || '없음'), kv('PVC', (p.pvcs || []).join(', ') || '없음')),
        el('div', {className: 'row'}, logs),
        el('h4', {textContent: '컨테이너'}),
        table(['이름', '상태', '준비', '재시작', '마지막 종료'], p.containers.map(c => ({problem: !c.ready, cells: [c.name, `${c.state}${c.reason ? ' · ' + c.reason : ''}`, c.ready ? '예' : '아니오', String(c.restarts), c.last_terminated_reason || '—']}))),
        eventList, eventBody);
    } else if (sel.kind === 'node') {
      const n = item;
      box.replaceChildren(head,
        el('div', {className: 'ii-keyval'}, kv('상태', n.ready ? 'Ready' : 'NotReady'), kv('압박', n.pressure.join(', ') || '없음'), kv('내부 IP', n.internal_ip),
          kv('역할', n.roles.join(', ')), kv('kubelet', n.kubelet), kv('OS', n.os_image), kv('용량 CPU · 메모리 · Pod', `${n.capacity.cpu} · ${n.capacity.memory} · ${n.capacity.pods}`)),
        el('h4', {textContent: '배치된 Pod'}), podList(inv.pods.filter(p => p.node === n.name)), eventList, eventBody);
    } else if (sel.kind === 'pvc') {
      const users = inv.pods.filter(p => (p.pvcs || []).includes(item.name));
      box.replaceChildren(head,
        el('div', {className: 'ii-keyval'}, kv('상태', item.phase), kv('용량', item.capacity || item.requested), kv('접근', item.access_modes.join(', ')),
          kv('StorageClass', item.storage_class), kv('PV', item.volume), kv('사용 Node', [...new Set(users.map(p => p.node).filter(Boolean))].join(', ') || '없음')),
        el('h4', {textContent: '마운트한 Pod'}), podList(users));
    } else {
      const pods = inv.pods.filter(p => sel.kind === 'workload' ? workloadOf(p) === item.name : servicesOf(p).some(s => s.name === item.name));
      const flows = (ix.res?.hubble?.flows || []).concat(ix.res?.hubble?.drops || []).filter(f => sel.kind === 'workload' && (f.source === item.name || f.destination === item.name));
      box.replaceChildren(head,
        sel.kind === 'workload' ? el('div', {className: 'ii-keyval'}, kv('종류', item.kind), kv('준비 / 목표', `${item.ready} / ${item.desired}`), kv('업데이트', String(item.updated)))
          : el('div', {className: 'ii-keyval'}, kv('유형', item.type), kv('Cluster IP', item.cluster_ip), kv('포트', item.ports.join(', ')),
              kv('준비 endpoint', `${item.ready_endpoints} / ${item.endpoints.length}`)),
        el('h4', {textContent: 'Pod'}), podList(pods),
        sel.kind === 'workload' ? el('h4', {textContent: '관측된 통신 (Hubble)'}) : '',
        sel.kind === 'workload' ? (flows.length ? table(['출발', '도착', '판정', '초당'], flows.map(f => [f.source, f.destination, f.reason ? `차단 · ${f.reason}` : f.verdict, num(f.rate, 2)]))
          : el('p', {className: 'hint', textContent: ix.res?.hubble?.status === 'ok' ? '관측된 통신 없음' : 'Hubble 미수집'})) : '');
    }
  }

  // ---------------------------------------------------------------- 가용성 (TX25 SPOF · N-1, TX30 합의, TX26 변화 · 복구 시간)
  const RISK = {spof: ['SPOF', 'defect'], warn: ['주의', 'untyped'], ok: ['이상 없음', 'normal']};
  const PLACEMENT = {hard: '노드 분산 (필수)', soft: '노드 분산 (선호)', none: '분산 설정 없음'};
  const at = s => s == null ? '—' : time(s * 1000);
  const kpiLine = k => k ? `처리 ${num(k.throughput_per_min)}건/분 · 큐 ${num(k.rabbitmq_ready, 0)} · 최장 대기 ${secs(k.oldest_wait_seconds, '—')}` : '—';
  function renderResilience(body) {
    const sp = body.spof, n1 = body.n_minus_1;
    $('rm-res-title').textContent = sp.status === 'ok' ? `가용성 분석 · 최근 복구 — SPOF ${sp.summary.spof} · 주의 ${sp.summary.warn}` : '가용성 분석 · 최근 복구';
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
        badge(...(RISK[q.level] || ['미확인', ''])), q.basis || '미확인', [q.impact, q.split_brain].filter(Boolean).join(' · ')])));
    const peak = r => `최대 큐 ${num(r.impact?.peak?.rabbitmq_ready, 0)} · 최장 대기 ${secs(r.impact?.peak?.oldest_wait_seconds, '—')}`;
    const rows = [
      ...body.ongoing.map(r => ({problem: true, cells: [`${r.kind} ${r.object}`, r.stage || '—', at(r.failed_at), badge('진행 중', 'defect'), secs(r.seconds), '—', kpiLine(r.impact?.before), peak(r), '—']})),
      ...body.recovered.slice().reverse().map(r => ({cells: [`${r.kind} ${r.object}`, r.stage || '—', at(r.failed_at), at(r.recovered_at), secs(r.seconds), r.by + (r.replacement ? ` → ${r.replacement}` : ''),
        kpiLine(r.impact?.before), peak(r), r.impact?.after ? kpiLine(r.impact.after) : r.impact?.after_note || '—']})),
    ];
    $('rm-recovery').replaceChildren(el('h5', {textContent: `최근 ${Math.round(body.window_seconds / 60)}분 장애 · 복구`}),
      rows.length ? table(['대상', '단계', '장애', '회복', '소요', '복구 주체', '직전', '장애 중 최대', '회복 후'], rows)
        : el('p', {className: 'hint', textContent: `기록된 장애 없음 (변화 ${body.changes.length}건 · ${body.tracking})`}));
  }

  // ---------------------------------------------------------------- 보기 전환 · 조회 · 알림 내비게이션
  function render() {
    $('rm-sources').replaceChildren(sourceBadge('Kubernetes API', ix.inv), sourceBadge('Metrics API', ix.res?.usage),
      sourceBadge('트래픽', ix.res?.traffic), sourceBadge('Hubble', ix.res?.hubble), sourceBadge('Prometheus', ix.res?.prometheus?.source));
    renderKpis();
    ({layout: renderLayout, network: renderNetwork, list: renderList})[ix.view]();   // 보이는 보기만 그린다
    renderDetail();
  }

  function showView(name) {
    ix.view = name;
    for (const b of document.querySelectorAll('[data-infra-view]')) b.setAttribute('aria-pressed', String(b.dataset.infraView === name));
    for (const p of document.querySelectorAll('[data-infra-panel]')) p.hidden = p.dataset.infraPanel !== name;
    if (ix.inv || ix.res) render();
  }
  for (const b of document.querySelectorAll('[data-infra-view]')) b.addEventListener('click', () => showView(b.dataset.infraView));

  function applySelection() {
    const want = take(['node', 'pod', 'storage', 'topology']);
    if (!want) return;
    ix.notice = null;
    if (want.type === 'storage') {
      showView('list');
      const s = $('rm-storage-section');
      s.open = true; s.scrollIntoView({block: 'start'}); s.focus({preventScroll: true});
      return;
    }
    if (!k8s()) { ix.notice = `${want.id || want.type}: Kubernetes API ${ix.inv?.reason || '미연결'} — 대상을 표시할 수 없습니다.`; return; }
    if (want.type === 'topology') {   // 워크로드 · 그 밖 오브젝트 이름 (장애 기록 · 파이프라인 단계의 앱 이름)
      if (ix.inv.workloads.some(w => w.name === want.id)) ix.selected = {kind: 'workload', name: want.id};
      else { $('rm-search').value = want.id || ''; showView('list'); }
    } else ix.selected = {kind: want.type, name: want.id};
    requestAnimationFrame(() => document.querySelector(`#infra-monitor [data-key="${CSS.escape(key(ix.selected?.kind, ix.selected?.name))}"]`)?.scrollIntoView({block: 'center'}));
  }

  const infraPoll = ZeroDefectQuery.poll({interval: () => 15000,
    read: signal => Promise.all(['kubernetes', 'resources', 'resilience'].map(p => ZeroDefectQuery.json(`/api/monitoring/${p}`, {signal}).catch(e => ({status: 'unavailable', reason: failed(e)})))),
    success([inv, res, rel]) {
      Object.assign(ix, {inv, res, rel});
      applySelection();
      render();
      if (rel.spof) renderResilience(rel); else $('rm-spof').replaceChildren(unavailable(rel));
      $('rm-updated').textContent = `${time(inv.generated_at || Date.now())} 수집 · 15초`;
    },
    failure(e) { $('rm-updated').textContent = failed(e); }});
  document.querySelector('[data-refresh="infra"]').addEventListener('click', () => infraPoll.refresh());
  for (const id of ['rm-search', 'rm-state', 'rm-node']) $(id).addEventListener('input', () => ix.view === 'list' && render());
  $('rm-filter').addEventListener('submit', e => e.preventDefault());
  whenVisible($('infra-monitor'), [infraPoll]);
  document.addEventListener('zerodefect:select', () => { if (ix.inv) { applySelection(); render(); } });
})();
