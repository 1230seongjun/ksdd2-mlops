// 재학습 탭 위쪽: 재학습 흐름 · 일정(일별 · 주별) · 실행 기록 · 모델 승격(카나리) · 되돌리기.
// 데이터: /api/retrain/overview (retrain_engine.py). retrain 피처가 없는 환경은 enabled=false 라 아무것도 그리지 않는다.
// 재학습 탭을 처음 열 때 불러온다 (session.js LAZY). 모양은 styles/retrain-pipeline.css.
(() => {
  const panel = document.getElementById('panel-training');
  if (!panel || !window.ZeroDefectQuery || !window.ZeroDefectUI) return;
  const {el, badge, table, when} = ZeroDefectUI;
  const pct = v => v == null ? '—' : `${(v * 100).toFixed(1)}%`;
  const ms = v => v == null ? '—' : `${Math.round(v)}ms`;
  const span = s => s == null ? '—' : s < 60 ? `${Math.round(s)}초` : s < 3600 ? `${Math.floor(s / 60)}분` : `${Math.floor(s / 3600)}시간 ${Math.round(s / 60 % 60)}분`;
  const WEEK = ['월', '화', '수', '목', '금', '토', '일'];
  const RUN = {queued: ['대기', 'review'], running: ['진행 중', 'review'], succeeded: ['완료', 'normal'], failed: ['실패', 'defect'], skipped: ['건너뜀', '']};
  const STEP = {pending: '대기', waiting: '기다리는 중', running: '진행 중', succeeded: '완료', failed: '실패', skipped: '건너뜀', aborted: '취소', none: '해당 없음'};
  const ROLL = {canary: ['카나리 진행 중', 'review'], promoted: ['운영 반영', 'normal'], aborted: ['취소', 'defect'], rolled_back: ['되돌림', 'untyped']};
  const ver = v => v ? `v${v}` : '없음';

  let data = null, picked = null, busy = false;
  const root = el('section', {className: 'card rt-pipe', id: 'retrain-pipeline', hidden: true});
  root.setAttribute('aria-labelledby', 'rt-pipe-title');
  document.getElementById('training-feedback')?.after(root);
  const message = el('p', {className: 'status', role: 'status'});

  async function send(url, method, body, done) {
    if (busy) return;
    busy = true; message.textContent = '처리 중입니다.'; message.classList.remove('error');
    try {
      const response = await fetch(url, {method, credentials: 'same-origin', cache: 'no-store',
        headers: {'Content-Type': 'application/json'}, body: body ? JSON.stringify(body) : undefined});
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : `요청 실패 (HTTP ${response.status})`);
      message.textContent = done;
    } catch (error) {
      message.textContent = error.message; message.classList.add('error');
    } finally { busy = false; poller.refresh(); }
  }
  const ask = (text, fn) => () => { if (window.confirm(text)) fn(); };

  // ---------------------------------------------------------------- 흐름 (모니터링의 검사 흐름처럼 한 장의 그림)
  // 왼쪽 ① 재학습: 확정 데이터 → 학습 세트 → 이상 탐지 · 결함 분류 → 품질 기준 → 후보 등록 / 기준 미달
  // 오른쪽 ② 승격: 라인 검사 요청이 모델 서버 3대(운영 2 · 카나리 1)로 나뉨 → 비교 판단 → @champion 또는 취소
  // 움직이는 점은 지금 진행 중인 구간만 표시한다 (실제 데이터 양이 아니라 진행 여부). 모션 감소 설정이면 멈춘다
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
  const PATH = {
    e1: 'M96 150 H146',
    e2a: 'M208 150 C234 150 234 100 258 100', e2b: 'M208 150 C234 150 234 200 258 200',
    e3a: 'M376 100 C400 100 400 150 418 150', e3b: 'M376 200 C400 200 400 150 418 150',
    e4p: 'M472 150 C486 150 486 95 498 95', e4f: 'M472 150 C486 150 486 205 498 205',
    feed: 'M562 95 C640 95 640 34 700 34 H800 V58',
    e5c: 'M664 150 C706 150 706 80 748 80', e5a: 'M664 150 H748', e5b: 'M664 150 C706 150 706 220 748 220',
    e6c: 'M852 80 C886 80 886 150 902 150', e6a: 'M852 150 H902', e6b: 'M852 220 C886 220 886 150 902 150',
  };
  const edgeOf = s => ['running', 'waiting'].includes(s) ? 'on' : s === 'succeeded' ? 'done' : ['failed', 'aborted'].includes(s) ? 'bad' : s === 'none' ? 'none' : 'idle';
  const pulses = (d, n, dur) => Array.from({length: n}, (_, i) =>
    `<circle r="4" class="rt-pulse"><animateMotion dur="${dur}s" begin="${(i * dur / n).toFixed(2)}s" repeatCount="indefinite" path="${d}"/></circle>`).join('');
  const word = s => STEP[s] || '대기';

  function flow(run, rollout, traffic) {
    const steps = Object.fromEntries((run?.steps || []).map(s => [s.key, s]));
    const daily = run?.kind === 'daily';
    const waiting = rollout?.status === 'canary' && rollout.result?.verdict === 'passed';   // 기준 통과 · 사람이 운영 반영 대기
    const live = rollout?.status === 'canary' && !waiting;
    const reg = steps.register?.detail || '';
    // 데이터 준비: 학습 로그의 [학습 데이터] 줄 (retrain_engine.follow_data). 예전 기록은 학습 시작 여부로 짐작
    const prep = steps.data;
    const prepLines = prep?.detail && typeof prep.detail === 'object' ? Object.values(prep.detail).flat() : [];
    const added = (prep?.detail?.anomaly || []).reduce((n, line) => n + Number(line.match(/작업자 확정 (\d+)장/)?.[1] || 0), 0);
    const st = {
      data: prep ? (prep.status === 'pending' ? steps.trainer?.status || 'pending' : prep.status)
        : ['running', 'succeeded', 'failed'].includes(steps.anomaly?.status) ? 'succeeded' : steps.trainer?.status || 'pending',
      anomaly: steps.anomaly?.status || 'pending',
      classifier: daily ? 'none' : steps.classifier?.status || 'pending',
      gate: daily ? 'none' : steps.register?.status || 'pending',
    };
    st.pass = daily ? 'none' : /후보 등록/.test(reg) ? 'succeeded' : 'pending';
    st.fail = daily ? 'none' : /기준 미달|등록 안 됨/.test(reg) ? 'failed' : 'pending';
    st.canary = live ? 'running' : waiting ? 'waiting' : rollout ? ({promoted: 'succeeded', aborted: 'aborted', rolled_back: 'skipped'}[rollout.status] || 'pending') : 'pending';
    const champ = data.aliases?.detector?.champion;
    const vStable = live ? rollout.detector_from : champ, vCanary = live ? rollout.detector_to : champ;
    const left = live ? Math.max(0, (new Date(rollout.decide_at) - Date.now()) / 1000) : null;
    const verdict = live ? `판단까지 ${span(left)}` : waiting ? '통과 · 사람 반영 대기' : !rollout ? '승격 대기' : rollout.status === 'promoted' ? `운영 반영 ${ver(rollout.detector_to)}`
      : rollout.status === 'aborted' ? '취소 · 운영 그대로' : `되돌림 ${ver(rollout.detector_to)}`;
    const edge = {e1: edgeOf(st.data), e2a: edgeOf(st.anomaly), e2b: edgeOf(st.classifier), e3a: edgeOf(st.gate),
      e3b: edgeOf(st.gate), e4p: edgeOf(st.pass), e4f: st.fail === 'failed' ? 'bad' : edgeOf(st.fail),
      feed: daily ? 'none' : live ? 'on' : rollout?.status === 'promoted' ? 'done' : 'idle'};   // 일별은 후보를 만들지 않는다
    // 라인 → 서버: 최근 1분에 검사가 있으면 카나리가 없어도 흐름 (카나리 서버도 운영 모델로 검사). 서버 → 비교 판단: 카나리 중에만
    const flowing = live || traffic > 0;
    for (const k of ['e5c', 'e5a', 'e5b']) edge[k] = flowing ? 'on' : 'idle';
    for (const k of ['e6c', 'e6a', 'e6b']) edge[k] = live ? 'on' : 'idle';
    const moving = [];
    if (edge.e1 === 'on') moving.push(pulses(PATH.e1, 2, 1.2));
    if (edge.e2a === 'on') moving.push(pulses(PATH.e2a, 2, 1.4));
    if (edge.e2b === 'on') moving.push(pulses(PATH.e2b, 2, 1.4));
    if (edge.e3b === 'on' || edge.e3a === 'on') moving.push(pulses(PATH.e3a, 1, 1.4), pulses(PATH.e3b, 1, 1.4));
    if (live && !daily) moving.push(pulses(PATH.feed, 1, 3));
    if (flowing) moving.push(pulses(PATH.e5c, 1, 2.4), pulses(PATH.e5a, 2, 2.4), pulses(PATH.e5b, 2, 2.4));
    if (live) moving.push(pulses(PATH.e6c, 1, 2.4), pulses(PATH.e6a, 2, 2.4), pulses(PATH.e6b, 2, 2.4));
    const box = (key, x, y, w, h, title, sub, state) => `<g class="rt-n" data-state="${state}" data-key="${key}">
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" class="rt-shape"/>
      <text x="${x + w / 2}" y="${y + h / 2 - 3}" class="rt-t">${esc(title)}</text>
      <text x="${x + w / 2}" y="${y + h / 2 + 13}" class="rt-s">${esc(sub)}</text></g>`;
    const under = (x, y, title, sub, state) => `<text x="${x}" y="${y}" class="rt-t">${esc(title)}</text><text x="${x}" y="${y + 16}" class="rt-s rt-w" data-state="${state}">${esc(sub)}</text>`;
    const svg = `<svg viewBox="0 0 1000 262" class="rt-map" role="img" aria-label="${esc(`재학습 흐름: 데이터 ${word(st.data)}, 이상 탐지 ${word(st.anomaly)}, 결함 분류 ${word(st.classifier)}, 품질 기준 ${word(st.gate)}, 카나리 ${word(st.canary)}, ${verdict}`)}">
      <text x="18" y="20" class="rt-zone">① 재학습 ${run ? (daily ? '· 일별 (가벼운 학습)' : '· 주별 (정식 후보)') : ''}</text>
      <text x="604" y="20" class="rt-zone">② 승격 · 카나리</text>
      <line x1="584" y1="8" x2="584" y2="254" class="rt-divider"/>
      ${Object.entries(PATH).map(([k, d]) => `<path d="${d}" class="rt-e" data-edge="${edge[k]}"/>`).join('')}
      <g class="rt-n" data-state="${st.data}" data-key="data"><title>${esc(prepLines.length ? prepLines.join('\n') : '작업자가 재검토에서 확정한 검사 기록 (review_status = finalized)')}</title>
        <path d="M26 129 V171 A34 9 0 0 0 94 171 V129" class="rt-shape"/><ellipse cx="60" cy="129" rx="34" ry="9" class="rt-shape rt-cap"/>
        <path d="M26 143 A34 9 0 0 0 94 143 M26 157 A34 9 0 0 0 94 157" class="rt-line"/></g>
      ${under(60, 202, '확정 데이터', prepLines.length ? `작업자 확정 ${added}장` : word(st.data), st.data)}
      <g class="rt-n" data-state="${st.data}" data-key="set"><title>${esc(prepLines.length ? prepLines.join('\n') : '학습 시작 때 기본 데이터 + 작업자 확정 이미지로 학습 폴더를 다시 만든다 (build_dataset.py)')}</title>
        <rect x="158" y="124" width="44" height="34" rx="4" class="rt-shape rt-back"/><rect x="152" y="131" width="44" height="34" rx="4" class="rt-shape rt-back"/>
        <rect x="146" y="138" width="44" height="34" rx="4" class="rt-shape"/></g>
      ${under(176, 202, '학습 세트', {running: '만드는 중', waiting: '학습 서버 기다림', failed: '준비 실패', succeeded: prepLines.length ? '기본 + 확정 합침' : '완료'}[st.data] || '학습 시작 때 다시 만듦', st.data)}
      ${box('anomaly', 258, 75, 118, 50, '이상 탐지', `${daily ? '기억 창고만' : '미세조정'} · ${word(st.anomaly)}`, st.anomaly)}
      ${box('classifier', 258, 175, 118, 50, '결함 분류', daily ? '일별은 안 함' : `색 · 위치 · ${word(st.classifier)}`, st.classifier)}
      <g class="rt-n" data-state="${st.gate}" data-key="gate"><polygon points="445,123 472,150 445,177 418,150" class="rt-shape"/>
        <path d="M434 150 l7 7 l13 -14" class="rt-check"/></g>
      ${under(445, 202, '품질 기준', daily ? '일별은 안 함' : word(st.gate), st.gate)}
      ${box('pass', 498, 72, 64, 46, daily ? '등록 안 함' : '후보 등록', daily ? 'MLflow 기록만' : '@challenger', st.pass)}
      ${box('fail', 498, 182, 64, 46, '기준 미달', daily ? '—' : '등록 안 함', st.fail)}
      <text x="806" y="27" class="rt-s">${live ? `새 모델 ${esc(ver(vCanary))} → 카나리` : '@canary'}</text>
      <g class="rt-n" data-state="${flowing ? 'running' : 'pending'}" data-key="src"><circle cx="642" cy="150" r="22" class="rt-shape"/>
        <path d="M631 143 h22 M631 150 h22 M631 157 h14" class="rt-line"/></g>
      ${under(642, 196, '라인 검사 요청', traffic == null ? '요청마다 서버로 나뉨' : traffic ? `최근 1분 ${traffic}건` : '최근 1분 검사 없음', flowing ? 'running' : 'pending')}
      ${box('canary', 748, 58, 104, 44, `카나리 서버 ${esc(ver(vCanary))}`, live ? '새 모델 · 약 1/3' : st.canary === 'aborted' ? '운영 모델로 복귀' : '운영 모델과 같음', live ? 'running' : 'succeeded')}
      ${box('s1', 748, 128, 104, 44, `운영 서버 ${esc(ver(vStable))}`, '@champion', 'succeeded')}
      ${box('s2', 748, 198, 104, 44, `운영 서버 ${esc(ver(vStable))}`, '@champion (HPA)', 'succeeded')}
      <g class="rt-n" data-state="${st.canary}" data-key="judge"><circle cx="928" cy="150" r="26" class="rt-shape"/>
        <path d="M914 156 l8 -10 l8 6 l10 -14" class="rt-check"/></g>
      ${under(928, 196, '비교 판단', verdict, st.canary)}
      ${moving.join('')}
    </svg>`;
    const wrap = el('div', {className: 'rt-map-wrap'});
    wrap.innerHTML = svg;
    const head = run
      ? `${daily ? '일별' : '주별'} 재학습 #${run.id} (${run.trigger === 'schedule' ? '일정' : '수동'}) · ${when(run.created_at)}`
      : '아직 재학습 기록이 없습니다';
    return el('div', {className: 'rt-flow-wrap'},
      el('div', {className: 'rt-flow-head'}, el('span', {textContent: head}),
        el('small', {textContent: '움직이는 점 = 지금 진행 중인 구간 · ② 는 가장 최근 승격 기준'})),
      wrap, run?.message ? el('p', {className: 'hint', textContent: run.message}) : '');
  }

  // ---------------------------------------------------------------- 일정
  function scheduleRow(s) {
    const on = el('input', {type: 'checkbox', checked: s.enabled});
    const at = el('input', {type: 'time', value: s.run_time, required: true});
    const day = el('select', {}, ...WEEK.map((w, i) => el('option', {value: String(i), textContent: `${w}요일`, selected: s.weekday === i})));
    const save = el('button', {type: 'button', className: 'secondary', textContent: '저장'});
    save.onclick = () => send(`/api/retrain/schedules/${s.kind}`, 'PUT',
      {enabled: on.checked, run_time: at.value, weekday: s.kind === 'weekly' ? Number(day.value) : null}, `${s.label} 일정을 저장했습니다.`);
    const run = el('button', {type: 'button', className: 'secondary', textContent: '지금 실행'});
    run.onclick = ask(`${s.label} 재학습을 지금 실행할까요?\n${s.summary}`, () => send('/api/retrain/runs', 'POST', {kind: s.kind}, `${s.label} 재학습을 대기열에 넣었습니다.`));
    return el('div', {className: 'rt-sched'},
      el('div', {className: 'rt-sched-title'}, el('label', {}, on, ` ${s.label}`), badge(s.enabled ? '켜짐' : '꺼짐', s.enabled ? 'normal' : '')),
      el('small', {className: 'hint', textContent: s.summary}),
      el('div', {className: 'rt-sched-form'}, s.kind === 'weekly' ? day : '', at, save, run),
      el('small', {className: 'hint', textContent: s.next_at ? `다음 실행: ${when(s.next_at)}` : '일정 꺼짐 (버튼으로만 실행)'}));
  }

  // ---------------------------------------------------------------- 모델 · 카나리
  function models() {
    const a = data.aliases;
    if (!a) return el('p', {className: 'sm-na'}, badge('MLflow 조회 실패', 'defect'));
    const live = data.rollouts[0]?.status === 'canary' ? data.rollouts[0] : null;
    const waiting = live?.result?.verdict === 'passed';
    const rows = [['이상 탐지', a.detector || {}], ['결함 분류', a.classifier || {}]]
      .map(([label, m]) => [label, ver(m.champion), m.challenger && m.challenger !== m.champion ? badge(ver(m.challenger), 'review') : '없음',
        m.canary ? badge(ver(m.canary), 'untyped') : '—', ver(m.previous)]);
    const parts = [table(['모델', '운영 @champion', '후보 @challenger', '카나리 @canary', '이전 @previous'], rows)];
    if (live) {
      const c = data.canary_live || {}, s = data.settings, left = Math.max(0, (new Date(live.decide_at) - Date.now()) / 1000);
      const MODEL = {detector: '이상 탐지', classifier: '결함 분류'};
      const models = c.models || (c.stable ? {[c.compared_by || 'detector']: {stable: c.stable, canary: c.canary}} : {});
      const rows = Object.entries(models).flatMap(([key, m]) => [['운영', m.stable], ['카나리', m.canary]].map(([who, g]) => [
        `${MODEL[key]} · ${who}`, ver(g.version), String(g.samples ?? 0), key === 'detector' ? pct(g.defect_rate) : '—',
        key === 'detector' ? pct(g.review_rate) : '—', key === 'detector' && g.reviewed ? `${g.missed ?? 0}/${g.reviewed}` : '—',
        ms(g.latency_ms), ms(g.p95_ms)]));
      parts.push(el('div', {className: 'rt-canary'},
        el('div', {className: 'rt-canary-head'}, waiting ? badge('기준 통과 · 반영 대기', 'normal') : badge('카나리 진행 중', 'review'),
          el('span', {textContent: waiting ? ' 운영 모델은 아직 그대로입니다. 지표를 확인하고 "운영 반영" 또는 "반영 안 함"을 누르세요.' : ` 자동 판단까지 ${span(left)}`})),
        table(['', '버전', '라인 검사 수', '불량 판정', '재검토 요청', '확정 미검출', '평균 시간', 'P95 시간'], rows),
        ...(c.notes || []).map(n => el('small', {className: 'hint', textContent: n})),
        el('small', {className: 'hint', textContent: `판단 기준: 라인 검사만(수동 · 후보 모델 검사 제외) 운영 · 카나리 각 ${s.min_samples}건 이상 · 불량 판정 비율 +${Math.round(s.max_defect_rise * 100)}%p / -${Math.round(s.max_defect_drop * 100)}%p 이내 · 재검토 요청 +${Math.round(s.max_review_rise * 100)}%p 이내 · 평균 · P95 검사 시간 ${s.max_latency_ratio}배 이하 · 작업자 확정 ${s.min_reviewed}건 이상이면 미검출 비교. 통과해도 운영 반영은 사람이 버튼으로 합니다.`})));
    }
    const promote = el('button', {type: 'button', className: 'primary', textContent: '카나리 시험 시작', disabled: !!live});
    promote.onclick = ask(`후보 모델로 카나리 시험을 시작할까요?\n모델 서버 1대만 새 모델로 검사하고, ${data.settings.canary_minutes}분 뒤 비교합니다. 기준을 통과해도 운영 반영은 따로 눌러야 합니다.`,
      () => send('/api/retrain/rollouts', 'POST', null, '카나리를 시작했습니다. 카나리 서버가 30초 안에 새 모델로 바뀝니다.'));
    // 운영 반영: 카나리 판단에서 기준을 통과한 뒤에만 (비교를 건너뛰는 즉시 확정은 없음)
    const confirm = el('button', {type: 'button', className: 'primary', textContent: '운영 반영', hidden: !waiting});
    confirm.onclick = ask('카나리 기준을 통과한 모델을 운영(@champion)에 반영할까요? 모든 모델 서버가 30초 안에 바뀝니다.', () => send('/api/retrain/rollouts/current', 'POST', {action: 'promote'}, '운영 모델을 바꿨습니다.'));
    const abort = el('button', {type: 'button', className: 'secondary', textContent: waiting ? '반영 안 함' : '카나리 취소', hidden: !live});
    abort.onclick = ask('카나리를 취소하고 운영 모델만 쓰게 할까요?', () => send('/api/retrain/rollouts/current', 'POST', {action: 'abort'}, '카나리를 취소했습니다.'));
    const back = el('button', {type: 'button', className: 'secondary', textContent: '이전 모델로 되돌리기', disabled: !!live});
    back.onclick = ask('운영 모델을 @previous 로 되돌릴까요? 모든 모델 서버가 30초 안에 바뀝니다.', () => send('/api/retrain/rollback', 'POST', null, '이전 모델로 되돌렸습니다.'));
    parts.push(el('div', {className: 'rt-actions'}, promote, confirm, abort, back));
    return el('div', {}, ...parts);
  }

  // ---------------------------------------------------------------- 기록
  function runs() {
    if (!data.runs.length) return el('p', {className: 'hint', textContent: '재학습 기록이 없습니다.'});
    return table(['시각', '종류', '방식', '상태', '걸린 시간', '결과'], data.runs.map(r => {
      const [text, tone] = RUN[r.status] || [r.status, ''];
      const took = r.started_at ? ((r.finished_at ? new Date(r.finished_at) : new Date()) - new Date(r.started_at)) / 1000 : null;
      const reg = r.steps.find(s => s.key === 'register')?.detail;
      return {key: r.id, selected: r.id === picked?.id, cells: [when(r.due_at || r.created_at), r.kind === 'daily' ? '일별' : '주별',
        r.trigger === 'schedule' ? '일정' : '수동', badge(text, tone), span(took), reg || r.message || '—'], run: r};
    }), row => { picked = row.run; render(); });
  }

  function rollouts() {
    if (!data.rollouts.length) return el('p', {className: 'hint', textContent: '승격 기록이 없습니다.'});
    return table(['시작', '상태', '이상 탐지', '결함 분류', '사유'], data.rollouts.map(r => {
      const [text, tone] = r.status === 'canary' && r.result?.verdict === 'passed' ? ['반영 대기', 'normal'] : ROLL[r.status] || [r.status, ''];
      const change = (a, b) => a === b ? ver(a) : `${ver(a)} → ${ver(b)}`;
      return [when(r.started_at), badge(text, tone), change(r.detector_from, r.detector_to), change(r.classifier_from, r.classifier_to), r.reason || '—'];
    }));
  }

  function render() {
    if (!data?.enabled) { root.hidden = true; return; }
    root.hidden = false;
    const latest = data.runs[0] || null;
    const run = (picked && data.runs.find(r => r.id === picked.id)) || latest;
    const scheduler = data.scheduler ? (data.last_error ? badge(`실행기 오류: ${data.last_error}`, 'defect') : badge('일정 실행기 켜짐', 'normal')) : badge('일정 실행기 꺼짐', '');
    root.replaceChildren(
      el('div', {className: 'ii-bar'}, el('h3', {id: 'rt-pipe-title', textContent: '재학습 파이프라인'}), scheduler),
      flow(run, data.rollouts[0], data.traffic_1m),
      message,
      el('div', {className: 'rt-grid'},
        el('section', {}, el('h4', {textContent: '재학습 일정'}), ...data.schedules.map(scheduleRow)),
        el('section', {}, el('h4', {textContent: '모델 상태 · 승격'}), models())),
      el('details', {className: 'rt-log', open: true}, el('summary', {textContent: `재학습 기록 (최근 ${data.runs.length}건, 줄을 누르면 위 흐름에 표시)`}), runs()),
      el('details', {className: 'rt-log'}, el('summary', {textContent: `승격 기록 (최근 ${data.rollouts.length}건)`}), rollouts()));
    // 예전 안내 문구(승격은 MLflow 에서 수동)를 이 화면 기준으로 바꾼다
    const hint = panel.querySelector('.tr-head .hint');
    if (hint) hint.textContent = '학습 서비스는 한 번에 한 작업만 실행합니다. 일정 실행과 승격(카나리 → 운영 반영)은 아래 재학습 파이프라인에서 관리합니다.';
    const modelHint = panel.querySelector('#training-models + .hint');
    if (modelHint) modelHint.textContent = '등록 → @challenger(후보) · 승격은 위 재학습 파이프라인의 버튼(카나리 → @champion) · 모델 서버는 30초마다 운영 모델 확인·교체';
  }

  const poller = ZeroDefectQuery.poll({
    read: signal => ZeroDefectQuery.json('/api/retrain/overview', {signal}),
    success: result => { data = result; render(); },
    failure: () => { if (!data) root.hidden = true; },   // 관리자가 아니거나 API 가 없으면 조용히 숨긴다
    interval: () => (data?.runs?.some(r => ['queued', 'running'].includes(r.status)) || data?.rollouts?.[0]?.status === 'canary') ? 10000 : 30000,
  });
  const sync = () => panel.hidden ? poller.stop() : poller.start();
  new MutationObserver(sync).observe(panel, {attributes: true, attributeFilter: ['hidden']});
  sync();
})();
