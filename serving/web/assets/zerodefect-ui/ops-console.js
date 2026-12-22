// OPS 통합 관제 (관리자 상시 표시용). 새 API 없이 모니터링 · 재학습 조회만 읽는다. 멀리서 읽도록 큰 글자 · 적은 항목.
// 조회가 실패하거나 세션이 끝나면 마지막 값을 '정상'으로 두지 않고 '확인 불가'로 바꾼다. 사용자 · 계정 정보는 표시하지 않는다.
(() => {
  const P = window.ZeroDefectMonitorPanels, V = window.ZeroDefectInfraView;
  if (!P?.register || !V) return;
  const {h, k8sOn, fmtTime, STATE_TEXT} = P.kit, {issues, blind, pill, num, secs, pct, since, NA} = V;
  const expired = o => Object.values(o._errors || {}).some(e => /HTTP 40[13]/.test(e || ''));
  const cell = (label, value, sub, state = '') => h('div', {className: 'ops-kpi', 'data-state': state || null}, h('span', {textContent: label}), h('strong', {textContent: value}), sub ? h('small', {textContent: sub}) : '');

  P.register('ops.status', {title: '검사 서비스 상태', needs: ['overview', 'incidents', 'k8s', 'lines'],
    draw(root, d, o) {
      const p = d.overview?.pipeline, k = p?.status === 'ok' ? p.kpis : null, ls = d.lines?.lines, miss = [...blind(d, o), ...(['failed', 'stale'].includes(o._states?.lines) ? ['생산라인'] : [])], list = issues(d);
      const loading = !d.overview && o._state === 'loading', bad = list.some(x => x.sev === 'fault') || (p?.stages || []).some(s => s.status === 'failed'), warn = list.length || (p?.stages || []).some(s => s.status === 'delayed');
      // 확인된 장애는 조회 실패 중에도 숨기지 않는다. 그 밖에 하나라도 최신이 아니면 '정상'이라고 하지 않는다
      const state = expired(o) ? 'fault' : loading ? 'neutral' : bad ? 'fault' : miss.length ? 'warn' : warn ? 'warn' : 'ok';
      const head = expired(o) ? '세션 만료 · 상태 확인 불가' : loading ? '확인 중' : bad ? '장애' : miss.length ? '상태 확인 불가' : warn ? '확인 필요' : '정상';
      const obs = Math.min(...['overview', 'incidents', 'lines'].map(x => o._at?.[x] || 0)), hit = list.filter(x => x.kind === '장애 기록');
      const old = x => ['failed', 'stale'].includes(o._states?.[x]), v = (x, val) => old(x) ? `${val} (이전 값)` : val;
      const impact = k ? (k.failed ? `최근 ${k.window_minutes}분 처리 실패 ${num(k.failed, 0)}건` : k.completed ? `최근 ${k.window_minutes}분 처리 실패 없음` : `최근 ${k.window_minutes}분 완료 없음`) : '생산 영향 확인 불가';
      return h('div', {className: 'ops-top', 'data-state': state},
        h('div', {className: 'ops-state', 'data-state': state, role: 'status'}, h('span', {textContent: '검사 서비스'}), h('strong', {}, h('i'), head),
          h('small', {textContent: expired(o) ? '다시 로그인해야 최신 상태를 볼 수 있습니다.' : miss.length ? `최신이 아님: ${[...new Set(miss)].join(', ')}` : obs ? `${fmtTime(obs)} 관측` : '아직 관측 기록 없음'}),
          expired(o) ? h('button', {type: 'button', className: 'primary', textContent: '다시 로그인', onclick: () => location.reload()}) : ''),
        h('div', {className: 'ops-kpis'},
          cell('열린 장애 기록', d.incidents ? v('incidents', `${hit.length}건`) : '확인 불가', impact, !d.incidents || old('incidents') ? 'warn' : hit.length ? (hit.some(x => x.sev === 'fault') ? 'fault' : 'warn') : ''),
          cell('처리량', k ? v('overview', `${num(k.throughput_per_min)}건/분`) : NA, k ? `접수 ${num(k.intake_per_min)}건/분` : ''),
          cell('대기', k ? v('overview', `${num(k.queue_ready, 0)}건`) : NA, k ? (k.oldest_wait_seconds ? `최장 ${secs(k.oldest_wait_seconds)}` : '밀린 작업 없음') : '', k && p.stages.some(s => s.id === 'queue' && s.status !== 'normal') ? 'warn' : ''),
          cell('접수에서 완료까지', k ? (k.e2e_p95_seconds == null ? '완료 없음' : v('overview', secs(k.e2e_p95_seconds))) : NA, k ? `p95 · 최근 ${k.window_minutes}분` : ''),
          cell('최근 수신 라인', ls ? v('lines', `${ls.filter(l => l.state === 'running').length} / ${ls.length}`) : NA, ls ? `상태 보고 ${ls.filter(l => l.heartbeat_fresh).length} / ${ls.length}` : '')));
    }});

  P.register('ops.lines', {title: '생산라인', needs: ['lines'],
    draw(root, d, o) {
      if (!d.lines) return h('p', {className: 'mp-empty', textContent: STATE_TEXT[o._state === 'failed' ? 'failed' : 'loading']});
      const w = d.lines.window_minutes, S = {running: ['ok', '최근 수신'], stopped: ['off', '정지'], silent: ['neutral', '수신 없음']};
      return h('ul', {className: 'ops-lines'}, d.lines.lines.map(l => { const [st, text] = S[l.state] || S.silent, stalled = l.heartbeat_fresh && l.state === 'silent';
        return h('li', {'data-state': stalled ? 'warn' : st}, h('b', {textContent: l.name || l.line}), pill(stalled ? 'warn' : st, stalled ? '보고 중 · 수신 없음' : text), h('span', {textContent: `${l.processed}건 / ${w}분`}),
          h('span', {textContent: l.processed ? `불량 ${pct(l.defects / l.processed)}` : '불량률 없음'}), h('span', {textContent: `판정 대기 ${l.reviews}`}), h('small', {className: l.failed ? 'bad' : '', textContent: l.failed ? `처리 실패 ${l.failed} (${d.lines.failed_hours}시간)` : ''})); }));
    }});

  P.register('ops.core', {title: '핵심 서비스와 노드', needs: ['overview', 'k8s'],
    draw(root, d, o) {
      if (!d.overview) return h('p', {className: 'mp-empty', textContent: STATE_TEXT[o._state === 'failed' ? 'failed' : 'loading']});
      const ts = d.overview.prometheus?.targets || [], K = k8sOn(d.k8s) ? d.k8s : null;
      const svc = [['API', /defectcatch-api/, /^api$/], ['Publisher', /publisher/, /publisher/], ['RabbitMQ', /rabbitmq/, /rabbitmq/], ['Consumer', /consumer/, /consumer/], ['Model Server', /model-server/, /^model-server$/]].map(([name, re, wre]) => {
        const xs = ts.filter(t => re.test(t.job)), up = xs.filter(t => t.health === 'up').length, w = K?.workloads?.find(x => wre.test(x.name));
        const st = !xs.length && !w ? 'neutral' : xs.length && !up || w && w.desired && !w.ready ? 'fault' : up < xs.length || w && w.ready < w.desired ? 'warn' : 'ok';
        return [name, st, w ? `준비 ${w.ready ?? 0} / ${w.desired}` : xs.length ? `응답 ${up} / ${xs.length}` : NA]; });
      const db = d.overview.prometheus?.values?.db_snapshot_up; svc.splice(1, 0, ['PostgreSQL', db == null ? 'neutral' : db ? 'ok' : 'fault', db == null ? NA : db ? '조회 성공' : '조회 실패']);
      const nodes = K?.nodes || [];
      return h('div', {}, h('ul', {className: 'ops-core'}, svc.map(([n, st, t]) => h('li', {'data-state': st}, h('i'), h('b', {textContent: n}), h('span', {textContent: t})))),
        K ? h('ul', {className: 'ops-core'}, nodes.map(n => h('li', {'data-state': !n.ready ? 'fault' : n.pressure?.length ? 'warn' : 'ok'}, h('i'), h('b', {textContent: n.name}), h('span', {textContent: !n.ready ? '응답 없음' : n.pressure?.length ? n.pressure.join(', ') : 'Ready'}))))
          : h('p', {className: 'noc-note', textContent: /Podman/.test(d.k8s?.reason || '') ? 'DEV는 Podman 환경이라 노드 상태가 없습니다.' : '노드 상태를 읽지 못했습니다.'}));
    }});

  P.register('ops.trend', {title: '처리량과 대기 추세', needs: ['overview'],
    draw(root, d, o) { return o.trend?.() || h('p', {className: 'mp-empty', textContent: '표본을 모으는 중'}); }});

  const RUN = {queued: ['neutral', '대기'], running: ['recovery', '진행 중'], stopping: ['warn', '중지 중'], succeeded: ['ok', '성공'], failed: ['fault', '실패'], skipped: ['neutral', '건너뜀'], cancelled: ['neutral', '중지'], busy: ['warn', '서버 사용 중']};
  const ROLL = {canary: ['recovery', '승격 시험 중'], promoted: ['ok', '승격'], aborted: ['warn', '승격 취소'], rolled_back: ['warn', '되돌림']};
  const rollText = r => [['탐지', r.detector_from, r.detector_to], ['분류', r.classifier_from, r.classifier_to]].filter(([, a, b]) => b != null && a !== b).map(([n, a, b]) => `${n} v${a ?? '?'} → v${b}`).join(' · ');
  P.register('ops.model', {title: '모델과 재학습', needs: ['training', 'trainingJobs', 'retrain', 'overview'],
    draw(root, d, o) {
      const ms = d.training?.models?.status === 'ok' ? d.training.models.models || [] : null, fail = k => o._states?.[k] === 'failed', ready = d.overview?.prometheus?.values?.model_ready;
      const row = (name, st, text, sub) => h('li', {'data-state': st}, h('span', {textContent: name}), h('b', {}, st ? h('i') : '', text), sub ? h('small', {textContent: sub}) : '');
      const model = (name, key) => { const m = ms?.find(x => x.key === key || new RegExp(key).test(x.label || '')); if (!m) return row(name, 'neutral', fail('training') ? '조회 실패' : NA);
        const c = m.aliases?.champion; return row(name, m.serving_in_sync === false ? 'warn' : c ? 'ok' : 'warn', c ? `v${c.version ?? m.serving_version}` : '운영 모델 없음', m.serving_in_sync === false ? `서버는 v${m.serving_version} 사용 중` : m.serving_version != null ? '서버와 같은 버전' : '서버 버전 미확인'); };
      const jobs = Array.isArray(d.trainingJobs) ? d.trainingJobs : null, runs = d.retrain?.enabled ? d.retrain.runs || [] : [];
      const all = [...(jobs || []).map(j => ({st: j.status, at: j.finished_at || j.started_at, name: ({anomaly: '이상 탐지', classifier: '결함 분류'})[j.model] || j.model})), ...runs.map(r => ({st: r.status, at: r.finished_at || r.started_at || r.created_at, name: r.kind === 'daily' ? '일별 재학습' : '주별 재학습'}))].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
      const live = all.find(x => ['running', 'queued', 'stopping'].includes(x.st)), last = s => all.find(x => x.st === s), roll = d.retrain?.rollouts?.[0], next = (d.retrain?.schedules || []).filter(s => s.enabled && s.next_at).sort((a, b) => Date.parse(a.next_at) - Date.parse(b.next_at))[0];
      return h('div', {}, h('ul', {className: 'ops-facts'}, model('이상 탐지 모델', 'anomaly|이상'), model('결함 분류 모델', 'classifier|분류'),
        row('모델 서버', ready == null ? 'neutral' : ready ? 'ok' : 'warn', ready == null ? NA : ready ? '적재됨' : '적재 안 됨'),
        row('재학습', !jobs && fail('trainingJobs') ? 'neutral' : live ? RUN[live.st][0] : '', !jobs && !runs.length ? (fail('trainingJobs') ? '조회 실패' : NA) : live ? `${live.name} ${RUN[live.st][1]}` : '진행 중인 작업 없음', next ? `다음 ${new Date(next.next_at).toLocaleString('ko-KR', {timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false})}` : d.retrain && !d.retrain.enabled ? '예약 기능 꺼짐' : '예약 없음'),
        row('최근 성공', last('succeeded') ? 'ok' : '', last('succeeded') ? `${last('succeeded').name} · ${since(last('succeeded').at)}` : '기록 없음'), row('최근 실패', last('failed') ? 'warn' : '', last('failed') ? `${last('failed').name} · ${since(last('failed').at)}` : '기록 없음'),
        row('승격 · 되돌리기', roll ? ROLL[roll.status]?.[0] : fail('retrain') ? 'neutral' : '', roll ? `${ROLL[roll.status]?.[1] || roll.status} · ${since(roll.finished_at || roll.started_at)}` : fail('retrain') ? '조회 실패' : '기록 없음', roll ? rollText(roll) : '')),
        document.querySelector('[data-tab="training"]:not([hidden])') ? h('button', {type: 'button', className: 'noc-link', textContent: '재학습 화면에서 보기 →', onclick: () => o.onTraining?.()}) : '');
    }});

  P.register('ops.events', {title: '운영 이벤트', needs: ['recent', 'retrain', 'trainingJobs'],
    draw(root, d, o) {
      const ev = [], add = (at, st, text) => { if (at) ev.push({at: Date.parse(at), st, text}); };
      for (const i of d.recent?.incidents || []) { add(i.started_at, i.severity === 'critical' ? 'fault' : 'warn', `장애 발생 · ${i.title}`); add(i.resolved_at, 'ok', `장애 해소 · ${i.title}`); }
      for (const r of d.retrain?.rollouts || []) add(r.finished_at || r.started_at, ROLL[r.status]?.[0], `모델 ${ROLL[r.status]?.[1] || r.status}${rollText(r) ? ` · ${rollText(r)}` : ''}`);
      for (const j of Array.isArray(d.trainingJobs) ? d.trainingJobs : []) add(j.finished_at || j.started_at, RUN[j.status]?.[0], `${({anomaly: '이상 탐지', classifier: '결함 분류'})[j.model] || j.model} 학습 ${RUN[j.status]?.[1] || j.status}`);
      ev.sort((a, b) => b.at - a.at);
      return ev.length ? h('ul', {className: 'ops-events'}, ev.slice(0, 5).map(e => h('li', {'data-state': e.st || 'neutral'}, h('i'), h('span', {textContent: e.text}), h('time', {textContent: since(new Date(e.at).toISOString())}))))
        : h('p', {className: 'noc-note', textContent: o._state === 'loading' ? '불러오는 중' : o._state === 'failed' ? '이벤트를 읽지 못했습니다.' : '최근 이벤트가 없습니다.'});
    }});

  // 자동화 결과는 Kubernetes 환경의 복구 이력(읽기)만. 인증 실패 · 라인 권한 오류는 전용 지표가 없어 만들지 않는다 (4xx 합계는 입력 오류가 섞여 대신 쓸 수 없다)
  P.register('ops.automation', {title: '자동화 · 배포 · 인증', needs: ['automation', 'k8s'],
    draw(root, d, o) {
      const K = k8sOn(d.k8s), A = d.automation, off = /fail|error/i;
      if (K && !o.k8s) queueMicrotask(() => o._set({k8s: true}));
      const failed = A ? (A.history || []).filter(x => off.test(x.state || x.status || '')).length : null;
      const row = (name, text, st = 'neutral', sub) => h('li', {'data-state': st}, h('span', {textContent: name}), h('b', {textContent: text}), sub ? h('small', {textContent: sub}) : '');
      return h('ul', {className: 'ops-facts ops-gaps'},
        A ? row('자동화 실패', `${failed}건`, failed || off.test(A.state || '') ? 'warn' : 'ok', `최근 기록 ${(A.history || []).length}건 중`) : row('자동화 실패', K ? (o._states?.automation === 'failed' ? '조회 실패' : NA) : d.k8s ? '이 환경에 없음' : '확인 중'),
        row('최근 배포', '수집 안 함'), row('서비스 계정 인증 실패', '수집 안 함'), row('라인 권한 오류', '수집 안 함'));
    }});
})();
