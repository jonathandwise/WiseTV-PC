'use strict';
// Owns the single mpv player shared by the guide preview and the full-screen player, and the
// provider connection it uses. Port of the Fire TV app's PlaybackManager.
const db = require('./db');
const bus = require('./bus');
const settings = require('./settings');
const connections = require('./connections');
const relay = require('./relay');
const plex = require('./plex');
const log = require('./log');
const playlists = require('./playlists');
const catchup = require('./catchup');
const http = require('./http');
const storage = require('./storage');
const timeshiftDisk = require('./timeshiftdisk');
const { inUseMessage } = require('./xtream');
const { pathToFileURL } = require('url');

let mpv = null;
let nowPlaying = null; // {type:'live', channel} | {type:'vod', item}
let viaRelay = false;
let previousChannel = null;
let queue = [];
let queueIndex = -1;
let lease = null;
let currentUrl = null;
let currentUa = null;
let currentLive = false;
let retries = 0;
let connCheckDone = false;
let connBlocked = false;
let progressTimer = null;
let parked = null;
let loadToken = 0;
let bufferingSince = 0;
let retryTimer = null;
let loaded = false; // the current stream has opened
let gaveUp = false; // it stopped with a message: nothing is loading any more
let lastTimePos = 0; // where the current stream got to (mpv forgets it when a stream fails)
let pendingSubs = [];
let resizeMode = 'fit';
let timeshiftInMemory = false; // the disk is nearly full: what's kept of live TV stays in memory
let diskFree = Infinity;
let diskCheckedAt = 0;
const props = { seekable: false, 'partially-seekable': false, 'demuxer-cache-state': null, pause: false, 'paused-for-cache': false, 'core-idle': true, 'time-pos': 0, duration: 0, 'track-list': [], 'video-params': null, volume: 100, mute: false, speed: 1, 'idle-active': true, 'seeking': false };

function emitState() {
  // Throttled: position changes arrive many times a second.
  if (emitState.t) return;
  emitState.t = setTimeout(() => {
    emitState.t = null;
    bus.emit('player', state());
  }, 100);
}

function state() {
  const buffering = !!nowPlaying && !gaveUp && !props.pause && (props['paused-for-cache'] || (props['core-idle'] && !props['idle-active']) || props.seeking || props['idle-active']);
  return {
    nowPlaying,
    viaRelay,
    previousChannel,
    paused: !!props.pause,
    buffering,
    position: positionMs(),
    duration: durationMs(),
    volume: props.volume,
    mute: props.mute,
    speed: props.speed,
    timeshift: timeshiftState(),
    catchUp: catchUpItem() ? { live: catchUpLiveMs() } : null,
    hasNext: !!queue[queueIndex + 1],
    nextItem: queue[queueIndex + 1] || null,
    resizeMode,
  };
}

/**
 * Live TV timeshift: what's kept to rewind into. { start, end, pos } in ms of the stream's own
 * clock, and how far behind live the picture is. Null when not watching live with timeshift on.
 */
function timeshiftState() {
  if (!nowPlaying || nowPlaying.type !== 'live' || !(settings.timeshiftMinutes > 0)) return null;
  const cs = props['demuxer-cache-state'];
  const ranges = cs && Array.isArray(cs['seekable-ranges']) ? cs['seekable-ranges'] : [];
  const pos = props['time-pos'];
  if (!ranges.length || pos == null) return null;
  const start = Math.min(...ranges.map((r) => r.start));
  const end = Math.max(...ranges.map((r) => r.end), pos);
  return { start: start * 1000, end: end * 1000, pos: pos * 1000, behind: Math.min(liveBehind(), (end - start) * 1000) };
}

// How far behind live the picture is: set when someone pauses, rewinds or skips, and held there.
// Measured from the cache it would wobble with mpv's read-ahead, and a display of it would come and go.
let shiftAnchor = null; // { behind, at, paused } or null at live
function setShiftAnchor(behind, paused) {
  shiftAnchor = !paused && behind < 1500 ? null : { behind: Math.max(0, behind), at: Date.now(), paused };
}
function liveBehind() {
  const paused = !!props.pause;
  let a = shiftAnchor;
  if (!a || a.paused !== paused) {
    // Paused or resumed some other way (a media key): carry on from here.
    const held = a ? a.behind + (a.paused ? Date.now() - a.at : 0) : 0;
    if (a || paused) setShiftAnchor(held, paused);
    a = shiftAnchor;
    if (!a) return 0;
  }
  return Math.floor((a.behind + (a.paused ? Date.now() - a.at : 0)) / 1000) * 1000;
}

/** Back to the live picture (end of the timeshift buffer). */
function toLive() {
  if (!mpv || !nowPlaying || nowPlaying.type !== 'live') return;
  const ts = timeshiftState();
  shiftAnchor = null;
  if (props.pause) mpv.set('pause', false).catch(() => {});
  if (ts) mpv.command('seek', Math.max(0, ts.end / 1000 - 1.5), 'absolute').catch(() => {});
}

/**
 * Every few seconds of live TV: keeps the timeshift file from filling the disk (see timeshiftdisk.js).
 * Starting the stream again is what makes mpv delete the file, so that's only done at live.
 */
async function checkTimeshiftDisk() {
  const size = () => (props['demuxer-cache-state'] || {})['file-cache-bytes'] || 0;
  if (!mpv || !mpv.ready || !nowPlaying || nowPlaying.type !== 'live' || !loaded || !(settings.timeshiftMinutes > 0)) return;
  if (Date.now() - diskCheckedAt < 5000) return;
  diskCheckedAt = Date.now();
  const token = loadToken;
  const free = await storage.freeBytesAsync((mpv.opts && mpv.opts.cacheDir) || '.');
  diskFree = free;
  if (token !== loadToken || !nowPlaying || nowPlaying.type !== 'live') return;
  const what = timeshiftDisk.decide({ size: size(), free, atLive: !props.pause && liveBehind() === 0, inMemory: timeshiftInMemory });
  if (what === 'keep') return;
  log.i(`timeshift ${what === 'memory' ? 'goes on in memory' : 'starts over'} file=${Math.round(size() / 1048576)}MB free=${Math.round(free / 1048576)}MB`);
  if (what === 'memory') {
    // The picture and what was kept so far carry on; only what's new isn't written to the disk.
    timeshiftInMemory = true;
    for (const [k, v] of Object.entries(timeshiftDisk.limits(true))) await mpv.set(k, v).catch(() => {});
    if (token === loadToken) emitEvent({ type: 'notice', message: "Your PC's disk is nearly full, so live TV can only be rewound a few minutes." });
  } else {
    start(currentUrl, currentUa, 0, true, true);
  }
}

function emitEvent(ev) {
  bus.emit('player-event', ev);
}

function init(m) {
  mpv = m;
  resizeMode = settings.resizeMode;
  for (const name of Object.keys(props)) mpv.observe(name);
  mpv.on('property', (name, value) => {
    props[name] = value;
    if (name === 'paused-for-cache' || name === 'core-idle') {
      const buf = props['paused-for-cache'] || (props['core-idle'] && !props.pause);
      bufferingSince = buf ? bufferingSince || Date.now() : 0;
    }
    if (name === 'time-pos' && value != null) { bufferingSince = 0; lastTimePos = value; }
    if (name === 'seeking' && !value) inStreamJump = null;
    emitState();
  });
  mpv.on('event', onEvent);
  mpv.on('ready', () => {
    applyResize();
    // Interlaced TV channels: deinterlace only frames marked interlaced (newer mpv), else leave off.
    mpv.set('deinterlace', 'auto').catch(() => {});
    if (nowPlaying && currentUrl) start(currentUrl, currentUa, currentLive ? 0 : (props['time-pos'] || 0) * 1000, currentLive, true);
  });
  setInterval(watchdog, 1000);
}

function watchdog() {
  // A live stream that keeps buffering for 20 seconds is reconnected.
  if (nowPlaying && nowPlaying.type === 'live' && !props.pause && bufferingSince && Date.now() - bufferingSince > 20000) {
    bufferingSince = 0;
    log.i('player stalled, reconnecting');
    scheduleRetry(nowPlaying);
  }
  if (catchUpItem()) watchCatchUp();
  checkTimeshiftDisk();
}

function onEvent(ev) {
  if (ev.event === 'end-file') {
    if (ev.reason === 'stop' || ev.reason === 'quit' || ev.reason === 'redirect') return;
    const src = nowPlaying;
    if (!src) return;
    log.i(`player end-file reason=${ev.reason} error=${ev.file_error || ''} live=${currentLive}`);
    if (src.type === 'live') {
      scheduleRetry(src);
    } else if (ev.reason === 'eof' && carryOnCatchUp()) {
      // (asked for the rest)
    } else if (ev.reason === 'eof') {
      saveProgress({ finished: true });
      emitEvent({ type: 'ended' });
    } else if (src.item.kind === 'catchup') {
      // Providers often refuse a new stream for a moment after the previous one stops: ask again.
      if (!leaveStream() && !retryCatchUp()) {
        gaveUp = true;
        emitState();
        emitEvent({ type: 'error', message: loaded || catchUpOffsetMs > 0 ? catchup.NOT_SENDING : `${catchup.NOT_THERE} If something else is using your connection, stop it and try again.` });
      }
    } else {
      gaveUp = true;
      emitState();
      emitEvent({ type: 'error', message: friendly(ev.file_error) });
    }
  } else if (ev.event === 'file-loaded') {
    if (!catchUpItem()) retries = 0; // (a past program's tries are counted per spot: retryCatchUp)
    loaded = true;
    for (const s of pendingSubs) mpv.command('sub-add', s.url, 'auto', s.title || s.language || 'Subtitles', s.language || '').catch(() => {});
    pendingSubs = [];
    emitState();
  }
}

function friendly(err) {
  const e = String(err || '').toLowerCase();
  if (e.includes('loading failed') || e.includes('unrecognized')) return "Couldn't play this. The server may have refused it, or your connection limit may be reached.";
  if (e.includes('no audio or video')) return 'This file has no playable audio or video.';
  if (e.includes('not found')) return 'The file is missing.';
  return `Playback error${err ? `: ${err}` : ''}`;
}

// ---------------------------------------------------------------- live

/** Returns {ok:true} or {blocked:{label, recordingId}}. */
async function playChannel(ch, force = false) {
  shiftAnchor = null;
  const cur = nowPlaying;
  if (!force && cur && cur.type === 'live' && cur.channel.id === ch.id && !props['idle-active']) return { ok: true };
  endCurrent();
  const rec = connections.activeRecordingFor(ch.playlistId, ch.url);
  const recId = rec ? rec.recordingId : null;
  releaseLease();
  if (recId == null) {
    const l = connections.tryAcquirePlayer(ch.playlistId, ch.url, ch.name, (by) => onPreempted(by));
    if (!l) {
      const blocking = connections.recordingLeases(ch.playlistId)[0];
      log.i(`tune blocked channel=${ch.name} by=${blocking && blocking.label}`);
      return { blocked: { label: blocking ? blocking.label : 'A recording', recordingId: blocking ? blocking.recordingId : null } };
    }
    lease = l;
  }
  if (cur && cur.type === 'live' && cur.channel.id !== ch.id) previousChannel = cur.channel;
  viaRelay = recId != null;
  timeshiftInMemory = diskFree < timeshiftDisk.KEEP_FREE;
  nowPlaying = { type: 'live', channel: ch };
  log.i(`tune channel=${ch.name} relay=${viaRelay}`);
  const url = recId != null ? await relay.urlFor(recId) : ch.url;
  start(url, ch.userAgent, 0, true);
  if (ch.id > 0) settings.lastChannelId = ch.id;
  emitState();
  return { ok: true };
}

// ---------------------------------------------------------------- movies, episodes, recordings

function setQueue(items, index) {
  queue = items;
  queueIndex = index;
}

function playVod(item, startMs) {
  endCurrent();
  releaseLease();
  if (!item.local) {
    const l = connections.tryAcquirePlayer(item.playlistId, item.url, item.title, (by) => onPreempted(by));
    if (!l) {
      const blocking = connections.recordingLeases(item.playlistId)[0];
      return { blocked: { label: blocking ? blocking.label : 'A recording', recordingId: blocking ? blocking.recordingId : null } };
    }
    lease = l;
  }
  viaRelay = false;
  const idx = queue.findIndex((q) => q.key === item.key);
  if (idx >= 0) queueIndex = idx;
  nowPlaying = { type: 'vod', item };
  log.i(`play kind=${item.kind} title=${item.title} [${item.subtitle || ''}] from=${Math.round(startMs / 1000)}s`);
  catchUpOffsetMs = 0;
  catchUpStuckAt = 0;
  catchUpEndedAt = -60000;
  start(item.url, item.userAgent, item.kind === 'catchup' ? 0 : startMs, false);
  startProgressSaver();
  emitState();
  return { ok: true };
}

function playNext() {
  const next = queue[queueIndex + 1];
  if (!next) return { ok: false };
  return playVod(next, 0);
}

/** The next title in the queue (the next episode), if any. */
function nextInQueue() {
  return queue[queueIndex + 1] || null;
}

/** Swaps a queued title for a freshly prepared copy (same key). */
function refreshQueued(item) {
  queue = queue.map((q) => (q.key === item.key ? item : q));
}

function recordingPlayable(rec) {
  if (!rec.filePath) return null;
  return {
    key: `rec:${rec.id}`, playlistId: rec.playlistId, kind: 'recording', refId: String(rec.id), title: rec.title,
    subtitle: [rec.subtitle, rec.channelName].filter(Boolean).join(' · '), url: pathToFileURL(rec.filePath).toString(),
    poster: rec.channelLogo, userAgent: null, local: true,
  };
}

// ---------------------------------------------------------------- control

function stop() {
  endCurrent();
  clearTimeout(retryTimer);
  loadToken++;
  if (mpv && mpv.ready) mpv.command('stop').catch(() => {});
  releaseLease();
  nowPlaying = null;
  viaRelay = false;
  emitState();
}

/** Stops live TV but remembers the channel (leaving the guide, or the window is hidden). */
function park() {
  if (nowPlaying && nowPlaying.type === 'live') parked = nowPlaying;
  if (nowPlaying) stop();
}

/** Resumes the channel stopped by park(), if any. */
async function unpark() {
  const src = parked;
  parked = null;
  if (src && !nowPlaying) return playChannel(src.channel, true);
  return null;
}

function togglePause() {
  if (!mpv || !nowPlaying) return;
  if (catchUpItem() && props['idle-active']) {
    // It stopped with a message: ask the provider again. (A jump on its way plays by itself.)
    if (!catchUpJumping) jumpCatchUp(positionMs(), positionMs());
    return;
  }
  if (nowPlaying.type === 'live') setShiftAnchor(liveBehind(), !props.pause);
  mpv.set('pause', !props.pause).catch(() => {});
}

// ---------------------------------------------------------------- catch-up
// Providers send a past program as a stream that can't be jumped in, so a jump asks the provider for
// the program from a later minute (forward: the next whole minute, back: the one before).
let catchUpOffsetMs = 0; // where the current catch-up stream starts within its program
let catchUpTurn = 0; // counts catch-up starts and jumps, so a jump whose address arrives late can't replace a newer one
let goingLive = false; // on its way from catch-up to the channel itself (watchLive)
let catchUpJumping = false; // a jump is on its way: its stream hasn't started yet
let inStreamJump = null; // a jump made within the stream itself that isn't playing yet: { from, to, at }
const noInStreamJumps = new Set(); // playlists whose streams say they can be jumped in, but got stuck on it (until WiseTV closes)
let catchUpStuckAt = 0; // where the program last got stuck, so a spot that keeps getting stuck isn't tried forever
let catchUpEndedAt = -60000; // where the provider's stream last ended before the program did (carryOnCatchUp)
let catchUpLoaded = { bytes: 0, at: 0 }; // when more of it last arrived
let catchUpJumper = null; // async (item, minute) -> url, set by api.js
function setCatchUpJumper(fn) { catchUpJumper = fn; }
function catchUpItem() { return nowPlaying && nowPlaying.type === 'vod' && nowPlaying.item.kind === 'catchup' ? nowPlaying.item : null; }
function positionMs() { 
  if (!catchUpItem()) return (props['time-pos'] || 0) * 1000;
  return catchUpOffsetMs + (catchUpJumping ? 0 : props['time-pos'] ?? lastTimePos) * 1000;
}
function durationMs() { const c = catchUpItem(); return c && c.durationHint > 0 ? c.durationHint : (props.duration || 0) * 1000; }

/** False: there's nothing to jump to. */
function jumpCatchUp(targetMs, fromMs, isRetry = false) {
  const item = catchUpItem();
  if (!item || !catchUpJumper) return false;
  const minute = catchup.jumpMinute(fromMs, targetMs, item.program.start, item.program.stop);
  if (minute == null) {
    log.i(`catchup has nothing further on than ${Math.round(fromMs / 1000)}s`);
    return false;
  }
  catchUpOffsetMs = minute * 60000;
  catchUpJumping = true;
  gaveUp = false;
  inStreamJump = null;
  const turn = ++catchUpTurn;
  log.i(`catchup jump to=${Math.round(targetMs / 1000)}s minute=${minute}${isRetry ? ` again=${retries}` : ''}`);
  const ua = currentUa;
  loadToken++;
  if (mpv) mpv.command('stop').catch(() => {});
  emitState();
  clearTimeout(retryTimer);
  // A moment for more presses, and for the provider to see that the previous stream has stopped (many
  // allow one at a time). Longer each time it has to be asked again.
  retryTimer = setTimeout(async () => {
    const current = () => turn === catchUpTurn && catchUpItem() && catchUpItem().key === item.key;
    try {
      const url = await catchUpJumper(item, minute);
      if (current()) start(url, ua, 0, false, isRetry);
    } catch (e) {
      log.i(`catchup jump failed: ${e.message}`);
      if (!current()) return;
      catchUpJumping = false;
      gaveUp = true;
      emitState();
      emitEvent({ type: 'error', message: e.message || "Catch-up didn't work" });
    }
  }, isRetry ? 1000 * retries : 400);
  return true;
}

/** Where live TV is within a catch-up program that's still on, in ms from its start (0: it has ended). */
function catchUpLiveMs() {
  const item = catchUpItem();
  return item && Date.now() < item.program.stop ? Date.now() - item.program.start : 0;
}

/** From catch-up to its channel as it is now. */
function watchLive() {
  const item = catchUpItem();
  if (!item || goingLive) return;
  log.i(`catchup to live TV from=${Math.round(positionMs() / 1000)}s live=${Math.round(catchUpLiveMs() / 1000)}s`);
  catchUpOffsetMs = catchUpLiveMs() || positionMs();
  goingLive = true;
  catchUpJumping = true;
  gaveUp = false;
  inStreamJump = null;
  const turn = ++catchUpTurn;
  loadToken++;
  if (mpv) mpv.command('stop').catch(() => {});
  emitState();
  clearTimeout(retryTimer);
  // (The provider may allow one stream at a time: let it see the old one stop.)
  retryTimer = setTimeout(async () => {
    if (turn !== catchUpTurn) return;
    const ch = db.get('SELECT * FROM channels WHERE id = ?', item.channelId);
    const r = ch ? await playChannel(ch) : { gone: true };
    if (!r.blocked && !r.gone) return;
    goingLive = false;
    catchUpJumping = false;
    gaveUp = true;
    emitState();
    emitEvent({ type: 'error', message: r.gone ? 'This channel is no longer in your playlists' : `${r.blocked.label} is using the connection` });
  }, 300);
}

/** A jump within the stream got stuck or failed: ask for that part of the program instead, now and from now on. */
function leaveStream() {
  const jump = inStreamJump;
  if (!jump) return false;
  noInStreamJumps.add(catchUpItem().playlistId);
  return jumpCatchUp(jump.to, jump.from) || jumpCatchUp(jump.to, jump.to);
}

/** Asks the provider again from the minute the program is at: at most twice for the same spot. */
function retryCatchUp() {
  const at = positionMs();
  if (at > catchUpStuckAt + 90000) retries = 0; // it played on since it was last stuck
  if (retries >= 2) return false;
  retries++;
  catchUpStuckAt = at;
  return jumpCatchUp(at, at, true);
}

/**
 * A past program's stream ended. Well before the program does, the connection broke or the provider cut
 * it short (or, for a program still on, had only saved that much when it was asked): ask for the rest.
 * Not when it ended at this spot before: then that's all there is. A program still on then goes over to
 * live TV.
 */
function carryOnCatchUp() {
  const item = catchUpItem();
  if (!item) return false;
  const at = positionMs();
  const live = catchUpLiveMs();
  const left = (live || item.program.stop - item.program.start) - at;
  if (left >= (live ? 120000 : 300000) && Math.abs(at - catchUpEndedAt) >= 60000) {
    catchUpEndedAt = at;
    log.i(`catchup ended early at=${Math.round(at / 1000)}s`);
    if (jumpCatchUp(at, at)) return true;
  }
  if (!live) return false;
  watchLive();
  return true;
}

/** Every second: a past program that's loading, with nothing arriving for a while, is asked for again. */
function watchCatchUp() {
  const now = Date.now();
  const cache = props['demuxer-cache-state'];
  const bytes = (cache && cache['fw-bytes']) || 0;
  if (bytes > catchUpLoaded.bytes) catchUpLoaded.at = now;
  catchUpLoaded.bytes = bytes;
  if (props.pause || catchUpJumping || props['idle-active']) return;
  if (inStreamJump) {
    if (now - inStreamJump.at < 8000 || now - catchUpLoaded.at < 8000) return;
    if (!props.seeking && !props['core-idle']) { inStreamJump = null; return; }
  } else {
    // Longer each time, in case the provider is just slow to start.
    const wait = [10000, 15000, 25000][Math.min(2, retries)];
    if (!bufferingSince || now - bufferingSince < wait || now - catchUpLoaded.at < wait) return;
  }
  log.i(`catchup stuck at=${Math.round(positionMs() / 1000)}s loading`);
  bufferingSince = 0;
  if (leaveStream() || retryCatchUp()) return;
  loadToken++;
  mpv.command('stop').catch(() => {});
  gaveUp = true;
  emitState();
  emitEvent({ type: 'error', message: catchup.NOT_SENDING });
}

function seekTo(ms) {
  if (!mpv || !nowPlaying) return;
  const target = Math.max(0, ms);
  const item = catchUpItem();
  if (!item) {
    mpv.command('seek', target / 1000, 'absolute').catch(() => {});
    return;
  }
  // Forward in a program that's still on, as far as live TV (or to within 30 seconds of it): watch that.
  if (goingLive) return;
  const live = catchUpLiveMs();
  if (live && target > positionMs() && target >= live - 30000) { watchLive(); return; }
  // Within what mpv already holds: a plain jump. Elsewhere only if the provider's stream can really be
  // jumped in (most can't), else ask the provider for that part.
  const from = positionMs();
  const inStream = target - catchUpOffsetMs;
  const ranges = props['demuxer-cache-state'] && props['demuxer-cache-state']['seekable-ranges'] || [];
  const held = ranges.some((r) => inStream / 1000 >= r.start && inStream / 1000 <= r.end);
  const left = Math.min(item.program.stop, Date.now()) - item.program.start - catchUpOffsetMs;
  const whole = props.seekable && !props['partially-seekable'] && !noInStreamJumps.has(item.playlistId)
    // (A stream that isn't about as long as what's left of the program has a broken clock.)
    && Math.abs((props.duration || 0) * 1000 - left) < 180000;
  if (!catchUpJumping && !props['idle-active'] && inStream >= 0 && (held || whole)) {
    log.i(`catchup seek to=${Math.round(target / 1000)}s in the stream`);
    if (!held) inStreamJump = { from, to: target, at: Date.now() };
    mpv.command('seek', inStream / 1000, 'absolute').catch(() => {});
  } else if (!jumpCatchUp(target, from) && live) {
    watchLive(); // nothing further on is saved yet
  }
}

function seekBy(ms) {
  if (!mpv || !nowPlaying) return;
  if (catchUpItem()) return seekTo(Math.min(positionMs() + ms, Math.max(0, durationMs() - 1000)));
  const ts = nowPlaying.type === 'live' ? timeshiftState() : null;
  if (ts) {
    // Live TV: skipping ahead past live goes to live; anything else is held as the new distance from live.
    const behind = Math.min(liveBehind() - ms, ts.pos - ts.start + liveBehind());
    if (ms > 0 && behind < 1500) return toLive();
    setShiftAnchor(Math.max(0, behind), !!props.pause);
  }
  mpv.command('seek', ms / 1000, 'relative').catch(() => {});
}

function setVolume(v) {
  const vol = Math.max(0, Math.min(150, Math.round(v)));
  settings.volume = vol;
  if (mpv) { mpv.set('volume', vol).catch(() => {}); mpv.set('mute', false).catch(() => {}); }
}

function toggleMute() { if (mpv) mpv.set('mute', !props.mute).catch(() => {}); }
function setSpeed(v) { if (mpv) mpv.set('speed', v).catch(() => {}); }

function applyResize() {
  if (!mpv || !mpv.ready) return;
  mpv.set('keepaspect', resizeMode !== 'stretch').catch(() => {});
  mpv.set('panscan', resizeMode === 'zoom' ? 1.0 : 0.0).catch(() => {});
}

function setResize(mode) {
  resizeMode = mode;
  settings.resizeMode = mode;
  applyResize();
  emitState();
}

function langName(code) {
  if (!code || code === 'und') return null;
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code;
  } catch (_) {
    return code;
  }
}

function trackOptions(type) {
  const list = (props['track-list'] || []).filter((t) => t.type === type);
  const chName = (n) => ({ 1: 'Mono', 2: 'Stereo', 6: '5.1', 8: '7.1' }[n] || null);
  const out = list.map((t, i) => ({
    id: t.id,
    selected: !!t.selected,
    label: [t.title, langName(t.lang), type === 'audio' ? chName(t['demux-channel-count']) : null, t.codec ? String(t.codec).toUpperCase() : null, t.external ? 'external' : null]
      .filter(Boolean).filter((v, j, a) => a.indexOf(v) === j).join(' · ') || `Track ${i + 1}`,
  }));
  if (type === 'sub') out.unshift({ id: 'no', label: 'Off', selected: !list.some((t) => t.selected) });
  return out;
}

function selectTrack(type, id) {
  if (!mpv) return;
  mpv.set(type === 'audio' ? 'aid' : 'sid', id).catch(() => {});
}

async function streamInfo() {
  if (!mpv || !mpv.ready) return [];
  const g = (n) => mpv.get(n).catch(() => null);
  const [vcodec, vp, fps, vbr, acodec, ap, hw, drops, decDrops, cache] = await Promise.all([
    g('video-codec'), g('video-params'), g('container-fps'), g('video-bitrate'), g('audio-codec-name'), g('audio-params'),
    g('hwdec-current'), g('frame-drop-count'), g('decoder-frame-drop-count'), g('demuxer-cache-duration'),
  ]);
  return [
    ['Video', [vcodec, vp && vp.w ? `${vp.w}×${vp.h}` : null, fps ? `${Math.round(fps)} fps` : null, vbr ? `${(vbr / 1e6).toFixed(1)} Mbps` : null].filter(Boolean).join('  ·  ') || 'none'],
    ['Decoder', hw && hw !== 'no' ? `Hardware (${hw})` : 'Software'],
    ['Frames', `${drops || 0} dropped, ${decDrops || 0} dropped by decoder`],
    ['Audio', [acodec ? String(acodec).toUpperCase() : null, ap && ap['channel-count'] ? `${ap['channel-count']} ch` : null, ap && ap.samplerate ? `${ap.samplerate} Hz` : null].filter(Boolean).join('  ·  ') || 'none'],
    ['Buffer', cache != null ? `${cache.toFixed(1)} s` : '?'],
  ];
}

/** Where the picture goes, in the window's CSS pixels: a rectangle, the whole window, or nowhere. */
function setVideoRect(r) {
  if (!mpv || !mpv.ready) return;
  let l = 0, t = 0, rr = 0, b = 0;
  if (r && r.mode === 'rect' && r.W > 0 && r.H > 0) {
    l = Math.max(0, r.x / r.W);
    t = Math.max(0, r.y / r.H);
    rr = Math.max(0, (r.W - r.x - r.w) / r.W);
    b = Math.max(0, (r.H - r.y - r.h) / r.H);
  } else if (r && r.mode === 'hidden') {
    l = 0.999; t = 0.999; rr = 0; b = 0;
  }
  const key = [l, t, rr, b].map((v) => v.toFixed(4)).join(',') + (r && r.mode);
  if (key === setVideoRect.last) return;
  setVideoRect.last = key;
  // Full-screen video hides the pointer after a few seconds of no movement.
  mpv.set('cursor-autohide', r && r.mode === 'full' ? 3000 : 'no').catch(() => {});
  mpv.set('video-margin-ratio-left', l).catch(() => {});
  mpv.set('video-margin-ratio-top', t).catch(() => {});
  mpv.set('video-margin-ratio-right', rr).catch(() => {});
  mpv.set('video-margin-ratio-bottom', b).catch(() => {});
}

// ---------------------------------------------------------------- internals

function start(url, ua, startPos, live, isRetry = false) {
  if (!mpv) return;
  currentUrl = url;
  currentUa = ua;
  currentLive = live;
  catchUpJumping = false;
  catchUpLoaded = { bytes: 0, at: 0 };
  if (!isRetry) {
    retries = 0;
    connCheckDone = false;
    connBlocked = false;
    if (props.speed !== 1) setSpeed(1);
  }
  bufferingSince = Date.now();
  loaded = false;
  gaveUp = false;
  lastTimePos = 0;
  const token = ++loadToken;
  const item = nowPlaying && nowPlaying.type === 'vod' ? nowPlaying.item : null;
  const headers = item && item.headers ? Object.entries(item.headers).map(([k, v]) => `${k}: ${v}`) : [];
  pendingSubs = item && item.subtitles ? item.subtitles : [];
  const run = async () => {
    if (!mpv.ready) return;
    try {
      await mpv.set('user-agent', http.ua(ua));
      await mpv.set('http-header-fields', headers);
      await mpv.set('start', startPos > 0 ? `+${(startPos / 1000).toFixed(1)}` : 'none');
      const timeshift = live && settings.timeshiftMinutes > 0;
      // Live with timeshift: keep reading while paused (up to the chosen minutes), on disk, and keep
      // what was watched to rewind into. Otherwise: the usual memory buffer.
      const limits = timeshift ? timeshiftDisk.limits(timeshiftInMemory)
        : { 'cache-on-disk': 'no', 'demuxer-max-bytes': '64MiB', 'demuxer-max-back-bytes': '48MiB' };
      for (const [k, v] of Object.entries(limits)) await mpv.set(k, v);
      await mpv.set('cache-secs', timeshift ? settings.timeshiftMinutes * 60 : live ? 10 : 60);
      await mpv.set('pause', false);
      if (token !== loadToken) return;
      await mpv.command('loadfile', url, 'replace');
    } catch (e) {
      log.i(`mpv load failed ${e.message}`);
    }
  };
  run();
}

function scheduleRetry(src) {
  clearTimeout(retryTimer);
  if (connBlocked || nowPlaying !== src) return;
  if (viaRelay) {
    // The recording we were watching through has ended; reconnect directly.
    retryTimer = setTimeout(() => { if (nowPlaying === src) playChannel(src.channel, true); }, 1500);
    return;
  }
  if (retries >= 8) {
    emitEvent({ type: 'error', message: "This channel isn't responding. Try another channel or try again later." });
    return;
  }
  retries++;
  // Checked only after several refusals: a provider can briefly count our own previous stream too.
  if (retries === 3 && !connCheckDone) checkConnections(src);
  // The first retry is silent: providers often refuse a new stream for a moment after a channel change.
  if (retries > 1) emitEvent({ type: 'error', message: 'Reconnecting…', transient: true });
  const url = currentUrl;
  retryTimer = setTimeout(() => {
    if (nowPlaying === src && currentUrl === url && !connBlocked) start(url, currentUa, 0, true, true);
  }, retries === 1 ? 800 : 1500 * retries);
}

/**
 * A channel keeps being refused: ask the provider whether its connections are all in use. If so,
 * another app or device (often the Fire Stick) has it, so say that instead of retrying.
 */
async function checkConnections(src) {
  connCheckDone = true;
  const pl = db.get('SELECT * FROM playlists WHERE id = ?', src.channel.playlistId);
  if (!pl || pl.type !== 'xtream') return;
  let max;
  try {
    const auth = await playlists.xtream(pl).authenticate();
    log.i(`connections active=${auth.activeConnections} max=${auth.maxConnections}`);
    if (!auth.inUse) return;
    max = auth.maxConnections;
  } catch (e) {
    if (!e.connectionLimit) return;
    max = pl.maxConnections;
  }
  if (nowPlaying !== src || connBlocked) return;
  connBlocked = true;
  clearTimeout(retryTimer);
  if (mpv) mpv.command('stop').catch(() => {});
  log.i(`connection in use by another app max=${max}`);
  emitEvent({ type: 'error', message: inUseMessage(max), everywhere: true });
}

async function onPreempted(by) {
  const src = nowPlaying;
  log.i(`player preempted by recording id=${by.id} title=${by.title}`);
  endCurrent();
  clearTimeout(retryTimer);
  loadToken++;
  if (mpv) mpv.command('stop').catch(() => {});
  releaseLease();
  if (src && src.type === 'live' && src.channel.url === by.streamUrl) {
    // Same channel: keep watching through the recorder's local relay.
    viaRelay = true;
    emitState();
    const url = await relay.urlFor(by.id);
    setTimeout(() => { if (nowPlaying === src) start(url, src.channel.userAgent, 0, true); }, 1200);
  } else {
    nowPlaying = null;
    emitState();
    emitEvent({ type: 'tookOver', rec: by, previous: src });
  }
}

function releaseLease() {
  connections.release(lease);
  lease = null;
}

/** Saves where the current title got to and tells Plex to stop converting it. */
function endCurrent() {
  goingLive = false;
  catchUpTurn++;
  catchUpJumping = false;
  inStreamJump = null;
  saveProgress({ stopping: true });
  clearInterval(progressTimer);
  progressTimer = null;
  const item = nowPlaying && nowPlaying.type === 'vod' ? nowPlaying.item : null;
  if (item && item.plexSession && item.plexServer) plex.stopTranscode(item.plexServer, item.plexSession);
}

function startProgressSaver() {
  clearInterval(progressTimer);
  progressTimer = setInterval(() => { if (!props.pause) saveProgress({}); }, 10000);
}

function saveProgress({ finished = false, stopping = false }) {
  const src = nowPlaying;
  if (!src || src.type !== 'vod') return;
  const dur = (props.duration || 0) * 1000;
  if (!(dur > 0)) return;
  const pos = finished ? dur : (props['time-pos'] || 0) * 1000;
  const item = src.item;
  if (item.kind === 'catchup') return; // past TV programs don't go in "Continue watching"
  if (item.plexKey && item.plexServer) {
    const st = stopping || finished ? 'stopped' : props.pause ? 'paused' : 'playing';
    const done = finished || pos >= dur * 0.95;
    plex.timeline(item.plexServer, item.plexKey, st, pos, dur, item.plexSession).then(() => {
      if (done && (stopping || finished)) plex.markWatched(item.plexServer, item.plexKey);
    });
    return;
  }
  db.insert('progress', {
    key: item.key, playlistId: item.playlistId, kind: item.kind, refId: item.refId, title: item.title, poster: item.poster || null,
    position: Math.round(pos), duration: Math.round(dur), updatedAt: Date.now(), seriesKey: item.seriesKey || null,
    season: item.season ?? null, episodeNum: item.episode ?? null, finished: finished || pos >= dur * 0.95 ? 1 : 0,
  }, 'INSERT OR REPLACE');
  db.changed('progress');
}

function shutdown() {
  endCurrent();
  releaseLease();
}

module.exports = {
  init, state, toLive, playChannel, setQueue, playVod, playNext, nextInQueue, refreshQueued, recordingPlayable, stop, park, unpark, togglePause, seekBy, seekTo, watchLive, setCatchUpJumper,
  setVolume, toggleMute, setSpeed, setResize, trackOptions, selectTrack, streamInfo, setVideoRect, shutdown,
  get nowPlaying() { return nowPlaying; },
};
