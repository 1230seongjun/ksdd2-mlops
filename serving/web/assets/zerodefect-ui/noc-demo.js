// 발표용 장애 시연 도구 (통합 관제 하단 · 비모달 Popover). 화면 상태만 바꾸며 서버 · DB · 큐 · 모델 · K8s 에 아무 요청도 보내지 않는다.
// 운영 배포에서 이 파일을 빼면 버튼도 생기지 않는다 (noc.js 가 불러오기 실패를 무시). 서버를 바꾸지 않으므로 보안 경계가 필요하지 않다.
// 시연 중에는 실제 지표를 숨기고 가상 값만 표시한다 (실제 · 가상 수치를 섞지 않음). '시연 종료'로 실제 화면에 돌아간다.
(() => {
  const noc = window.ZeroDefectNoc;
  if (!noc || document.getElementById('noc-demo-toggle')) return;
  const SCENARIOS = {
    consumer: {title: 'Consumer 처리 장애', cause: 'consumer', impact: ['queue', 'model', 'result', 'verdict'], signal: 'Consumer 작업 실패 · 처리량 감소', analysis: 'RabbitMQ 적체 증가 · 결과 저장 지연 확인',
      action: 'Consumer 오류 원인 확인 후 프로세스 재기동 (시연)', verify: '처리량 회복 · Queue 감소 · 오류 재발 여부 확인', kpi: [[120, 41], 58, 0.31, 12.4]},
    queue: {title: 'Queue 적체', cause: 'queue', impact: ['consumer', 'result'], signal: 'RabbitMQ Ready 메시지 급증', analysis: 'Consumer 처리 속도 < 접수 속도 확인',
      action: 'Consumer 수평 확장 검토 (시연)', verify: '대기 메시지 감소 · 최장 대기 정상화 확인', kpi: [[180, 96], 240, 0.02, 21.5]},
    node: {title: '실행 노드 장애', cause: 'pod', impact: ['intake', 'consumer', 'model'], signal: '노드 NotReady (K8s 환경 가정)', analysis: '해당 노드의 API · Consumer · Model Server 영향 확인',
      action: '워크로드 재배치 검토 (시연)', verify: '대체 Pod Ready · 서비스 정상화 확인', kpi: [[95, 60], 75, 0.42, 15.8]},
    model: {title: 'Model Server 추론 오류', cause: 'model', impact: ['consumer', 'queue', 'result', 'detector', 'classifier'], signal: '추론 5xx 증가 · 응답 지연', analysis: 'Consumer 재시도 · Queue 영향 확인',
      action: '모델 로드 · 리소스 원인 진단 (시연)', verify: '추론 성공 · E2E 지연 · 실패율 회복 확인', kpi: [[150, 70], 43, 0.26, 18.2]},
    storage: {title: '스토리지 장애', cause: 'storage', impact: ['model', 'registry', 'result'], signal: '마운트 · 쓰기 실패', analysis: '모델 Artifact · 검사 이미지 저장 경로 영향 확인',
      action: '마운트 · 권한 · 저장소 상태 복구 (시연)', verify: '읽기 · 쓰기 검증 · 결과 저장 확인', kpi: [[150, 110], 35, 0.19, 9.6]},
    deploy: {title: '모델 배포 실패', cause: 'gitops', impact: ['registry', 'ci'], signal: '배포 동기화 실패', analysis: '대상 이미지 · 모델 버전 · 배포 이벤트 확인',
      action: '배포 설정 정정 또는 이전 버전 유지 (시연)', verify: '동기화 상태 · 운영 모델 버전 · 추론 스모크 테스트 확인', kpi: [[150, 148], 4, 0, 2.8]},
  };
  const STEPS = ['장애 탐지', '영향 분석', '조치', '복구 검증'];
  const NORMAL = [[150, 148], 4, 0, 2.8];
  let scenario = null, step = 0, started = 0;
  const marks = [];
  const clock = () => { const s = Math.round((Date.now() - started) / 1000); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
  const s = () => SCENARIOS[scenario];

  const toggle = Object.assign(document.createElement('button'), {type: 'button', id: 'noc-demo-toggle', className: 'secondary noc-demo-toggle', textContent: '시연 도구'});
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', 'noc-demo');
  const pop = document.createElement('section');
  pop.id = 'noc-demo';
  pop.className = 'noc-popover';
  pop.hidden = true;
  pop.setAttribute('aria-label', '장애 시연 도구');
  noc.anchor.append(toggle, pop);

  function setOpen(open) { pop.hidden = !open; toggle.setAttribute('aria-expanded', String(open)); if (open) draw(); }
  toggle.addEventListener('click', () => setOpen(pop.hidden));
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !pop.hidden && !document.querySelector('dialog[open]')) { setOpen(false); toggle.focus(); } });
  document.addEventListener('click', e => { if (!pop.hidden && !e.composedPath().includes(noc.anchor)) setOpen(false); });

  function draw() {
    const active = scenario && step < 4;
    pop.replaceChildren();
    const h = document.createElement('div'); h.className = 'noc-pop-head';
    h.innerHTML = '<b>장애 시연</b><span class="noc-sim-flag">시뮬레이션 · 실제 시스템 변경 없음</span>';
    const label = Object.assign(document.createElement('label'), {htmlFor: 'noc-demo-scenario', textContent: '시나리오'});
    const select = Object.assign(document.createElement('select'), {id: 'noc-demo-scenario', disabled: !!active});
    for (const [k, v] of Object.entries(SCENARIOS)) select.append(new Option(v.title, k, false, k === (scenario || 'consumer')));
    const list = document.createElement('ol'); list.className = 'noc-pop-steps';
    STEPS.forEach((name, i) => { const li = document.createElement('li'); li.dataset.done = String(!!scenario && step > i); li.dataset.now = String(!!scenario && step === i);
      li.textContent = `${name}${scenario && step > i ? ` · ${marks[i]}` : ''}`; list.append(li); });
    const row = document.createElement('div'); row.className = 'noc-pop-actions';
    const inject = Object.assign(document.createElement('button'), {type: 'button', className: 'noc-danger', textContent: '장애 발생', disabled: !!active});
    const next = Object.assign(document.createElement('button'), {type: 'button', textContent: !scenario ? '다음 단계' : ['', '영향 분석', '조치', '복구 검증'][step] || '완료', disabled: !active});
    const end = Object.assign(document.createElement('button'), {type: 'button', className: 'secondary', textContent: '시연 종료', disabled: !scenario});
    inject.onclick = () => { scenario = select.value; step = 1; started = Date.now(); marks.length = 0; marks.push(clock()); apply();
      noc.toast({level: 'fault', title: s().title, text: s().signal, action: {label: '장애 위치 보기', run: () => noc.openDetail(s().cause)}}); };
    next.onclick = () => { if (!active) return; step++; marks.push(clock()); apply();
      noc.toast({level: step === 4 ? 'success' : 'recovery', title: STEPS[step - 1], text: [s().signal, s().analysis, s().action, s().verify][step - 1]}); };
    end.onclick = () => { scenario = null; step = 0; marks.length = 0; noc.setSimulation(null); draw(); };
    row.append(inject, next, end);
    const note = Object.assign(document.createElement('p'), {className: 'hint', textContent: scenario ? `${s().title} · 경과 ${clock()}` : '서버 · DB · 큐 · 모델 · K8s 에 요청을 보내지 않습니다.'});
    pop.append(h, label, select, list, row, note);
  }

  // noc.js 가 읽는 시뮬레이션 상태: 원인 = 장애(복구 단계에선 복구 중), 영향 = 영향 의심, 완료 후 정상
  function apply() {
    const sc = s(), done = step >= 4, recovering = step === 3;
    const kpi = done ? NORMAL : recovering ? sc.kpi.map((v, i) => Array.isArray(v) ? v : (v + NORMAL[i]) / 2) : sc.kpi;
    noc.setSimulation({
      state: key => done ? null : key === sc.cause ? (recovering ? 'recovery' : 'fault') : sc.impact.includes(key) ? (recovering ? 'recovery' : 'impact') : null,
      overall: () => done ? 'ok' : recovering ? 'warn' : 'fault',
      headline: () => done ? '복구 검증 완료 (시연)' : recovering ? `${sc.title} · 조치 후 검증 대기 (시연)` : `${sc.title} (시연)`,
      active: () => done ? 0 : 1,
      flowing: () => !done && !recovering ? sc.cause === 'deploy' : true,
      kpis: () => [['검사 접수 / 처리 완료 · 5분', `${kpi[0][0]} / ${kpi[0][1]}`, '시연 값', kpi[0][1] < kpi[0][0] * .85 ? 'warn' : ''], ['Queue 대기 / 최장 대기', `${Math.round(kpi[1])}건`, '시연 값', kpi[1] > 15 ? 'warn' : ''],
        ['처리 실패율 · 5분', `${Math.round(kpi[2] * 1000) / 10}%`, '시연 값', kpi[2] > .2 ? 'fault' : ''], ['E2E 지연 p95', `${Math.round(kpi[3] * 10) / 10}초`, '시연 값', kpi[3] > 5 ? 'warn' : '']],
      detail: key => {
        if (key !== sc.cause && !sc.impact.includes(key)) return [];
        const box = document.createElement('section'); box.className = 'noc-sim-flow';
        const title = document.createElement('h4'); title.textContent = `장애 대응 흐름 · ${sc.title} (시연)`;
        const ol = document.createElement('ol'); ol.className = 'noc-pop-steps';
        STEPS.forEach((name, i) => { const li = document.createElement('li'); li.dataset.done = String(step > i); li.dataset.now = String(step === i);
          li.textContent = `${name} — ${[sc.signal, sc.analysis, sc.action, sc.verify][i]}${step > i ? ` · ${marks[i]}` : ''}`; ol.append(li); });
        box.append(title, ol);
        return [box];
      },
    });
    draw();
  }
})();
