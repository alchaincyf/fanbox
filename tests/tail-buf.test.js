'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TailBuf } = require('../lib/tail-buf');

test('和 (旧+新).slice(-max) 结果逐字一致', () => {
  const max = 1000;
  const b = new TailBuf(max);
  let ref = '';
  for (let i = 0; i < 5000; i++) {
    const chunk = `第${i}块 ${'中文abc'.repeat(i % 7)}\n`;
    b.push(chunk);
    ref = (ref + chunk).slice(-max);
    if (i % 97 === 0) assert.equal(b.toString(), ref);
  }
  assert.equal(b.toString(), ref);
});

test('空输入和短内容', () => {
  const b = new TailBuf(10);
  assert.equal(b.toString(), '');
  b.push('');
  b.push('abc');
  assert.equal(b.toString(), 'abc');
  b.push('defghijklmn');
  assert.equal(b.toString(), 'efghijklmn');
});

test('内存有界：攒的不超过两倍上限', () => {
  const b = new TailBuf(100);
  for (let i = 0; i < 10000; i++) { b.push('0123456789'); assert.ok(b.len <= 210); }
});
