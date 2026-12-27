import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { setImmediate as tick } from 'node:timers/promises';
import { compressedBlocks } from '../sealed.mjs';

test('gzip consumes one reusable buffer without racing writes or corrupting bytes', async () => {
  const bytes = randomBytes(5 * 1024 * 1024 + 913);
  const results = [];
  const block = Buffer.allocUnsafe(128 * 1024);
  let took = 0;
  async function* source() {
    for (let offset = 0; offset < bytes.length; offset += block.length) {
      const length = bytes.copy(block, 0, offset, offset + block.length);
      took++;
      yield block.subarray(0, length);
      block.fill(0);
    }
  }
  for await (const chunk of compressedBlocks(source())) {
    if (!results.length) {
      await tick();
      assert.ok(took <= 2);
    }
    results.push(chunk);
    await tick();
  }
  assert.deepEqual(gunzipSync(Buffer.concat(results)), bytes);
});

test('incomplete compressed output cancels a waiting input', { timeout: 2000 }, async () => {
  const waiting = Promise.withResolvers();
  let closed = false;
  async function* source() {
    try {
      yield randomBytes(64 * 1024);
      await waiting.promise;
    } finally { closed = true; }
  }
  let stopCount = 0;
  for await (const _ of compressedBlocks(source(), () => {
    stopCount++;
    waiting.resolve();
  })) break;
  assert.equal(stopCount, 1);
  assert.equal(closed, true);
});

test('a failed scratch read cannot produce a completed gzip stream', { timeout: 2000 }, async () => {
  async function* source() {
    yield Buffer.alloc(512);
    throw Error('scratch failure');
  }
  await assert.rejects(async () => {
    for await (const _ of compressedBlocks(source())) { /* drain */ }
  }, /scratch failure/);
});
