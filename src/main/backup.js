'use strict';
// Makes a backup of WiseTV on this PC, and puts one back. The file itself: backupfile.js.
const fs = require('fs');
const db = require('./db');
const settings = require('./settings');
const playlists = require('./playlists');
const sync = require('./sync');
const recordings = require('./recordings');
const presets = require('./presets');
const log = require('./log');
const file = require('./backupfile');

const DEVICE = 'Windows';
const KINDS = ['live', 'movie', 'series'];

// ------------------------------------------------------------------ settings

const number = (min, max) => (v) => { const n = Number(v); return Number.isInteger(n) && n >= min && n <= max ? n : undefined; };
const onOff = (v) => (v === 'true' ? true : v === 'false' ? false : undefined);
const choice = (...allowed) => (v) => (allowed.includes(v) ? v : undefined);

/** Restored on any device: the same names in all three apps. */
const SHARED = {
  liveFormat: choice('ts', 'm3u8'), epgDays: number(2, 10), refreshHours: number(6, 48), padBefore: number(0, 60), padAfter: number(0, 60),
  connectionLimit: number(0, 10), plexRemoteKbps: number(0, 100000),
};
/** Restored on a Windows PC only. (Not the recordings folder or how video is drawn: those belong to the PC itself.) */
const OWN = {
  invertChannelKeys: onOff, autoplayLast: onOff, resizeMode: choice('fit', 'zoom', 'stretch'), timeshiftMinutes: number(0, 60),
  plexNames: onOff, audioPassthrough: onOff, volume: number(0, 150), closeToTray: onOff, startWithWindows: onOff,
};

const saved = (defs) => Object.fromEntries(Object.keys(defs).map((k) => [k, String(settings[k])]));
function restoreSettings(defs, values) {
  for (const [k, parse] of Object.entries(defs)) {
    const v = values[k] === undefined ? undefined : parse(values[k]);
    if (v !== undefined && v !== settings[k]) settings.set(k, v);
  }
}

// ------------------------------------------------------------------ making one

const channelFields = (xtream) => ({ id: (c) => (xtream ? c.streamKey : null), name: (c) => c.name, group: (c) => c.groupName });

function describe(pl) {
  const xtream = pl.type === 'xtream';
  const all = db.all('SELECT * FROM channels WHERE playlistId = ? ORDER BY sortIndex', pl.id);
  const items = (chosen) => file.items(all, chosen, channelFields(xtream));
  const hiddenGroups = {};
  for (const kind of KINDS) hiddenGroups[kind] = db.all('SELECT categoryId FROM channel_groups WHERE playlistId = ? AND kind = ? AND hidden = 1 ORDER BY sortIndex', pl.id, kind).map((g) => g.categoryId);
  return {
    name: pl.name, type: xtream ? 'xtream' : 'm3u', address: xtream ? file.server(pl.url) : file.site(pl.url),
    publicLink: !xtream && presets.some((p) => p.url === pl.url) ? pl.url : null,
    active: pl.id === settings.activePlaylistId, epgShiftMinutes: pl.epgShiftMinutes || 0, hiddenGroups,
    favorites: items(all.filter((c) => c.favorite).sort((a, b) => a.favOrder - b.favOrder || a.sortIndex - b.sortIndex)),
    hiddenChannels: items(all.filter((c) => c.hidden)),
    titles: titles(pl, xtream),
    rules: db.all('SELECT * FROM rules WHERE playlistId = ? ORDER BY id', pl.id).map((r) => ({
      title: r.title, ...(r.epgKey != null ? { epgKey: r.epgKey } : {}), ...(r.channelName != null ? { channelName: r.channelName } : {}),
      skipRepeats: !!r.skipRepeats, keepLast: r.keepLast, padBefore: r.padBefore, padAfter: r.padAfter, enabled: !!r.enabled,
    })),
    login: { username: pl.username, password: pl.password, url: xtream ? '' : pl.url, epgUrl: pl.epgUrl, userAgent: pl.userAgent },
  };
}

/** Favorite movies and series. Their saved key is "movie:<playlist>:<id>"; an M3U playlist's id is an address, so it's left out. */
function titles(pl, xtream) {
  const out = [];
  for (const f of db.all('SELECT * FROM favorites WHERE playlistId = ? ORDER BY addedAt', pl.id)) {
    const kind = f.key.split(':')[0];
    const ref = f.key.substring(`${kind}:${pl.id}:`.length);
    const row = kind === 'movie' ? db.get('SELECT name, categoryId FROM vod WHERE playlistId = ? AND streamId = ? ORDER BY gen DESC LIMIT 1', pl.id, ref)
      : kind === 'series' ? db.get('SELECT name, categoryId FROM series WHERE playlistId = ? AND seriesId = ? ORDER BY gen DESC LIMIT 1', pl.id, ref) : null;
    if (row) out.push({ kind, id: xtream ? ref : null, name: row.name, group: row.categoryId, addedAt: f.addedAt });
  }
  return out;
}

/** The backup file's text. Logins are locked with `password`, or left out when it's blank. */
function make(password, appVersion) {
  const b = {
    device: DEVICE, appVersion, created: Date.now(), shared: saved(SHARED), own: saved(OWN),
    playlists: db.all('SELECT * FROM playlists ORDER BY id').map(describe), network: null,
  };
  log.i(`backup made playlists=${b.playlists.length} favorites=${favorites(b)} rules=${rulesIn(b)} logins=${!!(password && password.trim())}`);
  return file.write(b, password);
}

async function save(path, password, appVersion) {
  await fs.promises.writeFile(path, make(password, appVersion), 'utf8');
  log.i('backup saved');
  return true;
}

// ------------------------------------------------------------------ putting one back

const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);
const favorites = (b) => sum(b.playlists, (p) => p.favorites.length + p.titles.length);
const rulesIn = (b) => sum(b.playlists, (p) => (p.rules ? p.rules.length : 0));
const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
/** What's in a backup, in one line: "2 playlists, 14 favorites, 3 series rules". */
const contents = (b) => [count(b.playlists.length, 'playlist'), count(favorites(b), 'favorite'), rulesIn(b) ? count(rulesIn(b), 'series rule') : null].filter(Boolean).join(', ');

/** The chosen backup, until it's restored. */
let loaded = null;

const alreadyHere = (p) => { const x = file.sameAs(p, db.all('SELECT * FROM playlists ORDER BY id')); return x ? x.id : null; };

/** What the window needs to know about the chosen backup. Never its logins. */
function summary() {
  return {
    device: loaded.device, created: loaded.created, contents: contents(loaded), locked: !!loaded.locked,
    // Playlists that can't be added without a login, by their number in the file.
    needLogin: loaded.playlists.map((p, index) => ({ index, name: p.name, type: p.type, ok: file.complete(p) || alreadyHere(p) != null }))
      .filter((p) => !p.ok).map(({ index, name, type }) => ({ index, name, type })),
  };
}

async function open(path) {
  const { size } = await fs.promises.stat(path);
  if (size > file.MAX_BYTES) throw new Error('That file is too big to be a WiseTV backup.');
  loaded = file.read(await fs.promises.readFile(path, 'utf8'));
  log.i(`backup opened from=${loaded.device}`);
  return summary();
}

/** `password` null: go on without the logins. */
function unlock(password) {
  if (!loaded) throw new Error('Choose the backup file again.');
  loaded = password === null ? { ...loaded, locked: null } : file.unlock(loaded, password);
  return summary();
}

async function add(p) {
  const l = p.login || { username: '', password: '', url: '', epgUrl: '', userAgent: '' };
  const id = p.type === 'xtream'
    ? await playlists.addXtream({ name: p.name, server: p.address, username: l.username, password: l.password, epgUrl: l.epgUrl, userAgent: l.userAgent })
    // One of the free playlists has no connection limit worth enforcing.
    : await playlists.addM3u(p.publicLink ? { name: p.name, url: p.publicLink, maxConnections: 10 } : { name: p.name, url: l.url, epgUrl: l.epgUrl, userAgent: l.userAgent });
  if (p.epgShiftMinutes) db.run('UPDATE playlists SET epgShiftMinutes = ? WHERE id = ?', p.epgShiftMinutes, id);
  return id;
}

/** Favorites, hidden channels and hidden groups of one playlist. Returns how many favorites were found, and how many are gone. */
function applyMarks(p, pid) {
  const pl = db.get('SELECT * FROM playlists WHERE id = ?', pid);
  const xtream = pl.type === 'xtream';
  return db.tx(() => {
    for (const kind of KINDS) {
      if (!p.hiddenGroups[kind]) continue;
      const hidden = new Set(p.hiddenGroups[kind]);
      for (const g of db.all('SELECT * FROM channel_groups WHERE playlistId = ? AND kind = ?', pid, kind)) {
        if (!!g.hidden !== hidden.has(g.categoryId)) db.run('UPDATE channel_groups SET hidden = ? WHERE playlistId = ? AND kind = ? AND categoryId = ?', hidden.has(g.categoryId), pid, kind, g.categoryId);
      }
    }
    const all = db.all('SELECT * FROM channels WHERE playlistId = ? ORDER BY sortIndex', pid);
    const favs = file.find(p.favorites, all, channelFields(xtream)).filter(Boolean);
    const hiddenChannels = file.find(p.hiddenChannels, all, channelFields(xtream)).filter(Boolean);
    db.run('UPDATE channels SET favorite = 0, favOrder = 0, hidden = 0 WHERE playlistId = ? AND (favorite = 1 OR hidden = 1)', pid);
    favs.forEach((c, i) => db.run('UPDATE channels SET favorite = 1, favOrder = ? WHERE id = ?', i + 1, c.id));
    hiddenChannels.forEach((c) => db.run('UPDATE channels SET hidden = 1 WHERE id = ?', c.id));

    let found = favs.length;
    db.run('DELETE FROM favorites WHERE playlistId = ?', pid);
    for (const t of p.titles) {
      let ref = xtream && t.id != null ? t.id : null;
      if (!ref && t.kind === 'movie') {
        const same = db.all('SELECT streamId, categoryId FROM vod WHERE playlistId = ? AND gen = ? AND name = ?', pid, pl.vodGen, t.name);
        const hit = same.find((v) => v.categoryId === t.group) || same[0];
        ref = hit ? hit.streamId : null;
      }
      if (!ref) continue;
      db.insert('favorites', { key: `${t.kind}:${pid}:${ref}`, playlistId: pid, addedAt: t.addedAt }, 'INSERT OR REPLACE');
      found++;
    }
    return { found, gone: p.favorites.length + p.titles.length - found };
  });
}

/** Rules from another device start paused: two devices recording the same shows would fight over the connection. */
function applyRules(p, pid, sameDevice) {
  let paused = 0;
  for (const r of p.rules || []) {
    const old = db.get('SELECT * FROM rules WHERE playlistId = ? AND title = ? COLLATE NOCASE AND epgKey IS ? LIMIT 1', pid, r.title, r.epgKey);
    if (old && !sameDevice) continue;
    if (old) {
      db.update('rules', { id: old.id, skipRepeats: r.skipRepeats, keepLast: r.keepLast, padBefore: r.padBefore, padAfter: r.padAfter });
      if (!!old.enabled !== r.enabled) recordings.setRulePaused(old.id, !r.enabled);
    } else {
      db.insert('rules', {
        playlistId: pid, title: r.title, epgKey: r.epgKey, channelName: r.channelName, skipRepeats: r.skipRepeats, keepLast: r.keepLast,
        padBefore: r.padBefore, padAfter: r.padAfter, enabled: r.enabled && sameDevice, createdAt: Date.now(),
      });
      if (r.enabled && !sameDevice) paused++;
    }
  }
  return paused;
}

/**
 * Restores the chosen backup. `typed`: logins entered for playlists that came without, by their number
 * in the file. Nothing on this PC is deleted: playlists in the backup get its favorites, hidden groups
 * and rules, others stay as they are.
 */
async function restore(typed = {}) {
  const b = loaded;
  if (!b || b.locked) throw new Error('Choose the backup file again.');
  loaded = null;
  const sameDevice = b.device === DEVICE;
  const hadNone = !db.get('SELECT id FROM playlists LIMIT 1');
  restoreSettings(SHARED, b.shared); // first: how channels are loaded depends on some of them
  if (sameDevice) restoreSettings(OWN, b.own);

  const notes = [];
  const done = [];
  let found = 0;
  let gone = 0;
  let rules = 0;
  let paused = 0;
  for (const [i, entry] of b.playlists.entries()) {
    const t = typed[i];
    const p = t ? { ...entry, login: { username: '', password: '', url: '', epgUrl: '', userAgent: '', ...t } } : entry;
    let added = null;
    try {
      let id = alreadyHere(p);
      if (id == null && !file.complete(p)) {
        notes.push(`${p.name} was left out: it needs its ${p.type === 'xtream' ? 'login' : 'link'}.`);
        continue;
      }
      if (id == null) { id = await add(p); added = id; }
      if (added || !db.get('SELECT id FROM channels WHERE playlistId = ? LIMIT 1', id)) await sync.syncPlaylist(id, false);
      const r = applyMarks(p, id);
      found += r.found;
      gone += r.gone;
      rules += (p.rules || []).length;
      paused += applyRules(p, id, sameDevice);
      done.push({ id, active: p.active });
    } catch (e) {
      // A playlist whose first load failed is removed, so restoring again starts clean.
      if (added) playlists.deletePlaylist(added);
      notes.push(`${p.name} couldn't be loaded: ${e.message}`);
      log.i(`restore failed for playlist ${i + 1}: ${e.message}`);
    }
  }
  db.changed('playlists', 'channels', 'channel_groups', 'favorites', 'rules');
  // The guide (for the groups now shown), then the recordings of the series rules.
  done.forEach((d) => sync.launchEpg(d.id));

  if (gone > 0) notes.push(`${count(gone, 'favorite')} ${gone === 1 ? "isn't" : "aren't"} in the playlist anymore.`);
  if (paused > 0) {
    notes.push("The series rules are paused here, so this PC and the other device don't both record the same shows. Resume the ones you want under Recordings \u203A Series rules.");
  }
  log.i(`restore done playlists=${done.length} of ${b.playlists.length} favorites=${found} gone=${gone} rules=${rules} from=${b.device}`);
  if (!done.length && b.playlists.length) return { ok: false, summary: 'No playlists could be restored.', notes, watch: null };
  const parts = [count(done.length, 'playlist'), found ? count(found, 'favorite') : null, rules ? count(rules, 'series rule') : null].filter(Boolean);
  const first = done.find((d) => d.active) || done[0];
  return { ok: true, summary: `Restored: ${parts.join(', ')}, and your settings.`, notes, watch: hadNone && first ? first.id : null };
}

module.exports = { make, save, open, unlock, restore };
