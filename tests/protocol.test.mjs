import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import { startFixtureServer } from '../scripts/fixture-server.mjs';
const pdf = await readFile(new URL('./fixtures/plain.pdf', import.meta.url));
const different = await readFile(new URL('./fixtures/different.pdf', import.meta.url));
test('P1 local transport identity, integrity, concurrency, auth, and restart', async t => {
  const token = randomBytes(32).toString('hex'), readToken = randomBytes(32).toString('hex');
  const root = await mkdtemp(join(tmpdir(), 'zgcs-protocol-'));
  const config = { root, storageNamespace: 'deployment-test', maxBytes: 4096,
    sessions: [{ token, id: 'fixture-A', groups: ['123'], write: true }, { token: readToken, id: 'fixture-B', groups: ['123'], write: false }] };
  let service = await startFixtureServer(config);
  const request = (suffix = '', method = 'GET', data, op = randomUUID(), useToken = token, sha) => fetch(`http://127.0.0.1:${service.port}/v1/groups/123/items/ABCD1234${suffix}`, {
    method, headers: { Authorization: `Bearer ${useToken}`, ...(data ? { 'Content-Type': 'application/pdf', 'Content-Length': String(data.length), 'X-Operation-ID': op,
      'X-Content-SHA256': sha || createHash('sha256').update(data).digest('hex') } : {}) }, body: data });
  try {
    await t.test('absent metadata is not mistaken for permission or deletion', async () => assert.equal((await request()).status, 404));
    await t.test('unauthorized token and read-only publisher rejected', async () => {
      assert.equal((await request('', 'GET', undefined, randomUUID(), 'bad')).status, 401);
      assert.equal((await request('', 'PUT', pdf, randomUUID(), readToken)).status, 403);
    });
    await t.test('bad digest does not publish', async () => {
      assert.equal((await request('', 'PUT', pdf, randomUUID(), token, '0'.repeat(64))).status, 422);
      assert.equal((await request()).status, 404);
    });
    const op = randomUUID(); let first;
    await t.test('concurrent equal bytes produce one immutable manifest', async () => {
      const responses = await Promise.all([request('', 'PUT', pdf, op), request('', 'PUT', pdf, op)]);
      assert.deepEqual(responses.map(r => r.status), [200, 200]);
      first = await responses[0].json(); assert.deepEqual(first, await responses[1].json());
      assert.equal((await readdir(join(root, 'manifests'))).filter(x => x.endsWith('.json')).length, 1);
    });
    await t.test('read-only member can download byte-identical PDF', async () => {
      const r = await request('/content', 'GET', undefined, randomUUID(), readToken);
      assert.equal(r.status, 200); assert.deepEqual(Buffer.from(await r.arrayBuffer()), pdf);
    });
    await t.test('different bytes conflict, retain both objects, preserve original', async () => {
      assert.equal((await request('', 'PUT', different)).status, 409);
      assert.equal((await readdir(join(root, 'objects'))).length, 2);
      assert.deepEqual(await (await request()).json(), first);
    });
    await t.test('operation reuse cannot change payload', async () => assert.equal((await request('', 'PUT', different, op)).status, 409));
    await t.test('restart and lost response retry return original commit', async () => {
      config.dropNextCommitResponse = true;
      await assert.rejects(request('', 'PUT', pdf, op));
      await service.close(); service = await startFixtureServer(config);
      assert.deepEqual(await (await request('', 'PUT', pdf, op)).json(), first);
    });
    await t.test('split PDF signature across network chunks remains valid', async () => {
      const chunks = [];
      await new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port: service.port, path: '/v1/groups/123/items/ABCD1234', method: 'PUT',
          headers: { Authorization: `Bearer ${token}`, 'Content-Length': pdf.length, 'X-Operation-ID': randomUUID(),
            'X-Content-SHA256': createHash('sha256').update(pdf).digest('hex') } }, res => {
          res.resume(); res.on('end', () => { try { assert.equal(res.statusCode, 200); resolve(); } catch (e) { reject(e); } });
        });
        config.onUploadChunk = ({ received }) => {
          chunks.push(received);
          if (received === 1) req.end(pdf.subarray(1));
        };
        req.on('error', reject); req.write(pdf.subarray(0, 1));
      });
      delete config.onUploadChunk; assert.equal(chunks[0], 1);
    });
    await t.test('abort after server receives partial PDF never publishes ready', async () => {
      let processed = false;
      await new Promise(resolve => {
        const req = http.request({ hostname: '127.0.0.1', port: service.port, path: '/v1/groups/123/items/TRUNC001', method: 'PUT',
          headers: { Authorization: `Bearer ${token}`, 'Content-Length': pdf.length, 'X-Operation-ID': randomUUID(),
            'X-Content-SHA256': createHash('sha256').update(pdf).digest('hex') } });
        config.onUploadChunk = ({ attachmentKey, received }) => {
          if (attachmentKey === 'TRUNC001' && received > 0) { processed = true; req.destroy(); }
        };
        req.on('error', () => {}); req.on('close', resolve); req.write(pdf.subarray(0, 100));
      });
      await service.drain(); delete config.onUploadChunk;
      assert.equal(processed, true);
      const r = await fetch(`http://127.0.0.1:${service.port}/v1/groups/123/items/TRUNC001`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(r.status, 404);
    });
    await t.test('oversize and traversal fail without another ready manifest', async () => {
      assert.equal((await request('', 'PUT', Buffer.alloc(5000))).status, 413);
      assert.equal((await request('/%2e%2e/content')).status, 400);
      assert.equal((await readdir(join(root, 'manifests'))).filter(x => x.endsWith('.json')).length, 1);
    });
  } finally { await service.close(); }
});
