'use strict';
// GPU 进程空闲占用探针（2026-12-11）：同一个隔离实例里逐项关掉嫌疑对象，看 GPU 进程物理占用怎么变。
// 用法：NODE_PATH=<含playwright-core的node_modules> node experiments/mem-202612/probe-gpu.cjs
const { _electron } = require('playwright-core');
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const PORT = 4751;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fanbox-layers-'));
const home = path.join(tmp, 'home');
for (const d of ['Desktop', 'Documents', 'Downloads']) fs.mkdirSync(path.join(home, d), { recursive: true });
fs.mkdirSync(path.join(tmp, 'shell'));
fs.writeFileSync(path.join(tmp, 'shell', 'package.json'), JSON.stringify({ name: 'fanbox-layers-probe', version: '0.0.0', main: 'main.js' }));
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
  await sleep(4000);
  const cdp = await win.context().newCDPSession(win);
  let layers = null;
  cdp.on('LayerTree.layerTreeDidChange', (e) => { if (e.layers) layers = e.layers; });
  await cdp.send('DOM.enable'); await cdp.send('LayerTree.enable');
  await win.evaluate(() => { document.body.style.outline = '1px solid transparent'; }); // 触发一次图层树上报
  for (let i = 0; i < 20 && !layers; i++) await sleep(200);
  const rows = [];
  for (const l of layers || []) {
    if (!l.drawsContent) continue;
    let reasons = [];
    try { reasons = (await cdp.send('LayerTree.compositingReasons', { layerId: l.layerId })).compositingReasonIds || []; } catch {}
    let node = '';
    if (l.backendNodeId) { try { const d = await cdp.send('DOM.describeNode', { backendNodeId: l.backendNodeId }); const n = d.node; const attrs = n.attributes || []; const get = (k) => { const i = attrs.indexOf(k); return i >= 0 ? attrs[i + 1] : ''; }; node = n.nodeName.toLowerCase() + (get('id') ? '#' + get('id') : '') + (get('class') ? '.' + get('class').split(' ').slice(0, 2).join('.') : ''); } catch {} }
    rows.push({ mb: +(l.width * l.height * 4 * 4 / 1048576).toFixed(1), w: Math.round(l.width), h: Math.round(l.height), node, reasons: reasons.slice(0, 3).join(',') });
  }
  rows.sort((a, b) => b.mb - a.mb);
  console.log('绘制内容的合成层', rows.length, '个；按 2x 屏估算的位图合计', rows.reduce((a, r) => a + r.mb, 0).toFixed(0), 'MB');
  console.log(JSON.stringify(await win.evaluate(() => [...document.querySelectorAll('canvas')].map((c) => ({ w: c.width, h: c.height, cls: c.className, parent: (c.closest('[id]') || {}).id, visible: !!c.offsetParent })))));
  console.log(JSON.stringify(await win.evaluate(() => { const e = document.querySelector('#view-seg'); const r = e.getBoundingClientRect(); return { r: [r.x, r.y, r.width, r.height], parent: e.parentElement.id || e.parentElement.className }; })));
  for (const r of rows.slice(0, 25)) console.log(String(r.mb).padStart(6), 'MB', `${r.w}x${r.h}`.padEnd(11), r.node.padEnd(40), r.reasons);
  await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
})().catch((e) => { console.error('失败：', e); process.exit(1); });
