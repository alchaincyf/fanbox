'use strict';
// 回合存档的保留策略（2026-11-03）：从前每个项目不论大小留 40 轮、没有总上限，180 个影子仓库攒到 42GB。
// 这里只放不碰磁盘的纯规则，server.js 负责执行。
const DAY = 24 * 3600 * 1000;

// 按时间稀疏：fullDays 天内全留；到 dailyDays 天为止每个自然日只留当天最后一轮；更早的不留。总数再截到 keep（留最新的）。
// tags 形如 s<毫秒时间戳>，返回要删掉的 tag
function snapThin(tags, now, keep = 40, { fullDays = 7, dailyDays = 30 } = {}) {
  const sorted = tags.map((t) => [t, Number(t.slice(1)) || 0]).sort((a, b) => b[1] - a[1]);
  const kept = [];
  const days = new Set();
  for (const [t, at] of sorted) {
    const age = now - at;
    if (age < fullDays * DAY) kept.push(t);
    else if (age < dailyDays * DAY) {
      const d = new Date(at).toDateString();
      if (!days.has(d)) { days.add(d); kept.push(t); }
    }
  }
  const stay = new Set(kept.slice(0, keep));
  return tags.filter((t) => !stay.has(t));
}

// 超出总预算时挑要整库删掉的仓库：最久没存档的先走；一天内存过档的、读不出时间的不动，删到不超预算为止
function snapEvict(repos, budget, now) {
  let total = repos.reduce((a, r) => a + r.bytes, 0);
  const out = [];
  for (const r of [...repos].sort((a, b) => (a.lastAt || 0) - (b.lastAt || 0))) {
    if (total <= budget) break;
    if (!r.lastAt || now - r.lastAt < DAY) continue; // 读不出最后存档时间（tag 没列出来）不等于最久没用
    out.push(r);
    total -= r.bytes;
  }
  return out;
}

module.exports = { snapThin, snapEvict, DAY };
