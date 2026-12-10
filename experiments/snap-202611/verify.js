'use strict';
// 回合存档瘦身验收（2026-11-03）：拿一个沙盒 HOME 起真服务，打真快照，验证大小检查、嵌套并入及其退路、
// 下载夹/临时目录不存、「太大」落盘且不挡回滚、启动保养（孤库及其宽限、读不到的不删、久不动、
// 按天稀疏且旧快照真的变成无引用、索引自愈）。
// 沙盒放在仓库里而不是系统临时目录——临时目录本身就在「不存」的名单里。
// 用法：node experiments/snap-202611/verify.js
const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');

const ROOT = path.resolve(__dirname, '../..');
const HOME = path.join(__dirname, 'sandbox');
const SNAP = path.join(HOME, '.fanbox', 'snapshots');
const PORT = 4791;
const DAY = 24 * 3600 * 1000;
fs.rmSync(HOME, { recursive: true, force: true }); // 只清本脚本自己上一轮的沙盒
const fill = (d, n, tag = '') => {
  fs.mkdirSync(d, { recursive: true });
  for (let i = 0; i < n; i++) fs.writeFileSync(path.join(d, `f${i}.txt`), `${d} ${i} ${tag}\n`);
};
const proj = (rel, n = 5) => { const d = path.join(HOME, 'work', rel); fill(d, n); return fs.realpathSync(d); };
const gitDir = (p) => path.join(SNAP, crypto.createHash('sha1').update(p).digest('hex').slice(0, 16));
const git = (p, ...a) => execFileSync('git', ['--git-dir', gitDir(p), ...a], { encoding: 'utf8' });
const tags = (p) => git(p, 'tag', '-l', 's*').split('\n').filter(Boolean);
const retag = (p, at) => { const c = git(p, 'rev-parse', tags(p)[0]).trim(); git(p, 'tag', '-d', tags(p)[0]); git(p, 'tag', `s${at}`, c); };
const readJSON = (f) => JSON.parse(fs.readFileSync(path.join(SNAP, f), 'utf8'));

function start() {
  return new Promise((resolve) => {
    const s = spawn('node', ['server.js'], { cwd: ROOT, env: { ...process.env, HOME, FANBOX_PORT: String(PORT), FANBOX_NO_OPEN: '1', FANBOX_AGENT_TOKEN: '', FANBOX_SNAP_MAINTAIN_DELAY_MS: '0' } });
    s.stdout.on('data', (d) => { if (String(d).includes('FanBox 已启动')) resolve(s); });
  });
}
const post = (api, body) => fetch(`http://127.0.0.1:${PORT}${api}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
const snap = (p) => post('/api/snapshot', { path: p });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const small = proj('small');
  const big = proj('big', 20001);
  const dl = path.join(HOME, 'Downloads', 'x'); fs.mkdirSync(dl, { recursive: true });
  const gone = proj('gone'), fresh = proj('fresh-rename'), vol = proj('vol/p'), idle = proj('idle'), thin = proj('thin'), umb = proj('umb');
  const deadRestore = proj('dead-restore');
  let s = await start();
  try {
    assert.equal((await snap(small)).created, true, '小项目正常存档');
    const child = path.join(small, 'sub'); fs.mkdirSync(child);
    assert.equal((await snap(child)).skipped, 'throttled', '子目录并进父项目（父项目 15 秒节流内）');
    assert.ok(!fs.existsSync(gitDir(child)), '子目录不另建影子仓库');
    assert.equal((await snap(big)).skipped, 'too-big', '两万个以上文件判太大');
    assert.ok(!fs.existsSync(gitDir(big)), '太大的目录不留半截仓库');
    assert.ok(readJSON('dead.json')[big], '「太大」落盘');
    assert.equal((await snap(dl)).skipped, 'ineligible', '下载夹不存');
    for (const p of [gone, fresh, vol, idle, thin, umb, deadRestore]) assert.equal((await snap(p)).created, true);
    assert.equal(git(small, 'log', '-1', '--format=%P', 'HEAD').trim(), '', '新快照是独立提交，不串链');
    assert.equal(git(small, 'config', '--get', 'core.logAllRefUpdates').trim(), 'false', '新库不记 reflog');
  } finally { s.kill(); }

  // 造保养场景
  retag(gone, Date.now() - 8 * DAY); fs.renameSync(gone, gone + '-改名');            // 改名 8 天：该清
  fs.renameSync(fresh, fresh + '-改名');                                               // 刚改名：留着等它改回来
  retag(vol, Date.now() - 8 * DAY); fs.renameSync(path.dirname(vol), path.dirname(vol) + '-没挂载'); // 上一层也不在：可能是盘没挂，不删
  retag(idle, Date.now() - 40 * DAY);                                                  // 40 天没动：该清
  // 旧版的快照链：每轮一个父提交，内容各不相同
  const now = Date.now(), byAgo = {};
  let parent = null;
  for (const ago of [45 * DAY, 12 * DAY, 10 * DAY + 60000, 10 * DAY, 2 * DAY, 0]) {
    fill(thin, 3, String(ago));
    git(thin, '--work-tree', thin, 'add', '-A');
    const tree = git(thin, '--work-tree', thin, 'write-tree').trim();
    const env = { ...process.env, GIT_COMMITTER_DATE: `${Math.floor((now - ago) / 1000)} +0800`, GIT_AUTHOR_DATE: `${Math.floor((now - ago) / 1000)} +0800` };
    const c = execFileSync('git', ['--git-dir', gitDir(thin), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', `轮${ago}`], { encoding: 'utf8', env }).trim();
    git(thin, 'tag', `s${now - ago}`, c); byAgo[ago] = c; parent = c;
  }
  for (const t of tags(thin)) if (!Object.values(byAgo).includes(git(thin, 'rev-parse', t).trim())) git(thin, 'tag', '-d', t);
  git(thin, 'update-ref', 'HEAD', parent);
  fill(path.join(umb, 'bulk'), 20001);                                                  // 父项目后来长成大伞目录
  const idx = readJSON('index.json'); delete idx[path.basename(gitDir(small))];
  fs.writeFileSync(path.join(SNAP, 'index.json'), JSON.stringify(idx));                  // 模拟登记被并发写回盖掉
  fs.writeFileSync(path.join(SNAP, 'dead.json'), JSON.stringify({ ...readJSON('dead.json'), [deadRestore]: Date.now() }));

  s = await start();
  try {
    await wait(5000); // 保养在启动后异步跑
    assert.ok(!fs.existsSync(gitDir(gone)), '改名 8 天的孤库被清');
    assert.ok(fs.existsSync(gitDir(fresh)), '刚改名的不清');
    assert.ok(fs.existsSync(gitDir(vol)), '上一层也不在（盘没挂）的不清：读不到就不动，盘插回来再按 3 天规则处理');
    assert.ok(!fs.existsSync(gitDir(idle)), '40 天没动的被清');
    assert.equal(tags(thin).length, 2, '只留 3 天内：今天、2 天前；10 天、12 天、45 天前的都不留');
    const reach = git(thin, 'rev-list', '--all', '--reflog');
    assert.ok(tags(thin).every((t) => git(thin, 'log', '-1', '--format=%P', t).trim() === ''), '留下的快照改挂成独立提交');
    assert.ok(!reach.includes(byAgo[45 * DAY]) && !reach.includes(byAgo[10 * DAY + 60000]) && !reach.includes(byAgo[12 * DAY]), '删掉的快照不再被任何引用挂着，gc 能收回');
    assert.equal(git(thin, 'log', '-1', '--format=%ct', `s${now - 2 * DAY}`).trim(), String(Math.floor((now - 2 * DAY) / 1000)), '改挂后时间不变');
    assert.ok(fs.existsSync(gitDir(small)), '正常项目不受影响');
    assert.equal((await snap(big)).skipped, 'dead', '重启后仍记得太大，不再重试');
    const uc = path.join(umb, 'child'); fill(uc, 3);
    assert.equal((await snap(uc)).created, true, '父项目长太大了，子目录退回自己存');
    assert.ok(fs.existsSync(gitDir(fs.realpathSync(uc))), '子目录有了自己的存档');
    fs.writeFileSync(path.join(small, 'new.txt'), 'x');
    await snap(small);
    assert.ok(readJSON('index.json')[path.basename(gitDir(small))], '登记被盖掉后，下一轮开工自己补回');
    fs.writeFileSync(path.join(deadRestore, 'f0.txt'), '没存过的改动');
    const r = await post('/api/snapshot-restore', { path: deadRestore, hash: git(deadRestore, 'rev-parse', tags(deadRestore)[0]).trim() });
    assert.equal(r.ok, true, '记了「太大」也能回滚（回滚前照样存一份）');
    assert.equal(tags(deadRestore).length, 2, '回滚前的改动被存了一份');
  } finally { s.kill(); }

  // 2026-12-11：真机上 index.json 被并发写撞坏（合法 JSON 后面多一截），之后回滚列表处处为空 37 天
  const good = fs.readFileSync(path.join(SNAP, 'index.json'), 'utf8');
  fs.writeFileSync(path.join(SNAP, 'index.json'), good + '写作"\n}');
  s = await start();
  try {
    const l = await fetch(`http://127.0.0.1:${PORT}/api/snapshots?path=${encodeURIComponent(small)}`).then((r) => r.json());
    assert.ok(l.snaps && l.snaps.length >= 1, '索引坏了也能列出回滚点（从 core.worktree 重建）');
    assert.ok(readJSON('index.json')[path.basename(gitDir(small))], '重建后的索引写回磁盘、是合法 JSON');
    // 多窗口同时开工：一批新项目并发存档，索引不能再被撞坏、也不能丢登记
    const many = Array.from({ length: 12 }, (_, i) => proj(`multi-${i}`, 3));
    const rs = await Promise.all(many.map((p) => snap(p)));
    assert.ok(rs.every((r) => r.created), '并发存档全部成功');
    const idx2 = readJSON('index.json');
    assert.ok(many.every((p) => idx2[path.basename(gitDir(p))] === p), '并发存档后索引完整、没有被撞坏');
    assert.ok(!fs.readdirSync(SNAP).some((n) => n.endsWith('.tmp')), '不留临时文件');
  } finally { s.kill(); }
  console.log('全部通过');
})().catch((e) => { console.error('失败：', e.message); process.exit(1); });
