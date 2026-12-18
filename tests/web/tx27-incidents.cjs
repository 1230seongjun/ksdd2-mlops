// TX27 장애 기록 화면 최소 검증 (DEV 실제 기록 + 알림 목록만 fixture).
// 선행: python3 tests/api/tx27-incidents.py (실제 Consumer 중지/재시작으로 생긴 해결된 장애 1건)
// 실행: node tests/web/tx27-incidents.cjs
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || '/tmp/tx01-browser/node_modules/playwright');
const fs = require('fs');
const config = fs.readFileSync('infra/local/demo-config.yaml', 'utf8');
const val = k => config.match(new RegExp('^\\s*' + k + ':\\s*([^#\\n]+)', 'm'))[1].trim();
const worker = JSON.parse(fs.readFileSync('.local-dev/tx04/worker.json', 'utf8'));
const out = 'docs/evidence/tx27';
fs.mkdirSync(out, {recursive: true});
const results = [];
const check = (name, ok, detail = '') => { results.push({name, result: ok ? 'PASS' : 'FAIL', detail}); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ` (${detail})` : '')); };
const incidentId = JSON.parse(fs.readFileSync(`${out}/dev-incident.json`, 'utf8')).incident.id;

async function login(browser, email, password, alerts, viewport = {width: 1440, height: 1000}) {
  const context = await browser.newContext({viewport});
  if (alerts) await context.route('**/api/alerts', route => route.fulfill({json: {alerts}}));
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('http://localhost:8080/');
  await page.locator('#login-email').fill(email);
  await page.locator('#login-password').fill(password);
  await page.locator('#login-form button[type=submit]').click();
  await page.locator('#integrated-inspection').waitFor({state: 'visible', timeout: 20000});
  return {page, errors};
}

(async () => {
  const browser = await chromium.launch({headless: true, args: ['--no-sandbox']});
  const at = new Date().toISOString();
  const nav = id => ({id: `fx-incident-${id}`, level: 'error', kind: 'incident', data: {title: `fixture ${id}`, severity: 'critical'}, at,
                      target: {tab: 'monitor', view: 'incidents', type: 'incident', id: String(id)}});
  const a = await login(browser, val('admin-email'), val('admin-password'), [nav(incidentId), nav(999999)]);
  const page = a.page;
  await page.locator('[data-tab=monitor]').click();
  await page.locator('[data-monitor-view=incidents]').click();
  await page.locator('#ic-list').waitFor();
  await page.locator('#ic-status').selectOption('all');
  await page.locator(`#ic-list tr[data-key="incident/${incidentId}"]`).waitFor({timeout: 15000});
  const row = await page.locator(`#ic-list tr[data-key="incident/${incidentId}"]`).innerText();
  check('list: real resolved consumer incident with status/severity/stage/duration', row.includes('해결') && row.includes('심각') && row.includes('Consumer'), row.replace(/\t/g, ' | '));
  await page.locator(`#ic-list tr[data-key="incident/${incidentId}"]`).click();
  await page.locator('#ic-detail .ic-cols').waitFor({timeout: 15000});
  const detail = await page.locator('#ic-detail').innerText();
  await page.locator('#ic-quality table').waitFor({timeout: 15000});
  check('TX31 DEV: quality SLI/SLO table + unmeasured RPO', (await page.locator('#ic-quality').innerText()).includes('데이터 손실') && (await page.locator('#ic-quality').innerText()).includes('미측정'));
  check('TX29 DEV: runbook controls present, resolved incident blocked', detail.includes('정책 복구') && await page.locator('#ic-detail button', {hasText: '복구 실행'}).count() > 0 && await page.locator('#ic-detail button', {hasText: '복구 실행'}).evaluateAll(bs => bs.every(b => b.disabled)));
  check('TX31 DEV: DMAIC form reuses detail', await page.locator('#ic-detail textarea').count() === 5);
  check('detail: 발생 · 탐지 · 해결 times', ['발생', '탐지', '해결', '지속'].every(k => detail.includes(k)));
  check('detail: facts / suspected (추정 labelled) / unverified separated', detail.includes('관측 사실') && detail.includes('추정 원인') && detail.includes('규칙 기반 추정') && detail.includes('미확인'));
  check('detail: timeline (발생 기록 → 확인 처리 → 해결, 변화)', ['발생 기록', '확인 처리', '해결', '변화'].every(k => detail.includes(k)));
  check('detail: before/after metrics + related logs', detail.includes('장애 전후 지표') && detail.includes('장애 중 최대') && detail.includes('관련 로그 · consumer'));
  await page.locator('#ic-detail button', {hasText: '관련 화면 열기'}).click();
  await page.locator('#pl-detail table').first().waitFor({timeout: 15000});
  check('related screen: pipeline consumer stage selected', await page.locator('.pl-stage[data-stage=consumer]').getAttribute('aria-pressed') === 'true');
  // 알림 → 장애 상세
  await page.locator('.alert-bell').click();
  await page.locator('.alert-read', {hasText: `fixture ${incidentId}`}).click();
  await page.locator('#ic-detail h4', {hasText: `#${incidentId}`}).waitFor({timeout: 15000});
  check('[fixture alert] incident notification → incidents view, that incident open', await page.locator('#incident-monitor').isVisible());
  await page.locator('.alert-bell').click();
  await page.locator('.alert-read', {hasText: 'fixture 999999'}).click();
  await page.locator('#ic-detail', {hasText: '찾을 수 없습니다'}).waitFor({timeout: 15000}).catch(() => {});
  check('[fixture alert] missing incident → not-found notice', (await page.locator('#ic-detail').innerText()).includes('찾을 수 없습니다'));
  await page.setViewportSize({width: 390, height: 844});
  await page.waitForTimeout(600);
  const ovf = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check('mobile 390px: no page overflow (incidents)', ovf <= 0, `${ovf}px`);
  check('admin: no script errors', a.errors.length === 0, a.errors.join(' | '));
  await page.context().close();

  const w = await login(browser, worker.email, worker.password);
  await w.page.locator('[data-tab=monitor]').click();
  await w.page.locator('#wm-lines').waitFor();
  check('worker: no incidents view', !(await w.page.locator('[data-monitor-view=incidents]').isVisible()) && await w.page.locator('#incident-monitor').isHidden());
  check('worker: incident API denied', await w.page.evaluate(() => fetch('/api/monitoring/incidents').then(r => r.status)) === 403);
  await browser.close();
  fs.writeFileSync(`${out}/browser-results.json`, JSON.stringify(results, null, 1));
  process.exit(results.every(r => r.result === 'PASS') ? 0 : 1);
})().catch(e => { console.error(e.message.split('\n')[0]); fs.writeFileSync(`${out}/browser-results.json`, JSON.stringify(results, null, 1)); process.exit(1); });
