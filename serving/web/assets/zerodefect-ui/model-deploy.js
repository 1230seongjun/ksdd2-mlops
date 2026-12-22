// 재학습 탭의 [모델 배포] 보기: 새 모델을 시험 서버 1대(카나리)에서 먼저 검사하고, 운영 서버와 비교한 뒤 사람이 운영에 반영한다.
// 그림: 라인 검사 요청 → 시험 서버 1대(새 모델) · 운영 서버(지금 모델) → 비교 → 사람이 결정 → 운영 반영
// retrain-pipeline.js 가 불러오고, 같은 /api/retrain/overview 결과를 render(data) 로 넘긴다. 공통 도구는 window.ZeroDefectRetrain.
// 버튼은 기존 API 그대로: POST /api/retrain/rollouts (시험 시작) · POST /api/retrain/rollouts/current {promote|abort} · POST /api/retrain/rollback
(() => {
  const kit = window.ZeroDefectRetrain;
  const panel = document.getElementById('panel-training');
  if (!kit || !panel) return;
  const {el, badge, table, when, pct, ms, span, ver, pair, into, pulses, box, under, lines, picture, send, ask} = kit;
  const ROLL = {canary: ['시험 중', 'review'], promoted: ['운영 반영', 'normal'], aborted: ['반영 안 함', 'defect'], rolled_back: ['되돌림', 'untyped']};
  const root = el('div', {className: 'rt-pipe', id: 'model-deploy'});
  panel.append(root);
  const message = el('p', {className: 'status', role: 'status'});
  let data = null;

  // ---------------------------------------------------------------- 지금 상태 읽기
  function state() {
    const a = data.aliases || {}, det = a.detector || {}, cls = a.classifier || {};
    const r = data.rollouts[0] || null;
    const live = r?.status === 'canary' ? r : null;
    const waiting = !!live && live.result?.verdict === 'passed';   // 기준 통과 · 사람이 운영 반영 대기
    const tried = (m, to) => r && r.status !== 'canary' && to === m.challenger;   // 이미 시험해 본 후보
    const hasCand = [det, cls].some(m => m.challenger && m.challenger !== m.champion);
    const fresh = [[det, r?.detector_to], [cls, r?.classifier_to]].some(([m, to]) => m.challenger && m.challenger !== m.champion && !tried(m, to));
    const done = live || fresh ? null : r;   // 끝난 배포는 새 후보가 없을 때만 그림에 남긴다
    const tested = done && done.status !== 'rolled_back' ? done : null;   // 되돌리기는 시험 없이 바로 바꾼 기록
    const human = done?.result?.decided_by != null, passed = (live || done)?.result?.verdict === 'passed';
    const traffic = data.traffic_1m;
    const st = {
      cand: live || fresh || tested ? 'succeeded' : 'pending',
      src: traffic > 0 ? 'running' : 'pending',
      test: live ? (waiting ? 'succeeded' : 'running') : done?.status === 'promoted' ? 'succeeded' : done?.status === 'aborted' ? 'aborted' : 'pending',
      stable: 'succeeded',
      cmp: live ? (waiting ? 'succeeded' : 'running') : !tested ? 'pending' : passed ? 'succeeded' : human ? 'skipped' : 'failed',
      human: waiting ? 'waiting' : done?.status === 'promoted' ? 'succeeded' : done?.status === 'aborted' ? (human ? 'aborted' : 'none') : 'pending',
      prod: ['promoted', 'rolled_back'].includes(done?.status) ? 'succeeded' : done?.status === 'aborted' ? 'skipped' : 'pending',
    };
    const left = live && !waiting ? Math.max(0, (new Date(live.decide_at) - Date.now()) / 1000) : null;
    const sub = {
      cand: live ? pair(live.detector_to, live.classifier_to) : hasCand ? pair(det.challenger || det.champion, cls.challenger || cls.champion)
        : tested ? pair(tested.detector_to, tested.classifier_to) : '후보 없음',
      test: live ? (waiting ? '시험 끝 · 새 모델 유지' : '새 모델로 검사 중') : '운영 모델과 같음',
      stable: pair(live ? live.detector_from : det.champion, live ? live.classifier_from : cls.champion),
      cmp: live ? (waiting ? '기준 통과' : `판단까지 ${span(left)}`) : !tested ? '시험 중에만' : passed ? '기준 통과' : human ? '비교 전 취소' : '기준 미달',
      human: waiting ? '반영할지 결정' : done?.status === 'promoted' ? '반영함' : done?.status === 'aborted' ? (human ? '반영 안 함' : '자동 취소') : '통과하면 버튼',
      prod: ['promoted', 'rolled_back'].includes(done?.status) ? pair(done.detector_to, done.classifier_to) : done?.status === 'aborted' ? '운영 모델 그대로' : '반영하면 30초 안에 전체',
    };
    return {r, live, waiting, fresh, hasCand, done, st, sub, traffic, det, cls};
  }

  // ---------------------------------------------------------------- 그림
  const PATH = {
    cand: 'M160 54 H250', lt: 'M119 182 C180 182 196 66 250 66', ls: 'M119 192 H250',
    tc: 'M400 54 C456 54 462 112 494 116', sc: 'M400 192 C456 192 462 132 494 128',
    ch: 'M548 122 H610', hp: 'M740 122 H815',
  };
  function flow(v) {
    const {st, sub, live, waiting, traffic} = v;
    const e = {
      cand: live ? 'done' : 'idle', lt: traffic > 0 ? 'on' : 'idle', ls: traffic > 0 ? 'on' : 'idle',
      tc: live ? (waiting ? 'done' : 'on') : v.done?.status === 'promoted' ? 'done' : 'idle',
      sc: live ? (waiting ? 'done' : 'on') : v.done?.status === 'promoted' ? 'done' : 'idle',
      ch: st.cmp === 'failed' ? 'bad' : into(st.human), hp: into(st.prod),
    };
    const moving = [];
    if (e.lt === 'on') moving.push(pulses(PATH.lt, 1, 2.4), pulses(PATH.ls, 2, 2.4));   // 시험 1대 : 나머지
    if (e.tc === 'on') moving.push(pulses(PATH.tc, 1, 2), pulses(PATH.sc, 1, 2));
    if (e.ch === 'on') moving.push(pulses(PATH.ch, 1, 1.6));
    const svg = `<svg viewBox="0 0 1000 250" class="rt-map rt-map-deploy" role="img">
      ${lines(PATH, e)}
      <text x="205" y="44" class="rt-s">새 모델 넣기</text>
      <text x="214" y="118" class="rt-s">약 1/3</text><text x="190" y="210" class="rt-s">나머지</text>
      ${box('cand', 30, 30, 130, 48, '새 모델 후보', sub.cand, st.cand)}
      <g class="rt-n" data-state="${st.src}" data-key="src"><circle cx="95" cy="190" r="24" class="rt-shape"/>
        <path d="M84 183 h22 M84 190 h22 M84 197 h14" class="rt-line"/></g>
      ${under(95, 232, '라인 검사 요청', traffic == null ? '' : traffic ? `최근 1분 ${traffic}건` : '최근 1분 검사 없음', st.src)}
      ${box('test', 250, 30, 150, 48, '시험 서버 1대', sub.test, st.test, '카나리: 새 모델을 서버 1대에만 넣어 실제 검사 일부를 먼저 맡긴다')}
      ${box('stable', 250, 168, 150, 48, '운영 서버', sub.stable, st.stable, '지금 운영 모델(@champion)로 나머지 검사를 맡는다')}
      <g class="rt-n" data-state="${st.cmp}" data-key="cmp"><circle cx="520" cy="122" r="28" class="rt-shape"/>
        <path d="M506 128 l8 -10 l8 6 l10 -14" class="rt-check"/></g>
      ${under(520, 172, '비교', sub.cmp, st.cmp)}
      ${box('human', 610, 98, 130, 48, '사람이 결정', sub.human, st.human, '기준을 통과해도 자동으로 바뀌지 않는다. 관리자가 [운영 반영] 을 눌러야 한다')}
      ${box('prod', 815, 98, 170, 48, {promoted: '운영 반영됨', rolled_back: '이전 모델로 되돌림'}[v.done?.status] || '운영 반영', sub.prod, st.prod)}
      ${moving.join('')}
    </svg>`;
    return picture(svg, `모델 배포 흐름: 시험 서버 ${sub.test}, 비교 ${sub.cmp}, 사람이 결정 ${sub.human}, 운영 반영 ${sub.prod}`);
  }

  // ---------------------------------------------------------------- 숫자 3개 · 한 줄 상태
  const tile = (label, value, note) => el('div', {className: 'rt-tile'}, el('small', {textContent: label}), el('strong', {textContent: value}), el('span', {className: 'hint', textContent: note}));
  function tiles(v) {
    const s = data.settings;
    if (v.live) {
      const c = data.canary_live || {};
      const m = (c.models || {})[c.compared_by || 'detector'] || (c.models ? Object.values(c.models)[0] : c) || {};
      const t = m.canary || {}, o = m.stable || {};
      const diff = t.defect_rate != null && o.defect_rate != null ? `${t.defect_rate >= o.defect_rate ? '+' : ''}${((t.defect_rate - o.defect_rate) * 100).toFixed(1)}%p` : '—';
      return el('div', {className: 'rt-tiles'},
        tile('시험 서버 검사 수', `${t.samples ?? 0}건`, `판단에 최소 ${s.min_samples}건 (운영 ${o.samples ?? 0}건)`),
        tile('불량 판정 비율 차이', diff, `시험 ${pct(t.defect_rate)} · 운영 ${pct(o.defect_rate)}`),
        tile('평균 검사 시간', ms(t.latency_ms), `운영 ${ms(o.latency_ms)} · ${s.max_latency_ratio}배까지 허용`));
    }
    const r = v.r;
    return el('div', {className: 'rt-tiles'},
      tile('운영 모델', pair(v.det.champion, v.cls.champion), '모든 서버가 지금 쓰는 모델'),
      tile('새 후보', v.hasCand ? pair(v.det.challenger || v.det.champion, v.cls.challenger || v.cls.champion) : '없음', v.hasCand ? (v.fresh ? '아직 시험 전' : '시험해 본 후보') : '재학습에서 학습하면 생김'),
      tile('마지막 배포', r ? (ROLL[r.status] || [r.status])[0] : '없음', r ? when(r.finished_at || r.started_at) : ''));
  }

  // 다른 화면(분석 LLM 탭)에도 같은 그림 · 숫자를 띄운다. 버튼은 재학습 탭에만 있다
  const TILE_ANCHORS = {live: ['samples', 'defect', 'latency'], idle: ['champion', 'candidate', 'last']};
  window.ZeroDefectPanels?.register({key: 'model-deploy', title: '모델 배포 · 시험 서버 비교', topics: ['모델 배포', '카나리', '운영 반영', '시험 서버'],
    anchors: ['deploy.test', 'deploy.stable', 'deploy.cmp', 'deploy.human', 'deploy.prod'], target: {tab: 'training', type: 'training-job'},
    render: host => kit.panel(host, 'model-deploy', '모델 배포 · 시험 서버 비교', next => {
      data = next;
      const v = state(), numbers = tiles(v);
      TILE_ANCHORS[v.live ? 'live' : 'idle'].forEach((name, i) => { numbers.children[i].dataset.anchor = `deploy.${name}`; });
      return [el('p', {className: 'rt-status', textContent: status(v)}), kit.mark(flow(v), 'deploy'), numbers];
    })});

  function status(v) {
    if (v.waiting) return '기준 통과: 운영에 반영할지 정해 주세요. 누르기 전에는 운영 모델이 바뀌지 않습니다.';
    if (v.live) return `시험 중: 새 모델을 시험 서버 1대에서 실제 검사로 확인하고 있습니다. 비교 판단까지 ${span(Math.max(0, (new Date(v.live.decide_at) - Date.now()) / 1000))}`;
    if (v.fresh) return '새 후보가 있습니다. [시험 시작] 을 누르면 시험 서버 1대에서 먼저 검사해 봅니다.';
    const r = v.r;
    return `운영 모델 ${pair(v.det.champion, v.cls.champion)} 사용 중${r ? ` · 마지막 배포 ${(ROLL[r.status] || [r.status])[0]}${r.reason ? ` (${r.reason})` : ''}` : ''}`;
  }

  // ---------------------------------------------------------------- 접힌 자세히: 비교 표 · 별칭 · 배포 기록
  function compareDetail() {
    const c = data.canary_live || {}, s = data.settings;
    const models = c.models || (c.stable ? {[c.compared_by || 'detector']: {stable: c.stable, canary: c.canary}} : {});
    const NAME = {detector: '이상 탐지', classifier: '결함 분류'};
    const rows = Object.entries(models).flatMap(([key, m]) => [['운영', m.stable], ['시험', m.canary]].map(([who, g]) => [
      `${NAME[key]} · ${who}`, ver(g.version), String(g.samples ?? 0), key === 'detector' ? pct(g.defect_rate) : '—',
      key === 'detector' ? pct(g.review_rate) : '—', key === 'detector' && g.reviewed ? `${g.missed ?? 0}/${g.reviewed}` : '—',
      ms(g.latency_ms), ms(g.p95_ms)]));
    return el('details', {className: 'rt-log'}, el('summary', {textContent: '비교 자세히 (판단 기준)'}),
      table(['', '버전', '라인 검사 수', '불량 판정', '재검토 요청', '확정 미검출', '평균 시간', 'P95 시간'], rows),
      ...(c.notes || []).map(n => el('small', {className: 'hint', textContent: n})),
      el('small', {className: 'hint', textContent: `판단 기준: 라인 검사만(수동 · 후보 모델 검사 제외) 운영 · 시험 각 ${s.min_samples}건 이상 · 불량 판정 비율 +${Math.round(s.max_defect_rise * 100)}%p / -${Math.round((s.max_defect_drop ?? 0) * 100)}%p 이내 · 재검토 요청 +${Math.round((s.max_review_rise ?? 0) * 100)}%p 이내 · 평균 · P95 검사 시간 ${s.max_latency_ratio}배 이하 · 작업자 확정 ${s.min_reviewed ?? '—'}건 이상이면 미검출 비교. 통과해도 운영 반영은 사람이 버튼으로 합니다.`}));
  }

  function aliasTable() {
    const a = data.aliases;
    if (!a) return el('p', {className: 'sm-na'}, badge('MLflow 조회 실패', 'defect'));
    return table(['모델', '운영 @champion', '후보 @challenger', '시험 @canary', '이전 @previous'], [['이상 탐지', a.detector || {}], ['결함 분류', a.classifier || {}]]
      .map(([label, m]) => [label, ver(m.champion), m.challenger && m.challenger !== m.champion ? badge(ver(m.challenger), 'review') : '없음',
        m.canary ? badge(ver(m.canary), 'untyped') : '—', ver(m.previous)]));
  }

  function history() {
    if (!data.rollouts.length) return el('p', {className: 'hint', textContent: '배포 기록이 없습니다.'});
    return table(['시작', '상태', '이상 탐지', '결함 분류', '사유'], data.rollouts.map(r => {
      const [text, tone] = r.status === 'canary' && r.result?.verdict === 'passed' ? ['반영 대기', 'normal'] : ROLL[r.status] || [r.status, ''];
      const change = (a, b) => a === b ? ver(a) : `${ver(a)} → ${ver(b)}`;
      return [when(r.started_at), badge(text, tone), change(r.detector_from, r.detector_to), change(r.classifier_from, r.classifier_to), r.reason || '—'];
    }));
  }

  // ---------------------------------------------------------------- 그리기
  function render(next) {
    data = next;
    if (!data?.enabled) { root.replaceChildren(); return; }
    const v = state();
    const start = el('button', {type: 'button', className: 'primary', textContent: '시험 시작', disabled: !!v.live || !v.hasCand});
    start.title = !v.hasCand ? '시험할 새 후보가 없습니다. 재학습에서 학습하면 생깁니다.' : '';
    start.onclick = ask(`새 후보를 시험할까요?\n모델 서버 1대만 새 모델로 검사하고, ${data.settings.canary_minutes}분 뒤 운영 서버와 비교합니다. 기준을 통과해도 운영 반영은 따로 눌러야 합니다.`,
      () => send('/api/retrain/rollouts', 'POST', null, '시험을 시작했습니다. 시험 서버가 30초 안에 새 모델로 바뀝니다.', message));
    // 운영 반영: 비교 판단에서 기준을 통과한 뒤에만 (비교를 건너뛰는 즉시 확정은 없음)
    const confirm = el('button', {type: 'button', className: 'primary', textContent: '운영 반영', hidden: !v.waiting});
    confirm.onclick = ask('기준을 통과한 새 모델을 운영(@champion)에 반영할까요? 모든 모델 서버가 30초 안에 바뀝니다.', () => send('/api/retrain/rollouts/current', 'POST', {action: 'promote'}, '운영 모델을 바꿨습니다.', message));
    const abort = el('button', {type: 'button', className: 'secondary', textContent: v.waiting ? '반영 안 함' : '시험 취소', hidden: !v.live});
    abort.onclick = ask('시험을 멈추고 운영 모델만 쓰게 할까요?', () => send('/api/retrain/rollouts/current', 'POST', {action: 'abort'}, '시험을 취소했습니다.', message));
    const back = el('button', {type: 'button', className: 'secondary', textContent: '이전 모델로 되돌리기', disabled: !!v.live});
    back.onclick = ask('운영 모델을 @previous 로 되돌릴까요? 모든 모델 서버가 30초 안에 바뀝니다.', () => send('/api/retrain/rollback', 'POST', null, '이전 모델로 되돌렸습니다.', message));
    root.replaceChildren(el('section', {className: 'card rt-pipe'},
      el('div', {className: 'ii-bar'}, el('h3', {ariaLevel: '2', textContent: '모델 배포'}), v.live ? badge(v.waiting ? '반영 대기' : '시험 중', v.waiting ? 'normal' : 'review') : '', kit.explain('새 모델 운영에 반영해도 돼?')),
      el('p', {className: 'rt-status', textContent: status(v)}),
      el('div', {className: 'rt-flow-head'}, el('span', {textContent: '새 모델은 시험 서버 1대에서 먼저 검사하고, 운영 서버와 비교한 뒤 사람이 반영합니다'}),
        el('small', {textContent: '움직이는 점 = 지금 진행 중인 구간'})),
      flow(v), tiles(v),
      el('div', {className: 'rt-actions'}, start, confirm, abort, back), message,
      v.live ? compareDetail() : '',
      el('details', {className: 'rt-log'}, el('summary', {textContent: '모델 버전 (MLflow 별칭)'}), aliasTable()),
      el('details', {className: 'rt-log'}, el('summary', {textContent: `배포 기록 (최근 ${data.rollouts.length}건)`}), history())));
  }

  kit.deploy = {root, render};
})();
