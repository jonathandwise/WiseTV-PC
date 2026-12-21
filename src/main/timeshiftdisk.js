'use strict';
// Keeps live TV's timeshift from filling the disk. mpv writes the channel to a file it only ever adds to:
// what's too old to rewind into isn't taken out, and its size limits count only the index it keeps in
// memory. The file is deleted when the stream is closed, so a big one is dropped by starting the stream
// again: a moment's pause every few hours on one channel, and rewinding begins afresh.
const MB = 1024 * 1024;
const num = (name, usual) => Number(process.env[name]) || usual; // (set by tests)
const FILE_MAX = num('WISETV_TIMESHIFT_MAX_MB', 8192) * MB; // about 3.5 hours at 5 Mbps
const KEEP_FREE = num('WISETV_TIMESHIFT_KEEP_FREE_MB', 2048) * MB;
const WORTH_FREEING = Math.min(256 * MB, FILE_MAX / 4);

/**
 * 'keep' (all is well), 'restart' (open the stream again: the file goes) or 'memory' (stop writing to the
 * disk). Someone who has paused or rewound is never thrown forward to live: that waits until they're back.
 */
function decide({ size, free, atLive, inMemory }) {
  if (inMemory) return atLive && size > WORTH_FREEING ? 'restart' : 'keep';
  if (free < KEEP_FREE) return 'memory';
  return atLive && size > FILE_MAX ? 'restart' : 'keep';
}

/** mpv's settings for timeshift: on disk (the sizes are for the index only), or in memory. */
const limits = (inMemory) => ({
  'cache-on-disk': inMemory ? 'no' : 'yes',
  'demuxer-max-bytes': inMemory ? '512MiB' : '200MiB',
  'demuxer-max-back-bytes': inMemory ? '256MiB' : '200MiB',
});

module.exports = { decide, limits, FILE_MAX, KEEP_FREE };
