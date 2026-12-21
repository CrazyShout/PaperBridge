import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Transport } from '../plugin/src/transport.ts';

const identity = { storageNamespace: 'test-space', groupId: '123', attachmentKey: 'ATTACH01' };
const manifest = {
  ...identity,
  schemaVersion: 1,
  zoteroAPIOrigin: 'https://api.zotero.org',
  libraryType: 'group',
  parentItemKey: null,
  manifestRevision: 1,
  contentRevision: 1,
  status: 'ready',
  sha256: 'a'.repeat(64),
  sizeBytes: 100,
  mimeType: 'application/pdf',
};
const listen = async (handler) => {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
};
const transport = (url) => {
  const t = new Transport(
    { Zotero: { getMainWindow: () => ({ AbortController }) }, setTimeout, clearTimeout },
    {
      endpoint: url,
      sessionToken: 'b'.repeat(64),
      maxBytes: 4096,
      expectedUserId: '7',
      groupIds: ['123'],
      storageNamespace: identity.storageNamespace,
    },
  );
  // These tests target the transfer after a successful handshake.
  t.verifiedUntil = Date.now() + 60000;
  return t;
};

test('transport shutdown aborts an already-started response body and refuses new requests', async () => {
  let started,
    requests = 0;
  const incoming = new Promise((resolve) => {
    started = resolve;
  });
  const server = await listen((req, res) => {
    requests++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{');
    started();
  });
  const t = transport(server.url);
  try {
    const pending = t.manifest(identity);
    const rejected = assert.rejects(pending, (e) => e.code === 'plugin_stopped');
    await incoming;
    t.close();
    await rejected;
    await assert.rejects(t.manifest(identity), /plugin_stopped/);
    assert.equal(requests, 1);
  } finally {
    t.close();
    await server.close();
  }
});
test('isolation fault aborts active transfer while allowing a later read request', async () => {
  let started,
    requests = 0;
  const incoming = new Promise((resolve) => {
    started = resolve;
  });
  const server = await listen((req, res) => {
    requests++;
    if (requests === 1) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{');
      started();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          req.url === '/v1/session'
            ? {
                schemaVersion: 1,
                userId: '7',
                storageNamespace: identity.storageNamespace,
                groups: [{ groupId: '123', write: true }],
              }
            : manifest,
        ),
      );
    }
  });
  const t = transport(server.url);
  try {
    const pending = t.manifest(identity),
      rejected = assert.rejects(pending, (e) => e.code === 'transport_failed');
    await incoming;
    t.abortActive();
    await rejected;
    assert.deepEqual(await t.manifest(identity), manifest);
  } finally {
    t.close();
    await server.close();
  }
});
test('redirected requests never forward the service authorization to the second origin', async () => {
  let targetRequests = 0;
  const target = await listen((req, res) => {
    targetRequests++;
    res.end('{}');
  });
  const origin = await listen((req, res) => {
    res.writeHead(302, { Location: target.url });
    res.end();
  });
  const t = transport(origin.url);
  try {
    await assert.rejects(t.manifest(identity));
    assert.equal(targetRequests, 0);
  } finally {
    t.close();
    await origin.close();
    await target.close();
  }
});
for (const wrong of ['user', 'namespace', 'group'])
  test('P3 connection refuses wrong ' + wrong + ' before requesting an attachment', async () => {
    let attachmentRequests = 0;
    const server = await listen((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/v1/session')
        res.end(
          JSON.stringify({
            schemaVersion: 1,
            userId: wrong === 'user' ? '8' : '7',
            storageNamespace: wrong === 'namespace' ? 'another-space' : 'test-space',
            groups: [{ groupId: wrong === 'group' ? '999' : '123', write: true }],
          }),
        );
      else {
        attachmentRequests++;
        res.end(JSON.stringify(manifest));
      }
    });
    const t = new Transport(
      { Zotero: { getMainWindow: () => ({ AbortController }) }, setTimeout, clearTimeout },
      {
        endpoint: server.url,
        sessionToken: 'b'.repeat(64),
        maxBytes: 4096,
        expectedUserId: '7',
        storageNamespace: 'test-space',
        groupIds: ['123'],
      },
    );
    try {
      await assert.rejects(t.manifest(identity));
      assert.equal(attachmentRequests, 0);
    } finally {
      t.close();
      await server.close();
    }
  });

test('forced session check revalidates, and a failed connection drops its cached grant', async () => {
  let grants = 0,
    blocked = false;
  const server = await listen((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/session') {
      grants++;
      res.end(
        JSON.stringify({
          schemaVersion: 1,
          userId: '7',
          storageNamespace: 'test-space',
          groups: [{ groupId: '123', write: true }],
          expiresAt: Date.now() + 60000,
        }),
      );
    } else if (blocked) {
      res.writeHead(401);
      res.end('{}');
    } else res.end(JSON.stringify(manifest));
  });
  const t = new Transport(
    { Zotero: { getMainWindow: () => ({ AbortController }) }, setTimeout, clearTimeout },
    {
      endpoint: server.url,
      sessionToken: 'b'.repeat(64),
      maxBytes: 4096,
      expectedUserId: '7',
      storageNamespace: 'test-space',
      groupIds: ['123'],
    },
  );
  try {
    await Promise.all([t.validateConnection(), t.validateConnection()]);
    assert.equal(grants, 1);
    await t.validateConnection(true);
    assert.equal(grants, 2);
    blocked = true;
    await assert.rejects(t.manifest(identity), /needs_auth/);
    assert.equal(t.session, undefined);
    blocked = false;
    await t.manifest(identity);
    assert.equal(grants, 3);
  } finally {
    t.close();
    await server.close();
  }
});
test('a wrong Content-Length cancels the response without creating a file', async () => {
  const server = await listen((req, res) => {
    res.writeHead(200, { 'Content-Length': '8' });
    res.end('%PDF-1.7');
  });
  const t = transport(server.url);
  try {
    await assert.rejects(t.download(identity, manifest, 'unreachable.pdf'), /invalid_size/);
  } finally {
    t.close();
    await server.close();
  }
});
test('an upstream wait is preserved and untrusted server details are not reflected', async () => {
  let count = 0;
  const server = await listen((_req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '120' });
    res.end(JSON.stringify({ error: count++ ? 'private key value' : 'authorization_backoff' }));
  });
  const t = transport(server.url);
  try {
    await assert.rejects(
      t.manifest(identity),
      (e) => e.code === 'authorization_backoff' && e.retryAfterMs === 120000,
    );
    await assert.rejects(
      t.manifest(identity),
      (e) => e.code === 'transport_failed' && !e.message.includes('private'),
    );
  } finally {
    t.close();
    await server.close();
  }
});

test('progress reflects actual bytes written and a failed disk write cannot report completion', async () => {
  const server = await listen((_req, res) => {
    res.writeHead(200, { 'Content-Length': '100' });
    res.end(Buffer.alloc(100));
  });
  const t = transport(server.url);
  const updates = [];
  let bytes = 0;
  t.h.IOUtils = {
    write: async (_path, value) => {
      bytes += value.length;
    },
  };
  try {
    await t.download(identity, manifest, 'memory', (value) => updates.push([value, bytes]));
    assert.deepEqual(updates.at(-1), [100, 100]);
    bytes = 0;
    updates.length = 0;
    t.h.IOUtils.write = async (_path, value) => {
      if (value.length) throw Error('disk full');
    };
    await assert.rejects(t.download(identity, manifest, 'memory', (value) => updates.push(value)));
    assert.equal(updates.length, 0);
  } finally {
    t.close();
    await server.close();
  }
});

test('indexes reject the wrong group, bad cursors and cross-namespace entries', async () => {
  let page = {
    schemaVersion: 1,
    storageNamespace: 'test-space',
    groupId: '123',
    cursor: 'f'.repeat(24) + '.1',
    more: false,
    entries: [manifest],
  };
  const server = await listen((req, res) =>
    res.end(
      JSON.stringify(
        req.url === '/v1/session'
          ? {
              schemaVersion: 1,
              userId: '7',
              storageNamespace: 'test-space',
              groups: [{ groupId: '123', write: true }],
              publicationIndex: 1,
            }
          : page,
      ),
    ),
  );
  const t = transport(server.url);
  try {
    assert.equal(await t.changes('123', '0'), undefined);
    t.session = { publicationIndex: true };
    assert.deepEqual((await t.changes('123', '0')).entries, [manifest]);
    await assert.rejects(t.changes('123', page.cursor), /invalid_manifest/);
    await assert.rejects(t.changes('999', '0'), /invalid_identity/);
    await assert.rejects(t.changes('123', '0&group=456'), /invalid_identity/);
    page.entries = [manifest, manifest];
    await assert.rejects(t.changes('123', '0'), /invalid_manifest/);
    page.entries = [{ ...manifest, storageNamespace: 'elsewhere' }];
    await assert.rejects(t.changes('123', '0'), /invalid_manifest/);
  } finally {
    t.close();
    await server.close();
  }
});

test('bound downloads avoid an extra handshake and reject a missing server binding before writing', async () => {
  let calls = 0,
    writes = 0,
    echo = true;
  const server = await listen((req, res) => {
    calls++;
    assert.ok(req.url.endsWith('/content'));
    assert.equal(req.headers['x-paperbridge-reader'], '7/test-space');
    if (echo) res.setHeader('X-PaperBridge-Reader', '7/test-space');
    res.setHeader('Content-Length', '100');
    res.end(Buffer.alloc(100));
  });
  const t = transport(server.url);
  t.verifiedUntil = 0;
  t.session = { boundReads: true, groups: [{ groupId: '123', write: true }] };
  t.h.IOUtils = {
    write: async () => {
      writes++;
    },
  };
  try {
    await t.download(identity, manifest, 'fake');
    assert.equal(calls, 1);
    assert.equal(writes, 2);
    echo = false;
    await assert.rejects(t.download(identity, manifest, 'fake'), /account_changed/);
    assert.equal(writes, 2);
    assert.equal(t.session, undefined);
  } finally {
    t.close();
    await server.close();
  }
});

test('small transport chunks coalesce into bounded desktop writes', async () => {
  const { receivePDF } = await import('../plugin/src/transport.ts');
  const bytes = Buffer.alloc(512 * 1024 + 3);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  const writes = [];
  const r = new Response(
    new ReadableStream({
      start(c) {
        for (let offset = 0; offset < bytes.length; offset += 3019)
          c.enqueue(bytes.subarray(offset, offset + 3019));
        c.close();
      },
    }),
    { headers: { 'Content-Length': String(bytes.length) } },
  );
  await receivePDF(
    {
      IOUtils: {
        write: async (_, chunk) => {
          writes.push(Buffer.from(chunk));
        },
      },
    },
    r,
    { ...manifest, sizeBytes: bytes.length },
    'test',
    bytes.length,
  );
  assert.deepEqual(
    writes.map((b) => b.length),
    [0, 262144, 262144, 3],
  );
  assert.deepEqual(Buffer.concat(writes), bytes);
});
