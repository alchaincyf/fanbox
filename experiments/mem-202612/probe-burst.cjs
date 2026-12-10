'use strict';
// 泄漏探针（2026-12-11）：反复开终端、跑输出、关掉，强制 GC 后数堆里还活着几个 xterm Terminal / WebGL 插件、
// JS 堆和 DOM 节点有没有回落。关掉的标签应该一个都不剩。
// 用法：NODE_PATH=<含playwright-core的node_modules> node experiments/mem-202612/probe-leak.cjs <录像.cast> [轮数]
const { _electron } = require('playwright-core');
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const CAST = path.resolve(process.argv[2] || '');

const PORT = 4757;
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
  for (const mode of ['webgl', 'dom']) {
    await win.evaluate((m) => term.setWebgl(m === 'webgl'), mode);
    const id = await win.evaluate(async () => { const s = await term.newTab(); term.activate(s.id, { focus: false }); return s.id; });
    await sleep(1500);
    await win.evaluate(() => { window.__lag = []; let last = performance.now(); clearInterval(window.__lagT); window.__lagT = setInterval(() => { const n = performance.now(); window.__lag.push(n - last - 50); last = n; }, 50); });
    const t0 = Date.now();
    await win.evaluate((id) => term.input(id, 'cat ~/agent.cast; echo __BURST_$((1+1))_DONE__\r'), id);
    // 等输出跑完：主进程缓冲里出现结束标记
    for (let i = 0; i < 600; i++) { await sleep(250); const done = await win.evaluate((id) => term.tailText(term.sessions.find((s) => s.id === id), 5).includes('__BURST_2_DONE__'), id); if (done) break; }
    const secs = (Date.now() - t0) / 1000;
    console.log('  核实：', JSON.stringify(await win.evaluate((id) => { const s = term.sessions.find((x) => x.id === id); return { lines: s.xterm.buffer.active.length, tail: term.tailText(s, 3).slice(-160) }; }, id)));
    const lag = await win.evaluate(() => { const a = window.__lag.splice(0).sort((x, y) => x - y); const q = (p) => Math.round(a[Math.floor(p * (a.length - 1))] || 0); return { p50: q(0.5), p95: q(0.95), p99: q(0.99), max: Math.round(a[a.length - 1] || 0), over100: a.filter((x) => x > 100).length, over500: a.filter((x) => x > 500).length }; });
    console.log(mode, '倒完 22MB 用时', secs.toFixed(1) + 's', '渲染层卡顿', JSON.stringify(lag));
    await win.evaluate((id) => term.closeTab(id), id);
    await sleep(1000);
  }
  await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
})().catch((e) => { console.error('失败：', e); process.exit(1); });
