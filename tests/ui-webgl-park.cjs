'use strict';
// 终端看不见时释放 WebGL（2026-12-11）回归：收起终端面板、窗口被挡住/最小化 30 秒后，所有终端的 WebGL 释放、
// GPU 进程真的降下来；重新看得见时前台终端挂回 WebGL；中途回来不误放。隔离环境，端口 4765，窗口不显示。约 2 分半。
// 运行：NODE_PATH=<含playwright-core的node_modules> node tests/ui-webgl-park.cjs
const { _electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PORT = 4765, TOKEN = 'park-test';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fanbox-ui-park-'));
const home = path.join(tmp, 'home');
for (const d of ['Desktop', 'Documents', 'Downloads', 'proj']) fs.mkdirSync(path.join(home, d), { recursive: true });
fs.writeFileSync(path.join(home, '.zshrc'), 'PROMPT="%~ %# "\n');

fs.mkdirSync(path.join(tmp, 'shell'));
fs.writeFileSync(path.join(tmp, 'shell', 'package.json'), JSON.stringify({ name: 'fanbox-ui-park', version: '0.0.0', main: 'main.js' }));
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
  const mem = () => fetch(`http://127.0.0.1:${PORT}/api/agent/mem`, { headers: { 'x-fanbox-token': TOKEN } }).then((r) => r.json());
  const gpu = async () => { const m = await mem(); return m.procs.filter((p) => p.type === 'GPU').reduce((a, p) => a + (p.footprint ? p.footprint.mb : 0), 0); };
  const gl = () => win.evaluate(() => term.sessions.filter((s) => s.webgl).length);
  const setHidden = (h) => win.evaluate((h) => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => h }); document.dispatchEvent(new Event('visibilitychange')); }, h);
  try {
    await win.evaluate(async (d) => { localStorage.setItem('fanbox.webgl', '1'); term.open(); await term.newTab(d); await term.newTab(d); }, path.join(home, 'proj')); // 默认不用 WebGL，这里在设置里打开
    await sleep(3000);
    assert.ok(await gl() >= 1, '看得见时前台终端有 WebGL');
    const before = await gpu();

    // 收起面板：30 秒内不动（来回收放不折腾），过了 30 秒全部释放
    await win.evaluate(() => term.close());
    await sleep(10000);
    assert.ok(await gl() >= 1, '收起 10 秒内还留着');
    await sleep(23000);
    assert.equal(await gl(), 0, '收起 30 秒后全部释放');
    await sleep(3000);
    const parked = await gpu();
    console.log(`GPU 进程：看得见 ${before}MB → 收起后 ${parked}MB`);
    assert.ok(before - parked > 100, 'GPU 进程降下来 100MB 以上');

    // 打开：前台挂回
    await win.evaluate(() => term.open());
    await sleep(1000);
    assert.equal(await gl(), 1, '重新打开，前台终端挂回 WebGL');
    assert.equal(await win.evaluate(() => !!term.sessions.find((s) => s.id === term.active).webgl), true);

    // 窗口被挡住/最小化：同样 30 秒后释放；中途回来不放
    await setHidden(true); await sleep(15000); await setHidden(false); await sleep(1000);
    await setHidden(true); await sleep(20000);
    assert.equal(await gl(), 1, '中途回来过，计时重来，20 秒时还留着');
    await sleep(12000);
    assert.equal(await gl(), 0, '持续看不见 30 秒后释放');
    await setHidden(false); await sleep(1000);
    assert.equal(await gl(), 1, '窗口回来，前台挂回');
    // 挂回后终端还能正常写字
    const id = await win.evaluate(() => term.active);
    await win.evaluate((id) => term.input(id, 'echo 挂回-$((40+2))\r'), id);
    await sleep(1200);
    assert.match(await win.evaluate((id) => term.tailText(term.sessions.find((s) => s.id === id), 300), id), /挂回-42/);
    assert.deepEqual(errors, []);
    console.log('终端看不见时释放 WebGL 回归通过');
  } finally {
    await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
