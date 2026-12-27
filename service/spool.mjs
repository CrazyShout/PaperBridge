import { validPrefix } from './formats.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, unlink, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { fail, privateFileStat } from './common.mjs';

// One Store writer owns this directory. Existing files, failed candidates and
// in-flight downloads must compete for the same finite disk budget.
export class Spool {
  #tail = Promise.resolve();
  #pending = new Map();
  constructor(config) {
    this.dir = path.join(config.stateDir, 'staging');
    this.limit = config.maxSpoolBytes ?? 536870912;
  }
  async reserve(size, names = []) {
    if (!Number.isSafeInteger(size) || size < 8) throw fail(413, 'invalid_size');
    const admit = async () => {
      let used = 0;
      const ignored = new Set();
      for (const hold of this.#pending.values()) {
        used += hold.size;
        for (const name of hold.names) ignored.add(name);
      }
      for (const name of await readdir(this.dir)) {
        const file = path.join(this.dir, name);
        if (ignored.has(file)) continue;
        let info;
        try {
          info = await lstat(file);
        } catch (e) {
          if (e.code === 'ENOENT') continue;
          throw e;
        }
        if (!info.isFile()) throw fail(500, 'unsafe_staging_entry');
        used += info.size;
      }
      // Idle verified reads yield to uploads and foreground downloads.
      while (used + size > this.limit && this.evictIdle) {
        const reclaimed = await this.evictIdle();
        if (!reclaimed) break;
        used -= reclaimed;
      }
      if (used + size > this.limit) {
        if (this.#pending.size) throw Object.assign(fail(503, 'service_busy'), { retryAfter: 2 });
        throw fail(507, 'staging_full');
      }
      const id = Symbol();
      this.#pending.set(id, { size, names });
      return () => this.#pending.delete(id);
    };
    const job = this.#tail.then(admit, admit);
    this.#tail = job.then(
      () => {},
      () => {},
    );
    return job;
  }
  async openScratch(size) {
    const release = await this.reserve(size);
    let file;
    try {
      const scratch = path.join(this.dir, randomUUID() + '.part');
      file = await open(scratch, 'wx+', 0o600);
      // Private POSIX hosts: an open, unlinked file is reclaimed on any exit.
      await unlink(scratch);
      return {
        file,
        size,
        async close() {
          try {
            await file.close();
          } finally {
            release();
          }
        },
      };
    } catch (error) {
      try {
        await file?.close();
      } finally {
        release();
      }
      if (error.code === 'ENOSPC' || error.code === 'EDQUOT') throw fail(507, 'staging_full');
      throw error;
    }
  }
  async readScratch(size, consume) {
    const slot = await this.openScratch(size);
    try {
      return await consume(slot.file);
    } catch (error) {
      if (error.code === 'ENOSPC' || error.code === 'EDQUOT') throw fail(507, 'staging_full');
      throw error;
    } finally {
      await slot.close();
    }
  }
}

export async function verifyStream(stream, expected, file, code = 'object_corrupt', onWritten) {
  const hash = createHash('sha256');
  let bytes = 0;
  const magic = Buffer.alloc(256);
  // Coalesce fragmented proxy responses. Publish a watermark only after
  // a complete write, even when the final block is short.
  const block = onWritten && file ? Buffer.allocUnsafe(128 * 1024) : null;
  let used = 0;
  for await (const chunk of stream) {
    if (bytes + chunk.length > expected.sizeBytes) throw fail(503, code);
    if (bytes < magic.length) magic.set(chunk.subarray(0, magic.length - bytes), bytes);
    bytes += chunk.length;
    hash.update(chunk);
    if (block) {
      for (let offset = 0; offset < chunk.length;) {
        const n = Math.min(block.length - used, chunk.length - offset);
        block.set(chunk.subarray(offset, offset + n), used);
        offset += n;
        used += n;
        if (used === block.length || (bytes === expected.sizeBytes && offset === chunk.length)) {
          await file.writeFile(block.subarray(0, used));
          used = 0;
          onWritten(bytes - chunk.length + offset);
        }
      }
    } else if (file) await file.writeFile(chunk);
  }
  if (bytes !== expected.sizeBytes || !validPrefix(magic.subarray(0, bytes), expected.mimeType) || hash.digest('hex') !== expected.sha256)
    throw fail(503, code);
}

export async function verifySnapshot(filename, expected) {
  const st = await privateFileStat(filename);
  if (st.size !== expected.sizeBytes) throw fail(503, 'staging_corrupt');
  await verifyStream(createReadStream(filename), expected, undefined, 'staging_corrupt');
}
