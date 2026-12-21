'use strict';
// What a playlist or guide update does to favorites and to recordings already on the schedule.
const test = require('node:test');
const assert = require('node:assert/strict');
const { db, sync, playlists, recordings, tv, start, HOUR } = require('./provider');

const MIN = 60000;
const T = Math.ceil(Date.now() / HOUR) * HOUR + 5 * HOUR;
const channel = (name) => db.get('SELECT * FROM channels WHERE name = ?', name);
const scheduled = () => db.all("SELECT * FROM recordings WHERE status = 'scheduled' ORDER BY start");
let id;

test.before(async () => {
  tv.guide = [{ start: T, stop: T + HOUR, title: 'Big Game' }];
  id = await playlists.addXtream({ server: await start(), username: 'u', password: 'p' });
  await sync.syncPlaylist(id, true);
});
test.after(() => setImmediate(() => process.exit())); // (timers of recordings hours away)

test('one empty answer from the provider keeps channels, favorites and hidden groups', async () => {
  db.run('UPDATE channels SET favorite = 1, favOrder = 1 WHERE name = ?', 'CNN');
  db.run("UPDATE channel_groups SET hidden = 1 WHERE name IN ('News', 'Action')");
  const { channels, groups, movies } = tv;
  const marks = () => [db.all('SELECT name, favorite, groupName FROM channels ORDER BY number'), db.all('SELECT kind, name, hidden FROM channel_groups ORDER BY kind, sortIndex')];
  const before = marks();

  Object.assign(tv, { channels: [], movies: [] });
  await sync.syncPlaylist(id, false);
  assert.deepEqual(marks(), before, 'no channels or movies');

  Object.assign(tv, { channels, groups: [], movies });
  await sync.syncPlaylist(id, false);
  assert.deepEqual(marks(), before, 'no group names');

  Object.assign(tv, { groups });
  await sync.syncPlaylist(id, false);
  assert.deepEqual(marks(), before, 'back to normal');
  db.run('UPDATE channel_groups SET hidden = 0');
});

test('channels the provider really dropped do go away', async () => {
  const { channels } = tv;
  tv.channels = channels.concat({ stream_id: 4, name: 'Gone Soon', num: 4, category_id: '2' });
  await sync.syncPlaylist(id, false);
  assert.ok(channel('Gone Soon'));
  tv.channels = channels;
  await sync.syncPlaylist(id, false);
  assert.ok(!channel('Gone Soon'));
});

test('a series rule records the channel it was made on, not another with the same guide', () => {
  recordings.addSeriesRule(channel('ESPN FHD'), db.get("SELECT * FROM programs WHERE title = 'Big Game'"));
  assert.deepEqual(scheduled().map((r) => r.channelName), ['ESPN FHD']);
});

test("changing a rule's minutes changes what's already scheduled", () => {
  recordings.updateRule({ ...db.get('SELECT * FROM rules'), padBefore: 10, padAfter: 30 });
  assert.deepEqual(scheduled().map((r) => [r.start, r.stop]), [[T - 10 * MIN, T + HOUR + 30 * MIN]]);
});

test('a program the guide moves is recorded once, at its new time', async () => {
  tv.guide = [{ start: T, stop: T + 30 * MIN, title: 'Pregame' }, { start: T + 30 * MIN, stop: T + 2 * HOUR, title: 'Big Game' }];
  await sync.syncPlaylist(id, true);
  assert.deepEqual(scheduled().map((r) => [r.programStart, r.start, r.stop]), [[T + 30 * MIN, T + 20 * MIN, T + 2 * HOUR + 30 * MIN]]);
});

test('an airing that was canceled stays canceled', async () => {
  const [rec] = scheduled();
  recordings.cancel(rec.id);
  await sync.syncPlaylist(id, true);
  assert.equal(scheduled().length, 0);
  db.run("UPDATE recordings SET status = 'scheduled' WHERE id = ?", rec.id);
});

test('scheduled recordings get the new login, even if the guide fails', async () => {
  recordings.record(channel('CNN'), { start: T + 3 * HOUR, stop: T + 4 * HOUR, title: 'By hand', epgKey: '', subtitle: null, episode: null });
  await new Promise((r) => { setTimeout(r, 50); });
  db.update('playlists', { id, password: 'new' });
  tv.guideWorks = false;
  await assert.rejects(sync.syncPlaylist(id, true));
  tv.guideWorks = true;
  assert.deepEqual(scheduled().map((r) => r.streamUrl), [channel('ESPN FHD').url, channel('CNN').url]);
  assert.ok(scheduled().every((r) => r.streamUrl.includes('/new/')));
});

test('with no guide at all, recordings stay as they are', async () => {
  const before = scheduled();
  tv.guide = [];
  await sync.syncPlaylist(id, true).catch(() => {});
  assert.deepEqual(scheduled(), before);
});
