'use strict';
// Folder and file names Plex recognizes (same rules as the Fire TV app's PlexNames.kt):
//   episode numbers known: Show/Season 01/Show - S01E05 - Episode title
//   otherwise:             Show/Show - 2026-12-10 - Episode title  (a date-based episode)
// The recorder adds .ts or .mp4.

const SEASON_EPISODE = /\bS(\d{1,3})\s*E(\d{1,4})\b/i;
const NOISE = [
  /^\s*(new|live|premiere)\s*[:-]\s*/i,
  /\s*[([](hd|sd|fhd|uhd|4k|new|live|s|cc|r|repeat)[)\]]/gi,
  /\s*-\s*(new|live)\s*$/i,
];

/** Safe on a Windows share: none of <>:"/\|?* (and no # %), no control characters, single spaces. */
function safe(s) {
  return String(s || '')
    .replace(/[<>:"/\\|?*#%\u0000-\u001F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
}

const trimEnd = (s) => s.replace(/[. ]+$/, '');

function clean(title) {
  let t = String(title || '');
  for (const re of NOISE) t = t.replace(re, '');
  return t.trim();
}

/** { folders: [...], base } for a recording, from its title, subtitle ("S1 E5 · Title") and start time. */
function forRecording(title, subtitle, programStart) {
  const show = trimEnd(safe(clean(title)).substring(0, 80)) || 'Recording';
  const parts = String(subtitle || '').split(' \u00B7 ').map((p) => p.trim()).filter(Boolean);
  let se = null;
  for (const p of parts) { const m = SEASON_EPISODE.exec(p); if (m) { se = m; break; } }
  let ep = trimEnd(safe(parts.filter((p) => !SEASON_EPISODE.test(p)).join(' ')).substring(0, 80));
  if (!ep || ep.toLowerCase() === show.toLowerCase()) ep = null;
  const pad = (n) => String(n).padStart(2, '0');
  if (se) {
    const season = Number(se[1]);
    const code = `S${pad(season)}E${pad(Number(se[2]))}`;
    return { folders: [show, `Season ${pad(season)}`], base: [show, code, ep].filter(Boolean).join(' - ') };
  }
  const d = new Date(programStart);
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return { folders: [show], base: [show, day, ep].filter(Boolean).join(' - ') };
}

const PARTIAL = /\.wisetv-\d+\.partial$/;
const partialPath = (finalPath, id) => `${finalPath}.wisetv-${id}.partial`;
const isPartial = (p) => PARTIAL.test(p || '');
const finalPath = (p) => p.replace(PARTIAL, '');

module.exports = { forRecording, safe, partialPath, isPartial, finalPath };
