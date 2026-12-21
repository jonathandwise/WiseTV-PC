'use strict';
// A pretend Xtream provider, and the app's modules running against a database of their own.
const Module = require('module');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const HOUR = 3600000;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisetv-test-'));
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return { app: { getPath: () => dir, getVersion: () => '0.0.0' } };
  return load.call(this, request, ...rest);
};
const main = (name) => require(path.join('..', 'src', 'main', name));
const app = { db: main('db'), settings: main('settings'), sync: main('sync'), playlists: main('playlists'), recordings: main('recordings') };

const stamp = (ms) => `${new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14)} +0000`;

/** What it sends: change `tv` between updates. */
const tv = {
  channels: [
    { stream_id: 1, name: 'ESPN SD', num: 1, category_id: '1', epg_channel_id: 'espn' },
    { stream_id: 2, name: 'ESPN FHD', num: 2, category_id: '1', epg_channel_id: 'espn' },
    { stream_id: 3, name: 'CNN', num: 3, category_id: '2' },
  ],
  groups: [{ category_id: '1', category_name: 'Sports' }, { category_id: '2', category_name: 'News' }],
  movies: [{ stream_id: 9, name: 'A Movie', category_id: '5' }],
  guide: [], // { start, stop, title, episode? } on "espn"
  guideWorks: true,
};

async function start() {
  const server = http.createServer((q, r) => {
    const u = new URL(q.url, 'http://x');
    const send = (o) => r.end(JSON.stringify(o));
    if (u.pathname === '/xmltv.php') {
      if (!tv.guideWorks) { r.statusCode = 500; return r.end(); }
      return r.end(`<tv><channel id="espn"/>${tv.guide.map((p) => `<programme channel="espn" start="${stamp(p.start)}" stop="${stamp(p.stop)}"><title>${p.title}</title>${p.episode ? `<sub-title>${p.episode}</sub-title>` : ''}</programme>`).join('')}</tv>`);
    }
    switch (u.searchParams.get('action')) {
      case null: return send({ user_info: { auth: 1, status: 'Active', max_connections: '1', active_cons: '0' }, server_info: { timezone: 'UTC' } });
      case 'get_live_categories': return send(tv.groups);
      case 'get_live_streams': return send(tv.channels);
      case 'get_vod_categories': return send([{ category_id: '5', category_name: 'Action' }]);
      case 'get_vod_streams': return send(tv.movies);
      default: return send([]);
    }
  });
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  app.db.open(path.join(dir, 'test.db'));
  app.settings.load(dir);
  app.sync.setRules(app.recordings.rules);
  return `http://127.0.0.1:${server.address().port}`;
}

module.exports = { ...app, tv, start, HOUR };
