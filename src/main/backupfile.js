'use strict';
// The WiseTV backup file: playlists, favorites, hidden groups and channels, series rules and settings,
// as JSON. The same format as on Fire TV and the phone (BackupFile.kt: keep them in step), so a file
// saved on one can be restored on another.
//
// Logins (usernames, passwords, M3U links, guide links, the network folder) are only in the file when a
// backup password was chosen, and then locked with it. Everything else is readable, so nothing that
// could hold a login may be written outside `login` and `network`. That is why M3U channels are listed
// by name: their addresses often contain the login.
const crypto = require('crypto');

const FORMAT = 1;
const MAX_BYTES = 8 * 1024 * 1024;
const ITERATIONS = 200000;
const MAX_ITERATIONS = 2000000;
const LOCK = 'PBKDF2-SHA256/AES-256-GCM';
const NOT_ONE = "That isn't a WiseTV backup file.";
const DAMAGED = "This backup file is damaged and can't be read.";
const NEWER = 'This backup was made by a newer version of WiseTV. Update WiseTV on this device, then try again.';

// ------------------------------------------------------------------ writing

/** The file's text. Logins are locked with `password`, or left out when it's blank. */
function write(b, password) {
  const o = {
    wisetvBackup: FORMAT, device: b.device, appVersion: b.appVersion, created: b.created,
    settings: { shared: strings(b.shared), own: strings(b.own) },
    playlists: b.playlists.map((p) => {
      const j = { name: p.name, type: p.type, address: p.address };
      if (p.publicLink) j.publicLink = p.publicLink;
      if (p.active) j.active = true;
      if (p.epgShiftMinutes) j.epgShiftMinutes = p.epgShiftMinutes;
      j.hiddenGroups = p.hiddenGroups;
      j.favorites = p.favorites.map(itemJson);
      j.hiddenChannels = p.hiddenChannels.map(itemJson);
      j.titles = p.titles.map((t) => ({ kind: t.kind, ...(t.id != null ? { id: t.id } : {}), name: t.name, group: t.group, addedAt: t.addedAt }));
      if (p.rules) j.rules = p.rules;
      return j;
    }),
  };
  if (password && password.trim()) {
    const logins = {
      playlists: b.playlists.map((p) => ({ username: '', password: '', url: '', epgUrl: '', userAgent: '', ...(p.login || {}) })),
    };
    if (b.network) logins.network = b.network;
    o.logins = lock(JSON.stringify(logins), password);
  }
  return JSON.stringify(o);
}

const strings = (m) => Object.fromEntries(Object.entries(m || {}).map(([k, v]) => [k, String(v)]));
const itemJson = (i) => ({ ...(i.id != null ? { id: i.id } : {}), name: i.name, group: i.group, ...(i.nth > 0 ? { nth: i.nth } : {}) });

// ------------------------------------------------------------------ reading

const str = (v) => (v === undefined || v === null ? null : String(v));
const num = (v, def, min, max) => { const n = Math.trunc(Number(v)); return v === null || v === undefined || !Number.isFinite(n) ? def : Math.min(max, Math.max(min, n)); };
const list = (v) => { if (v === undefined || v === null) return []; if (!Array.isArray(v)) throw new Error(DAMAGED); return v; };
const readItem = (i) => ({ id: str(i.id), name: str(i.name) || '', group: str(i.group) || '', nth: num(i.nth, 0, 0, 1e6) });

/** Reads a backup file. Throws an error with a message to show when it isn't one WiseTV can use. */
function read(text) {
  let o;
  try { o = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (_) { throw new Error(NOT_ONE); }
  if (!o || typeof o !== 'object' || !Number.isInteger(o.wisetvBackup)) throw new Error(NOT_ONE);
  if (o.wisetvBackup > FORMAT) throw new Error(NEWER);
  try {
    const s = o.settings || {};
    return {
      device: str(o.device) || '', appVersion: str(o.appVersion) || '', created: num(o.created, 0, 0, Number.MAX_SAFE_INTEGER),
      shared: strings(s.shared), own: strings(s.own),
      playlists: list(o.playlists).map(readPlaylist),
      network: null,
      locked: o.logins ? readLocked(o.logins) : null,
    };
  } catch (e) {
    throw e.message === NEWER ? e : new Error(DAMAGED);
  }
}

function readPlaylist(p) {
  const hidden = p.hiddenGroups || {};
  return {
    name: str(p.name) || '', type: p.type === 'm3u' ? 'm3u' : 'xtream', address: str(p.address) || '', publicLink: str(p.publicLink),
    active: p.active === true, epgShiftMinutes: num(p.epgShiftMinutes, 0, -720, 720),
    hiddenGroups: Object.fromEntries(Object.entries(hidden).map(([k, v]) => [k, list(v).map(String)])),
    favorites: list(p.favorites).map(readItem),
    hiddenChannels: list(p.hiddenChannels).map(readItem),
    titles: list(p.titles).map((t) => ({ kind: str(t.kind) || '', id: str(t.id), name: str(t.name) || '', group: str(t.group) || '', addedAt: num(t.addedAt, 0, 0, Number.MAX_SAFE_INTEGER) }))
      .filter((t) => t.kind === 'movie' || t.kind === 'series'),
    rules: p.rules === undefined || p.rules === null ? null : list(p.rules).map((r) => ({
      title: str(r.title) || '', epgKey: str(r.epgKey), channelName: str(r.channelName), skipRepeats: r.skipRepeats !== false,
      keepLast: num(r.keepLast, 5, 0, 1000), padBefore: num(r.padBefore, 1, 0, 120), padAfter: num(r.padAfter, 5, 0, 120), enabled: r.enabled !== false,
    })).filter((r) => r.title.trim()),
    login: null,
  };
}

function readLocked(l) {
  if (l.lock !== LOCK) throw new Error(NEWER);
  if (!Number.isInteger(l.iterations) || l.iterations < 1 || l.iterations > MAX_ITERATIONS) throw new Error(DAMAGED);
  return { iterations: l.iterations, salt: Buffer.from(l.salt, 'hex'), iv: Buffer.from(l.iv, 'hex'), data: Buffer.from(l.data, 'hex') };
}

// ------------------------------------------------------------------ the locked part

const key = (password, salt, iterations) => crypto.pbkdf2Sync(password.trim().normalize('NFC'), salt, iterations, 32, 'sha256');

function lock(text, password) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(password, salt, ITERATIONS), iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final(), c.getAuthTag()]);
  return { lock: LOCK, iterations: ITERATIONS, salt: salt.toString('hex'), iv: iv.toString('hex'), data: data.toString('hex') };
}

/** Opens the locked part and puts each login with its playlist. */
function unlock(b, password) {
  const l = b.locked;
  if (!l) return b;
  let o;
  try {
    const c = crypto.createDecipheriv('aes-256-gcm', key(password, l.salt, l.iterations), l.iv);
    c.setAuthTag(l.data.subarray(l.data.length - 16));
    o = JSON.parse(Buffer.concat([c.update(l.data.subarray(0, l.data.length - 16)), c.final()]).toString('utf8'));
  } catch (_) {
    throw new Error("That isn't the password this backup was saved with.");
  }
  const text = (v, k) => str(v && v[k]) || '';
  return {
    ...b,
    locked: null,
    playlists: b.playlists.map((p, i) => {
      const v = list(o.playlists)[i];
      return { ...p, login: v ? { username: text(v, 'username'), password: text(v, 'password'), url: text(v, 'url'), epgUrl: text(v, 'epgUrl'), userAgent: text(v, 'userAgent') } : null };
    }),
    network: o.network ? { address: text(o.network, 'address'), user: text(o.network, 'user'), password: text(o.network, 'password') } : null,
  };
}

// ------------------------------------------------------------------ matching

const linkOf = (p) => p.publicLink || (p.login && p.login.url) || null;
/** Can it be added without asking for anything? */
const complete = (p) => (p.type === 'xtream' ? !!(p.login && p.login.username.trim()) : !!linkOf(p));
const place = (url) => url.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
/** The website an M3U link is on, without the rest of the link (which can hold a login). */
const site = (url) => { try { return new URL(url.trim()).hostname.toLowerCase(); } catch (_) { return ''; } };
/** An Xtream server's address as it may be saved in the open: without a login someone put in front of it. */
const server = (url) => url.replace(/\/\/[^/@]*@/, '//');

/** The playlist on this device (`here`: rows of the playlists table) that `p` is a backup of, or null. */
function sameAs(p, here) {
  const ofType = here.filter((x) => x.type === p.type);
  if (p.type === 'xtream') {
    const sameServer = ofType.filter((x) => place(server(x.url)) === place(p.address));
    const user = p.login && p.login.username.trim() ? p.login.username : null;
    if (user) return sameServer.find((x) => x.username === user) || null;
    return sameServer.find((x) => x.name === p.name) || (sameServer.length === 1 ? sameServer[0] : null);
  }
  const link = linkOf(p);
  return (link ? ofType.find((x) => x.url === link) : ofType.find((x) => x.name === p.name && site(x.url) === p.address)) || null;
}

const same = (name, group) => JSON.stringify([name, group]);

/** Lists `chosen` (a subset of `all`, which is in the playlist's own order) the way the file does. */
function items(all, chosen, { id, name, group }) {
  const wanted = new Set(chosen.map((c) => same(name(c), group(c))));
  const seen = new Map();
  for (const c of all) {
    const k = same(name(c), group(c));
    if (!wanted.has(k)) continue;
    if (!seen.has(k)) seen.set(k, []);
    seen.get(k).push(c);
  }
  return chosen.map((c) => ({ id: id(c), name: name(c), group: group(c), nth: Math.max(0, (seen.get(same(name(c), group(c))) || []).indexOf(c)) }));
}

/**
 * Finds each of `list` in a playlist's current list: by the provider's id, or else the same name in
 * the same group, or else just the same name. null where it isn't there anymore.
 */
function find(wantedItems, all, { id, name, group }) {
  const ids = new Set(wantedItems.map((i) => i.id).filter((x) => x != null));
  const names = new Set(wantedItems.map((i) => i.name));
  const byId = new Map();
  const byName = new Map();
  for (const c of all) {
    const cid = id(c);
    if (cid != null && ids.has(cid) && !byId.has(cid)) byId.set(cid, c);
    const n = name(c);
    if (names.has(n)) { if (!byName.has(n)) byName.set(n, []); byName.get(n).push(c); }
  }
  const used = new Set();
  return wantedItems.map((i) => {
    const sameName = byName.get(i.name) || [];
    const inGroup = sameName.filter((c) => group(c) === i.group);
    const hit = (i.id != null && byId.get(i.id)) || inGroup[i.nth] || inGroup.find((c) => !used.has(c)) || sameName.find((c) => !used.has(c)) || null;
    if (!hit || used.has(hit)) return null;
    used.add(hit);
    return hit;
  });
}

module.exports = { FORMAT, MAX_BYTES, write, read, unlock, complete, linkOf, sameAs, site, server, items, find };
