'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { decide, FILE_MAX, KEEP_FREE } = require('../src/main/timeshiftdisk');

const plenty = KEEP_FREE * 10;
const at = (o) => decide({ size: FILE_MAX / 2, free: plenty, atLive: true, inMemory: false, ...o });

test('a file that got too big is dropped, but only at live', () => {
  assert.equal(at({}), 'keep');
  assert.equal(at({ size: FILE_MAX + 1 }), 'restart');
  assert.equal(at({ size: FILE_MAX + 1, atLive: false }), 'keep');
});

test('with the disk nearly full nothing more is written to it, wherever the viewer is', () => {
  assert.equal(at({ free: KEEP_FREE - 1 }), 'memory');
  assert.equal(at({ free: KEEP_FREE - 1, atLive: false }), 'memory');
});

test('after that, the file goes once the viewer is at live, and it does not start over again and again', () => {
  assert.equal(at({ free: 0, inMemory: true, atLive: false }), 'keep');
  assert.equal(at({ free: 0, inMemory: true }), 'restart');
  assert.equal(at({ free: 0, inMemory: true, size: 0 }), 'keep');
});
