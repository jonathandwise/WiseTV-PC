'use strict';
// Records one stream between its start and stop time. Handles both kinds of live stream: a
// continuous MPEG-TS download, and HLS (a playlist of short segments, optionally AES-128
// encrypted). Reconnects with a growing pause if the stream drops.
const fs = require('fs');
const path = require('path');
const db = require('./db');
const http = require('./http');
const hls = require('./hls');
const relay = require('./relay');
const connections = require('./connections');
const storage = require('./storage');
const settings = require('./settings');
const plexNames = require('./plexnames');
const log = require('./log');

/** How many segments back from the newest a live HLS stream is started. */
const START_SEGMENTS = 3;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Recorder {
  constructor(id, onFinished) {
    this.id = id;
    this.onFinished = onFinished;
    this.stopRequested = false;
    this.stopReason = null;
    this.current = null; // abort function of the request in progress
    this.file = null;
    this.fd = null;
    this.hlsPos = { seq: -1, at: 0, map: null }; // the last HLS segment recorded, when, and its fMP4 header's address
    this.stopAt = 0;
    this.bytes = 0;
    this.drops = 0;
  }

  requestStop(reason) {
    if (!this.stopReason) this.stopReason = reason;
    this.stopRequested = true;
    if (this.current) this.current();
  }

  done() {
    return this.stopRequested || Date.now() >= this.stopAt;
  }

  setStatus(status, error) {
    db.run('UPDATE recordings SET status = ?, error = ? WHERE id = ?', status, error ?? null, this.id);
    db.changed('recordings');
  }

  async run() {
    const rec0 = db.get('SELECT * FROM recordings WHERE id = ?', this.id);
    if (!rec0 || (rec0.status !== 'scheduled' && rec0.status !== 'recording')) return;
    if (Date.now() >= rec0.stop) {
      this.setStatus('failed', 'Missed: the PC was asleep, off or WiseTV wasn\'t running at the start time');
      return;
    }
    this.stopAt = rec0.stop;
    this.file = rec0.filePath && fs.existsSync(rec0.filePath) ? rec0.filePath : null;
    this.dir = this.file ? path.dirname(this.file) : (settings.recordingRoot || storage.recordingsDir());
    this.fileBase = storage.fileBase(rec0);
    this.info = rec0;
    this.destNote = null;
    this.firstPart = null;
    if (!this.file && settings.recordingRoot && !(await storage.writable(this.dir))) {
      // The chosen folder (a network folder whose PC is off, say) can't be used: record locally instead.
      this.destNote = `Saved in Videos\\WiseTV: couldn't save in ${settings.recordingRoot}.`;
      log.i(`rec folder unavailable id=${this.id} dir=${this.dir}`);
      this.dir = storage.defaultDir();
      fs.mkdirSync(this.dir, { recursive: true });
    }
    if (await storage.freeBytesAsync(this.dir) < storage.MIN_FREE_BYTES) {
      this.setStatus('failed', 'Not enough free space to record');
      return;
    }
    this.bytes = this.file ? fs.statSync(this.file).size : 0;
    const rec = { ...rec0, status: 'recording' };
    db.run('UPDATE recordings SET status = ?, bytes = ?, error = ? WHERE id = ?', 'recording', this.bytes, 'Waiting for a free connection', this.id);
    db.changed('recordings');

    const lease = await connections.acquireRecording(rec, (by) => {
      this.requestStop(`Ended during the extra minutes so “${by.title}” could start`);
    }, () => this.stopRequested);
    if (!lease) {
      await this.finish(this.stopReason || 'There was no free connection while this program was on');
      return;
    }
    this.setStatus('recording', null);
    log.i(`rec start id=${this.id} title=${rec.title} channel=${rec.channelName}`);

    this.hub = relay.hubFor(this.id);
    let ticks = 0;
    let checking = false;
    const ticker = setInterval(() => {
      db.run('UPDATE recordings SET filePath = ?, bytes = ? WHERE id = ?', this.file, this.bytes, this.id);
      db.changed('recordings');
      // Free space: every 3 s on this PC, every minute in a network folder; never blocking the window.
      if (checking || (storage.isNetworkDir(this.dir) && ++ticks % 20 !== 0)) return;
      checking = true;
      storage.freeBytesAsync(this.dir).then((free) => {
        checking = false;
        if (free < storage.MIN_FREE_BYTES) {
          this.requestStop(storage.isNetworkDir(this.dir) ? 'Stopped early: the network folder is full' : 'Stopped early: the disk is full');
        }
      });
    }, 3000);
    let lastError = null;
    try {
      lastError = await this.capture(rec);
    } finally {
      clearInterval(ticker);
      if (this.fd != null) { try { fs.closeSync(this.fd); } catch (_) { /* ignore */ } this.fd = null; }
      relay.remove(this.id);
      connections.release(lease);
    }
    let note = this.stopReason;
    if (!note) {
      if (this.bytes === 0 && lastError) note = `Could not record: ${lastError}`;
      else if (this.drops > 0) note = `The stream dropped ${this.drops} time${this.drops === 1 ? '' : 's'} during this recording`;
    }
    await this.finish(note);
  }

  /** Keeps capturing until the stop time. Returns the last connection error, if any. */
  async capture(rec) {
    let lastError = null;
    let failures = 0;
    while (!this.done()) {
      const before = this.bytes;
      try {
        await this.captureOnce(rec);
      } catch (e) {
        if (!this.done()) lastError = e.message || String(e);
      }
      if (this.done()) break;
      if (this.bytes - before > 512 * 1024) {
        failures = 0;
        this.drops++;
      } else {
        failures++;
      }
      log.i(`rec reconnect id=${this.id} failures=${failures} error=${lastError}`);
      await this.pause(Math.min(30000, 2000 * (failures + 1)));
    }
    return lastError;
  }

  async openStream(url, ua) {
    if (this.stopRequested) throw new Error('stopped');
    try {
      const s = await http.stream(url, { userAgent: ua, connectMs: 20000, idleMs: 20000 });
      this.current = () => s.abort();
      if (this.stopRequested) s.abort();
      return s;
    } catch (e) {
      if (e instanceof http.HttpError) throw new Error(`the stream returned HTTP ${e.status}`);
      throw e;
    }
  }

  async captureOnce(rec) {
    const s = await this.openStream(rec.streamUrl, rec.userAgent);
    const ctype = s.response.headers.get('content-type');
    let first = true;
    let playlistText = null;
    try {
      for await (const chunk of s) {
        if (first) {
          first = false;
          if (hls.isPlaylist(chunk.subarray(0, 16), ctype)) {
            playlistText = chunk;
            continue;
          }
        }
        if (playlistText) {
          playlistText = Buffer.concat([playlistText, chunk]);
          if (playlistText.length > 2 * 1024 * 1024) throw new Error('response too large');
          continue;
        }
        this.write('.ts', chunk);
        if (this.done()) break;
      }
    } finally {
      s.abort();
    }
    if (playlistText) await this.captureHls(s.response.url || rec.streamUrl, playlistText.toString('utf8'), rec.userAgent);
  }

  async fetchBuf(url, ua, cap) {
    const s = await this.openStream(url, ua);
    const parts = [];
    let n = 0;
    try {
      for await (const c of s) {
        parts.push(c);
        n += c.length;
        if (n > cap) throw new Error('response too large');
      }
    } finally {
      s.abort();
    }
    return Buffer.concat(parts);
  }

  /**
   * The segments of an HLS playlist that haven't been recorded yet. Where the recording had got to
   * (`hlsPos`) is kept across reconnects, so a dropped connection neither repeats video nor skips any
   * that the provider still has, and a stream that has ended isn't recorded again and again.
   */
  notYetRecorded(pl) {
    const pos = this.hlsPos;
    const segs = pl.segments;
    if (!segs.length) return [];
    const away = Date.now() - pos.at;
    const behind = pos.seq - segs[segs.length - 1].seq;
    if (pos.seq >= 0 && behind > 0) {
      // An older copy of the playlist (providers have several servers): wait for it to catch up.
      if (behind <= 2 && away < 30000) return [];
      pos.seq = -1; // the provider started its numbering over
    }
    if (pos.seq < 0) return pl.ended ? segs : segs.slice(-START_SEGMENTS);
    if (segs[0].seq <= pos.seq + 1) return segs.filter((x) => x.seq > pos.seq);
    // Nothing that follows on: away longer than the playlist reaches back, or new numbering. Take what
    // the time away accounts for, not all of a playlist that goes back hours.
    let sec = 0;
    let n = 0;
    while (n < segs.length && (n < START_SEGMENTS || sec < away / 1000)) sec += segs[segs.length - ++n].duration || 0;
    return segs.slice(-n);
  }

  async captureHls(startUrl, firstText, ua) {
    let url = startUrl;
    let text = firstText;
    let lastProgress = Date.now();
    const pos = this.hlsPos;
    const keys = new Map();
    while (!this.done()) {
      const body = text != null ? text : (await this.fetchBuf(url, ua, 2 * 1024 * 1024)).toString('utf8');
      text = null;
      const pl = hls.parse(body, url);
      if (pl.master) {
        const best = pl.variants.sort((a, b) => b.bandwidth - a.bandwidth)[0];
        if (!best) throw new Error('the HLS playlist is empty');
        url = best.url;
        continue;
      }
      for (const seg of this.notYetRecorded(pl)) {
        if (this.done()) return;
        const ext = seg.mapUrl ? '.mp4' : '.ts';
        if (seg.mapUrl && seg.mapUrl !== pos.map) {
          const init = await this.fetchBuf(seg.mapUrl, ua, 8 * 1024 * 1024);
          this.hub.header = init;
          this.write(ext, init, false);
          pos.map = seg.mapUrl;
        }
        let data = await this.fetchBuf(seg.url, ua, 96 * 1024 * 1024);
        if (seg.key) {
          if (seg.key.method !== 'AES-128' || !seg.key.uri) throw new Error(`this stream is protected (${seg.key.method}) and can't be recorded`);
          if (!keys.has(seg.key.uri)) keys.set(seg.key.uri, await this.fetchBuf(seg.key.uri, ua, 1024));
          data = hls.decryptAes128(data, keys.get(seg.key.uri), seg.key.iv || hls.sequenceIv(seg.seq));
        }
        this.write(ext, data);
        pos.seq = seg.seq;
        pos.at = Date.now();
        lastProgress = pos.at;
      }
      if (pl.ended) return;
      if (Date.now() - lastProgress > 45000) throw new Error('the stream stopped sending video');
      await this.pause(Math.min(5000, Math.max(1000, pl.targetDuration * 500)));
    }
  }

  write(ext, buf, publish = true) {
    if (this.fd == null) {
      if (!this.file) this.file = this.newFile(this.dir, ext);
      this.fd = fs.openSync(this.file, 'a');
    }
    try {
      fs.writeSync(this.fd, buf);
    } catch (e) {
      this.recoverWrite(ext, buf, e);
    }
    if (publish && this.hub) this.hub.publish(buf);
    this.bytes += buf.length;
  }

  /** Where a new recording file goes: Plex-style (under a temporary .partial name) or the usual name. */
  newFile(dir, ext) {
    if (!settings.plexNames) return path.join(dir, this.fileBase + ext);
    const n = plexNames.forRecording(this.info.title, this.info.subtitle, this.info.programStart);
    const folder = path.join(dir, ...n.folders);
    fs.mkdirSync(folder, { recursive: true });
    return plexNames.partialPath(path.join(folder, n.base + ext), this.id);
  }

  /**
   * A write failed (a network folder dropped out, say). Tries the same file again; if that fails too,
   * the rest of the recording goes to Videos\WiseTV so it isn't lost.
   */
  recoverWrite(ext, buf, err) {
    try { fs.closeSync(this.fd); } catch (_) { /* ignore */ }
    this.fd = null;
    try {
      this.fd = fs.openSync(this.file, 'a');
      fs.writeSync(this.fd, buf);
      return;
    } catch (_) { /* fall through */ }
    if (this.fd != null) { try { fs.closeSync(this.fd); } catch (_) { /* ignore */ } this.fd = null; }
    const local = storage.defaultDir();
    if (path.resolve(path.dirname(this.file)).toLowerCase().startsWith(path.resolve(local).toLowerCase())) throw err;
    log.i(`rec folder lost id=${this.id}: ${err.message}`);
    const when = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    this.destNote = `The folder stopped answering at ${when}; the rest was saved in Videos\\WiseTV.`;
    this.firstPart = this.file;
    fs.mkdirSync(local, { recursive: true });
    this.dir = local;
    this.file = path.join(local, `${this.fileBase} (continued)${ext}`);
    this.fd = fs.openSync(this.file, 'a');
    // An fMP4 stream only plays with its header in front.
    const header = ext === '.mp4' && this.hub ? this.hub.header : null;
    if (header && header !== buf) fs.writeSync(this.fd, header);
    fs.writeSync(this.fd, buf);
  }

  async pause(ms) {
    const end = Date.now() + ms;
    while (!this.done() && Date.now() < end) await sleep(200);
  }

  async finish(note0) {
    const cur = db.get('SELECT * FROM recordings WHERE id = ?', this.id);
    if (!cur) return;
    const note = [this.destNote, note0].filter(Boolean).join(' ') || null;
    // Finished: give Plex-style files their final name (Plex ignores the .partial name until then).
    if (this.firstPart && plexNames.isPartial(this.firstPart)) storage.renameToFree(this.firstPart, plexNames.finalPath(this.firstPart));
    if (this.file && plexNames.isPartial(this.file) && fs.existsSync(this.file) && fs.statSync(this.file).size > 0) {
      this.file = storage.renameToFree(this.file, plexNames.finalPath(this.file));
    }
    const f = this.file;
    const size = f && fs.existsSync(f) ? fs.statSync(f).size : 0;
    if (size > 0) {
      db.run('UPDATE recordings SET status = ?, filePath = ?, bytes = ?, error = NULL, note = ? WHERE id = ?', 'completed', f, size, note ?? null, this.id);
    } else {
      if (f) { try { fs.unlinkSync(f); } catch (_) { /* ignore */ } }
      db.run('UPDATE recordings SET status = ?, filePath = NULL, bytes = 0, error = ? WHERE id = ?', 'failed', note || 'No video was received from the stream', this.id);
    }
    db.changed('recordings');
    log.i(`rec finish id=${this.id} bytes=${size} file=${f ? path.basename(f) : ''} note=${note}`);
    if (this.onFinished) this.onFinished(cur);
  }
}

module.exports = Recorder;
