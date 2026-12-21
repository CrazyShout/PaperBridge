// Optional real OpenList local-driver exercise. No pilot accounts or cloud tokens.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { request } from 'node:http';
import { createReadStream } from 'node:fs';
import assert from 'node:assert/strict';
import { enroll, startService } from '../service/service.mjs';
import { OpenListBackend } from '../service/openlist.mjs';
import { inspectState } from '../service/status.mjs';

const base = path.resolve(process.argv[2]);
if (!/^paperbridge-openlist-[a-zA-Z0-9_-]+$/.test(path.basename(base)))
  throw Error('new private test directory required');
const source = JSON.parse(await readFile(path.join(base, 'fixture.json'), 'utf8'));
if (
  source.mode !== 'local-driver' ||
  !Number.isInteger(source.port) ||
  source.port < 1024 ||
  source.port > 65535
)
  throw Error('local fixture required');
const lowMemory = process.env.PAPERBRIDGE_TEST_LOW_MEMORY === '1';
const boundary = lowMemory && process.env.PAPERBRIDGE_TEST_100 === '1';
const config = {
  lowMemory,
  ...(lowMemory
    ? { maxBytes: boundary ? 104857600 : 33554432, maxSpoolBytes: boundary ? 268435456 : 134217728 }
    : {}),
  stateDir: path.join(base, 'state'),
  storageNamespace: 'local-only-test',
  groups: ['999000001'],
  port: 0,
  openlistOrigin: 'http://127.0.0.1:' + source.port,
  openlistTokenFile: path.join(base, 'local-service-token'),
};
const auth = {
  async inspect(key, g, item, write, parent) {
    assert.equal(g, '999000001');
    const owner = key === 'local-writer-test';
    assert.ok(owner || key === 'local-reader-test');
    return {
      userId: owner ? '1' : '2',
      write: owner,
      metadata: { key: item, version: 1, parentItemKey: parent ?? null, hasOfficialFile: false },
    };
  },
};
const provider = { puts: 0, reads: 0 };
const backend = new OpenListBackend(config, (await readFile(config.openlistTokenFile, 'utf8')).trim(), {
  fetch: async (url, opts) => {
    const p = new URL(url);
    assert.equal(p.origin, config.openlistOrigin);
    if (p.pathname === '/api/fs/put') provider.puts++;
    if (p.pathname.startsWith('/p/')) provider.reads++;
    return fetch(url, opts);
  },
});
if (lowMemory) {
  // node:http streams bypass the JSON fetch hook. Count only completed,
  // verified proxy reads, including the independent publication readback.
  const read = backend.readVerified.bind(backend);
  backend.readVerified = async (...args) => {
    await read(...args);
    provider.reads++;
  };
}
const deps = { authority: auth, backend };
const journal = path.join(base, 'test-sessions.json');
const phase = process.argv[3];
const file = await readFile(fileURLToPath(new URL('fixtures/plain.pdf', import.meta.url)));
// Keep the fixture generator and verifier bounded too. The test client and
// server share a process, so a full response buffer can dominate the budget.
const pad = Buffer.alloc(64 * 1024, 32);
function* makePDF(extra) {
  if (!extra) {
    yield file;
    return;
  }
  const offset = file.indexOf('xref\n');
  assert.ok(offset > 0);
  const tail = file
    .subarray(offset)
    .toString('ascii')
    .replace(/startxref\n\d+/, 'startxref\n' + (offset + extra));
  yield file.subarray(0, offset);
  for (let left = extra; left > 0; left -= pad.length) yield pad.subarray(0, Math.min(left, pad.length));
  yield Buffer.from(tail);
}
async function measure(stream) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of stream) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest('hex') };
}
const cases = [
  ['SMALL001', 0],
  ['LARGE001', 25 * 1024 * 1024],
];
if (boundary) {
  // Moving startxref into a longer decimal range adds digits to the trailer.
  const initial = config.maxBytes - file.length;
  cases[1][1] = initial + config.maxBytes - (await measure(makePDF(initial))).bytes;
  assert.equal((await measure(makePDF(cases[1][1]))).bytes, config.maxBytes);
}
if (phase === 'new') {
  const a = await enroll(config, 'local-writer-test', config.groups, { write: true }, deps);
  const b = await enroll(config, 'local-reader-test', config.groups, { write: false }, deps);
  await writeFile(journal, JSON.stringify({ a, b, ids: cases.map(() => randomUUID()) }), {
    flag: 'wx',
    mode: 0o600,
  });
} else assert.equal(phase, 'restart');
const { a, b, ids } = JSON.parse(await readFile(journal, 'utf8'));
const server = await startService(config, deps);
try {
  const result = { phase, lowMemory, provider, files: [] };
  for (const [n, [item, extra]] of cases.entries()) {
    const endpoint = 'http://127.0.0.1:' + server.port + '/v1/groups/999000001/items/' + item;
    const expected = await measure(makePDF(extra));
    const digest = expected.sha256;
    const put = async () => {
      const r = await fetch(endpoint, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + a.token,
          'Content-Type': 'application/pdf',
          'Content-Length': String(expected.bytes),
          'X-Content-SHA256': digest,
          'X-Operation-ID': ids[n],
        },
        duplex: 'half',
        body: (async function* () {
          yield* makePDF(extra);
        })(),
      });
      const data = await r.json();
      if (r.status !== 200) throw Error('PUT ' + r.status + ' ' + data.error);
      assert.equal(data.sha256, digest);
      return data;
    };
    if (boundary && n === 1) {
      // Send the headers alone. The server must reject the size before reading any data.
      const error = await new Promise((resolve, reject) => {
        const req = request(
          endpoint,
          {
            method: 'PUT',
            headers: {
              Authorization: 'Bearer ' + a.token,
              'Content-Type': 'application/pdf',
              'Content-Length': String(expected.bytes + 1),
              'X-Content-SHA256': digest,
              'X-Operation-ID': randomUUID(),
              Connection: 'close',
            },
          },
          (res) => {
            let body = '';
            res
              .setEncoding('utf8')
              .on('data', (chunk) => (body += chunk))
              .on('end', () => resolve([res.statusCode, body]));
          },
        );
        req.on('error', reject).setTimeout(10000, () => req.destroy(Error('no early rejection')));
        req.end();
      });
      assert.equal(error[0], 413);
      assert.equal(JSON.parse(error[1]).error, 'pdf_over_limit');
      result.oversizeStatus = error[0];
    }
    const r = await put();
    assert.deepEqual(await put(), r);
    const read = await fetch(endpoint + '/content', { headers: { Authorization: 'Bearer ' + b.token } });
    if (read.status !== 200) throw Error('GET ' + read.status + ' ' + (await read.json()).error);
    assert.deepEqual(await measure(read.body), expected);
    const stored = path.join(
      base,
      'objects',
      config.storageNamespace,
      config.groups[0],
      item,
      ids[n],
      'op.pdf',
    );
    assert.deepEqual(await measure(createReadStream(stored)), expected);
    result.files.push(expected);
  }
  assert.equal(provider.puts, phase === 'new' ? 2 : 0);
  assert.equal(provider.reads, phase === 'new' ? 4 : 2);
  const status = await inspectState(config);
  assert.deepEqual(status.issues, []);
  assert.equal(status.staging.bytes, 0);
  assert.equal(status.manifests, 2);
  result.stagingBytes = status.staging.bytes;
  await writeFile(path.join(base, phase + '.json'), JSON.stringify(result, null, 2), {
    flag: 'wx',
    mode: 0o600,
  });
  console.log(JSON.stringify(result));
} finally {
  await server.close();
}
