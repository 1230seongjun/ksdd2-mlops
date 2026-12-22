// Run: node serving/tests/test_panel_integration.cjs
// Exercise both panel modules together without a browser or API writes.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const dir = path.resolve(__dirname, '../web/assets/zerodefect-ui');
const source = name => fs.readFileSync(path.join(dir, name), 'utf8');

async function main() {
  const context = {
    window: {}, document: {dispatchEvent() {}}, CustomEvent: class {}, console,
  };
  vm.createContext(context);
  vm.runInContext(source('panel-registry.js'), context);
  const registry = context.window.ZeroDefectPanels;
  registry.setLoader(() => Promise.resolve());
  vm.runInContext(source('monitor-panels.js'), context);
  assert.equal(context.window.ZeroDefectPanels, registry);
  assert.equal(await registry.ensure(), true);
  const renderer = context.window.ZeroDefectMonitorPanels;
  assert.equal(typeof renderer.render, 'function');
  assert.equal(typeof renderer.watch, 'function');
  assert(renderer.keys().includes('production.kpi'));

  const session = source('session.js');
  const start = session.indexOf('      const LAZY =');
  const end = session.indexOf('      // 패널 등록부', start);
  assert(start >= 0 && end > start);
  const loaded = [];
  const loaderContext = {
    Promise,
    ZeroDefectQuery: {script: async file => {
      await new Promise(resolve => setTimeout(resolve, file.includes('monitor-panels') ? 15 : 1));
      loaded.push(file);
      if (file.endsWith('/noc.js')) {
        assert(loaded.some(item => item.endsWith('/monitor-panels.js')));
      }
    }},
  };
  vm.createContext(loaderContext);
  await vm.runInContext(session.slice(start, end) + '\nloadLazy("monitor")', loaderContext);
  assert(loaded.some(file => file.endsWith('/noc.js')));
  console.log('PASS: registry preserved, monitor renderer available, lazy load dependencies ordered');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
