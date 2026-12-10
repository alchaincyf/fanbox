'use strict';
// 耗电压测（2026-12-11）：窗口离屏真实渲染（offscreen，按 120Hz 出帧，不在屏幕上出现、不抢前台），
// 摆出几种日常状态，各量 30 秒：每秒画了多少帧、各进程 CPU 占用、每秒空闲唤醒次数。
// 帧数 = 窗口内容变了多少次；在真机上每一帧还要 GPU 合成、WindowServer 再合成一次，是耗电的主要放大器。
// 环境变量 POWER_NOWEBGL=1：终端全部用普通渲染（DOM）
// 用法：NODE_PATH=<含playwright-core的node_modules> node experiments/power-202612/power.cjs <录像.cast> [输出.json] [仓库根，默认本仓库]
const { _electron } = require('playwright-core');
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.resolve(process.argv[4] || path.join(__dirname, '../..'));
const CAST = path.resolve(process.argv[2] || '');
const OUT = process.argv[3] || '';
const PORT = 4743, TOKEN = 'power-bench', SECS = Number(process.env.POWER_SECS || 30);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!fs.existsSync(CAST)) { console.error('缺录像文件'); process.exit(2); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fanbox-power-'));
const home = path.join(tmp, 'home');
for (const d of ['Desktop', 'Documents', 'Downloads']) fs.mkdirSync(path.join(home, d), { recursive: true });
const proj = path.join(home, 'work', 'proj');
fs.mkdirSync(proj, { recursive: true });
for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(proj, `note-${i}.md`), `# 笔记 ${i}\n\n${'测试文字 '.repeat(40)}\n`);
fs.copyFileSync(path.join(ROOT, 'experiments', 'mem-202612', 'fake-agent.js'), path.join(home, 'fake-agent.js'));
fs.copyFileSync(CAST, path.join(home, 'agent.cast'));
fs.writeFileSync(path.join(home, '.zshrc'), 'PROMPT="%~ %# "\n');
fs.mkdirSync(path.join(tmp, 'shell'));
fs.writeFileSync(path.join(tmp, 'shell', 'package.json'), JSON.stringify({ name: 'fanbox-power-bench', version: '0.0.0', main: 'main.js' }));
fs.writeFileSync(path.join(tmp, 'shell', 'main.js'), `
const Module = require('module'), electron = require('electron');
global.__paints = 0;
class BW extends electron.BrowserWindow {
  constructor(o = {}) {
    super({ ...o, show: false, webPreferences: { ...(o.webPreferences || {}), offscreen: true } });
    this.webContents.setFrameRate(120);
    this.webContents.on('paint', () => { global.__paints++; });
  }
  show() {} focus() {} setAlwaysOnTop() {} moveTop() {}
}
const proxy = new Proxy(electron, { get: (t, k) => (k === 'BrowserWindow' ? BW : t[k]) });
const load = Module._load; Module._load = function (r, ...a) { return r === 'electron' ? proxy : load.call(this, r, ...a); };
electron.app.focus = () => {};
electron.Notification.isSupported = () => false;
electron.dialog.showErrorBox = (t, m) => { console.error('[main error]', t, m); process.exit(1); };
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
  const vis = await win.evaluate(() => document.visibilityState);
  if (process.env.POWER_NOWEBGL) await win.evaluate(() => term.setWebgl(false)); // 全部普通渲染（DOM，2026-12-11 起是默认）
  if (process.env.POWER_WEBGL) await win.evaluate(() => term.setWebgl(true)); // 在设置里打开 WebGL
  const ids = [];
  await win.evaluate(() => term.open());
  for (let i = 0; i < 3; i++) ids.push(await win.evaluate(async (d) => (await term.newTab(d)).id, proj));
  await win.evaluate((id) => term.activate(id), ids[0]);
  if (process.env.POWER_NOBLINK) await win.evaluate(() => term.sessions.forEach((s) => { s.xterm.options.cursorBlink = false; })); // 光标不闪
  await sleep(3000);

  // 量一段：帧数、各进程 CPU 秒数、唤醒次数（getAppMetrics 的 cumulativeCPUUsage 是累计 CPU 秒）
  const snap = () => app.evaluate(({ app }) => ({ paints: global.__paints, at: Date.now(), m: app.getAppMetrics().map((p) => ({ pid: p.pid, type: p.type, name: p.name || '', cpu: p.cpu.cumulativeCPUUsage, wake: p.cpu.idleWakeupsPerSecond })) }));
  const rows = [];
  async function measure(label) {
    const a = await snap();
    const wakes = {};
    for (let i = 0; i < SECS; i++) { await sleep(1000); const s = await snap(); for (const p of s.m) { const k = p.type + (p.name ? ':' + p.name : ''); wakes[k] = (wakes[k] || 0) + p.wake; } }
    const b = await snap();
    const dt = (b.at - a.at) / 1000;
    const cpu = {};
    for (const p of b.m) { const q = a.m.find((x) => x.pid === p.pid); if (!q || p.cpu == null) continue; const k = p.type + (p.name ? ':' + p.name : ''); cpu[k] = Math.round(((p.cpu - q.cpu) / dt) * 1000) / 10; }
    const totalCpu = Math.round(Object.values(cpu).reduce((x, y) => x + y, 0) * 10) / 10;
    const wake = {}; for (const k in wakes) wake[k] = Math.round(wakes[k] / SECS);
    const row = { label, fps: Math.round(((b.paints - a.paints) / dt) * 10) / 10, totalCpu, cpu, wake };
    rows.push(row); console.log(JSON.stringify(row));
  }

  await measure('① 三个终端都闲着，没有改动');
  // agent 开工 + 改了几个文件：标签绿点、文件区「改动」发光
  await api('event', { hook_event_name: 'UserPromptSubmit', session_id: 's1' }, ids[0]);
  await api('event', { hook_event_name: 'UserPromptSubmit', session_id: 's2' }, ids[1]);
  for (let i = 0; i < 3; i++) {
    const f = path.join(proj, `note-${i}.md`);
    await api('event', { hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Write', tool_input: { file_path: f } }, ids[0]);
    fs.appendFileSync(f, '\n改了一行\n');
    await api('event', { hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'Write', tool_input: { file_path: f } }, ids[0]);
  }
  await sleep(5000);
  await measure('② 两个 agent 在干活（没输出）+ 3 个文件刚改过');
  await api('event', { hook_event_name: 'Notification', session_id: 's1', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }, ids[0]);
  await sleep(3000);
  await measure('③ 前台终端在等你确认');
  await win.evaluate(([id, c]) => term.input(id, c), [ids[0], `node ~/fake-agent.js ~/agent.cast 0 1\r`]);
  await sleep(3000);
  await measure('④ 前台终端在刷屏（真实录像原速回放）');
  await win.evaluate((id) => term.input(id, '\x03'), ids[0]);
  for (const [i, s] of [[0, 's1'], [1, 's2']]) await api('event', { hook_event_name: 'Stop', session_id: s }, ids[i]);
  await sleep(5000);
  await measure('⑤ 全部收工');
  const result = { at: new Date().toISOString(), root: ROOT, visibility: vis, rows, errors: errors.slice(0, 5) };
  console.log('页面可见性', vis, '页面报错', errors.length);
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
  await sleep(500);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
})().catch((e) => { console.error('失败：', e); process.exit(1); });
