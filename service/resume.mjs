import { fail } from './common.mjs';
import { verifyStream } from './spool.mjs';

// Only time spent waiting on the upstream iterator counts. A busy disk,
// slow client or gzip worker must not trigger an extra provider download.
const idleMs = 5000;
const windowMs = 8000;
const minRate = 128 * 1024;
const sampleMs = 1500;
const slowRate = 640 * 1024;
const maxRestarts = 2;
const maxReplay = 2 * 1024 * 1024;
const transient = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE']);

function checkSuffix(response, offset, total, replayLeft) {
  const { statusCode, headers } = response;
  const range = headers['content-range'];
  const partial = statusCode === 206;
  if (partial) {
    if (!offset || range !== 'bytes ' + offset + '-' + (total - 1) + '/' + total)
      throw fail(503, 'cloud_read_failed');
  } else if (statusCode !== 200 || range !== undefined || offset > replayLeft) {
    throw fail(503, 'cloud_read_failed');
  }
  const length = headers['content-length'];
  if ((headers['content-encoding'] ?? 'identity') !== 'identity' ||
      (length !== undefined && length !== String(partial ? total - offset : total)))
    throw fail(503, 'object_corrupt');
  return partial ? 0 : offset;
}

// Offset counts bytes accepted by the one verifier, including any partial
// coalescing block. It never depends on how far the client has read.
async function* continuousBody(first, total, { reopen, signal, setupMs = 0, reserveSlow }) {
  let offset = 0, replayLeft = maxReplay, response = first;
  for (let attempt = 0; ; attempt++) {
    let stalled = false, waited = 0, received = 0;
    let sampleWait = 0, sampleBytes = 0, samples = 0, previous = Infinity;
    try {
      signal.throwIfAborted();
      let skip = checkSuffix(response, offset, total, replayLeft);
      replayLeft -= skip;
      const it = response[Symbol.asyncIterator]();
      for (;;) {
        signal.throwIfAborted();
        const start = performance.now();
        const timer = setTimeout(() => {
          stalled = true;
          response.destroy();
        }, idleMs);
        timer.unref?.();
        let item;
        try {
          item = await it.next();
        } catch (error) {
          if (!stalled && !transient.has(error.code)) throw error;
          break;
        } finally {
          clearTimeout(timer);
        }
        if (stalled) break;
        if (item.done) {
          if (!skip && offset === total && response.complete) return;
          break;
        }
        const chunk = item.value;
        const elapsed = performance.now() - start;
        waited += elapsed;
        received += chunk.length;
        if (skip >= chunk.length) {
          skip -= chunk.length;
        } else {
          const bytes = chunk.subarray(skip);
          skip = 0;
          offset += bytes.length;
          if (offset > total) throw fail(503, 'object_corrupt');
          yield bytes;
        }
        // Never give up a working stream twice, or at an offset we could
        // not replay if this proxy ignores Range. Preserve a hard retry.
        if (attempt || offset > replayLeft) continue;
        const left = total - offset;
        sampleWait += elapsed;
        sampleBytes += chunk.length;
        samples++;
        let slow = false;
        if (sampleWait >= sampleMs) {
          // One isolated pause is not evidence of sustained throttling.
          // Use the faster of two windows and budget for fresh authorization,
          // signing, headers and useful progress on the replacement.
          const rate = samples >= 3 ? sampleBytes * 1000 / sampleWait : Infinity;
          const optimistic = Math.max(previous, rate);
          slow = left >= 1024 * 1024 && optimistic <= slowRate &&
            left * 1000 >= optimistic * Math.max(5000, 2 * (setupMs + 1000));
          previous = rate;
          sampleWait = sampleBytes = samples = 0;
        }
        if (waited >= windowMs) slow ||= received * 1000 < minRate * waited && left >= 256 * 1024;
        if (slow && (!reserveSlow || reserveSlow())) break;
        if (waited >= windowMs) waited = received = 0;
      }
    } finally {
      response.destroy();
    }
    signal.throwIfAborted();
    if (attempt >= maxRestarts || offset >= total) throw fail(503, 'cloud_read_failed');
    response = await reopen(offset);
  }
}

export async function verifiedBody(response, expected, file, onWritten, recovery) {
  const source = recovery
    ? continuousBody(response, expected.sizeBytes, recovery)
    : response;
  await verifyStream(source, expected, file, 'object_corrupt', onWritten);
}
