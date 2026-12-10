'use strict';
// 泄漏探针（2026-12-11）：反复开终端、跑输出、关掉，强制 GC 后数堆里还活着几个 xterm Terminal / WebGL 插件、
// JS 堆和 DOM 节点有没有回落。关掉的标签应该一个都不剩。
// 用法：NODE_PATH=<含playwright-core的node_modules> node experiments/mem-202612/probe-leak.cjs <录像.cast> [轮数]
const { _electron } = require('playwright-core');
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const CAST = path.resolve(process.argv[2] || '');
const ROUNDS = Number(process.argv[3] || 5);
const PORT = 4745;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fanbox-leak-'));
const home = path.join(tmp, 'home');
for (const d of ['Desktop', 'Documents', 'Downloads', 'work']) fs.mkdirSync(path.join(home, d), { recursive: true });
fs.copyFileSync(path.join(__dirname, 'fake-agent.js'), path.join(home, 'fake-agent.js'));
fs.copyFileSync(CAST, path.join(home, 'agent.cast'));
fs.writeFileSync(path.join(home, '.zshrc'), 'PROMPT="%~ %# "\n');
fs.mkdirSync(path.join(tmp, 'shell'));
fs.writeFileSync(path.join(tmp, 'shell', 'package.json'), JSON.stringify({ name: 'fanbox-leak-probe', version: '0.0.0', main: 'main.js' }));
fs.writeFileSync(path.join(tmp, 'shell', 'main.js'), `
const Module = require('module'), electron = require('electron');
class BW extends electron.BrowserWindow {
  constructor(o = {}) { super({ ...o, show: false, paintWhenInitiallyHidden: true, webPreferences: { ...(o.webPreferences || {}), backgroundThrottling: false } }); }
  show() {} focus() {} setAlwaysOnTop() {} moveTop() {}
}
const proxy = new Proxy(electron, { get: (t, k) => (k === 'BrowserWindow' ? BW : t[k]) });
const load = Module._load; Module._load = function (r, ...a) { return r === 'electron' ? proxy : load.call(this, r, ...a); };
electron.app.focus = () => {};
electron.app.whenReady().then(() => { try { electron.app.dock.hide(); } catch {} });
require(${JSON.stringify(path.join(ROOT, 'electron', 'main.js'))});`);

(async () => {
  const app = await _electron.launch({
    executablePath: require(path.join(ROOT, 'node_modules', 'electron')),
    args: [path.join(tmp, 'shell'), '--user-data-dir=' + path.join(tmp, 'ud'), '--js-flags=--expose-gc'], cwd: ROOT,
    env: { ...process.env, HOME: home, ZDOTDIR: home, FANBOX_PORT: String(PORT), FANBOX_AGENT_TOKEN: 'x', FANBOX_NO_RECORD: '1' },
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => typeof term !== 'undefined' && document.readyState === 'complete', null, { timeout: 60000 });
  await win.evaluate(() => { localStorage.setItem('fb_guided', '1'); document.querySelector('.guide-overlay')?.remove(); term.open(); });
  const cdp = await win.context().newCDPSession(win);
  await cdp.send('Runtime.enable');
  const count = async (expr) => {
    // 用一次性对象组：queryObjects 返回的数组会被 DevTools 一直拽着，不释放的话量过的对象永远死不了，测出假泄漏
    const g = 'probe';
    const proto = await cdp.send('Runtime.evaluate', { expression: expr, objectGroup: g });
    if (!proto.result.objectId) return -1;
    const q = await cdp.send('Runtime.queryObjects', { prototypeObjectId: proto.result.objectId, objectGroup: g });
    const n = await cdp.send('Runtime.callFunctionOn', { objectId: q.objects.objectId, functionDeclaration: 'function(){return this.length}', returnByValue: true, objectGroup: g });
    await cdp.send('Runtime.releaseObjectGroup', { objectGroup: g });
    return n.result.value;
  };
  const snap = async (label) => {
    await cdp.send('HeapProfiler.collectGarbage');
    await sleep(500);
    await cdp.send('HeapProfiler.collectGarbage');
    const terms = await count('Terminal.prototype');
    const W = 'window.WebglAddon && (window.WebglAddon.WebglAddon || window.WebglAddon).prototype';
    const webgls = await count(W);
    const m = await win.evaluate(() => ({ heap: Math.round(performance.memory.usedJSHeapSize / 1048576), dom: document.getElementsByTagName('*').length, canvases: document.getElementsByTagName('canvas').length, sessions: term.sessions.length }));
    console.log(JSON.stringify({ label, terms, webgls, ...m }));
  };
  await snap('起点');
  for (let r = 0; r < ROUNDS; r++) {
    const ids = [];
    for (let i = 0; i < 6; i++) ids.push(await win.evaluate(async () => (await term.newTab(undefined, { background: true })).id));
    await sleep(1500);
    for (let i = 0; i < ids.length; i++) await win.evaluate(([id, c]) => term.input(id, c), [ids[i], `node ~/fake-agent.js ~/agent.cast ${i * 300 + r * 50} 4\r`]);
    for (let k = 0; k < 10; k++) { await win.evaluate((id) => term.activate(id, { focus: false }), ids[k % ids.length]); await sleep(800); }
    await snap(`第 ${r + 1} 轮开着 6 个`);
    for (const id of ids) await win.evaluate((id) => term.closeTab(id), id);
    await sleep(1500);
    await snap(`第 ${r + 1} 轮全关掉`);
  }
  await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
})().catch((e) => { console.error('失败：', e); process.exit(1); });
