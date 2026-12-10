'use strict';
// 浸泡测试（2026-12-11）：加速模拟一天的真实用法，看渲染层 JS 堆会不会一直涨，涨了按构造函数点名。
// 5 个终端持续输出 + agent 不停改文件 + 高频官方 hook 事件（工具调用 / 开工 / 收工 / 等确认）+ 穿插预览图片。
// 用法：NODE_PATH=<含playwright-core的node_modules> node experiments/mem-202612/soak.cjs <录像.cast> [分钟]
const { _electron } = require('playwright-core');
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const CAST = path.resolve(process.argv[2] || '');
const MIN = Number(process.argv[3] || 5);
const PORT = 4759, TOKEN = 'soak';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fanbox-soak-'));
const home = path.join(tmp, 'home');
for (const d of ['Desktop', 'Documents', 'Downloads']) fs.mkdirSync(path.join(home, d), { recursive: true });
const proj = path.join(home, 'work', 'proj');
fs.mkdirSync(path.join(proj, 'pics'), { recursive: true });
for (let i = 0; i < 30; i++) fs.copyFileSync(path.join(ROOT, 'build', 'icon.png'), path.join(proj, 'pics', `p${i}.png`));
fs.copyFileSync(path.join(__dirname, 'fake-agent.js'), path.join(home, 'fake-agent.js'));
fs.copyFileSync(CAST, path.join(home, 'agent.cast'));
fs.writeFileSync(path.join(home, '.zshrc'), 'PROMPT="%~ %# "\n');
fs.mkdirSync(path.join(tmp, 'shell'));
fs.writeFileSync(path.join(tmp, 'shell', 'package.json'), JSON.stringify({ name: 'fanbox-soak', version: '0.0.0', main: 'main.js' }));
fs.writeFileSync(path.join(tmp, 'shell', 'main.js'), `
const Module = require('module'), electron = require('electron');
class BW extends electron.BrowserWindow {
  constructor(o = {}) { super({ ...o, show: false, paintWhenInitiallyHidden: true, webPreferences: { ...(o.webPreferences || {}), backgroundThrottling: false } }); }
  show() {} focus() {} setAlwaysOnTop() {} moveTop() {}
}
const proxy = new Proxy(electron, { get: (t, k) => (k === 'BrowserWindow' ? BW : t[k]) });
const load = Module._load; Module._load = function (r, ...a) { return r === 'electron' ? proxy : load.call(this, r, ...a); };
electron.app.focus = () => {};
electron.Notification.isSupported = () => false;
electron.app.whenReady().then(() => { try { electron.app.dock.hide(); } catch {} });
require(${JSON.stringify(path.join(ROOT, 'electron', 'main.js'))});`);
const api = (p, body, term) => fetch(`http://127.0.0.1:${PORT}/api/agent/${p}`, { method: 'POST', headers: { 'x-fanbox-token': TOKEN, 'content-type': 'application/json', ...(term ? { 'x-fanbox-term': term } : {}) }, body: JSON.stringify(body || {}) }).then((r) => r.json()).catch(() => null);

(async () => {
  const app = await _electron.launch({
    executablePath: require(path.join(ROOT, 'node_modules', 'electron')),
    args: [path.join(tmp, 'shell'), '--user-data-dir=' + path.join(tmp, 'ud')], cwd: ROOT,
    env: { ...process.env, HOME: home, ZDOTDIR: home, FANBOX_PORT: String(PORT), FANBOX_AGENT_TOKEN: TOKEN, FANBOX_NO_RECORD: '1' },
  });
  const win = await app.firstWindow();
  const errors = []; win.on('pageerror', (e) => errors.push(e.message));
  await win.waitForFunction(() => typeof term !== 'undefined' && document.readyState === 'complete', null, { timeout: 60000 });
  await win.evaluate((d) => { localStorage.setItem('fb_guided', '1'); document.querySelector('.guide-overlay')?.remove(); window.Notification = class { constructor() {} static get permission() { return 'granted'; } static requestPermission() { return Promise.resolve('granted'); } close() {} }; state.cwd = d; return refresh(); }, proj);
  const cdp = await win.context().newCDPSession(win);
  await cdp.send('HeapProfiler.enable');
  const heap = async () => { await cdp.send('HeapProfiler.collectGarbage'); return win.evaluate(() => Math.round(performance.memory.usedJSHeapSize / 1048576 * 10) / 10); };
  const histogram = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    let chunks = '';
    const on = (e) => { chunks += e.chunk; };
    cdp.on('HeapProfiler.addHeapSnapshotChunk', on);
    await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
    cdp.off('HeapProfiler.addHeapSnapshotChunk', on);
    const s = JSON.parse(chunks); const m = s.snapshot.meta; const nf = m.node_fields.length;
    const T = m.node_types[0]; const h = new Map();
    for (let i = 0; i < s.nodes.length; i += nf) {
      const type = T[s.nodes[i]]; const raw = s.strings[s.nodes[i + 1]];
      const name = type === 'object' || type === 'closure' ? raw : '(' + type + ')' + (type === 'code' || type === 'native' || type === 'regexp' || type === 'hidden' ? ' ' + String(raw).slice(0, 50) : '');
      const e = h.get(name) || { n: 0, size: 0 }; e.n++; e.size += s.nodes[i + 3]; h.set(name, e); // self_size 是第 4 个字段
    }
    return h;
  };
  const ids = [];
  await win.evaluate(() => term.open());
  for (let i = 0; i < 5; i++) ids.push(await win.evaluate(async (d) => (await term.newTab(d, { background: true })).id, proj));
  await sleep(2000);
  for (let i = 0; i < 5; i++) await win.evaluate(([id, c]) => term.input(id, c), [ids[i], `node ~/fake-agent.js ~/agent.cast ${i * 500} 4\r`]);
  await sleep(4000);
  const h0 = await histogram();
  const heaps = [await heap()];
  console.log('起点 JS 堆', heaps[0], 'MB');
  const tEnd = Date.now() + MIN * 60000;
  let k = 0;
  while (Date.now() < tEnd) {
    k++;
    const id = ids[k % 5];
    // agent 改文件 + 对应的 hook 事件
    const f = path.join(proj, `out-${k % 40}.md`);
    fs.writeFileSync(f, `# 第 ${k} 轮\n${'内容 '.repeat(200)}\n`);
    await api('event', { hook_event_name: 'PreToolUse', session_id: 's' + id, tool_name: 'Write', tool_input: { file_path: f } }, id);
    await api('event', { hook_event_name: 'PostToolUse', session_id: 's' + id, tool_name: 'Write', tool_input: { file_path: f } }, id);
    if (k % 7 === 0) await api('event', { hook_event_name: 'UserPromptSubmit', session_id: 's' + id }, id);
    if (k % 9 === 0) await api('event', { hook_event_name: 'Stop', session_id: 's' + id }, id);
    if (k % 13 === 0) await api('event', { hook_event_name: 'Notification', session_id: 's' + id, notification_type: 'permission_prompt' }, id);
    if (k % 5 === 0) await win.evaluate((i) => term.activate(term.sessions[i % term.sessions.length].id, { focus: false }), k);
    if (k % 11 === 0) await win.evaluate((i) => { const e = state.entries.find((x) => x.kind === 'text' || x.kind === 'image'); if (e) return openPreview(e); }, k).catch(() => {});
    await sleep(150);
    if (k % 200 === 0) { heaps.push(await heap()); console.log(`第 ${k} 轮 JS 堆`, heaps[heaps.length - 1], 'MB'); }
  }
  heaps.push(await heap());
  const h1 = await histogram();
  console.log('终点 JS 堆', heaps[heaps.length - 1], 'MB，共', k, '轮');
  const diff = [...h1].map(([name, e]) => ({ name, dn: e.n - ((h0.get(name) || {}).n || 0), dsize: e.size - ((h0.get(name) || {}).size || 0) })).sort((a, b) => b.dsize - a.dsize).slice(0, 25);
  console.log('增长最多的对象类型：');
  for (const d of diff) console.log('  ', (d.dsize / 1024).toFixed(0).padStart(7), 'KB', String(d.dn).padStart(7), '个', d.name.slice(0, 60));
  console.log('页面报错', errors.length, errors.slice(0, 3));
  await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
})().catch((e) => { console.error('失败：', e); process.exit(1); });
