'use strict';
// 内存体检接口（/api/agent/mem，2026-12-11）回归：要门票、各进程有物理占用、页面统计齐全、开终端后数得到。
// 隔离环境：临时 HOME、独立 userData、端口 4761，窗口不显示不抢前台。约 15 秒。
// 运行：NODE_PATH=<含playwright-core的node_modules> node tests/ui-mem.cjs
const { _electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PORT = 4761, TOKEN = 'mem-test';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fanbox-ui-mem-'));
const home = path.join(tmp, 'home');
for (const d of ['Desktop', 'Documents', 'Downloads', 'proj']) fs.mkdirSync(path.join(home, d), { recursive: true });
fs.writeFileSync(path.join(home, '.zshrc'), 'PROMPT="%~ %# "\n');

fs.mkdirSync(path.join(tmp, 'shell'));
fs.writeFileSync(path.join(tmp, 'shell', 'package.json'), JSON.stringify({ name: 'fanbox-ui-mem', version: '0.0.0', main: 'main.js' }));
fs.writeFileSync(path.join(tmp, 'shell', 'main.js'), `
const Module = require('module'), electron = require('electron');
class BW extends electron.BrowserWindow {
  constructor(o = {}) { super({ ...o, show: false, paintWhenInitiallyHidden: true, webPreferences: { ...(o.webPreferences || {}), backgroundThrottling: false } }); }
  show() {} focus() {} setAlwaysOnTop() {} moveTop() {}
}
const proxy = new Proxy(electron, { get: (t, k) => (k === 'BrowserWindow' ? BW : t[k]) });
const load = Module._load; Module._load = function (r, ...a) { return r === 'electron' ? proxy : load.call(this, r, ...a); };
electron.app.focus = () => {};
electron.dialog.showErrorBox = (t, m) => { console.error('[main error]', t, m); process.exit(1); };
process.on('uncaughtException', (e) => { console.error('[main error]', e); process.exit(1); });
electron.app.whenReady().then(() => { try { electron.app.dock.hide(); } catch {} });
require(${JSON.stringify(path.join(ROOT, 'electron', 'main.js'))});`);

(async () => {
  const app = await _electron.launch({
    executablePath: require(path.join(ROOT, 'node_modules', 'electron')),
    args: [path.join(tmp, 'shell'), '--user-data-dir=' + path.join(tmp, 'ud')], cwd: ROOT,
    env: { ...process.env, HOME: home, ZDOTDIR: home, FANBOX_PORT: String(PORT), FANBOX_AGENT_TOKEN: TOKEN, FANBOX_NO_RECORD: '1' },
  });
  const win = await app.firstWindow();
  const errors = []; win.on('pageerror', (e) => errors.push(e.message));
  await win.waitForFunction(() => typeof term !== 'undefined' && document.readyState === 'complete', null, { timeout: 30000 });
  try {
    const url = `http://127.0.0.1:${PORT}/api/agent/mem`;
    assert.equal((await fetch(url)).status, 403, '没门票不给看');
    await win.evaluate(async (d) => { await term.newTab(d); await term.newTab(d, { background: true }); }, path.join(home, 'proj'));
    await sleep(1500);
    const r = await (await fetch(url, { headers: { 'x-fanbox-token': TOKEN } })).json();
    assert.equal(r.ok, true);
    for (const t of ['Browser', 'GPU', 'Tab']) assert.ok(r.procs.some((p) => p.type === t && p.footprint && p.footprint.mb > 0), t + ' 进程有物理占用');
    assert.ok(r.totalMB > 50, '合计有值');
    const tab = r.procs.find((p) => p.type === 'Tab');
    assert.ok(Object.keys(tab.footprint.parts).some((k) => /tag 16/.test(k)), '渲染进程拆出了 V8 堆');
    assert.ok(r.page && r.page.jsHeapMB > 0 && r.page.domNodes > 100, '页面统计');
    assert.ok(r.page.terminals.length >= 2 && r.page.terminals.every((t) => t.lines > 0 && t.cols > 0), '终端逐个列出');
    assert.equal(r.page.terminals.filter((t) => t.webgl).length, 0, '默认普通渲染，不挂 WebGL（2026-12-11 起）');
    assert.deepEqual(errors, []);
    console.log('内存体检接口通过，合计', r.totalMB, 'MB');
  } finally {
    await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
