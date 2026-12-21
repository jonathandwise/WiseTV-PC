'use strict';
// Recording scheduler, series rules and the user-facing recording actions.
const fs = require('fs');
const db = require('./db');
const bus = require('./bus');
const settings = require('./settings');
const connections = require('./connections');
const storage = require('./storage');
const plexNames = require('./plexnames');
const log = require('./log');
const Recorder = require('./recorder');
const airings = require('./airings');

const { episodeKey } = airings;

const active = new Map(); // recording id -> Recorder
const timers = new Map(); // recording id -> timeout
let blocker = null; // keeps the PC awake while recording
let powerSaveBlocker = null;
let notify = () => {};

function init(deps) {
  powerSaveBlocker = deps.powerSaveBlocker;
  notify = deps.notify || notify;
}

function updatePower() {
  if (!powerSaveBlocker) return;
  const soon = db.get("SELECT COUNT(*) AS n FROM recordings WHERE status = 'scheduled' AND start < ?", Date.now() + 2 * 60000).n;
  const want = active.size > 0 || soon > 0;
  if (want && blocker == null) blocker = powerSaveBlocker.start('prevent-app-suspension');
  if (!want && blocker != null) {
    powerSaveBlocker.stop(blocker);
    blocker = null;
  }
}

// ------------------------------------------------------------------ scheduler

function startNow(id) {
  if (active.has(id)) return;
  const r = new Recorder(id, (rec) => {
    if (rec.ruleId) enforceKeepLast(rec.ruleId);
    const done = db.get('SELECT * FROM recordings WHERE id = ?', id);
    if (done) notify(done.status === 'completed' ? `Recorded “${done.title}”` : `Recording failed: “${done.title}”`, done.status === 'completed' ? (done.note || '') : (done.error || ''));
  });
  active.set(id, r);
  bus.emit('recorders');
  updatePower();
  r.run().catch((e) => {
    log.i(`rec crash id=${id} ${e.stack || e}`);
    db.run('UPDATE recordings SET status = ?, error = ? WHERE id = ?', 'failed', e.message || 'Recording failed', id);
    db.changed('recordings');
  }).finally(() => {
    active.delete(id);
    bus.emit('recorders');
    updatePower();
  });
}

function schedule(rec) {
  if (rec.status !== 'scheduled') return;
  cancelTimer(rec.id);
  const now = Date.now();
  if (rec.start <= now) {
    if (rec.stop > now) startNow(rec.id);
    return;
  }
  // Timers longer than ~24 days overflow; the minute check below catches those.
  const wait = rec.start - now;
  if (wait < 2 ** 31 - 1) timers.set(rec.id, setTimeout(() => { timers.delete(rec.id); startNow(rec.id); }, wait));
  updatePower();
}

function cancelTimer(id) {
  const t = timers.get(id);
  if (t) clearTimeout(t);
  timers.delete(id);
}

/** Every minute: start anything due (timers can drift while the PC sleeps), tidy missed ones. */
function tick() {
  const now = Date.now();
  for (const r of db.all("SELECT * FROM recordings WHERE status = 'scheduled' AND start <= ?", now)) {
    if (r.stop > now) startNow(r.id);
    else {
      db.run('UPDATE recordings SET status = ?, error = ? WHERE id = ?', 'failed', 'Missed: the PC was asleep or off', r.id);
      db.changed('recordings');
    }
  }
  updatePower();
}

/** At startup: re-arm timers and tidy recordings interrupted by closing the app. */
function rescheduleAll() {
  const now = Date.now();
  db.run("DELETE FROM recordings WHERE status = 'cancelled' AND stop < ?", now - 14 * 86400000);
  for (const rec of db.all("SELECT * FROM recordings WHERE status = 'recording'")) {
    if (rec.stop > now) startNow(rec.id);
    else {
      const size = rec.filePath && fs.existsSync(rec.filePath) ? fs.statSync(rec.filePath).size : 0;
      if (size > 0) {
        const file = plexNames.isPartial(rec.filePath) ? storage.renameToFree(rec.filePath, plexNames.finalPath(rec.filePath)) : rec.filePath;
        db.run('UPDATE recordings SET status = ?, filePath = ?, bytes = ?, note = ? WHERE id = ?', 'completed', file, size, 'Interrupted (WiseTV was closed)', rec.id);
      }
      else db.run('UPDATE recordings SET status = ?, error = ? WHERE id = ?', 'failed', 'Interrupted before any video was saved', rec.id);
    }
  }
  for (const rec of db.all("SELECT * FROM recordings WHERE status = 'scheduled'")) {
    if (rec.stop <= now) db.run('UPDATE recordings SET status = ?, error = ? WHERE id = ?', 'failed', 'Missed: the PC was off or WiseTV wasn\'t running', rec.id);
    else schedule(rec);
  }
  db.changed('recordings');
  setInterval(tick, 60000);
}

// ------------------------------------------------------------------ rules

/** Of the channels sharing a guide (SD, HD, 4K), the one called `name`, else the first. */
const channelByEpg = (pid, epgKey, name) => db.get('SELECT * FROM channels WHERE playlistId = ? AND epgId = ? ORDER BY name = ? DESC, hidden, sortIndex LIMIT 1', pid, epgKey, name || '');

/** The channel a recording is for, when its address isn't in the list anymore. */
function channelOf(rec, pl) {
  if (db.get('SELECT id FROM channels WHERE playlistId = ? AND url = ? LIMIT 1', pl.id, rec.streamUrl)) return null; // nothing to update
  if (pl.type === 'xtream') {
    const same = db.get('SELECT * FROM channels WHERE playlistId = ? AND streamKey = ? LIMIT 1', pl.id, airings.streamIdOf(rec.streamUrl));
    // (The same number at another provider is another channel.)
    if (same && (same.name.toLowerCase() === rec.channelName.toLowerCase() || rec.streamUrl.startsWith(`${pl.url.replace(/\/+$/, '')}/`))) return same;
  }
  return db.get('SELECT * FROM channels WHERE playlistId = ? AND name = ? ORDER BY epgId = ? DESC, hidden, sortIndex LIMIT 1', pl.id, rec.channelName, rec.epgKey || '') || null;
}

/**
 * Upcoming recordings follow their program when the guide moves it, their rule when its minutes before
 * and after change, and their channel when its address does (a new password, say).
 */
function refreshScheduled(out) {
  const now = Date.now();
  for (const rec of db.all("SELECT * FROM recordings WHERE status = 'scheduled'")) {
    if (rec.start <= now) continue; // about to start, or waiting for the connection
    const pl = db.get('SELECT * FROM playlists WHERE id = ?', rec.playlistId);
    if (!pl) continue;
    const rule = rec.ruleId ? db.get('SELECT * FROM rules WHERE id = ?', rec.ruleId) : null;
    let p = null;
    if (rec.epgKey) {
      const day = airings.SAME_EPISODE_MS;
      const guide = db.all('SELECT * FROM programs WHERE playlistId = ? AND gen = ? AND epgKey = ? AND stop > ? AND start <= ? ORDER BY start',
        pl.id, pl.epgGen, rec.epgKey, rec.programStart - day, rec.programStart + day);
      const taken = new Set(db.all('SELECT programStart FROM recordings WHERE playlistId = ? AND epgKey = ?', pl.id, rec.epgKey).map((r) => r.programStart));
      p = airings.find(rec, guide, taken, now);
    }
    const ch = (rule && channelByEpg(pl.id, rec.epgKey, rule.channelName)) || channelOf(rec, pl);
    const change = airings.changes(rec, p, ch, rule ? rule.padBefore : null, rule ? rule.padAfter : null);
    if (!change) continue;
    db.update('recordings', { id: rec.id, ...change });
    const next = { ...rec, ...change };
    out.push(next);
    const min = (k) => Math.round((next[k] - rec[k]) / 60000);
    log.i(`rec updated id=${rec.id} title=${rec.title} moved=${min('programStart')}min start=${min('start')}min stop=${min('stop')}min channel=${next.channelName}${next.streamUrl !== rec.streamUrl ? ' (new address)' : ''}`);
  }
}

const rules = {
  /**
   * Turns series-recording rules into scheduled recordings for every matching airing in the guide, and
   * keeps what's already scheduled in step with the guide, the channel list and the rules.
   */
  apply() {
    const out = [];
    const updated = [];
    const now = Date.now();
    db.tx(() => {
      refreshScheduled(updated);
      for (const rule of db.all('SELECT * FROM rules WHERE enabled = 1')) {
        const pl = db.get('SELECT * FROM playlists WHERE id = ?', rule.playlistId);
        if (!pl) continue;
        const programs = rule.epgKey != null
          ? db.all('SELECT * FROM programs WHERE playlistId = ? AND gen = ? AND epgKey = ? AND title = ? COLLATE NOCASE AND stop > ? ORDER BY start LIMIT 300', pl.id, pl.epgGen, rule.epgKey, rule.title, now)
          : db.all('SELECT * FROM programs WHERE playlistId = ? AND gen = ? AND title = ? COLLATE NOCASE AND stop > ? ORDER BY start LIMIT 300', pl.id, pl.epgGen, rule.title, now);
        const seen = new Set();
        for (const p of programs) {
          // Only airings that haven't started: a rule never grabs the connection out of the blue.
          if (p.start <= now) continue;
          if (db.get('SELECT id FROM recordings WHERE playlistId = ? AND epgKey = ? AND programStart = ? LIMIT 1', pl.id, p.epgKey, p.start)) continue;
          const ek = episodeKey(p);
          if (rule.skipRepeats && ek) {
            if (seen.has(ek)) continue;
            seen.add(ek);
            if (db.get("SELECT COUNT(*) AS n FROM recordings WHERE ruleId = ? AND episodeKey = ? AND status IN ('scheduled','recording','completed')", rule.id, ek).n > 0) continue;
          }
          const ch = channelByEpg(pl.id, p.epgKey, rule.channelName); // the one the rule was made on, if it's still there
          if (!ch) continue;
          const rec = {
            playlistId: rule.playlistId, channelName: ch.name, channelLogo: ch.logo, streamUrl: ch.url, userAgent: ch.userAgent,
            epgKey: p.epgKey, title: p.title, subtitle: airings.subtitleOf(p),
            description: p.description, episodeKey: ek, programStart: p.start, programStop: p.stop,
            start: p.start - rule.padBefore * 60000, stop: p.stop + rule.padAfter * 60000, status: 'scheduled',
            bytes: 0, ruleId: rule.id, createdAt: now,
          };
          rec.id = db.insert('recordings', rec);
          out.push(rec);
        }
      }
    });
    updated.forEach(schedule); // (replaces its timer)
    out.forEach(schedule);
    if (out.length || updated.length) db.changed('recordings');
    return out.length;
  },
};

// ------------------------------------------------------------------ actions

function hasConflict(rec) {
  const others = db.all("SELECT * FROM recordings WHERE playlistId = ? AND status IN ('scheduled','recording') AND id <> ?", rec.playlistId, rec.id);
  const overlapping = others.filter((o) => o.programStart < rec.programStop && rec.programStart < o.programStop).length;
  return overlapping + 1 > connections.maxFor(rec.playlistId);
}

/** Records `p`, or the next `minutes` of the channel when it has no guide entry. */
async function record(ch, p, minutes = 60) {
  const now = Date.now();
  if (p && p.stop <= now) return 'That program has already finished';
  if (await storage.freeBytesAsync(settings.recordingRoot || storage.recordingsDir()) < storage.MIN_FREE_BYTES) return 'Not enough free space to record';
  if (p) {
    const existing = db.get('SELECT * FROM recordings WHERE playlistId = ? AND epgKey = ? AND programStart = ? LIMIT 1', ch.playlistId, p.epgKey, p.start);
    if (existing) {
      if (existing.status === 'scheduled' || existing.status === 'recording') return 'Already set to record';
      if (existing.status === 'cancelled') db.run('DELETE FROM recordings WHERE id = ?', existing.id);
    }
  }
  const ps = p ? p.start : now;
  const pe = p ? p.stop : now + minutes * 60000;
  const rec = {
    playlistId: ch.playlistId, channelName: ch.name, channelLogo: ch.logo, streamUrl: ch.url, userAgent: ch.userAgent,
    epgKey: p ? p.epgKey : ch.epgId, title: p ? p.title : ch.name,
    subtitle: p ? [p.episode, p.subtitle].filter(Boolean).join(' · ') || null : null,
    description: p ? p.description : null, episodeKey: episodeKey(p), programStart: ps, programStop: pe,
    start: ps <= now ? now : ps - settings.padBefore * 60000, stop: pe + (p ? settings.padAfter * 60000 : 0),
    status: 'scheduled', bytes: 0, ruleId: null, createdAt: now,
  };
  rec.id = db.insert('recordings', rec);
  db.changed('recordings');
  schedule(rec);
  if (hasConflict(rec)) return `Set to record, but it overlaps another recording and your provider allows ${connections.maxFor(ch.playlistId)} connection(s)`;
  return ps <= now ? 'Recording started' : 'Recording scheduled';
}

/** Stops an in-progress recording; what was recorded so far is kept. */
function stop(id) {
  const r = active.get(id);
  if (r) {
    r.requestStop('Stopped early by you');
    return;
  }
  const rec = db.get('SELECT * FROM recordings WHERE id = ?', id);
  if (!rec) return;
  const size = rec.filePath && fs.existsSync(rec.filePath) ? fs.statSync(rec.filePath).size : 0;
  if (size > 0) {
    const file = plexNames.isPartial(rec.filePath) ? storage.renameToFree(rec.filePath, plexNames.finalPath(rec.filePath)) : rec.filePath;
    db.run('UPDATE recordings SET status = ?, filePath = ?, bytes = ? WHERE id = ?', 'completed', file, size, id);
  }
  else db.run('UPDATE recordings SET status = ?, error = ? WHERE id = ?', 'failed', 'Stopped before any video was saved', id);
  db.changed('recordings');
}

function cancel(id) {
  const r = db.get('SELECT * FROM recordings WHERE id = ?', id);
  if (!r) return;
  if (r.status === 'scheduled') {
    cancelTimer(id);
    db.run('UPDATE recordings SET status = ?, error = NULL WHERE id = ?', 'cancelled', id);
    db.changed('recordings');
  } else if (r.status === 'recording') {
    stop(id);
  }
}

async function remove(id) {
  const r = db.get('SELECT * FROM recordings WHERE id = ?', id);
  if (!r) return;
  if (r.status === 'recording') {
    stop(id);
    await connections.awaitRecordingReleased(id, 5000);
  }
  cancelTimer(id);
  if (r.filePath) {
    try { fs.unlinkSync(r.filePath); } catch (_) { /* ignore */ }
  }
  db.run('DELETE FROM recordings WHERE id = ?', id);
  db.run('DELETE FROM progress WHERE key = ?', `rec:${id}`);
  db.changed('recordings', 'progress');
}

function addSeriesRule(ch, p) {
  const existing = db.get('SELECT * FROM rules WHERE playlistId = ? AND title = ? COLLATE NOCASE AND epgKey IS ? LIMIT 1', ch.playlistId, p.title, p.epgKey);
  if (existing && existing.enabled) return 'This series is already being recorded';
  if (existing) {
    setRulePaused(existing.id, false);
    return 'Recording this series again';
  }
  db.insert('rules', {
    playlistId: ch.playlistId, title: p.title, epgKey: p.epgKey, channelName: ch.name, skipRepeats: 1, keepLast: 5,
    padBefore: settings.padBefore, padAfter: settings.padAfter, enabled: 1, createdAt: Date.now(),
  });
  db.changed('rules');
  rules.apply();
  const upcoming = db.all("SELECT title FROM recordings WHERE playlistId = ? AND status IN ('scheduled','recording')", ch.playlistId)
    .filter((r) => r.title.toLowerCase() === p.title.toLowerCase()).length;
  return `Series recording set: ${upcoming} airing${upcoming === 1 ? '' : 's'} scheduled. Keeps the newest 5 (change it under Recordings → Series rules).`;
}

function updateRule(rule) {
  db.update('rules', {
    id: rule.id, keepLast: rule.keepLast, skipRepeats: rule.skipRepeats ? 1 : 0, padBefore: rule.padBefore, padAfter: rule.padAfter,
  });
  db.changed('rules');
  rules.apply();
}

/**
 * Pauses a series rule: its upcoming recordings are taken off the schedule (one that's in progress
 * carries on) and nothing new is added until it's resumed, which schedules them again.
 */
function setRulePaused(ruleId, paused) {
  db.run('UPDATE rules SET enabled = ? WHERE id = ?', paused ? 0 : 1, ruleId);
  if (paused) dropUpcoming(ruleId);
  else rules.apply();
  db.changed('rules', 'recordings');
  log.i(`rule ${paused ? 'paused' : 'resumed'} id=${ruleId} upcoming=${db.get("SELECT COUNT(*) AS n FROM recordings WHERE ruleId = ? AND status = 'scheduled'", ruleId).n}`);
}

function dropUpcoming(ruleId) {
  for (const r of db.all("SELECT id FROM recordings WHERE ruleId = ? AND status = 'scheduled'", ruleId)) {
    cancelTimer(r.id);
    db.run('DELETE FROM recordings WHERE id = ?', r.id);
  }
}

function deleteRule(ruleId) {
  dropUpcoming(ruleId);
  db.run('DELETE FROM rules WHERE id = ?', ruleId);
  db.changed('rules', 'recordings');
}

function enforceKeepLast(ruleId) {
  const rule = db.get('SELECT * FROM rules WHERE id = ?', ruleId);
  if (!rule || rule.keepLast <= 0) return;
  const done = db.all("SELECT id FROM recordings WHERE ruleId = ? AND status = 'completed' ORDER BY programStart DESC", ruleId);
  done.slice(rule.keepLast).forEach((r) => remove(r.id));
}

/** Ids of upcoming recordings that overlap more recordings than the connection limit allows. */
function conflicts(all) {
  const act = all.filter((r) => r.status === 'scheduled' || r.status === 'recording');
  const out = [];
  for (const a of act) {
    const overlapping = act.filter((b) => b.id !== a.id && b.playlistId === a.playlistId && b.programStart < a.programStop && a.programStart < b.programStop).length;
    if (overlapping + 1 > connections.maxFor(a.playlistId)) out.push(a.id);
  }
  return out;
}

/** Asks running recorders to stop cleanly (app quitting). */
function stopAll(reason) {
  for (const r of active.values()) r.requestStop(reason);
}

module.exports = {
  init, rules, schedule, startNow, rescheduleAll, record, stop, cancel, remove, addSeriesRule, updateRule, setRulePaused, deleteRule,
  conflicts, stopAll, episodeKey, get activeCount() { return active.size; },
};
