// TX09 후속 재학습 화면 보조: 운영/후보 모델 · 학습 대상 데이터 · epoch 진행률/남은 시간 · 신규 vs 운영 평가 비교.
// 데이터: /api/training/overview (MLflow 별칭 · 모델 서버 반영 · build_dataset.py 와 같은 조건의 DB 집계),
//         /api/training/jobs/{id}/progress (MLflow epoch 지표 기록 시각 · champion_val_* 비교 지표).
// 학습 목록 폴링은 session.js 가 하고, 그 결과 이벤트(training-jobs)만 받는다. 재학습 탭을 처음 열 때 불러온다 (session.js LAZY). 값이 없으면 표시하지 않거나 '기록 없음'.
(() => {
  const panel = document.getElementById('panel-training');
  if (!panel || !window.ZeroDefectQuery || !window.ZeroDefectUI) return;
  const {$, el, badge, kv, table} = ZeroDefectUI;
  const num = v => ZeroDefectUI.num(v, 3, '—');
  const when = v => v ? new Date(v).toLocaleString('ko-KR', {timeZone: 'Asia/Seoul', dateStyle: 'short', timeStyle: 'short'}) : '—';
  const span = s => s == null ? null : s < 60 ? `${Math.round(s)}초` : s < 3600 ? `${Math.floor(s / 60)}분 ${Math.round(s % 60)}초` : `${Math.floor(s / 3600)}시간 ${Math.round(s / 60 % 60)}분`;
  const TYPES = {brown: '갈적색', blue: '청색', surface: '표면', black: '흑색', none: '유형 없음'};
  const METRICS = {average_precision: 'AP', recall: 'Recall', precision: 'Precision', all_acc: '전체 정확도', color_acc: '색상 정확도', dice: 'Dice', auroc: 'AUROC', false_negatives: '놓친 결함 (장)', false_positives: '오경보 (장)', false_positive_rate: '오경보율'};
  let overview = null;
  const progress = new Map();   // job_id → 마지막 progress 응답
  const fetching = new Set();

  function renderModels() {
    const m = overview?.models;
    if (!m || m.status !== 'ok') { $('training-models').replaceChildren(el('p', {className: 'sm-na'}, badge('수집 불가', 'defect'), ' ', m?.reason || '')); return; }
    $('training-models').replaceChildren(table(['모델', '운영 @champion', '모델 서버 반영', '후보 @challenger', '이전 @previous', '최신 등록'], m.models.map(x => {
      const a = x.aliases, v = k => a[k] ? `v${a[k].version}` : '없음';
      const sync = x.serving_in_sync == null ? badge('확인 불가', '') : x.serving_in_sync ? badge(`반영됨 v${x.serving_version}`, 'normal') : badge(`반영 대기 (현재 v${x.serving_version ?? '?'})`, 'untyped');
      return [x.label, v('champion'), sync, v('challenger'), v('previous'), x.latest_version ? `v${x.latest_version}` : '—'];
    })));
  }

  function renderData() {
    const d = overview?.dataset;
    if (!d || d.status === 'unavailable') { $('training-data-status').textContent = ''; $('training-data').replaceChildren(el('p', {className: 'sm-na'}, badge('수집 불가', 'defect'), ' ', d?.reason || '')); return; }
    const u = d.usable, base = d.base, baseDefect = ['갈적색결함', '청색 결함', '표면 결함', '흑색 결함'];
    const count = value => value == null ? '—' : String(value);
    const total = (a, b) => a == null || b == null ? '—' : String(a + b);
    const baseCounts = baseDefect.map(k => base[k]);
    const baseAnomaly = baseCounts.every(v => v != null) ? baseCounts.reduce((a, b) => a + b, 0) : null;
    const types = Object.entries(d.defect_types).map(([k, v]) => `${TYPES[k] ?? k} ${count(v)}`).join(' · ') || '없음';
    const since = d.new_since_last_training;
    const headers = ['구분', '기본 데이터셋', '작업자 확정 추가', '학습 시 합계'];
    const datasetTable = (title, rows) => el('section', {}, el('h4', {textContent: title}), table(headers, rows));
    const excluded = el('details', {className: 'hr-more tr-exclusions'},
      el('summary', {textContent: '제외 데이터 상세'}),
      table(['사유', '건수', '제외 범위'], d.excluded.map(x => [x.reason, count(x.count), x.scope])));
    const summaryGroup = (title, ...nodes) => el('section', {className: 'tr-summary-group'}, el('h4', {textContent: title}), ...nodes);
    $('training-data').replaceChildren(
      el('div', {className: 'tr-summary-grid'},
        summaryGroup('확정 데이터', el('strong', {className: 'tr-summary-value', textContent: `${count(d.finalized_total)}건`}),
          el('div', {className: 'ii-keyval tr-data-summary'},
            kv('원본 보존분', `라인 ${count(d.sources.line)} · 수동 ${count(d.sources.manual)}`),
            kv('확정 기간', d.period.from ? `${when(d.period.from)} ~ ${when(d.period.to)}` : '확정 데이터 없음'),
            kv('확정 결함 유형', types))),
        summaryGroup('신규 데이터', el('strong', {className: 'tr-summary-value', textContent: since.since ? `${count(since.count)}건` : '—'}),
          el('p', {className: 'hint', textContent: since.since ? `지난 성공 학습 시작 ${when(since.since)} 이후` : '성공한 학습 기록 없음'})),
        summaryGroup('제외 데이터',
          el('ul', {className: 'tr-excluded-counts'}, ...d.excluded.map(x => el('li', {},
            el('span', {textContent: `${x.reason} · ${x.scope}`}), el('b', {textContent: `${count(x.count)}건`})) )), excluded)),
      el('div', {className: 'tr-dataset-grid'},
        datasetTable('이상치 탐지', [
          ['정상', count(base['정상']), count(u.anomaly.normal), total(base['정상'], u.anomaly.normal)],
          ['결함', count(baseAnomaly), count(u.anomaly.anomaly), '기본은 중복 제외 후 합산'],
        ]),
        datasetTable('결함 분류', ['정상', ...baseDefect].map(k => [k, count(base[k]), count(u.classifier[k]), total(base[k], u.classifier[k])]))),
      el('details', {className: 'hr-more'}, el('summary', {textContent: '학습 데이터 정책 (build_dataset.py)'}),
        el('ul', {className: 'tr-policy'}, ...d.policy.map(t => el('li', {textContent: t})))));
    $('training-data-status').textContent = `확정 ${count(d.finalized_total)}건`;
  }

  let loading = null;
  function loadOverview() { return loading ??= fetchOverview().finally(() => { loading = null; }); }   // 겹친 호출은 하나로

  async function fetchOverview() {
    $('training-models-status').textContent = '불러오는 중';
    try {
      overview = await ZeroDefectQuery.json('/api/training/overview');
      $('training-models-status').textContent = overview.trainer.status === 'ok' ? '' : `학습 서비스: ${overview.trainer.reason}`;
    } catch (error) {
      overview = {models: {status: 'unavailable', reason: error.status ? `HTTP ${error.status}` : '연결 오류'}, dataset: {status: 'unavailable', reason: ''}};
      $('training-models-status').textContent = '';
    }
    renderModels(); renderData();
  }

  function applyProgress(job, active) {
    const line = $('training-progress-epoch');
    const p = active && progress.get(active.job_id);
    if (!p || p.epoch == null) { line.hidden = true; return; }
    const bar = $('training-progress-bar');
    if (Number.isInteger(p.percent) && !bar.hasAttribute('value')) {   // 코어셋 단계 진행률(session.js)이 우선
      bar.value = p.percent;
      $('training-progress-percent').textContent = `${p.percent}%`;
    }
    const total = p.total_epochs ? ` / ${p.total_epochs}` : '';
    const eta = p.eta_seconds != null ? ` · 예상 남은 시간 약 ${span(p.eta_seconds)}${p.patience ? ' (조기 종료 시 단축)' : ''}` : ' · 남은 시간: epoch 2개 기록 후 계산';
    line.textContent = `Epoch ${p.epoch}${total}${p.epoch_seconds ? ` · epoch당 ${span(p.epoch_seconds)}` : ''}${eta} · 출처 MLflow`;
    line.hidden = false;
  }

  function renderCompare(job) {
    const box = $('training-compare');
    const p = job && progress.get(job.job_id);
    if (!job) { box.replaceChildren(); return; }
    const reg = job.registered_model_version ? `v${job.registered_model_version}` : null;
    const model = overview?.models?.models?.find(m => m.key === job.model);
    const champion = model?.aliases?.champion?.version, challenger = model?.aliases?.challenger?.version;
    const stage = !job.register_model ? '등록 안 함 (평가만)'
      : job.registration_status === 'rejected' ? 'Quality Gate 탈락 · 등록 안 됨'
      : !reg ? (job.registration_status === 'pending' ? '등록 대기' : '등록 확인 안 됨')
      : String(champion) === job.registered_model_version ? `${reg} 운영 반영 (@champion)`
      : String(challenger) === job.registered_model_version ? `${reg} 후보 (@challenger) · 승격 대기`
      : `${reg} 등록됨 (후보 아님)`;
    const parts = [el('div', {className: 'ii-keyval'}, kv('등록 · 승격', stage))];
    const c = p?.comparison;
    if (c) {
      parts.push(el('h4', {textContent: '평가 비교 (같은 검증 데이터)'}));
      if (c.metrics.length) {
        parts.push(table(['지표', '신규 모델', '운영 모델', '차이'], c.metrics.map(x => {
          const diff = x.new == null || x.champion == null ? null : x.new - x.champion;
          return [METRICS[x.metric] ?? x.metric, num(x.new), num(x.champion), diff == null ? '—' : `${diff >= 0 ? '+' : ''}${num(diff)}`];
        })));
      } else parts.push(el('p', {className: 'hint', textContent: '운영 모델 평가 기록 없음 (절대 기준만 적용)'}));
      parts.push(el('p', {}, badge(c.gate_status === 'passed' ? 'Quality Gate 통과' : c.gate_status === 'failed' ? 'Quality Gate 탈락' : 'Gate 기록 없음',
        c.gate_status === 'passed' ? 'normal' : c.gate_status === 'failed' ? 'defect' : ''), c.gate_reason ? ` ${c.gate_reason}` : ''));
    } else if (['succeeded', 'failed', 'cancelled'].includes(job.status)) {
      if (p?.evaluation) {
        parts.push(el('h4', {textContent: '신규 모델 검증 결과'}));
        parts.push(table(['지표', '신규 모델'], Object.entries(p.evaluation).map(([k, v]) => [METRICS[k] ?? k, num(v)])));
      }
      parts.push(el('p', {className: 'hint', textContent: '운영 모델 비교 · Quality Gate 기록 없음 (이 실행의 MLflow 기록에 champion_val_* · gate_status 가 없음)'}));
    }
    box.replaceChildren(...parts);
  }

  async function fetchProgress(job, done) {
    if (!job?.run_id || fetching.has(job.job_id)) return;
    const cached = progress.get(job.job_id);
    if (cached && cached.status === job.status && !['running', 'stopping'].includes(job.status)) return;   // 끝난 작업은 한 번만
    fetching.add(job.job_id);
    try { progress.set(job.job_id, await ZeroDefectQuery.json(`/api/training/jobs/${encodeURIComponent(job.job_id)}/progress`)); }
    catch { /* 표시만 생략 */ }
    finally { fetching.delete(job.job_id); done(); }
  }

  let lastActive = null;
  document.addEventListener('training-jobs', ({detail: {active, selected}}) => {
    const redraw = () => {
      applyProgress(selected, active); renderCompare(selected);
      $('training-current').hidden = $('training-current').textContent === $('training-progress-phase').textContent;
    };
    redraw();
    if (lastActive && !active) loadOverview();   // 학습이 끝나면 모델 · 데이터 다시 읽기
    lastActive = active;
    for (const job of new Set([active, selected].filter(Boolean))) fetchProgress(job, redraw);
  });
  const sync = () => { if (!panel.hidden) loadOverview(); };
  new MutationObserver(sync).observe(panel, {attributes: true, attributeFilter: ['hidden']});
  sync();   // 화면을 처음 열 때 불러오므로 바로 한 번 읽는다
})();
