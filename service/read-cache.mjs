import { verifyStream } from './spool.mjs';
import { fail } from './common.mjs';

// Explicit offsets let a private unlinked descriptor be reused without
// sharing a stream cursor. A checked-out entry has exactly one consumer.
export async function* blocks(file, size) {
  let pos = 0;
  if ((await file.stat()).size !== size) throw fail(503, 'object_corrupt');
  while (pos < size) {
    const b = Buffer.allocUnsafe(Math.min(size - pos, 65536));
    const { bytesRead } = await file.read(b, 0, b.length, pos);
    if (!bytesRead) throw fail(503, 'object_corrupt');
    pos += bytesRead;
    yield b.subarray(0, bytesRead);
  }
}

export class ReadCache {
  constructor(spool, limit = 0, now = () => performance.now()) {
    this.limit = limit;
    this.now = now;
    this.entries = new Map();
    this.bytes = 0;
    this.ttl = 3600000;
    if (limit) spool.evictIdle = () => this.evict();
  }
  eligible(entry) {
    return entry.manifest.sizeBytes <= this.limit;
  }
  key(entry) {
    return entry.object + '#' + entry.manifest.sha256 + '#' + entry.manifest.sizeBytes;
  }
  take(entry) {
    const key = this.key(entry),
      slot = this.entries.get(key);
    if (slot) {
      this.entries.delete(key);
      this.bytes -= slot.size;
      clearTimeout(slot.timer);
    }
    return slot;
  }
  async evict() {
    const entry = this.entries.values().next().value?.entry;
    if (!entry) return 0;
    const slot = this.take(entry);
    await slot.close();
    return slot.size;
  }
  async hit(entry) {
    const slot = this.take(entry);
    if (!slot) return;
    try {
      if (slot.until > this.now()) {
        await verifyStream(blocks(slot.file, slot.size), entry.manifest);
        return slot;
      }
    } catch (error) {
      if (error.code !== 'object_corrupt') {
        await slot.close();
        throw error;
      }
    }
    await slot.close();
  }
  async remember(entry, slot) {
    const key = this.key(entry);
    slot.until ??= this.now() + this.ttl;
    while (this.entries.size && (this.bytes + slot.size > this.limit || this.entries.size >= 32))
      await this.evict();
    if (this.entries.has(key) || slot.until <= this.now() || !this.eligible(entry)) return slot.close();
    slot.entry = entry;
    slot.timer = setTimeout(
      () => {
        if (this.entries.get(key) === slot)
          this.take(entry)
            .close()
            .catch(() => {});
      },
      Math.max(1, slot.until - this.now()),
    );
    slot.timer.unref();
    this.entries.set(key, slot);
    this.bytes += slot.size;
  }
  async close() {
    while (this.entries.size) await this.evict();
  }
}
