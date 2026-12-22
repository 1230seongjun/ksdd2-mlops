// Run: node serving/tests/test_ops_state.cjs
// OPS 종합 상태 판정(ops-state.js) 시험. 브라우저 · 서버 없이 응답 모양만 넣는다.
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), assert = require('node:assert/strict');
const context = {window: {}};
vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../web/assets/zerodefect-ui/ops-state.js'), 'utf8'), context);
const {judge} = context.window.ZeroDefectOpsState;
const NOW = Date.parse('2026-12-22T12:00:00Z'), ago = s => new Date(NOW - s * 1000).toISOString();

const line = (n, supply = 'receiving', more = {}) => ({line: `line-${n}`, name: `Line-${n}`, plan: supply === 'unknown' ? null : supply === 'planned_stop' ? 'stop' : 'run', supply_state: supply,
  last_received: ago(supply === 'lost' ? 900 : 20), last_seen: ago(supply === 'lost' ? 900 : 18), received_age_seconds: supply === 'lost' ? 900 : 20, heartbeat_fresh: true, waiting: 0, oldest_wait_seconds: 0, ...more});
const JOB = {intake: 1, publisher: 1, queue: 1, consumer: 1, model: 1};
function world({lines = [line(0), line(1)], stage = {}, kpis = {}, incidents = [], failures = {hours: 24, total: 0, open: 0}, env = 'dev-podman', k8s} = {}) {
  const stages = ['intake', 'outbox', 'publisher', 'queue', 'consumer', 'model', 'result'].map(id => ({id, label: id, status: 'normal', reasons: [], metrics: {}, alerts: [], targets: JOB[id] ? [{health: 'up'}] : [], ...stage[id]}));
  return {overview: {environment: env, prometheus: {source: {status: 'ok'}}, pipeline: {status: 'ok', stages, kpis: {completed: 10, oldest_wait_seconds: 0, window_minutes: 5, ...kpis}}},
    lines: {lines}, incidents: {incidents}, ops: {failures, pending: {total: 141}}, k8s: k8s || {status: 'disconnected'}};
}
const OK = {states: {overview: 'ok', lines: 'ok', incidents: 'ok', ops: 'ok', k8s: 'ok'}, errors: {}, at: {overview: NOW}};
const failed = (error, ...ks) => ({states: {...OK.states, ...Object.fromEntries(ks.map(k => [k, 'failed']))}, errors: Object.fromEntries(ks.map(k => [k, error])), at: OK.at});
const run = (w, meta = OK, issues = []) => judge(w, meta, issues, NOW);
const down = {status: 'failed', reasons: ['수집 실패'], targets: [{health: 'down'}]};
const stuck = (n, wait = 90) => line(n, 'receiving', {last_seen: ago(400), waiting: 3, oldest_wait_seconds: wait});

const CASES = {
  '예정 라인 모두 정상 → 정상': () => assert.equal(run(world()).state, 'ok'),
  '일부 라인 끊김 → 주의': () => { const r = run(world({lines: [line(0), line(1, 'lost')]})); assert.equal(r.state, 'warn'); assert.equal(r.problems[0].line, 'line-1'); assert.equal(r.system, 'ok'); },
  '예정 라인 모두 끊김 → 장애, 검사 시스템은 정상': () => { const r = run(world({lines: [line(0, 'lost'), line(1, 'lost')]})); assert.equal(r.state, 'fault'); assert.equal(r.system, 'ok'); },
  '하나는 끊기고 하나는 시작 직후 → 주의': () => assert.equal(run(world({lines: [line(0, 'lost'), line(1, 'starting')]})).state, 'warn'),
  '계획 정지 라인은 경고하지 않음': () => { const r = run(world({lines: [line(0), line(1, 'planned_stop')]})); assert.equal(r.state, 'ok'); assert.equal(r.problems.length, 0); },
  '남은 예정 라인이 끊기면 계획 정지가 있어도 장애': () => assert.equal(run(world({lines: [line(0, 'lost'), line(1, 'planned_stop')]})).state, 'fault'),
  '모두 계획 정지 → 생산 계획 정지': () => assert.equal(run(world({lines: [line(0, 'planned_stop'), line(1, 'planned_stop')]})).state, 'idle'),
  '모두 계획 정지여도 서비스 장애는 장애': () => assert.equal(run(world({lines: [line(0, 'planned_stop', {last_seen: ago(4000)})], stage: {consumer: down}})).state, 'fault'),
  '직접 투입 대기는 정상': () => assert.equal(run(world({lines: [line(0, 'waiting_input'), line(1)]})).state, 'ok'),
  '계획 미확인 → 주의, 라인은 확인 불가': () => { const r = run(world({lines: [line(0), line(2, 'unknown')]})); assert.equal(r.state, 'warn'); assert.equal(r.lines.unknown.length, 1); assert.ok(r.problems[0].plan); },
  '추가 필드가 없는 옛 API → 계획 미확인': () => { const l = line(0); delete l.plan; delete l.supply_state; assert.equal(run(world({lines: [l]})).state, 'warn'); },
  '생산라인 조회 실패 → 정상 아님, 검사 시스템은 정상': () => { const r = run(world(), failed('HTTP 500', 'lines')); assert.equal(r.title, '상태 확인 불가'); assert.ok(r.blind.includes('생산라인')); assert.equal(r.system, 'ok'); },
  '지표 수집기 실패 → 확인 불가 (장애 아님)': () => { const w = world(); w.overview.prometheus.source.status = 'unavailable'; w.overview.pipeline = {status: 'unavailable', stages: [], kpis: null}; const r = run(w); assert.equal(r.state, 'warn'); assert.equal(r.system, 'unknown'); },
  'Consumer 정지로 처리가 밀림 → 장애': () => { const r = run(world({lines: [stuck(0), stuck(1)], stage: {consumer: down}})); assert.equal(r.state, 'fault'); assert.equal(r.blocked.consumer, 'fault'); },
  '수집만 실패하고 완료가 이어짐 → 주의': () => assert.equal(run(world({stage: {consumer: down}})).state, 'warn'),
  '접수 API 수집 실패 → 주의 (이 응답이 API 에서 옴)': () => assert.equal(run(world({lines: [stuck(0)], stage: {intake: down}})).state, 'warn'),
  '복제본 일부 장애 → 정상 유지': () => assert.equal(run(world({stage: {consumer: {targets: [{health: 'up'}, {health: 'down'}]}}})).state, 'ok'),
  '경보로만 failed 이고 처리가 이어짐 → 주의': () => assert.equal(run(world({stage: {queue: {status: 'failed', alerts: ['RabbitMQQuorumAtRisk']}}}), OK, [{sev: 'fault', kind: '경보', what: 'RabbitMQQuorumAtRisk', where: 'rabbitmq'}]).state, 'warn'),
  'DB 상태 조회 실패로 처리 멈춤 → 장애': () => assert.equal(run(world({lines: [stuck(0)], stage: {outbox: {status: 'failed', metrics: {db_snapshot_up: 0}}}})).state, 'fault'),
  '5분 넘게 대기하고 완료 없음 → 장애': () => assert.equal(run(world({lines: [stuck(0, 400)], kpis: {completed: 0, oldest_wait_seconds: 400}})).state, 'fault'),
  '오래 기다린 작업이 있어도 완료가 이어지면 장애 아님': () => assert.notEqual(run(world({lines: [line(0, 'receiving', {oldest_wait_seconds: 400})], kpis: {completed: 5, oldest_wait_seconds: 400}, stage: {result: {status: 'delayed', reasons: ['최장 대기 400초']}}})).state, 'fault'),
  '재검사하지 않은 처리 실패 → 주의': () => assert.equal(run(world({failures: {hours: 24, total: 2, open: 1}})).state, 'warn'),
  '재검사가 끝난 처리 실패 → 정상': () => assert.equal(run(world({failures: {hours: 24, total: 2, open: 0}})).state, 'ok'),
  '사람 판정 대기는 종합 상태를 바꾸지 않음': () => { const w = world(); w.ops.pending.total = 9999; assert.equal(run(w).state, 'ok'); },
  '지표를 못 읽어도 열린 심각 장애 기록은 장애': () => { const w = world({lines: [stuck(0)], incidents: [{id: 7, stage: 'consumer', severity: 'critical'}]}); const r = run(w, failed('HTTP 503', 'overview'), [{sev: 'fault', kind: '장애 기록', incident: '7', what: 'Consumer', where: 'Consumer'}]); assert.equal(r.state, 'fault'); },
  '복구 뒤 단계가 정상이면 열린 기록만으로 장애가 아님': () => assert.equal(run(world({incidents: [{id: 7, stage: 'consumer'}]}), OK, [{sev: 'fault', kind: '장애 기록', incident: '7', what: 'Consumer', where: 'Consumer'}]).state, 'warn'),
  '로그인 만료 → 정상 표시 중단': () => assert.equal(run(world(), failed('HTTP 401', 'lines')).state, 'expired'),
  '모든 조회의 응답 없음 → 연결 끊김': () => { const r = run(world(), failed('Failed to fetch', 'overview', 'lines', 'incidents', 'ops', 'k8s')); assert.equal(r.state, 'offline'); assert.equal(r.link.at, NOW); assert.notEqual(r.tone, 'fault'); },
  '연결이 끊겨도 확인된 장애는 남음': () => { const r = run(world({lines: [line(0, 'lost')]}), failed('Failed to fetch', 'overview', 'lines', 'incidents', 'ops', 'k8s')); assert.equal(r.state, 'offline'); assert.ok(r.confirmed); assert.equal(r.tone, 'fault'); },
  '서버 오류(HTTP 500)는 연결 끊김이 아님': () => assert.notEqual(run(world(), failed('HTTP 500', 'overview', 'lines', 'incidents', 'ops', 'k8s')).state, 'offline'),
  '첫 조회 전 → 확인 중': () => assert.equal(judge({}, {states: {overview: 'loading', lines: 'loading', incidents: 'loading', ops: 'loading', k8s: 'loading'}, errors: {}, at: {}}, [], NOW).state, 'loading'),
  'Kubernetes: 노드 한 대 장애여도 처리가 이어지면 주의': () => assert.equal(run(world({env: 'kubernetes', k8s: {status: 'ok', namespace: 'stage'}}), OK, [{sev: 'fault', kind: '노드', what: '노드 응답 없음', where: 'worker02'}]).state, 'warn'),
  'Kubernetes: 핵심 서비스 준비 0 이고 처리 멈춤 → 장애': () => assert.equal(run(world({lines: [stuck(0)], env: 'kubernetes', k8s: {status: 'ok', namespace: 'prod'}}), OK, [{sev: 'fault', kind: '서비스', what: '준비된 파드 없음', where: 'model-server'}]).state, 'fault'),
  'Kubernetes: 핵심이 아닌 서비스 준비 0 → 주의': () => assert.equal(run(world({lines: [stuck(0, 10)], env: 'kubernetes', k8s: {status: 'ok', namespace: 'stage'}}), OK, [{sev: 'fault', kind: '서비스', what: '준비된 파드 없음', where: 'grafana'}]).state, 'warn'),
  'Kubernetes 조회 실패 → 확인 불가': () => assert.ok(run(world({env: 'kubernetes', k8s: {status: 'unavailable'}})).blind.includes('Kubernetes')),
  '환경 이름': () => { assert.equal(run(world()).env, 'DEV'); assert.equal(run(world({env: 'kubernetes', k8s: {status: 'ok', namespace: 'prod'}})).env, 'PROD'); },
  '라인 수는 응답을 따름': () => assert.equal(run(world({lines: [0, 1, 2, 3, 4, 5, 6].map(n => line(n))})).lines.planned.length, 7),
};
let bad = 0;
for (const [name, fn] of Object.entries(CASES)) try { fn(); } catch (e) { bad++; console.log(`FAIL ${name}: ${e.message.split('\n').slice(0, 4).join(' ')}`); }
console.log(`${Object.keys(CASES).length - bad} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
