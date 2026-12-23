// 불량 시계열 분석 계산 시험: node serving/tests/test_defect_analysis.cjs
const fs = require('fs'), path = require('path'), assert = require('assert');
global.window = {};
eval(fs.readFileSync(path.join(__dirname, '../web/assets/zerodefect-ui/defect-analysis.js'), 'utf8'));
const A = window.ZeroDefectAnalysis, near = (a, b, e = 1e-6) => assert(Math.abs(a - b) < e, `${a} != ${b}`);
let n = 0; const t = (name, f) => { f(); n++; console.log('PASS', name); };
const rows = xs => xs.map(([total, defect], i) => ({t: i, total, defect}));
t('이항 꼬리 확률 = 손계산', () => { near(A.tail(1, 2, .5), .75); near(A.tail(3, 3, .1), .001); assert.equal(A.tail(0, 5, .1), 1); assert.equal(A.tail(6, 5, .1), 0); });
t('경계: 경계값은 벗어남, 하나 적으면 아님', () => { const k = A.limit(60, .1); assert(A.tail(k, 60, .1) < .00135 && A.tail(k - 1, 60, .1) >= .00135); });
t('실제 급증(68/124)을 찾고 평소 불량률에서는 뺀다', () => { const c = A.control(rows([[55, 6], [124, 68], [58, 5], [59, 5], [58, 3], [59, 7], [60, 5]])); assert.deepEqual(c.rows.filter(r => r.out).map(r => r.t), [1]); near(c.p, 31 / 349); });
t('평소 흔들림은 벗어남이 아니다', () => assert(!A.control(rows([[58, 5], [59, 8], [58, 6], [60, 9], [59, 4]])).rows.some(r => r.out)));
t('검사 없음 · 표본 부족은 판정하지 않는다', () => { const c = A.control(rows([[0, 0], [30, 20], [20, 1]])); assert(!c.enough && !c.rows.some(r => r.out)); assert.equal(A.control([]).p, null); assert.equal(A.limit(2, .2), null); });
t('불량 0건 라인에서도 급증을 찾는다', () => assert(A.control(rows([[60, 0], [60, 0], [60, 0], [60, 12]])).rows[3].out));
const rs = o => Object.entries(o).flatMap(([k, c]) => Array.from({length: c}, () => ({k}))), cmp = (a, b) => A.compare(rs(a), rs(b), r => r.k, ['x', 'y', 'z']);
t('유형 쏠림', () => { assert.equal(cmp({x: 63, y: 5}, {x: 20, y: 40, z: 40}).top.key, 'x'); assert.equal(cmp({x: 7, y: 7, z: 7}, {x: 30, y: 30, z: 30}).top, null); });
t('표본이 적으면 쏠림을 말하지 않는다', () => { assert.equal(cmp({x: 5}, {y: 80}).top, undefined); assert.equal(cmp({x: 20}, {y: 5}).top, undefined); });
t('몰린 구간', () => { const m = 6e4, b = A.burst([0, 30 * m, 31 * m, 31 * m, 31 * m, 32 * m, 32 * m, 32 * m, 32 * m, 33 * m]); assert(b.from >= 30 * m && b.to <= 33 * m); assert.equal(A.burst(Array.from({length: 12}, (_, i) => i * 5 * m)), null); });
console.log(`${n}개 통과`);
