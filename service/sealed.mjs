import { createGzip } from 'node:zlib';
import { createCipheriv, randomBytes } from 'node:crypto';
import { fail } from './common.mjs';
import { pairedOutput } from './paired.mjs';

// One input block is enough. A stream high-water mark alone does not
// guarantee that zlib has finished reading the buffer. Advance the source
// only after the write callback. Consume output concurrently so that a
// slow socket applies backpressure without accumulating input copies.
export async function* compressedBlocks(source, stop = () => {}) {
  const gzip = createGzip({ level: 1, chunkSize: 65536, highWaterMark: 65536 });
  const pump = (async () => {
    try {
      for await (const part of source) {
        if (gzip.destroyed) throw fail(503, 'interrupted');
        await new Promise((resolve, reject) => {
          const closed = () => reject(fail(503, 'interrupted'));
          gzip.once('close', closed);
          gzip.write(part, error => {
            gzip.off('close', closed);
            if (error) reject(error);
            else resolve();
          });
        });
      }
      gzip.end();
    } catch (error) {
      gzip.destroy(error);
    }
  })();
  try {
    for await (const chunk of gzip) yield chunk;
  } finally {
    if (!gzip.readableEnded) stop();
    gzip.destroy();
    await pump;
  }
}

// Only the unlinked scratch file queues data for a slow desktop. The writer
// advances the watermark after each completed write. One positional read and
// one encrypted write can be outstanding, independent of attachment size.
export function sealedRead(res, file, manifest, headers, gzip = false, side) {
  let pair;
  const size = manifest.sizeBytes;
  const iv = randomBytes(12);
  const key = randomBytes(32);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(manifest.sha256, 'hex'));
  let available = 0, stopped = false, wake, error;
  const signal = () => { wake?.(); wake = undefined; };
  const abort = () => { stopped = true; signal(); };
  res.once('close', abort);
  async function* source() {
    const block = Buffer.allocUnsafe(128 * 1024);
    let offset = 0;
    while (offset < size && !stopped) {
      if (available < size && available - offset < block.length) {
        await new Promise(resolve => { wake = resolve; });
        continue;
      }
      const n = Math.min(available - offset, block.length);
      const { bytesRead } = await file.read(block, 0, n, offset);
      if (stopped || res.destroyed) return;
      if (!bytesRead) throw fail(503, 'object_corrupt');
      yield block.subarray(0, bytesRead);
      offset += bytesRead;
    }
    if (stopped || offset !== size) throw fail(503, 'interrupted');
  }
  async function send() {
    const stream = gzip ? compressedBlocks(source(), abort) : source();
    let first = true;
    for await (const data of stream) {
      if (stopped || res.destroyed) throw fail(503, 'interrupted');
      if (first) {
        first = false;
        headers();
        // Use any setup time already spent on the provider. Never delay
        // the first encrypted block waiting for a second connection.
        const socket = typeof side === 'function' ? side() : side;
        if (socket) pair = pairedOutput(res, socket);
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('X-PaperBridge-Sealed', '1');
        if (gzip) res.setHeader('X-PaperBridge-Gzip', '1');
        else res.setHeader('Content-Length', String(size + 72));
      }
      const chunk = cipher.update(data);
      if (pair) {
        await pair.write(chunk);
        continue;
      }
      await new Promise((resolve, reject) => {
        const close = () => reject(fail(503, 'interrupted'));
        res.once('close', close);
        res.write(chunk, err => {
          res.off('close', close);
          if (err) reject(err);
          else resolve();
        });
      });
    }
    if (first || stopped || cipher.final().length) throw fail(503, 'interrupted');
  }
  const done = send().catch(e => { error = e; });
  return {
    written(n) {
      if (error) throw error;
      if (stopped || n < available || n > size) throw fail(503, 'interrupted');
      available = n;
      signal();
    },
    async finish(timings, checkSession, recheck) {
      if (available !== size) throw fail(503, 'object_corrupt');
      const checked = performance.now();
      await done;
      if (error) throw error;
      if (stopped || res.destroyed) throw fail(503, 'interrupted');
      // The caller has verified every byte and rechecked live access.
      // Check local revocation again after network backpressure, synchronously
      // with releasing the only copy of the key sent over the private tunnel.
      if (performance.now() - checked > 5000) {
        const start = performance.now();
        await recheck();
        timings[2] += performance.now() - start;
      }
      const times = Buffer.alloc(12);
      timings.forEach((ms, i) => times.writeUInt32BE(Math.round(ms), i * 4));
      checkSession();
      const trailer = Buffer.concat([iv, cipher.getAuthTag(), times, key]);
      if (pair) pair.finish(trailer);
      else res.end(trailer);
    },
    async close() {
      pair?.cancel();
      if (res.headersSent && !res.writableEnded) res.destroy();
      abort();
      key.fill(0);
      await done;
      res.off('close', abort);
    },
  };
}
