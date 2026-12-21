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
  const STEP = {pending: '대기', waiting: '기다리는 중', running: '진행 중', succeeded: '완료', failed: '실패', skipped: '건너뜀', none: '해당 없음'};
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

  // ---------------------------------------------------------------- 흐름
  function flow(run, rollout) {
    const steps = Object.fromEntries((run?.steps || []).map(s => [s.key, s]));
    const daily = run?.kind === 'daily';
    const live = rollout?.status === 'canary';
    const nodes = [
      ['데이터 준비', '작업자가 확정한 검사 결과로 학습 세트를 다시 만든다 (학습 시작 때)', ['running', 'succeeded', 'failed'].includes(steps.anomaly?.status) ? 'succeeded' : steps.trainer?.status],
      ['이상 탐지 학습', daily ? '미세조정 없이 기억 창고만 새로' : '미세조정 + 기억 창고', steps.anomaly?.status],
      ['결함 분류 학습', '결함 색 · 위치', daily ? 'none' : steps.classifier?.status],
      ['품질 기준 비교', '같은 검증 세트로 운영 모델과 1:1', daily ? 'none' : steps.register?.status],
      ['후보 등록', '@challenger', daily ? 'none' : steps.register?.status],
      ['카나리', '모델 서버 1대만 새 모델', live ? 'running' : rollout ? (rollout.status === 'aborted' ? 'failed' : 'succeeded') : 'pending'],
      ['운영 반영', '@champion · 30초 안에 교체', live ? 'pending' : rollout?.status === 'promoted' ? 'succeeded' : rollout?.status === 'rolled_back' ? 'skipped' : 'pending'],
    ];
    const list = el('ol', {className: 'rt-flow'});
    nodes.forEach(([label, note, status], i) => {
      const s = status || 'pending';
      const item = el('li', {className: 'rt-node'}, el('span', {className: 'rt-dot', textContent: String(i + 1)}),
        el('b', {textContent: label}), el('small', {textContent: note}), el('em', {textContent: STEP[s] || s}));
      item.dataset.state = s;
      if (i === 4) item.dataset.split = 'true';   // 여기까지 재학습, 다음부터 승격
      list.append(item);
    });
    const head = run
      ? `${run.kind === 'daily' ? '일별' : '주별'} 재학습 #${run.id} (${run.trigger === 'schedule' ? '일정' : '수동'}) · ${when(run.created_at)}`
      : '아직 재학습 기록이 없습니다';
    return el('div', {className: 'rt-flow-wrap'},
      el('div', {className: 'rt-flow-head'}, el('span', {textContent: head}), el('small', {textContent: '1~5 재학습 · 6~7 승격 (카나리는 가장 최근 승격 기준)'})),
      list, run?.message ? el('p', {className: 'hint', textContent: run.message}) : '');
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
    const rows = [['이상 탐지', a.detector || {}], ['결함 분류', a.classifier || {}]]
      .map(([label, m]) => [label, ver(m.champion), m.challenger && m.challenger !== m.champion ? badge(ver(m.challenger), 'review') : '없음',
        m.canary ? badge(ver(m.canary), 'untyped') : '—', ver(m.previous)]);
    const parts = [table(['모델', '운영 @champion', '후보 @challenger', '카나리 @canary', '이전 @previous'], rows)];
    if (live) {
      const c = data.canary_live, left = Math.max(0, (new Date(live.decide_at) - Date.now()) / 1000);
      const stable = c?.stable || {}, canary = c?.canary || {};
      parts.push(el('div', {className: 'rt-canary'},
        el('div', {className: 'rt-canary-head'}, badge('카나리 진행 중', 'review'), el('span', {textContent: ` 자동 판단까지 ${span(left)} · 비교 기준 ${c?.compared_by === 'classifier' ? '결함 분류' : '이상 탐지'} 버전`})),
        table(['', '버전', '검사 수', '불량 판정 비율', '평균 검사 시간'], [
          ['운영 (나머지 서버)', ver(stable.version), String(stable.samples ?? 0), pct(stable.defect_rate), ms(stable.latency_ms)],
          ['카나리 (1대)', ver(canary.version), String(canary.samples ?? 0), pct(canary.defect_rate), ms(canary.latency_ms)],
        ]),
        el('small', {className: 'hint', textContent: `확정 조건: 카나리 검사 ${data.settings.min_samples}건 이상 · 불량 판정 비율 상승 ${Math.round(data.settings.max_defect_rise * 100)}%p 이하 · 검사 시간 ${data.settings.max_latency_ratio}배 이하. 새 모델을 올리는 ${data.settings.warmup_seconds}초는 빼고 센다.`})));
    }
    const promote = el('button', {type: 'button', className: 'primary', textContent: '승격 (카나리 시작)', disabled: !!live});
    promote.onclick = ask(`후보 모델을 카나리로 올릴까요?\n모델 서버 1대만 새 모델로 검사하고, ${data.settings.canary_minutes}분 뒤 기준을 통과하면 운영에 반영합니다.`,
      () => send('/api/retrain/rollouts', 'POST', null, '카나리를 시작했습니다. 카나리 서버가 30초 안에 새 모델로 바뀝니다.'));
    const confirm = el('button', {type: 'button', className: 'secondary', textContent: '지금 확정', hidden: !live});
    confirm.onclick = ask('비교를 기다리지 않고 지금 운영에 반영할까요?', () => send('/api/retrain/rollouts/current', 'POST', {action: 'promote'}, '운영 모델을 바꿨습니다.'));
    const abort = el('button', {type: 'button', className: 'secondary', textContent: '카나리 취소', hidden: !live});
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
      const [text, tone] = ROLL[r.status] || [r.status, ''];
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
      flow(run, data.rollouts[0]),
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
