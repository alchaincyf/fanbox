'use strict';
// 找「关掉的终端被谁拽着」：开 2 个标签、关掉 1 个，拍堆快照，从泄漏的 Terminal 往回走到 GC 根，打印引用链。
// 用法：NODE_PATH=<含playwright-core的node_modules> node experiments/mem-202612/probe-retainer.cjs
const { _electron } = require('playwright-core');
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const PORT = 4747;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fanbox-ret-'));
const home = path.join(tmp, 'home');
for (const d of ['Desktop', 'Documents', 'Downloads']) fs.mkdirSync(path.join(home, d), { recursive: true });
fs.writeFileSync(path.join(home, '.zshrc'), 'PROMPT="%~ %# "\n');
fs.mkdirSync(path.join(tmp, 'shell'));
fs.writeFileSync(path.join(tmp, 'shell', 'package.json'), JSON.stringify({ name: 'fanbox-ret-probe', version: '0.0.0', main: 'main.js' }));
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
    args: [path.join(tmp, 'shell'), '--user-data-dir=' + path.join(tmp, 'ud')], cwd: ROOT,
    env: { ...process.env, HOME: home, ZDOTDIR: home, FANBOX_PORT: String(PORT), FANBOX_AGENT_TOKEN: 'x', FANBOX_NO_RECORD: '1' },
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => typeof term !== 'undefined' && document.readyState === 'complete', null, { timeout: 60000 });
  await win.evaluate(() => { localStorage.setItem('fb_guided', '1'); document.querySelector('.guide-overlay')?.remove(); term.open(); });
  // 给要关的那个打记号：它的 xterm 上挂一个独特属性，快照里按属性名找
  await win.evaluate(async () => {
    const a = await term.newTab(undefined, { background: false });
    const b = await term.newTab(undefined, { background: false });
    a.xterm.__LEAK_MARK__ = 1;
    await new Promise((r) => setTimeout(r, 1500));
    term.activate(b.id, { focus: false });
    term.closeTab(a.id);
  });
  await sleep(2000);
  const cdp = await win.context().newCDPSession(win);
  await cdp.send('HeapProfiler.enable');
  await cdp.send('HeapProfiler.collectGarbage');
  let chunks = '';
  cdp.on('HeapProfiler.addHeapSnapshotChunk', (e) => { chunks += e.chunk; });
  await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
  const snap = JSON.parse(chunks);
  await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }

  const m = snap.snapshot.meta, nf = m.node_fields.length, ef = m.edge_fields.length;
  const nodes = snap.nodes, edges = snap.edges, strs = snap.strings;
  const NT = m.node_types[0], ET = m.edge_types[0];
  const nName = (i) => strs[nodes[i * nf + 1]], nType = (i) => NT[nodes[i * nf]];
  const N = nodes.length / nf;
  const firstEdge = new Uint32Array(N + 1);
  for (let i = 0, e = 0; i < N; i++) { firstEdge[i] = e; e += nodes[i * nf + 4] * ef; } // edge_count 在第 5 个字段
  firstEdge[N] = edges.length;
  const rev = new Map(); // to -> [[from, edgeName]]
  let marked = -1;
  for (let i = 0; i < N; i++) {
    for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += ef) {
      const type = ET[edges[e]], nameOrIdx = edges[e + 1], to = edges[e + 2] / nf;
      if (type === 'weak') continue;
      const ename = (type === 'element' || type === 'hidden') ? `[${nameOrIdx}]` : strs[nameOrIdx];
      if (ename === '__LEAK_MARK__') marked = i;
      let arr = rev.get(to); if (!arr) rev.set(to, arr = []); arr.push([i, ename, type]);
    }
  }
  if (marked < 0) { console.log('没找到被标记的 Terminal（说明已被回收，无泄漏）'); return; }
  console.log('泄漏的 Terminal 节点：', nName(marked));
  // 从它往回 BFS 到根（node 0 是合成根）
  const prev = new Map([[marked, null]]);
  const q = [marked];
  let hit = -1;
  while (q.length) {
    const x = q.shift();
    if (x === 0) { hit = x; break; }
    for (const [from, ename, type] of rev.get(x) || []) {
      if (prev.has(from)) continue;
      prev.set(from, [x, ename, type]);
      q.push(from);
    }
  }
  if (hit < 0) { console.log('走不到根'); return; }
  const chain = [];
  for (let x = hit; x !== marked;) { const [to, ename, type] = prev.get(x); chain.push(`${nType(x)}:${nName(x).slice(0, 60)} --${type}:${ename}-->`); x = to; }
  chain.push('Terminal');
  console.log(chain.join('\n'));
})().catch((e) => { console.error('失败：', e); process.exit(1); });
