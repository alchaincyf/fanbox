'use strict';
// GPU 进程空闲占用探针（2026-12-11）：同一个隔离实例里逐项关掉嫌疑对象，看 GPU 进程物理占用怎么变。
// 用法：NODE_PATH=<含playwright-core的node_modules> node experiments/mem-202612/probe-gpu.cjs
const { _electron } = require('playwright-core');
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const PORT = 4743;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fanbox-gpu-'));
const home = path.join(tmp, 'home');
for (const d of ['Desktop', 'Documents', 'Downloads']) fs.mkdirSync(path.join(home, d), { recursive: true });
fs.mkdirSync(path.join(tmp, 'shell'));
fs.writeFileSync(path.join(tmp, 'shell', 'package.json'), JSON.stringify({ name: 'fanbox-gpu-probe', version: '0.0.0', main: 'main.js' }));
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
function fp(pid) {
  const out = execFileSync('footprint', ['-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const tot = (out.match(/Footprint:\s+([\d.]+\s*\w+)/) || [])[1];
  const cats = out.split('\n').filter((l) => /IOSurface|graphics|IOAccelerator/.test(l)).map((l) => l.trim().replace(/\s+/g, ' ')).slice(0, 4);
  return tot + ' | ' + cats.join(' ; ');
}
(async () => {
  const app = await _electron.launch({
    executablePath: require(path.join(ROOT, 'node_modules', 'electron')),
    args: [path.join(tmp, 'shell'), '--user-data-dir=' + path.join(tmp, 'ud')], cwd: ROOT,
    env: { ...process.env, HOME: home, ZDOTDIR: home, FANBOX_PORT: String(PORT), FANBOX_AGENT_TOKEN: 'x', FANBOX_NO_RECORD: '1' },
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => typeof term !== 'undefined' && document.readyState === 'complete', null, { timeout: 60000 });
  await win.evaluate(() => { localStorage.setItem('fb_guided', '1'); document.querySelector('.guide-overlay')?.remove(); });
  const gpu = async () => (await app.evaluate(({ app }) => app.getAppMetrics().find((m) => m.type === 'GPU'))).pid;
  const info = await win.evaluate(() => ({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio }));
  console.log('窗口', JSON.stringify(info));
  const step = async (label) => { await sleep(6000); console.log(label.padEnd(22), fp(await gpu())); };
  await step('空闲');
  const kids = await win.evaluate(() => [...document.querySelector('#app').children].map((e, i) => i + ':' + (e.id || e.className).toString().slice(0, 30)));
  console.log('app 子元素', kids.join(' '));
  for (const sel of ['#sidebar', '#main, main, #content', '#file-area', '#terminal-panel', '#preview']) {
    const n = await win.evaluate((sel) => { const els = [...document.querySelectorAll(sel)]; els.forEach((e) => { e.dataset.prevDisplay = e.style.display; e.style.display = 'none'; }); return els.length; }, sel);
    await step('隐藏 ' + sel + ' x' + n);
    await win.evaluate((sel) => { document.querySelectorAll(sel).forEach((e) => { e.style.display = e.dataset.prevDisplay || ''; }); }, sel);
  }
  await step('全部恢复');
  await win.evaluate(() => { const s = document.createElement('style'); s.textContent = '*{box-shadow:none!important;text-shadow:none!important}'; document.head.appendChild(s); });
  await step('去掉所有阴影');
  await win.evaluate(() => { const s = document.createElement('style'); s.textContent = '*{background-image:none!important}'; document.head.appendChild(s); });
  await step('再去掉背景图/渐变');
  await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
})().catch((e) => { console.error('失败：', e); process.exit(1); });
