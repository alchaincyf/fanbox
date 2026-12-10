'use strict';
// 终端录像压缩（2026-12-11）回归：录完自动压成 .cast.gz、列表和回放照常、删除干净；
// 启动时补压旧版留下的 .cast，旧版压过但没记头信息的 .cast.gz 也能列出来。
// 隔离环境：临时 HOME、独立 userData、端口 4749，窗口不显示不抢前台。约 50 秒。
// 运行：NODE_PATH=<含playwright-core的node_modules> node tests/ui-recordings.cjs
const { _electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const ROOT = path.resolve(__dirname, '..');
const PORT = 4749;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fanbox-ui-rec-'));
const home = path.join(tmp, 'home');
for (const d of ['Desktop', 'Documents', 'Downloads', 'proj']) fs.mkdirSync(path.join(home, d), { recursive: true });
fs.writeFileSync(path.join(home, '.zshrc'), 'PROMPT="%~ %# "\n');
const recDir = path.join(tmp, 'ud', 'recordings');
fs.mkdirSync(recDir, { recursive: true });
const cast = (cwd, text, t) => JSON.stringify({ version: 2, width: 80, height: 24, timestamp: 1, fanbox: { cwd, startedAt: Date.now() - 7200e3 } }) + '\n'
  + JSON.stringify([0.5, 'o', 'x'.repeat(800)]) + '\n' + JSON.stringify([t, 'o', text]) + '\n';
// 上次运行留下没压的（两小时前写完）
const stale = path.join(recDir, '2026-01-01T00-00-00-000Z-t1.cast');
fs.writeFileSync(stale, cast('/旧/没压的', '旧录像正文', 12.5));
const old = new Date(Date.now() - 7200e3); fs.utimesSync(stale, old, old);
// 旧版压过、没有头信息记录的
fs.writeFileSync(path.join(recDir, '2026-01-02T00-00-00-000Z-t2.cast.gz'), zlib.gzipSync(cast('/旧/压过的', '压过的正文', 33)));

fs.mkdirSync(path.join(tmp, 'shell'));
fs.writeFileSync(path.join(tmp, 'shell', 'package.json'), JSON.stringify({ name: 'fanbox-ui-rec', version: '0.0.0', main: 'main.js' }));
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
    env: { ...process.env, HOME: home, ZDOTDIR: home, FANBOX_PORT: String(PORT), FANBOX_AGENT_TOKEN: 'x' },
  });
  const win = await app.firstWindow();
  const errors = []; win.on('pageerror', (e) => errors.push(e.message));
  await win.waitForFunction(() => typeof term !== 'undefined' && document.readyState === 'complete', null, { timeout: 30000 });
  await win.evaluate(() => { localStorage.setItem('fb_guided', '1'); document.querySelector('.guide-overlay')?.remove(); });
  try {
    // 旧版压过的：列表里有、时长从解压出来的内容算
    let list = await win.evaluate(() => window.fanboxRec.list());
    const gz2 = list.items.find((x) => x.name.endsWith('t2.cast.gz'));
    assert.ok(gz2, '旧版压过的录像出现在列表里');
    assert.equal(gz2.cwd, '/旧/压过的');
    assert.equal(gz2.duration, 33);
    assert.match((await win.evaluate((p) => window.fanboxRec.read(p), gz2.path)).text, /压过的正文/, '能解压回放');

    // 新录一段：开终端、打一行、退出 → 压成 .cast.gz
    const id = await win.evaluate(async (d) => (await term.newTab(d)).id, path.join(home, 'proj'));
    await sleep(1500);
    await win.evaluate((id) => term.input(id, 'echo 录像压缩回归-$((40+2))\r'), id);
    await sleep(800);
    await win.evaluate((id) => term.input(id, 'exit\r'), id);
    let mine = null;
    for (let i = 0; i < 40 && !mine; i++) {
      await sleep(250);
      list = await win.evaluate(() => window.fanboxRec.list());
      mine = list.items.find((x) => x.name.endsWith(`-${id}.cast.gz`));
    }
    assert.ok(mine, '录完自动压成 .cast.gz 并出现在列表里');
    assert.ok(!fs.existsSync(path.join(recDir, mine.name.replace(/\.gz$/, ''))), '原始 .cast 删掉了');
    assert.ok(mine.duration > 0, '时长有值');
    assert.equal(fs.realpathSync(mine.cwd), fs.realpathSync(path.join(home, 'proj')));
    assert.match((await win.evaluate((p) => window.fanboxRec.read(p), mine.path)).text, /录像压缩回归-42/, '回放内容完整');
    // 拿着压缩前的旧路径读（列表刷新前用户就点了）也能读到
    assert.match((await win.evaluate((p) => window.fanboxRec.read(p), mine.path.replace(/\.gz$/, ''))).text, /录像压缩回归-42/, '旧路径兜底读 .gz');

    // 启动 30 秒后补压上次留下的 .cast
    for (let i = 0; i < 60 && fs.existsSync(stale); i++) await sleep(1000);
    assert.ok(!fs.existsSync(stale) && fs.existsSync(stale + '.gz'), '上次留下的 .cast 被补压');
    assert.ok(Math.abs(fs.statSync(stale + '.gz').mtimeMs - old.getTime()) < 2000, '补压保留原时间（裁剪按它排新旧）');
    list = await win.evaluate(() => window.fanboxRec.list());
    const st = list.items.find((x) => x.name.endsWith('t1.cast.gz'));
    assert.ok(st && st.duration === 12.5 && st.cwd === '/旧/没压的', '补压后的头信息和时长正确');

    // 删除：.gz 和头信息记录一起没了
    await win.evaluate((p) => window.fanboxRec.remove(p), mine.path);
    assert.ok(!fs.existsSync(mine.path), '删掉了');
    const meta = JSON.parse(fs.readFileSync(path.join(recDir, '.meta.json'), 'utf8'));
    assert.ok(!meta[mine.name], '头信息记录一起删掉');
    assert.ok(!fs.readdirSync(recDir).some((n) => n.endsWith('.tmp')), '不留临时文件');
    assert.deepEqual(errors, []);
    console.log('录像压缩回归通过');
  } finally {
    await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
