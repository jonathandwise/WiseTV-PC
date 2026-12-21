'use strict';
// The same cases as the Fire TV app's AiringsTest.kt.
const test = require('node:test');
const assert = require('node:assert/strict');
const airings = require('../src/main/airings');

const MIN = 60000;
const HOUR = 60 * MIN;
const t = 1000 * HOUR; // when the program was to start
const now = t - 10 * HOUR;
const p = (start, { title = 'Big Game', episode = null, stop = start + HOUR } = {}) => ({ start, stop, title, episode, subtitle: null, description: null });
const rec = (episodeKey = '') => ({
  id: 1, channelName: 'ESPN FHD', channelLogo: null, streamUrl: 'http://x/live/u/old/2.ts', userAgent: null, epgKey: 'k', title: 'Big Game',
  episodeKey, subtitle: null, description: null, programStart: t, programStop: t + HOUR, start: t - 2 * MIN, stop: t + HOUR + 5 * MIN,
});
const find = (guide, { taken = [t], episodeKey = '', at = now } = {}) => (airings.find(rec(episodeKey), guide, new Set(taken), at) || { start: null }).start;

test('stays when the guide still has it', () => {
  assert.equal(find([p(t - HOUR), p(t), p(t + HOUR)]), t);
  assert.equal(find([p(t, { title: 'LIVE: Big Game' }), p(t + 2 * HOUR)]), t);
});

test('follows a program that moved', () => {
  assert.equal(find([p(t, { title: 'Pregame' }), p(t + 30 * MIN), p(t + 3 * HOUR)]), t + 30 * MIN);
  assert.equal(find([p(t - 5 * MIN)]), t - 5 * MIN);
});

test('leaves it alone when unsure', () => {
  assert.equal(find([]), null);
  assert.equal(find([p(t, { title: 'Something else' })]), null);
  assert.equal(find([p(t + 4 * HOUR)]), null, 'too far to be sure');
  assert.equal(find([p(t + HOUR)], { taken: [t, t + HOUR] }), null, 'that airing has its own recording, or was canceled');
  assert.equal(find([p(t + HOUR, { episode: 'S01E02' })], { episodeKey: 's01e01' }), null, 'another episode');
  assert.equal(find([p(t - 20 * MIN, { stop: t + HOUR })], { at: t - 10 * MIN }), null, "one that's on now isn't joined");
});

test('the same episode is found further away', () => {
  assert.equal(find([p(t + HOUR, { episode: 'S01E02' }), p(t + 20 * HOUR, { episode: 'S01E01' })], { episodeKey: 's01e01' }), t + 20 * HOUR);
  assert.equal(find([p(t - 20 * MIN, { episode: 'S01E01', stop: t + HOUR })], { episodeKey: 's01e01', at: t - 10 * MIN }), t - 20 * MIN);
});

test('updates times, padding and address', () => {
  assert.deepEqual(airings.changes(rec(), p(t + 30 * MIN, { stop: t + 2 * HOUR }), null),
    { programStart: t + 30 * MIN, programStop: t + 2 * HOUR, start: t + 28 * MIN, stop: t + 2 * HOUR + 5 * MIN });
  assert.deepEqual(airings.changes(rec(), null, null, 0, 30), { start: t, stop: t + HOUR + 30 * MIN });
  assert.deepEqual(airings.changes(rec(), null, { name: 'ESPN FHD', logo: null, url: 'http://x/live/u/new/2.ts', userAgent: null }), { streamUrl: 'http://x/live/u/new/2.ts' });
  assert.equal(airings.changes(rec(), p(t), null), null);
});

test('stream number of an address', () => {
  assert.equal(airings.streamIdOf('http://x:8080/live/u/p.w/123.ts'), '123');
  assert.equal(airings.streamIdOf('http://x/u/p/123'), '123');
  assert.equal(airings.streamIdOf('http://x/live/u/p/123.m3u8?a=b/c.d'), '123');
});
