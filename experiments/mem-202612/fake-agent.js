// 假 agent：按真实录像的节奏把 claude 的输出原样吐到终端（空闲间隔封顶 0.3s），从 offset 秒处开始循环
const fs = require('fs');
const [file, offset = '0', speed = '1'] = process.argv.slice(2);
const ev = [];
for (const line of fs.readFileSync(file, 'utf8').split('\n').slice(1)) {
  try { const v = JSON.parse(line); if (v[1] === 'o') ev.push(v); } catch {}
}
let t = 0; const seq = [];
for (let i = 1; i < ev.length; i++) { t += Math.min(0.3, ev[i][0] - ev[i - 1][0]); seq.push([t, ev[i][2]]); }
const total = t;
let i = seq.findIndex((e) => e[0] >= Number(offset) % total); if (i < 0) i = 0;
const start = Date.now(); const base = seq[i][0]; let shift = 0;
process.stdin.setRawMode && process.stdin.setRawMode(true);
process.stdin.on('data', (d) => { if (d.includes(3)) process.exit(0); });
(function tick() {
  const now = (Date.now() - start) / 1000 * Number(speed) + base;
  let out = '';
  while (seq[i][0] + shift <= now) { out += seq[i][1]; i++; if (i >= seq.length) { i = 0; shift += total; } }
  if (out) process.stdout.write(out);
  setTimeout(tick, 8);
})();
