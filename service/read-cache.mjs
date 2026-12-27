import { verifyStream } from './spool.mjs';
import { fail } from './common.mjs';

// Explicit offsets let a private unlinked descriptor be reused without
// sharing a stream cursor. A checked-out entry has exactly one consumer.
export async function* blocks(file, size, reuse = false) {
  // Verified-only consumers finish with each chunk before asking for another.
  const scratch = reuse ? Buffer.allocUnsafe(Math.min(size, 256 * 1024)) : null;
  let pos = 0;
  if ((await file.stat()).size !== size) throw fail(503, 'object_corrupt');
  while (pos < size) {
    const b = scratch ?? Buffer.allocUnsafe(Math.min(size - pos, 65536));
    const { bytesRead } = await file.read(b, 0, Math.min(size - pos, b.length), pos);
    if (!bytesRead) throw fail(503, 'object_corrupt');
    pos += bytesRead;
    yield b.subarray(0, bytesRead);
  }
}

export class ReadCache {
  constructor(spool, limit = 0, now = () => performance.now(), budget, cool) {
    this.limit = limit;
    this.budget = budget;
    this.cool = cool;
    this.target = limit;
    this.evictions = 0;
    this.cooled = 0;
    this.now = now;
    this.entries = new Map();
    this.bytes = 0;
    this.ttl = 3600000;
    if (limit) spool.evictIdle = () => this.evict();
  }
  eligible(entry) {
    return entry.manifest.sizeBytes <= this.limit;
  }
  // Busy descriptors have already been removed by take(). Never close or
  // replace them on a pressure tick. Reserve the spool charge until close.
  async rebalance() {
    if (!this.budget) return;
    this.target = this.budget.refresh();
    while (this.bytes > this.target && this.entries.size) {
      if (!await this.evict()) break;
      this.evictions++;
    }
  }
  // Check residency without taking the descriptor or changing LRU order.
  resident(entry) {
    const slot = this.entries.get(this.key(entry));
    return !!slot && slot.until > this.now();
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
        await verifyStream(blocks(slot.file, slot.size, true), entry.manifest);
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
  // Rehashing a large idle file can briefly repopulate its clean pages.
  // Only while the verified descriptor is exclusively held between reads
  // may we ask the kernel to release them. No data or reservation changes.
  async coolVerified(slot) {
    if (!this.cool || !this.budget || this.budget.level >= 2 || slot.size < 8 * 1048576) return;
    const room = this.budget.availableNow();
    if (room < 18 * 1048576 || room >= 30 * 1048576) return;
    try {
      if (await this.cool(slot.file)) this.cooled++;
    } catch { /* A failed hint has no bearing on integrity or access. */ }
  }
  async remember(entry, slot) {
    const key = this.key(entry);
    slot.until ??= this.now() + this.ttl;
    // A single oversize return must not empty a useful smaller cache.
    if (!this.eligible(entry) || slot.until <= this.now()) return slot.close();
    if (this.budget) {
      await this.rebalance();
      if (this.cool && slot.size >= 256 * 1024 && this.budget.room < 80 * 1024 * 1024 &&
          this.budget.room >= 10 * 1024 * 1024 && slot.size <= this.target) {
        try {
          if (await this.cool(slot.file)) this.cooled++;
        } catch { /* A failed page hint never invalidates verified data. */ }
        await this.rebalance();
      }
    }
    if (slot.size > this.target) return slot.close();
    while (this.entries.size && slot.size <= this.target &&
        (this.bytes + slot.size > this.target || this.entries.size >= 32))
      await this.evict();
    if (this.entries.has(key) || slot.until <= this.now() || slot.size > this.target) return slot.close();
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
