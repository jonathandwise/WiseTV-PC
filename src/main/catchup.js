'use strict';
// Catch-up (Xtream "tv_archive"): watching past programs on channels whose provider keeps them.
// The provider wants the program's start in its own clock ("YYYY-MM-DD:HH-MM", server time zone),
// so starts come from its own listings where possible, else are converted with its time zone.

const http = require('./http');
const log = require('./log');

const DAY = 86400000;
const cache = new Map(); // `${pid}:${streamId}` -> { at, rows }

/** "2026-12-10 20:00:00" (server time) -> "2026-12-10:20-00". */
function fromServerText(text) {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})/.exec(text || '');
  return m ? `${m[1]}:${m[2]}-${m[3]}` : null;
}

/** A moment as "YYYY-MM-DD:HH-MM" in time zone `tz` (the server's), or UTC if unknown. */
function inZone(ms, tz) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(ms));
  } catch (_) {
    return inZone(ms, 'UTC');
  }
  const g = (t) => (parts.find((p) => p.type === t) || {}).value;
  return `${g('year')}-${g('month')}-${g('day')}:${g('hour')}-${g('minute')}`;
}

/** The provider's own list of a channel's programs. Cached for 5 minutes. */
async function listings(api, pid, channel, force = false) {
  const key = `${pid}:${channel.streamKey}`;
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < 5 * 60000) return hit.rows;
  const rows = await api.listings(channel.streamKey);
  cache.set(key, { at: Date.now(), rows });
  return rows;
}

/** Newest first, one per start time: providers often list a program twice (two guide sources), so the fuller one. */
const newestFirst = (rows) => [...rows]
  .sort((a, b) => b.start - a.start || (b.description || '').length - (a.description || '').length)
  .filter((r, i, all) => i === 0 || all[i - 1].start !== r.start);

/**
 * The programs to offer, newest first: what the provider marks as saved and everything that came on
 * since. Providers save a channel without a break, but many update the marks only every few hours, so
 * the newest programs (and the one on now) aren't marked yet. Those come from the provider's own list
 * where it has them, else from the TV guide. Older ones it doesn't mark really aren't there.
 */
function offered(listed, guide, oldest, now) {
  const inArchive = (r) => r.start <= now && r.start >= oldest;
  const past = listed.filter(inArchive);
  const newestMarked = Math.max(0, ...past.filter((r) => r.hasArchive).map((r) => r.start));
  const own = newestFirst(past.filter((r) => r.hasArchive || r.start > newestMarked));
  const listedUntil = own.length ? Math.max(...own.map((r) => r.stop)) : oldest;
  return [...newestFirst(guide.filter((r) => inArchive(r) && r.start >= listedUntil - 60000)), ...own];
}

/**
 * Programs of a channel that can be watched again, newest first, the one on now included. `guide(from, to)`
 * gives the TV guide's programs of the channel.
 */
async function programs(api, pid, channel, guide, force = false) {
  if (!channel || !(channel.archiveDays > 0)) return [];
  const now = Date.now();
  const oldest = now - channel.archiveDays * DAY;
  const listed = await listings(api, pid, channel, force);
  const rows = offered(listed, guide(oldest, now), oldest, now);
  const marked = newestFirst(listed.filter((r) => r.hasArchive && r.start <= now && r.start >= oldest)).length;
  log.i(`catchup programs channel=${channel.name} marked=${marked} offered=${rows.length} from guide=${rows.filter((r) => !r.serverStart).length}`);
  return rows;
}

/** Can this program be watched from the start through catch-up? */
function canWatch(channel, program, now = Date.now()) {
  return !!(channel && channel.archiveDays > 0 && program && program.start <= now && program.start >= now - channel.archiveDays * DAY);
}

/** "YYYY-MM-DD:HH-MM" moved on by `minutes` (plain clock arithmetic in the server's own time). */
function shift(text, minutes) {
  const m = /^(\d{4})-(\d{2})-(\d{2}):(\d{2})-(\d{2})$/.exec(text || '');
  if (!m) return text;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) + minutes * 60000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}:${p(d.getUTCHours())}-${p(d.getUTCMinutes())}`;
}

/**
 * Which minute of a program (from `start` to `stop`) to ask the provider for, to jump from `fromMs` to
 * `targetMs`, both counted from its start: going forward the next whole minute, going back (or staying)
 * the one it's in. Never past the program's last minute or, when it's still on, the last one the
 * provider has finished saving. Null: there's nothing further on to jump to.
 */
function jumpMinute(fromMs, targetMs, start, stop, now = Date.now()) {
  const last = Math.max(0, Math.min(Math.floor((stop - start - 1) / 60000), Math.floor((now - start) / 60000) - 1));
  if (targetMs <= fromMs) return Math.min(last, Math.floor(Math.max(0, targetMs) / 60000));
  const minute = Math.min(last, Math.ceil(targetMs / 60000));
  return minute * 60000 > fromMs ? minute : null;
}

const styles = new Map(); // playlist id -> address style the server takes ('path' | 'php')
const starts = new Map(); // programs' starts in the provider's clock, as found in its listings: a jump needn't fetch them again

const NOT_THERE = "The provider didn't have this program. It may be older than the channel's catch-up, or not saved.";
const NOT_SENDING = "Your provider isn't sending this part of the program. Try again in a moment, or jump to another part.";
const REFUSED = 'The provider refused this stream. Your connection limit may be reached.';
const REFUSALS = [401, 403, 429]; // "not allowed (now)", as opposed to not having the program

/**
 * The catch-up address for `program`, from `offsetMinutes` in (a jump: providers send programs as
 * streams that can't be jumped in, so a later start is asked for instead). The first time for a
 * playlist, small test requests find out which address style its server takes (throwing with a
 * plain-language reason when neither works). After that there's no test: if the provider doesn't have
 * a program, the player says so.
 */
async function urlFor(api, pid, channel, program, timezone, ext = 'ts', offsetMinutes = 0) {
  const key = `${pid}:${channel.streamKey}:${program.start}`;
  let start = starts.get(key) || null;
  if (!start) {
    try {
      const rows = await listings(api, pid, channel);
      const match = rows.find((r) => Math.abs(r.start - program.start) < 90000);
      if (match) start = fromServerText(match.serverStart);
      if (start) starts.set(key, start);
    } catch (e) {
      log.i(`catchup listings failed: ${e.message}`);
    }
  }
  if (!start) start = inZone(program.start, timezone);
  const total = Math.max(1, Math.ceil((program.stop - program.start) / 60000));
  const offset = Math.max(0, Math.min(total - 1, offsetMinutes | 0));
  if (offset > 0) start = shift(start, offset);
  const minutes = total - offset;
  if (styles.has(pid)) {
    // Known style: a test request could take a one-connection provider's only connection just as the
    // player asks for it.
    log.i(`catchup channel=${channel.name} start=${start} minutes=${minutes} style=${styles.get(pid)}${offset > 0 ? ` jump=${offset}min` : ''}`);
    return api.catchUpUrl(channel.streamKey, start, minutes, ext, styles.get(pid));
  }
  let answer = 0;
  for (const style of ['path', 'php']) {
    const url = api.catchUpUrl(channel.streamKey, start, minutes, ext, style);
    try {
      // A tiny request to see whether the server has it in this style (then closed straight away).
      const { res, abort } = await http.open(url, { userAgent: api.userAgent, headers: { Range: 'bytes=0-1' }, connectMs: 15000 });
      const status = res.status;
      abort();
      if (status >= 200 && status < 400) {
        styles.set(pid, style);
        log.i(`catchup channel=${channel.name} start=${start} minutes=${minutes} style=${style}`);
        return url;
      }
      log.i(`catchup style=${style} answered HTTP ${status}`);
      if (!REFUSALS.includes(answer)) answer = status;
    } catch (e) {
      log.i(`catchup style=${style} failed: ${e.message}`);
    }
  }
  throw new Error(REFUSALS.includes(answer) ? REFUSED : NOT_THERE);
}

module.exports = { programs, offered, canWatch, urlFor, inZone, fromServerText, shift, jumpMinute, DAY, NOT_THERE, NOT_SENDING };
