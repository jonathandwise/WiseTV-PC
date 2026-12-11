'use strict';
// Where recordings go and how much room is left.
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const settings = require('./settings');

const MIN_FREE_BYTES = 1024 * 1024 * 1024; // recordings refuse to start, and stop, below 1 GB free
const HD_BYTES_PER_HOUR = 2500 * 1024 * 1024; // rough size of one hour of HD video

function defaultDir() {
  return path.join(app.getPath('videos'), 'WiseTV');
}

function recordingsDir() {
  const dir = settings.recordingRoot || defaultDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { /* ignore */ }
  return dir;
}

function freeBytes(dir = recordingsDir()) {
  try {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch (_) {
    return Number.MAX_SAFE_INTEGER;
  }
}

/**
 * True if WiseTV can save in this folder (it exists or can be made, and a file can be written).
 * A network folder (\\server\share) whose PC is off fails here. Asynchronous: Windows can take a
 * while to give up on an unreachable network folder, and the window mustn't freeze meanwhile.
 */
async function writable(dir) {
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    const probe = path.join(dir, `.wisetv-check-${process.pid}`);
    await fs.promises.writeFile(probe, 'WiseTV');
    await fs.promises.unlink(probe);
    return true;
  } catch (_) {
    return false;
  }
}

/** Free space without blocking (see writable). Resolves to MAX_SAFE_INTEGER if it can't tell. */
async function freeBytesAsync(dir) {
  try {
    const s = await fs.promises.statfs(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch (_) {
    return Number.MAX_SAFE_INTEGER;
  }
}

/** A network folder: \\server\share or //server/share. */
const isNetworkDir = (dir) => /^(\\\\|\/\/)/.test(dir || '');

/**
 * Renames a finished recording to its final name, or "name (2).ts" etc. if that's taken.
 * Returns the path it ended up at (the old one if renaming failed).
 */
function renameToFree(from, to) {
  const ext = path.extname(to);
  const stem = to.slice(0, to.length - ext.length);
  let target = to;
  for (let n = 2; fs.existsSync(target); n++) target = `${stem} (${n})${ext}`;
  try {
    fs.renameSync(from, target);
    return target;
  } catch (_) {
    return from;
  }
}

/** File name without extension; the recorder adds .ts or .mp4 once it knows the stream format. */
function fileBase(rec) {
  const d = new Date(rec.programStart);
  const p = (n) => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
  const safe = rec.title.replace(/[^A-Za-z0-9 _.-]/g, '').trim().substring(0, 60).trim() || 'Recording';
  return `${ts}_${safe}_${rec.id}`;
}

module.exports = {
  MIN_FREE_BYTES, HD_BYTES_PER_HOUR, defaultDir, recordingsDir, freeBytes, freeBytesAsync, fileBase, writable, renameToFree, isNetworkDir,
};
