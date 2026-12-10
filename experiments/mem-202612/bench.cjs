'use strict';
// 内存 / 卡顿压测（2026-12-11）：真 Electron、隔离环境（临时 HOME、独立 userData、端口 4741、窗口不显示不抢前台），
// 开 N 个终端，每个跑一个「假 agent」按真实录像节奏吐 claude 的输出，量每个进程的物理占用（footprint，
// 即活动监视器里那个数，含 GPU 显存；RSS 会被压缩和换页骗）以及渲染进程、主进程的事件循环卡顿。
// 用法：NODE_PATH=<含playwright-core的node_modules> node experiments/mem-202612/bench.cjs <录像.cast> [输出.json]
// 环境变量：BENCH_TERMS=8 BENCH_RUN=120（秒） BENCH_IMAGES=300（文件区放多少张图）
const { _electron } = require('playwright-core');
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const CAST = path.resolve(process.argv[2] || '');
const OUT = process.argv[3] || '';
const N = Number(process.env.BENCH_TERMS || 8), RUN = Number(process.env.BENCH_RUN || 120), IMAGES = Number(process.env.BENCH_IMAGES || 300);
const PORT = 4741, TOKEN = 'mem-bench';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!fs.existsSync(CAST)) { console.error('缺录像文件'); process.exit(2); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fanbox-mem-'));
const home = path.join(tmp, 'home');
for (const d of ['Desktop', 'Documents', 'Downloads']) fs.mkdirSync(path.join(home, d), { recursive: true });
const proj = path.join(home, 'work', 'proj');
fs.mkdirSync(proj, { recursive: true });
for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(proj, `note-${i}.md`), `# 笔记 ${i}\n\n内容 ${'测试文字 '.repeat(50)}\n`);
// 图片目录：他把 FanBox 当图片验收台用，文件区常年铺满图
const pics = path.join(home, 'work', 'pics');
fs.mkdirSync(pics, { recursive: true });
// BENCH_PICS=<目录>：用一批真实尺寸的大图（AI 生图多是 2048 以上）；没给就拿应用图标凑数
const picSrc = process.env.BENCH_PICS ? fs.readdirSync(process.env.BENCH_PICS).filter((n) => /\.(png|jpe?g)$/i.test(n)).map((n) => path.join(process.env.BENCH_PICS, n)) : [path.join(ROOT, 'build', 'icon.png')];
for (let i = 0; i < IMAGES; i++) fs.copyFileSync(picSrc[i % picSrc.length], path.join(pics, `img-${String(i).padStart(3, '0')}.png`));
fs.copyFileSync(path.join(__dirname, 'fake-agent.js'), path.join(home, 'fake-agent.js'));
fs.copyFileSync(CAST, path.join(home, 'agent.cast'));
fs.writeFileSync(path.join(home, '.zshrc'), 'PROMPT="%~ %# "\n');

fs.mkdirSync(path.join(tmp, 'shell'));
fs.writeFileSync(path.join(tmp, 'shell', 'package.json'), JSON.stringify({ name: 'fanbox-mem-bench', version: '0.0.0', main: 'main.js' }));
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
for (const kv of (process.env.BENCH_SWITCHES || '').split(' ').filter(Boolean)) { const [k, v] = kv.split('='); electron.app.commandLine.appendSwitch(k, v); }
electron.app.whenReady().then(() => { try { electron.app.dock.hide(); } catch {} });
require(${JSON.stringify(path.join(ROOT, 'electron', 'main.js'))});`);

function footprint(pid) {
  try {
    const out = execFileSync('footprint', ['-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = out.match(/Footprint:\s+([\d.]+)\s*(KB|MB|GB|B)/);
    if (!m) return 0;
    return Number(m[1]) * { B: 1 / 1048576, KB: 1 / 1024, MB: 1, GB: 1024 }[m[2]];
  } catch { return 0; }
}

(async () => {
  const t0 = Date.now();
  const app = await _electron.launch({
    executablePath: require(path.join(ROOT, 'node_modules', 'electron')),
    args: [path.join(tmp, 'shell'), '--user-data-dir=' + path.join(tmp, 'ud')], cwd: ROOT,
    env: { ...process.env, HOME: home, ZDOTDIR: home, FANBOX_PORT: String(PORT), FANBOX_AGENT_TOKEN: TOKEN },
  });
  const win = await app.firstWindow();
  const errors = []; win.on('pageerror', (e) => errors.push(e.message));
  await win.waitForFunction(() => typeof term !== 'undefined' && document.readyState === 'complete', null, { timeout: 60000 });
  const startupMs = Date.now() - t0;
  await sleep(1500);
  await win.evaluate(() => { localStorage.setItem('fb_guided', '1'); document.querySelector('.guide-overlay')?.remove(); });
  if (process.env.BENCH_NOWEBGL) await win.evaluate(() => term.setWebgl(false)); // 全部 DOM 渲染（2026-12-11 起是默认）
  if (process.env.BENCH_WEBGL) await win.evaluate(() => term.setWebgl(true)); // 在设置里打开 WebGL

  // 进程表：类型 → pid（Electron 自己报的，比 ps 匹配可靠）
  const procs = async () => app.evaluate(({ app }) => app.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type, name: m.name || m.serviceName || '' })));
  const sample = async (label) => {
    const list = await procs();
    const byType = {};
    for (const p of list) {
      const k = p.type === 'Utility' ? (/node/i.test(p.name) ? 'Backend' : 'Utility') : p.type;
      byType[k] = (byType[k] || 0) + footprint(p.pid);
    }
    const heap = await win.evaluate(() => (performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : 0));
    const total = Object.values(byType).reduce((a, b) => a + b, 0);
    const gpuPid = (list.find((p) => p.type === 'GPU') || {}).pid;
    let gpuParts = '';
    try { gpuParts = execFileSync('footprint', ['-p', String(gpuPid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter((l) => /IOSurface|graphics/.test(l)).map((l) => l.trim().split(/\s{2,}|\s(?=\d+\s)/)[0] + ' ' + l.trim().split(/\s+/).slice(-3).join(' ').replace(/^\d+ /, '')).slice(0, 2).join(' / '); } catch { /* */ }
    const row = { label, total: Math.round(total), gpuParts, ...Object.fromEntries(Object.entries(byType).map(([k, v]) => [k, Math.round(v)])), jsHeap: heap };
    console.log(JSON.stringify(row));
    return row;
  };
  // 事件循环卡顿探针：渲染层 50ms 定时器的超时量；主进程同理
  await win.evaluate(() => {
    window.__lag = []; let last = performance.now();
    setInterval(() => { const now = performance.now(); window.__lag.push(now - last - 50); last = now; }, 50);
  });
  await app.evaluate(() => {
    global.__lag = []; let last = Date.now();
    setInterval(() => { const now = Date.now(); global.__lag.push(now - last - 50); last = now; }, 50);
  });
  const lagStats = async () => {
    const r = await win.evaluate(() => { const a = window.__lag.splice(0); return a; });
    const m = await app.evaluate(() => global.__lag.splice(0));
    const st = (a) => { const s = [...a].sort((x, y) => x - y); const q = (p) => Math.round(s[Math.floor(p * (s.length - 1))] || 0); return { p50: q(0.5), p95: q(0.95), p99: q(0.99), max: Math.round(s[s.length - 1] || 0), over100: s.filter((x) => x > 100).length }; };
    return { renderer: st(r), main: st(m) };
  };

  const rows = [];
  rows.push(await sample('启动后空闲'));
  // 浏览图片目录（文件区铺满缩略图）
  await win.evaluate((d) => { state.cwd = d; return refresh(); }, pics).catch(() => {});
  await sleep(4000);
  await win.evaluate(async () => { const g = document.querySelector('#file-area'); if (g) for (let i = 0; i < 20; i++) { g.scrollTop += 600; await new Promise((r) => setTimeout(r, 100)); } });
  await sleep(2000);
  rows.push(await sample(`文件区浏览 ${IMAGES} 张图`));
  // 逐张点开预览大图（他的主用法：验收配图）
  const PREVIEWS = Number(process.env.BENCH_PREVIEWS || 30);
  for (let i = 0; i < PREVIEWS; i++) {
    await win.evaluate((i) => { const e = state.entries.filter((x) => x.kind === 'image')[i]; if (e) return openPreview(e); }, i).catch(() => {});
    await sleep(400);
  }
  await sleep(2000);
  rows.push(await sample(`逐张预览 ${PREVIEWS} 张大图`));
  if (process.env.BENCH_SHOTS) { fs.mkdirSync(process.env.BENCH_SHOTS, { recursive: true }); await win.screenshot({ path: path.join(process.env.BENCH_SHOTS, '1-预览大图.png') }); }
  await win.evaluate((d) => { state.cwd = d; return refresh(); }, proj).catch(() => {});
  await sleep(1000);

  // 开 N 个终端，各跑一个假 agent（错开起点）
  const ids = [];
  await win.evaluate(() => term.open());
  for (let i = 0; i < N; i++) {
    const id = await win.evaluate(async (d) => (await term.newTab(d, { background: true })).id, proj);
    ids.push(id);
  }
  await sleep(3000);
  for (let i = 0; i < N; i++) await win.evaluate(([id, cmd]) => term.input(id, cmd), [ids[i], `node ~/fake-agent.js ~/agent.cast ${i * 400} ${process.env.BENCH_SPEED || 1}\r`]);
  await sleep(5000);
  await lagStats(); // 清掉起步阶段
  rows.push(await sample(`${N} 个终端开跑`));
  const cpuOf = async () => app.evaluate(({ app }) => app.getAppMetrics().map((m) => ({ type: m.type, cpu: m.cpu.percentCPUUsage })));
  await cpuOf(); // 起点：percentCPUUsage 是距上次调用的平均
  // 跑 RUN 秒，期间每 2 秒切一次前台标签（人会来回看）
  const tEnd = Date.now() + RUN * 1000;
  let k = 0;
  while (Date.now() < tEnd) {
    await win.evaluate((id) => term.activate(id, { focus: false }), ids[k++ % N]); await sleep(2000);
    if (process.env.BENCH_TRACE && k % 15 === 0) await sample(`跑到 ${Math.round((RUN * 1000 - (tEnd - Date.now())) / 1000)}s`);
  }
  const cpu = {};
  for (const m of await cpuOf()) cpu[m.type] = Math.round(((cpu[m.type] || 0) + m.cpu) * 10) / 10;
  console.log('跑满期间平均 CPU%', JSON.stringify(cpu));
  const lag = await lagStats();
  if (process.env.BENCH_SHOTS) await win.screenshot({ path: path.join(process.env.BENCH_SHOTS, '2-终端跑满.png') });
  rows.push(await sample(`${N} 个终端跑满 ${RUN}s`));
  // 一半 agent 结束（进程退出 → 标签变「已退出」但没关）
  for (let i = 0; i < N / 2; i++) await win.evaluate((id) => { term.input(id, '\x03'); setTimeout(() => term.input(id, 'exit\r'), 300); }, ids[i]);
  await sleep(6000);
  rows.push(await sample(`其中 ${N / 2} 个已退出未关`));
  // 全部收工空闲一会儿
  for (let i = N / 2; i < N; i++) await win.evaluate((id) => term.input(id, '\x03'), ids[i]);
  await sleep(15000);
  rows.push(await sample('全部收工空闲 15s'));
  // 窗口切到后台（最小化 / 被别的程序完全挡住）40 秒：模拟浏览器的可见性变化，原版对它没有反应
  await win.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
  await sleep(40000);
  rows.push(await sample('窗口在后台 40s'));
  const result = { at: new Date().toISOString(), N, RUN, IMAGES, startupMs, lag, cpu, rows, errors: errors.slice(0, 10) };
  console.log(JSON.stringify({ startupMs, lag, errors: errors.length }));
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
  await sleep(500);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
})().catch((e) => { console.error('失败：', e); process.exit(1); });
