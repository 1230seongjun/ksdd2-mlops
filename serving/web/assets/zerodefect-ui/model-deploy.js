// 재학습 탭의 [모델 배포] 보기: 새 모델을 시험 서버 1대(카나리)에서 먼저 검사하고, 운영 서버와 비교한 뒤 사람이 운영에 반영한다.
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

  function state() {
    const a = data.aliases || {}, det = a.detector || {}, cls = a.classifier || {};
    const r = data.rollouts[0] || null;
    const live = r?.status === 'canary' ? r : null;
    const waiting = !!live && live.result?.verdict === 'passed';
    const tried = (m, to) => r && r.status !== 'canary' && to === m.challenger;
    const hasCand = [det, cls].some(m => m.challenger && m.challenger !== m.champion);
    const fresh = [[det, r?.detector_to], [cls, r?.classifier_to]].some(([m, to]) => m.challenger && m.challenger !== m.champion && !tried(m, to));
    const done = live || fresh ? null : r;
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
      cmp: live ? (waiting ? (live.result?.forced ? '강제 진행' : '기준 통과') : `판단까지 ${span(left)}`) : !tested ? '시험 중에만' : passed ? (tested.result?.forced ? '강제 진행' : '기준 통과') : human ? '비교 전 취소' : '기준 미달',
      human: waiting ? '반영할지 결정' : done?.status === 'promoted' ? '반영함' : done?.status === 'aborted' ? (human ? '반영 안 함' : '자동 취소') : '통과하면 버튼',
      prod: ['promoted', 'rolled_back'].includes(done?.status) ? pair(done.detector_to, done.classifier_to) : done?.status === 'aborted' ? '운영 모델 그대로' : '반영하면 30초 안에 전체',
    };
    return {r, live, waiting, fresh, hasCand, done, st, sub, traffic, det, cls};
  }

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
    if (e.lt === 'on') moving.push(pulses(PATH.lt, 1, 2.4), pulses(PATH.ls, 2, 2.4));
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
        tile('평균 검사 시간', ms(t.latency_ms), `운영 ${ms(o.latency_ms)} · 참고용 (판단에 쓰지 않음)`));
    }
    const r = v.r;
    return el('div', {className: 'rt-tiles'},
      tile('운영 모델', pair(v.det.champion, v.cls.champion), '모든 서버가 지금 쓰는 모델'),
      tile('새 후보', v.hasCand ? pair(v.det.challenger || v.det.champion, v.cls.challenger || v.cls.champion) : '없음', v.hasCand ? (v.fresh ? '아직 시험 전' : '시험해 본 후보') : '재학습에서 학습하면 생김'),
      tile('마지막 배포', r ? (ROLL[r.status] || [r.status])[0] : '없음', r ? when(r.finished_at || r.started_at) : ''));
  }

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
    if (v.waiting && v.live.result.forced) return '강제 시험 끝: 검증에서 운영보다 나빴던 모델입니다. 누르기 전에는 운영 모델이 바뀌지 않습니다.';
    if (v.waiting) return '기준 통과: 운영에 반영할지 정해 주세요. 누르기 전에는 운영 모델이 바뀌지 않습니다.';
    if (v.live) return `시험 중: 새 모델을 시험 서버 1대에서 실제 검사로 확인하고 있습니다. 비교 판단까지 ${span(Math.max(0, (new Date(v.live.decide_at) - Date.now()) / 1000))}`;
    if (v.fresh) return '새 후보가 있습니다. [시험 시작] 을 누르면 시험 서버 1대에서 먼저 검사해 봅니다.';
    const r = v.r;
    return `운영 모델 ${pair(v.det.champion, v.cls.champion)} 사용 중${r ? ` · 마지막 배포 ${(ROLL[r.status] || [r.status])[0]}${r.reason ? ` (${r.reason})` : ''}` : ''}`;
  }

  const NAME = {detector: '이상 탐지', classifier: '결함 분류'};
  const changed = r => ['detector', 'classifier'].filter(k => r[k + '_to'] && r[k + '_to'] !== r[k + '_from']);
  const versions = (r, side) => changed(r).map(k => `${NAME[k].slice(-2)} ${ver(r[`${k}_${side}`])}`).join(' · ') || pair(r['detector_' + side], r['classifier_' + side]);
  const badgeOf = r => r.status === 'canary' && r.result?.verdict === 'passed' ? ['반영 대기', 'normal'] : ROLL[r.status] || [r.status, ''];

  function facts(v) {
    const cell = (label, value, note, tone = '') => { const n = el('div', {className: 'mp-kpi'}, el('span', {className: 'mp-kpi-label', textContent: label}), el('strong', {textContent: value}), el('small', {textContent: note})); n.dataset.tone = tone; return n; };
    const news = [['이상 탐지', v.det], ['결함 분류', v.cls]].filter(([, m]) => m.challenger && m.challenger !== m.champion);
    const prev = [v.det, v.cls].some(m => m.previous && m.previous !== m.champion);
    return el('div', {className: 'rt-facts'},
      cell('운영 모델', `${ver(v.det.champion)} · ${ver(v.cls.champion)}`, '이상 탐지 · 결함 분류'),
      cell('새 후보', news.map(([, m]) => ver(m.challenger)).join(' · ') || '없음', news.length ? `${news.length === 1 ? `${news[0][0]}만` : '이상 탐지 · 결함 분류'} · ${v.waiting ? (v.live.result.forced ? '강제 시험 끝' : '시험 통과') : v.live ? '시험 중' : v.fresh ? '시험 전' : '시험해 봄'}` : '재학습이 기준을 통과하면 생김', news.length ? 'ok' : ''),
      cell('이전 모델', prev ? `${ver(v.det.previous || v.det.champion)} · ${ver(v.cls.previous || v.cls.champion)}` : '없음', prev ? '문제가 생기면 되돌릴 모델' : '되돌릴 모델이 없음'),
      cell('마지막 배포', v.r ? badgeOf(v.r)[0] : '없음', v.r ? kit.brief(v.r.finished_at || v.r.started_at) : '아직 배포 기록 없음', v.r?.status === 'promoted' ? 'ok' : ''));
  }

  const STEP_PATH = {t: 'M185 100 H250', c: 'M450 100 H535', p: 'M595 100 H690'};
  function stepFlow(v) {
    const {live, waiting, done, st, sub} = v;
    const cmp = live && !waiting ? 'pending' : st.cmp === 'skipped' ? 'pending' : st.cmp;
    const prod = waiting ? 'waiting' : done?.status === 'aborted' ? 'pending' : st.prod;
    const test = done?.status === 'aborted' && cmp === 'failed' ? 'succeeded' : st.test;
    const e = {t: into(test), c: into(cmp), p: into(prod)};
    const svg = `<svg viewBox="0 0 870 178" class="rt-map rt-map-train" role="img">
      ${['1단계', '2단계', '3단계', '4단계'].map((t, i) => `<text x="${[100, 350, 565, 775][i]}" y="40" class="rt-step">${t}</text>`).join('')}
      ${lines(STEP_PATH, e)}
      ${box('cand', 15, 72, 170, 56, '새 모델 후보', live || (done && done.status !== 'rolled_back') ? versions(live || done, 'to') : [['탐지', v.det], ['분류', v.cls]].filter(([, m]) => m.challenger && m.challenger !== m.champion).map(([n, m]) => `${n} ${ver(m.challenger)}`).join(' · ') || '없음', st.cand)}
      ${box('test', 250, 72, 200, 56, '시험 서버 1대', live ? sub.test : test === 'succeeded' ? '시험 끝' : done?.status === 'aborted' ? '시험 취소' : '실제 검사 일부로 시험', test)}
      <g class="rt-n" data-state="${cmp}" data-key="cmp"><polygon points="565,72 595,100 565,128 535,100" class="rt-shape"/><path d="M554 100 l7 7 l13 -14" class="rt-check"/></g>
      ${under(565, 152, '운영과 비교', live && !waiting ? sub.cmp : cmp === 'pending' ? '시험 뒤 자동' : sub.cmp, cmp)}
      ${box('prod', 690, 72, 170, 56, '운영 반영', waiting ? '사람이 결정할 차례' : done?.status === 'aborted' ? '운영 모델 그대로' : prod === 'succeeded' ? sub.prod : '사람이 눌러야 바뀜', prod)}
      ${Object.entries(e).filter(([, x]) => x === 'on').map(([k]) => pulses(STEP_PATH[k], 2, 1.4)).join('')}
    </svg>`;
    return picture(svg, `모델 배포 흐름: 시험 ${sub.test}, 비교 ${sub.cmp}, 운영 반영 ${sub.prod}`);
  }

  // 라인 시험 점검: 서버(retrain_canary.check_pair)와 같은 항목을 화면용으로 계산한다. 정답이 없어 검사 수만 판단에 쓰고 불량 판정 비율은 참고로 보인다
  // 재검토 요청 · 놓친 불량 · 검사 시간은 작업자나 서버 상태에 따라 달라져 넣지 않는다
  function checks(c, s) {
    const models = Object.values(c?.models || {}), d = c?.models?.detector;
    if (!models.length) return [];
    const least = Math.min(...models.flatMap(m => [m.stable.samples || 0, m.canary.samples || 0])), enough = least >= s.min_samples;
    const pp = x => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%p`;
    const list = [{label: '검사 수', value: `${least}건`, note: '운영과 시험 중 적은 쪽', ok: enough || null, limit: `${s.min_samples}건 이상`}];
    if (d) {
      const rise = d.canary.defect_rate - d.stable.defect_rate;
      list.push({label: '불량 판정 비율', value: d.canary.defect_rate == null || d.stable.defect_rate == null ? '—' : pp(rise), note: `운영 ${pct(d.stable.defect_rate)} · 시험 ${pct(d.canary.defect_rate)}`, ok: null, tail: '참고용 (판단에 쓰지 않음)'});
    }
    return list;
  }
  const checkRow = list => el('div', {className: 'rt-checks'}, ...list.map(c => {
    const node = el('div', {className: 'rt-check-card'}, el('small', {textContent: c.label}), el('strong', {textContent: c.value}), el('span', {textContent: c.note}), c.limit || c.tail ? el('span', {className: 'rt-limit', textContent: c.tail || `기준 ${c.limit}`}) : '');
    node.dataset.tone = c.ok == null ? '' : c.ok ? 'ok' : 'bad';
    return node;
  }));
  const block = (title, hint, ...body) => el('section', {className: 'rt-block'}, el('h4', {ariaLevel: '3', textContent: title}), el('p', {className: 'hint', textContent: hint}), ...body);

  // 학습 때 점수: 새 모델과 그때의 운영 모델을 같은 검증 사진으로 잰 값 (retrain_runs.jobs 의 metrics, 화면은 읽기만)
  const SCORES = {
    detector: ['anomaly', [['불량을 찾은 비율 (재현율)', 'val_recall', 'champion_val_recall'], ['불량 판정이 맞은 비율 (정밀도)', 'val_precision', 'champion_val_precision'], ['종합 점수 (AP)', 'val_average_precision', 'champion_val_average_precision']]],
    classifier: ['classifier', [['전체 정확도 (정상 포함)', 'best_all_acc', 'champion_val_all_acc'], ['결함 색을 맞힌 비율', 'best_color_acc', 'champion_val_color_acc']]],
  };
  // 검증셋 비교: 라벨이 있고 학습에 쓰지 않은 사진으로 두 모델을 잰 장 수. 시험을 시작한 뒤에는 서버가 저장한 값, 그 전에는 학습 기록의 점수를 쓴다
  // 통과 기준은 서버(retrain_canary.check_holdout)와 같다. 최종 판단은 서버가 한다
  function holdoutOf(targets, saved) {
    const out = {};
    for (const [key, version] of Object.entries(targets)) {
      if (saved?.[key]) { out[key] = saved[key]; continue; }
      const m = data.runs.map(r => r.jobs?.[SCORES[key][0]]).find(j => j?.metrics && Number(j.registered_model_version) === Number(version))?.metrics || {};
      if (!m.holdout_defect || m.champion_holdout_version == null) continue;
      const side = p => key === 'detector' ? {missed: m[`${p}false_negatives`], false_alarms: m[`${p}false_positives`]} : {wrong_type: Math.round((1 - m[`${p}color_acc`]) * m.holdout_defect)};
      out[key] = {normal: m.holdout_normal, defect: m.holdout_defect, stable: side('champion_holdout_'), canary: side('holdout_')};
    }
    return out;
  }
  function holdoutChecks(found) {
    const s = data.settings, d = found.detector, c = found.classifier;
    const row = (label, h, field, total, unit, ok, limit) => ({label, value: `${h.stable[field]}장 → ${h.canary[field]}장`, note: `운영 → 새 모델 · ${unit} ${total}장 중`, ok, limit});
    return [
      ...(d ? [row('놓친 불량', d, 'missed', d.defect, '불량', d.canary.missed - d.stable.missed <= s.max_missed_rise, s.max_missed_rise ? `운영보다 ${s.max_missed_rise}장까지` : '운영보다 많지 않게'),
        row('불량으로 잘못 본 정상', d, 'false_alarms', d.normal, '정상', (d.canary.false_alarms - d.stable.false_alarms) / d.normal <= s.max_false_rise, `운영보다 ${Math.floor(d.normal * s.max_false_rise)}장까지`)] : []),
      ...(c ? [row('유형을 틀린 불량', c, 'wrong_type', c.defect, '불량', (c.canary.wrong_type - c.stable.wrong_type) / c.defect <= s.max_type_drop, `운영보다 ${Math.floor(c.defect * s.max_type_drop)}장까지`)] : []),
    ];
  }
  const holdoutBlock = found => block('정답을 아는 사진으로 비교', '학습에 쓰지 않은 검증 사진을 두 모델이 똑같이 판정한 결과입니다. 더 나은 모델인지는 이 결과로 정합니다.', checkRow(holdoutChecks(found)));
  const compareBlock = (targets, saved) => { const found = holdoutOf(targets, saved); return Object.keys(found).length ? holdoutBlock(found) : scoreBlock(targets); };

  function scoreBlock(targets) {
    const parts = Object.entries(targets).filter(([, version]) => version).map(([key, version]) => {
      const [job, items] = SCORES[key], m = data.runs.map(r => r.jobs?.[job]).find(j => j?.metrics && Number(j.registered_model_version) === Number(version))?.metrics || {};
      const known = items.filter(([, now, old]) => m[now] != null && m[old] != null);
      if (!known.length) return el('p', {className: 'rt-note', textContent: `${NAME[key]} ${ver(version)}: 운영 모델과 비교한 학습 점수 기록이 없습니다.`});
      const point = x => `${(x * 100).toFixed(2)}%`, diffs = known.map(([, now, old]) => Math.round((m[now] - m[old]) * 1e4) / 100);
      const up = diffs.filter(x => x > 0).length, down = diffs.filter(x => x < 0).length;
      const sum = !up && !down ? '점수가 모두 같음' : !down ? '내린 점수 없음' : !up ? '오른 점수 없음' : `오른 점수 ${up}개 · 내린 점수 ${down}개`;
      const missed = m.val_false_negatives, wrong = m.val_false_positives;
      return el('div', {className: 'rt-score'},
        table([NAME[key], '운영 모델 (학습 당시)', `새 모델 ${ver(version)}`, '차이'], known.map(([label, now, old], i) => {
          const diff = el('span', {className: 'rt-diff', textContent: diffs[i] ? `${diffs[i] > 0 ? '+' : ''}${diffs[i].toFixed(2)}%p` : '같음'});
          diff.dataset.tone = diffs[i] > 0 ? 'ok' : diffs[i] < 0 ? 'bad' : '';
          return [label, point(m[old]), point(m[now]), diff];
        })),
        el('p', {className: 'rt-note', textContent: `${sum}${key === 'detector' && missed != null && wrong != null ? ` · 새 모델이 검증 사진에서 놓친 불량 ${missed}장, 불량으로 잘못 본 정상 ${wrong}장` : ''}`}));
    });
    return parts.length ? block('학습 때 점수', '더 정확해졌는지 봅니다. 두 모델을 같은 검증 사진으로 잰 값이고, 차이가 작으면 비슷한 모델입니다.', ...parts) : '';
  }
  const targetsOf = r => Object.fromEntries(changed(r).map(k => [k, r[k + '_to']]));
  const candidates = v => Object.fromEntries([['detector', v.det], ['classifier', v.cls]].filter(([, m]) => m.challenger && m.challenger !== m.champion).map(([k, m]) => [k, m.challenger]));
  const trialBlock = list => block('실제 라인 시험', '실제 라인에서도 문제없이 검사하는지 봅니다. 라인 사진에는 정답이 없어 누가 더 정확한지는 위 비교로 정합니다.', checkRow(list));

  function card(tone, word, small, main, note, ...buttons) {
    const node = el('div', {className: 'rt-verdict'}, el('span', {className: 'rt-verdict-word', textContent: word}), el('div', {}, el('small', {textContent: small}), el('strong', {textContent: main}), el('p', {textContent: note})),
      buttons.length ? el('div', {className: 'rt-verdict-actions'}, ...buttons) : '');
    node.dataset.tone = tone;
    return node;
  }

  function history(back) {
    const rows = data.rollouts.slice(0, 5).map(r => {
      const why = (r.reason || '').split(' · '), [text, tone] = badgeOf(r);
      return [when(r.started_at), `${versions(r, 'from')} → ${changed(r).map(k => ver(r[k + '_to'])).join(' · ') || '같음'}`, badge(text, tone), r.status === 'canary' ? '—' : why.length > 1 ? `${why[0]} 외 ${why.length - 1}건` : why[0].split(' (')[0] || '—',
        el('span', {className: 'rt-row-actions'}, el('button', {type: 'button', className: 'secondary rt-remove', textContent: '보기', onclick: () => record(r)}))];
    });
    return el('section', {className: 'rt-history'}, el('div', {className: 'rt-history-head'}, el('h4', {ariaLevel: '3', textContent: '최근 배포'}), back),
      rows.length ? table(['시각', '바뀐 모델', '결과', '이유', ''], rows) : el('p', {className: 'hint', textContent: '배포 기록이 없습니다.'}));
  }
  function record(r) {
    const [text] = badgeOf(r), list = checks(r.status === 'canary' && data.canary_live ? data.canary_live : r.result, data.settings);
    kit.dialog('rt-rollout', `모델 배포 #${r.id}`, when(r.started_at),
      card(r.status === 'promoted' ? 'ok' : r.status === 'aborted' ? 'bad' : '', text, '새 모델', versions(r, 'to'), r.reason || '진행 중'),
      r.status === 'rolled_back' ? '' : compareBlock(targetsOf(r), r.result?.holdout), list.length ? trialBlock(list) : el('p', {className: 'rt-note', textContent: '비교 기록이 없습니다.'}));
  }

  const worseText = found => holdoutChecks(found).filter(c => !c.ok).map(c => `${c.label} ${c.value}`).join(' · ');

  function render(next) {
    data = next;
    if (!data?.enabled) { root.replaceChildren(); return; }
    const v = state(), minutes = data.settings.canary_minutes;
    const button = (className, textContent, text, url, body, done) => el('button', {type: 'button', className, textContent, onclick: ask(text, () => send(url, 'POST', body, done, message))});
    const start = button('primary', v.hasCand && !v.fresh ? '다시 시험' : '시험 시작', `새 후보를 시험할까요?\n모델 서버 1대만 새 모델로 검사하고, ${minutes}분 뒤 운영 서버와 비교합니다. 기준을 통과해도 운영 반영은 따로 눌러야 합니다.`, '/api/retrain/rollouts', null, '시험을 시작했습니다. 시험 서버가 30초 안에 새 모델로 바뀝니다.');
    const worse = v.live ? [] : holdoutChecks(holdoutOf(candidates(v))).filter(c => !c.ok);
    start.disabled = !v.hasCand || worse.length > 0;
    start.title = !v.hasCand ? '시험할 새 후보가 없습니다. 재학습에서 학습하면 생깁니다.' : worse.length ? `운영 모델보다 나빠 시험하지 않습니다: ${worse.map(c => c.label).join(' · ')}` : '';
    // 강제 시험 (시연용, RETRAIN_FORCE=on 인 환경만): 검증에서 막힌 후보도 시험 서버에 넣는다. 운영 모델은 지우지 않고 이전 모델로 남는다
    const forced = !!v.live?.result?.forced, bad = forced ? worseText(v.live.result.holdout || {}) : '';
    const force = data.settings.force && worse.length ? [button('secondary', '강제로 시험', `검증에서 운영 모델보다 나빴던 후보입니다.\n${worseText(holdoutOf(candidates(v)))}\n\n시연용으로 시험 서버 1대에만 넣을까요? 운영 모델은 그대로이고, ${minutes}분 뒤 [강제 반영] 을 눌러야 바뀝니다.`, '/api/retrain/rollouts', {force: true}, '강제로 시험을 시작했습니다. 시험 서버가 30초 안에 새 모델로 바뀝니다.')] : [];
    const cancel = text => button('secondary', text, '시험을 멈추고 운영 모델만 쓰게 할까요?', '/api/retrain/rollouts/current', {action: 'abort'}, '시험을 끝냈습니다. 운영 모델은 그대로입니다.');
    const confirm = button('primary', '운영 반영', '기준을 통과한 새 모델을 운영에 반영할까요? 모든 모델 서버가 30초 안에 바뀝니다.', '/api/retrain/rollouts/current', {action: 'promote'}, '운영 모델을 바꿨습니다.');
    const canBack = !v.live && [v.det, v.cls].some(m => m.previous && m.previous !== m.champion);
    const back = canBack ? button('secondary', '이전 모델로 되돌리기', '운영 모델을 이전 모델로 되돌릴까요? 모든 모델 서버가 30초 안에 바뀝니다.', '/api/retrain/rollback', null, '이전 모델로 되돌렸습니다.') : '';
    const live = v.live, list = checks(live ? (v.waiting ? live.result : data.canary_live) : null, data.settings);
    let result = '';
    if (v.waiting && forced) result = card('bad', '강제', '시험 끝', `${versions(live, 'to')}, 운영에 강제로 반영할까요?`, `검증에서 운영보다 나빴던 모델입니다: ${bad}. 지금 운영 모델은 지우지 않고 이전 모델로 남깁니다.`, cancel('반영 안 함'),
      button('primary', '강제 반영', '검증에서 나빴던 모델을 운영에 반영할까요?\n지금 운영 모델은 이전 모델로 남아 [이전 모델로 되돌리기] 로 되돌릴 수 있습니다.', '/api/retrain/rollouts/current', {action: 'promote'}, '운영 모델을 바꿨습니다.'));
    else if (v.waiting) result = card('ok', '통과', '시험 결과', `${versions(live, 'to')}, 운영에 반영할까요?`, '누르기 전에는 운영 모델이 바뀌지 않습니다.', cancel('반영 안 함'), confirm);
    else if (live) {
      const total = new Date(live.decide_at) - new Date(live.started_at), bar = el('progress', {max: 100, value: Math.min(100, (Date.now() - new Date(live.started_at)) / total * 100)});
      bar.setAttribute('aria-label', '시험 진행');
      result = card('run', forced ? '강제 시험 중' : '시험 중', '시험 서버 1대', `${versions(live, 'to')} (운영은 ${versions(live, 'from')})`, `비교 판단까지 ${span(Math.max(0, (new Date(live.decide_at) - Date.now()) / 1000))}`, cancel('시험 취소'));
      result.append(bar);
    } else if (v.done?.status === 'aborted') result = card('bad', '반영 안 함', '마지막 시험', `운영 모델 ${pair(v.det.champion, v.cls.champion)} 유지`, v.done.reason || '');
    else if (v.done?.status === 'promoted') result = card(v.done.result?.forced ? 'bad' : 'ok', v.done.result?.forced ? '강제 반영됨' : '반영됨', '마지막 배포', `${versions(v.done, 'to')} 사용 중`, v.done.reason || '');
    if (worse.length) result = card('bad', '시험 안 함', '새 후보', `운영 모델 ${pair(v.det.champion, v.cls.champion)} 유지`, `새 후보가 운영 모델보다 나쁩니다: ${worse.map(c => `${c.label} ${c.value}`).join(' · ')}. 데이터를 더해 다시 학습하세요.`, ...force);
    root.replaceChildren(el('section', {className: 'card rt-pipe'},
      el('div', {className: 'ii-bar'}, el('h3', {ariaLevel: '2', textContent: '모델 배포'}), el('span', {className: 'rt-auto-badge'}, live ? badge(v.waiting ? '반영 대기' : '시험 중', v.waiting ? 'normal' : 'review') : badge(v.fresh ? '새 후보 있음' : v.hasCand ? '시험해 본 후보' : '새 후보 없음', v.fresh ? 'normal' : '')),
        kit.explain('새 모델 운영에 반영해도 돼?'), live ? '' : start),
      facts(v), stepFlow(v), result, compareBlock(live ? targetsOf(live) : candidates(v), live?.result?.holdout), live && list.length ? trialBlock(list) : '', message, history(back)));
  }

  kit.deploy = {root, render};
})();
