'use strict';
// Keeps recordings that haven't started yet in step with the TV guide and the channel list (no database
// here, so it can be tested). The Fire TV app's Airings.kt is the same: keep them in step.
const HOUR = 3600000;
const NEAR_MS = 3 * HOUR; // how far a program without episode details may have moved and still be the same one
const SAME_EPISODE_MS = 24 * HOUR; // the same, when the episode is known to be the same

const norm = (s) => String(s || '').trim().toLowerCase();
const episodeKey = (p) => (p ? norm(p.subtitle) || norm(p.episode) : '');
const subtitleOf = (p) => [p.episode, p.subtitle].filter(Boolean).join(' · ') || null;

/** "Big Game" and "LIVE: Big Game" at the same time are the same program. */
function sameTitle(a, b) {
  const x = norm(a);
  const y = norm(b);
  return x === y || (!!x && !!y && (x.includes(y) || y.includes(x)));
}

/**
 * The guide entry `rec` is for now: at its old time, or where the program has moved to. Null when the guide
 * doesn't have it (then the recording is left alone: better one too many than one too few).
 * `taken` (a Set): start times on this channel that already have a recording, or had one that was canceled.
 */
function find(rec, guide, taken, now) {
  const same = guide.find((p) => p.start === rec.programStart && sameTitle(p.title, rec.title));
  if (same) return same;
  const away = (p) => Math.abs(p.start - rec.programStart);
  return guide.filter((p) => {
    if (p.start === rec.programStart || taken.has(p.start) || norm(p.title) !== norm(rec.title)) return false;
    const ek = episodeKey(p);
    const known = !!ek && !!rec.episodeKey;
    if (known && ek !== rec.episodeKey) return false;
    // One that's already on is only joined when it's surely the same episode.
    if ((known ? p.stop : p.start) <= now) return false;
    return away(p) <= (known ? SAME_EPISODE_MS : NEAR_MS);
  }).sort((a, b) => away(a) - away(b))[0] || null;
}

/**
 * What changes in `rec` to bring it up to date with its guide entry `p` and channel `ch` (null: leave that
 * part as it is). `padBefore`/`padAfter` are the series rule's minutes; null keeps the recording's own.
 * Returns only the columns that change, or null.
 */
function changes(rec, p, ch, padBefore = null, padAfter = null) {
  const before = padBefore != null ? padBefore * 60000 : Math.max(0, rec.programStart - rec.start);
  const after = padAfter != null ? padAfter * 60000 : Math.max(0, rec.stop - rec.programStop);
  const from = p ? p.start : rec.programStart;
  const to = p ? p.stop : rec.programStop;
  const next = { programStart: from, programStop: to, start: from - before, stop: to + after };
  const ek = episodeKey(p);
  if (ek) Object.assign(next, { episodeKey: ek, subtitle: subtitleOf(p), description: p.description ?? rec.description ?? null });
  if (ch) Object.assign(next, { channelName: ch.name, channelLogo: ch.logo ?? null, streamUrl: ch.url, userAgent: ch.userAgent ?? null });
  const out = Object.fromEntries(Object.entries(next).filter(([k, v]) => v !== (rec[k] ?? null)));
  return Object.keys(out).length ? out : null;
}

/** The provider's channel number in an Xtream address (".../live/user/pass/123.ts" -> "123"). */
function streamIdOf(url) {
  return url.split('?')[0].split('/').pop().replace(/\.[^.]*$/, '');
}

module.exports = { find, changes, streamIdOf, episodeKey, subtitleOf, SAME_EPISODE_MS };
