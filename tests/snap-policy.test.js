'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { snapThin, snapEvict, DAY } = require('../lib/snap-policy');
const now = new Date(2026, 10, 3, 12).getTime();
const tag = (msAgo) => `s${now - msAgo}`;

test('7天内全留，7–30天每天只留最后一轮，30天外不留', () => {
  const recent = [tag(1000), tag(DAY), tag(6 * DAY)];
  const day10late = tag(10 * DAY), day10early = tag(10 * DAY + 3600000);
  const old = tag(40 * DAY);
  const drop = snapThin([...recent, day10late, day10early, old], now);
  assert.deepEqual(drop.sort(), [day10early, old].sort());
});

test('克制版（2026-12-11）：只留 3 天内、每项目最多 10 档', () => {
  const inside = Array.from({ length: 12 }, (_, i) => tag(i * 5 * 3600000)); // 0–55 小时前，共 12 档
  const outside = [tag(3 * DAY + 60000), tag(5 * DAY)];
  const drop = snapThin([...inside, ...outside], now, 10, { fullDays: 3, dailyDays: 3 });
  assert.deepEqual(drop.sort(), [...inside.slice(10), ...outside].sort(), '3 天外的全删，3 天内超出 10 档的删最旧的');
});

test('总数超过上限时留最新的', () => {
  const tags = Array.from({ length: 50 }, (_, i) => tag(i * 60000));
  const drop = snapThin(tags, now, 40);
  assert.equal(drop.length, 10);
  assert.ok(drop.every((t) => Number(t.slice(1)) <= now - 40 * 60000));
});

test('超预算从最久没用的删起，一天内存过档的不动，删到不超为止', () => {
  const G = 1024 ** 3;
  const repos = [
    { dir: 'a', bytes: 3 * G, lastAt: now - 2 * 3600000 },
    { dir: 'b', bytes: 2 * G, lastAt: now - 20 * DAY },
    { dir: 'c', bytes: 2 * G, lastAt: now - 5 * DAY },
    { dir: 'd', bytes: 1 * G, lastAt: now - 10 * DAY },
  ];
  assert.deepEqual(snapEvict(repos, 5 * G, now).map((r) => r.dir), ['b', 'd']);
  assert.deepEqual(snapEvict(repos, 10 * G, now), []);
});

test('读不出最后存档时间的仓库不当成最久没用', () => {
  const G = 1024 ** 3;
  const repos = [{ dir: 'x', bytes: 9 * G, lastAt: null }, { dir: 'y', bytes: 1 * G, lastAt: now - 3 * DAY }];
  assert.deepEqual(snapEvict(repos, 5 * G, now).map((r) => r.dir), ['y']);
});
