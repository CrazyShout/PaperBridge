import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createCipheriv, randomBytes } from 'node:crypto';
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

test('sealed desktop transport authenticates the entire response before writing', async () => {
  const pdf = Buffer.alloc(145670, 35);
  const m = {...manifest, sizeBytes: pdf.length};
  const key = randomBytes(32), iv = randomBytes(12);
  const enc = createCipheriv('aes-256-gcm', key, iv);
  enc.setAAD(Buffer.from(m.sha256,'hex'));
  const wire = Buffer.concat([enc.update(pdf), enc.final(), iv, enc.getAuthTag(), Buffer.alloc(12), key]);
  let mode = 'ok';
  const server = await listen((req,res) => {
    res.setHeader('X-PaperBridge-Reader', '7/test-space');
    if (mode === 'legacy') return res.end(pdf);
    res.setHeader('X-PaperBridge-Sealed', '1');
    const body = Buffer.from(wire);
    if (mode === 'tamper') body[0] ^= 1;
    if (mode === 'short') return res.end(body.subarray(0, pdf.length));
    res.end(body);
  });
  const t = transport(server.url);
  const writes = [];
  t.h.IOUtils = {write:async (_, b) => writes.push(Buffer.from(b))};
  t.h.Zotero.getMainWindow = () => globalThis;
  t.config.maxBytes = 16 * 1024 * 1024;
  t.session = { boundReads: true, sealedReads: true };
  try {
    await t.download(identity, m, 'temp');
    assert.deepEqual(writes,[pdf]);
    mode = 'short';
    await assert.rejects(t.download(identity,m,'temp'),/invalid_size/);
    mode = 'tamper';
    await assert.rejects(t.download(identity,m,'temp'),/object_corrupt/);
    mode = 'ok';
    await assert.rejects(t.download(identity,{...m,sha256:'b'.repeat(64)},'temp'),/object_corrupt/);
    t.session.sealedReads = false;
    await assert.rejects(t.download(identity,m,'temp'),/invalid_metadata/);
    assert.equal(writes.length,1);
    mode = 'legacy';
    await t.download(identity, m, 'temp');
    assert.deepEqual(Buffer.concat(writes.slice(1)),pdf);
  } finally {
    t.close();
    await server.close();
  }
});

test('Windows negotiates gzip only with compatible peers and bounds authenticated decompression', async () => {
  const {gzipSync} = await import('node:zlib');
  const pdf = Buffer.alloc(258012,66);
  const m = {...manifest,sizeBytes:pdf.length};
  let mode='ok';
  const server=await listen((req,res)=>{
    res.setHeader('X-PaperBridge-Reader','7/test-space');
    res.setHeader('X-PaperBridge-Gzip','1');
    const data = gzipSync(mode==='long'?Buffer.concat([pdf,Buffer.of(1)]):pdf);
    if (mode==='hit') {
      res.setHeader('X-PaperBridge-Cache','hit');
      res.setHeader('Content-Encoding','gzip');
      res.write(data);res.end();return;
    }
    res.setHeader('X-PaperBridge-Sealed','1');
    const key = randomBytes(32), iv = randomBytes(12);
    const enc = createCipheriv('aes-256-gcm',key,iv);
    enc.setAAD(Buffer.from(m.sha256,'hex'));
    const wire = Buffer.concat([enc.update(data), enc.final(), iv, enc.getAuthTag(), Buffer.alloc(12), key]);
    if(mode==='bad')wire[0]^=1;
    res.write(wire);res.end();
  });
  const t = transport(server.url);
  const writes=[];
  t.h.IOUtils={write:async(_,b)=>writes.push(Buffer.from(b))};
  t.h.Services={appinfo:{OS:'WINNT'}};
  t.h.Zotero.getMainWindow=()=>globalThis;
  t.config.maxBytes=16777216;
  t.session={boundReads:true,sealedReads:true,gzipReads:true};
  try {
    await t.download(identity,m,'memory');
    assert.deepEqual(Buffer.concat(writes),pdf);
    writes.length=0;
    mode='hit';
    await t.download(identity,m,'memory');
    assert.deepEqual(Buffer.concat(writes),pdf);
    writes.length=0;
    mode='bad';
    await assert.rejects(t.download(identity,m,'memory'),/object_corrupt/);
    assert.equal(writes.length,0);
    mode='long';
    await assert.rejects(t.download(identity,m,'memory'),/invalid_size/);
    assert.ok(Buffer.concat(writes).length <= pdf.length);
    mode='ok';
    t.session.gzipReads=false;
    await assert.rejects(t.download(identity,m,'memory'),/invalid_metadata/);
  } finally { t.close();await server.close(); }
});

test('paired streams reconstruct bounded ciphertext across arbitrary chunk and trailer boundaries',async()=>{
  const {receivePair}=await import('../plugin/src/paired.ts');
  const response=(b)=>new Response(new ReadableStream({
    start(c){for(let i=0;i<b.length;i+=37)c.enqueue(b.subarray(i,i+37));c.close();}
  }));
  for(const size of [1,100,65535,65536,65537,131072,301123]){
    const body=randomBytes(size);
    const trailer=randomBytes(72);
    const chunks=[[],[]];
    for(let i=0;i<body.length;i+=65536)chunks[(i>>16)%2].push(body.subarray(i,i+65536));
    const dest=new Uint8Array(size+72);
    const first=Buffer.concat([...chunks[0],trailer]), second=Buffer.concat([Buffer.alloc(1024),...chunks[1]]);
    const n=await receivePair(response(first),response(second),dest,()=>{});
    assert.equal(n,size+72);
    assert.deepEqual(Buffer.from(dest),Buffer.concat([body,trailer]));
    await assert.rejects(receivePair(response(first),response(second),new Uint8Array(size+71),()=>{}),/invalid_size/);
  }
  await assert.rejects(receivePair(response(randomBytes(74)),response(Buffer.alloc(1025)),new Uint8Array(100000),()=>{}),/incomplete_download/);
  await assert.rejects(receivePair(response(randomBytes(74)),response(Buffer.of(1)),new Uint8Array(100000),()=>{}),/invalid_metadata/);
});
test('three lanes handle partial stripes and reject an incomplete or corrupt auxiliary preamble',async()=>{
  const {receivePair}=await import('../plugin/src/paired.ts');
  for (const size of [1,65537,131073,196608,483725]) {
    const data=randomBytes(size), trailer=randomBytes(72), lanes=[[],[Buffer.alloc(1024)],[Buffer.alloc(1024)]];
    for(let i=0;i<size;i+=65536)lanes[(i>>16)%3].push(data.subarray(i,i+65536));
    lanes[0].push(trailer);
    const [a,b,c]=lanes.map(l=>Buffer.concat(l)), target=new Uint8Array(size+72);
    const get=(v)=>receivePair(new Response(a),new Response(b),target,()=>{},new Response(v));
    assert.equal(await get(c),size+72);
    assert.deepEqual(Buffer.from(target),Buffer.concat([data,trailer]));
    await assert.rejects(get(Buffer.of(1)),/invalid_metadata/);
    await assert.rejects(get(c.subarray(0,1023)),/incomplete_download/);
  }
});
test('member upload history validates author, timestamps, page bounds and group before display',async()=>{
  const t=transport('http://127.0.0.1:30000/');
  t.config.daily=true;
  const item={userId:'8',attachmentKey:'FILE0001',sizeBytes:100,at:null,mimeType:'application/pdf'};
  const page={groupId:'123',uploads:[item],next:7};
  let calls=0;
  t.request=async(url,opts,consume)=>{
    calls++;
    assert.match(url,/groups\/123\/uploads\?before=9$/);
    return consume(Response.json(page));
  };
  t.session={membership:{groupId:'123',role:'member'}};
  await assert.rejects(t.uploads('123',9),/permission_denied/);
  t.session.activityFeed=true;
  await assert.rejects(t.uploads('456',9),/permission_denied/);
  assert.equal(calls,0);
  assert.deepEqual(await t.uploads('123',9),{uploads:[item],next:7});
  page.next=9;
  await assert.rejects(t.uploads('123',9),/invalid_metadata/);
  page.next=null;
  for(const change of [{userId:'name'},{at:-1},{attachmentKey:'../file'},{sizeBytes:'10'}]){
    page.uploads=[{...item,...change}];
    await assert.rejects(t.uploads('123',9),/invalid_metadata/);
  }
  t.close();
});
test('third lane never cold starts from begin or sends an offer without a lease',async t=>{
  const {PairLink}=await import('../plugin/src/paired.ts');
  t.mock.timers.enable({apis:['setTimeout','Date'],now:200000});
  const h={setTimeout,clearTimeout,Zotero:{getMainWindow:()=>globalThis,Users:{getCurrentUserID:()=>7}}};
  const wait=Promise.withResolvers();
  let opens=0;
  const link=new PairLink(h,{daily:true,expectedUserId:'7',relay:{localPort:30000,remotePort:31000}},c=>{
    assert.equal(c.endpoint,'http://127.0.0.1:30002/');
    return {ensure:()=>{opens++;return wait.promise},close:async()=>{}};
  },2);
  assert.equal(link.begin(9000000),undefined);
  assert.equal(link.begin(9000000,Date.now()+10000),undefined);
  link.sample(1024*1024,700);
  t.mock.timers.tick(2700);
  assert.equal(link.readyForBoost,false);
  assert.equal(link.begin(9000000),undefined);
  assert.equal(opens,1);
  wait.resolve();
  await new Promise(r=>setImmediate(r));
  assert.ok(link.readyForBoost);
  assert.equal(link.begin(9000000),undefined);
  assert.equal(link.begin(9000000,Date.now()),undefined);
  t.mock.timers.tick(8001);
  assert.equal(link.readyForBoost,false);
  link.close();
});

for (const behavior of ['ready','discard','expired','aborted','switch','failed','busy']) {
  test('an already warming third forward uses only its pinned handshake: '+behavior, async t=>{
    const {PairLink}=await import('../plugin/src/paired.ts');
    t.mock.timers.enable({apis:['setTimeout','Date'],now:200000});
    let user=7, opened=0, offers=0, closed=0;
    const h={setTimeout,clearTimeout,Zotero:{getMainWindow:()=>globalThis,Users:{getCurrentUserID:()=>user}}};
    const wait=Promise.withResolvers();
    const link=new PairLink(h,{daily:true,expectedUserId:'7',relay:{localPort:30000,remotePort:31000}},c=>{
      assert.equal(c.endpoint,'http://127.0.0.1:30002/');
      return {ensure:()=>{opened++;return wait.promise;},close:async()=>{closed++;}};
    },2);
    t.after(()=>link.close());
    t.mock.method(globalThis,'fetch',async(url,config)=>{
      assert.equal(url,'http://127.0.0.1:30002/v1/paired');
      offers++;
      if (behavior==='busy') return new Response('',{status:503});
      return new Response(new Uint8Array(1024), {headers:{'X-PaperBridge-Pair':config.headers['X-PaperBridge-Pair']}});
    });
    link.sample(1048576,700);
    const lease=Date.now()+3000;
    assert.equal(link.begin(4000000,lease),undefined);
    const pending=link.begin(5042420,lease);
    assert.ok(pending);
    assert.equal(link.begin(5042420,lease),undefined);
    assert.equal(offers,0);
    assert.equal(opened,1);
    if (behavior==='discard') pending.discard();
    if (behavior==='expired') t.mock.timers.tick(3001);
    if (behavior==='aborted') link.abort();
    if (behavior==='switch') user=8;
    if (behavior==='failed') wait.reject(Error('pinned handshake failed'));
    else wait.resolve();
    const result=await pending.ready;
    assert.equal(offers,behavior==='ready'||behavior==='busy'?1:0);
    assert.equal(!!result,behavior==='ready');
    result?.cancel();
    if (behavior==='busy') {
      assert.equal(link.retryAt-Date.now(),3000);
      assert.ok(link.readyForBoost);
      assert.equal(link.begin(5042420,Date.now()+4000),undefined);
    }
    if (behavior==='failed') assert.equal(link.retryAt-Date.now(),60000);
    link.close();
    assert.equal(closed,1);
  });
}
test('active slow samples renew one idle listener, fast paths and silence do not',async t=>{
  const {PairLink}=await import('../plugin/src/paired.ts');
  t.mock.timers.enable({apis:['setTimeout','Date'],now:200000});
  let opens=0;
  const h={setTimeout,clearTimeout,Zotero:{getMainWindow:()=>globalThis,Users:{getCurrentUserID:()=>7}}};
  const link=new PairLink(h,{daily:true,expectedUserId:'7',relay:{localPort:30000,remotePort:31000}},()=>{
    return {ensure:async()=>{opens++;},close:async()=>{}};
  },2);
  link.sample(1048576,700);
  await link.opening;
  t.mock.timers.tick(7400);
  link.sample(1048576,600);
  t.mock.timers.tick(2300);
  assert.equal(opens,1);
  assert.ok(link.readyForBoost);
  link.sample(2097152,400);
  assert.equal(link.begin(5042420,Date.now()+1000),undefined);
  t.mock.timers.tick(5701);
  assert.equal(link.readyForBoost,false);
  link.close();
});

test('slow storage, slow cloud and absent grants do not warm another SSH connection', async t=>{
  let now=200000;
  t.mock.method(Date,'now',()=>now);
  for (const mode of ['disk','cloud','absent','other request','hit']) {
    const client=transport('http://127.0.0.1:30000/');
    const data=Buffer.alloc(1466863,5);
    client.config.maxBytes=16777216;
    client.h.Services={appinfo:{OS:'WINNT'}};
    client.h.Zotero.getMainWindow=()=>globalThis;
    client.h.IOUtils={write:async()=>{if(mode==='disk') now+=1250;}};
    client.session={boundReads:true,sealedReads:true,gzipReads:true,pairedReads:true};
    const samples=[];
    client.pair={begin(){},readyForBoost:true,sample(){},abort(){},close(){}};
    client.third={sample:(bytes,ms)=>samples.push([bytes,ms]),abort(){},close(){}};
    if(mode==='other request')client.active.add(new AbortController());
    client.request=async(url,opts,consume)=>{
      const stream=new ReadableStream({pull(controller){
        now+=mode==='disk'?0:3500;
        controller.enqueue(data);
        controller.close();
      }},{highWaterMark:0});
      assert.equal(!!opts.headers['X-PaperBridge-Boost'],mode!=='other request');
      await consume(new Response(stream,{headers:{
        'X-PaperBridge-Reader':'7/test-space','Content-Length':String(data.length),
        'X-PaperBridge-Cache':mode==='cloud'?'miss':'hit',
        ...mode==='absent'?{}:{'X-PaperBridge-Boost':'1'},
      }}));
    };
    await client.download(identity,{...manifest,sizeBytes:data.length},'memory');
    assert.deepEqual(samples,mode==='hit'?[[data.length,3500]]:[],mode);
    client.close();
  }
});

test('only a live slow sample can wake the third lane after the second listener becomes ready',async t=>{
  for (const cancel of [false,true]) {
    const client=transport('http://127.0.0.1:30000/');
    const data=Buffer.alloc(1466863,5);
    client.config.maxBytes=16777216;
    client.h.Services={appinfo:{OS:'WINNT'}};
    client.h.Zotero.getMainWindow=()=>globalThis;
    client.h.IOUtils={write:async()=>{}};
    client.session={boundReads:true,sealedReads:true,gzipReads:true,pairedReads:true};
    const warm=Promise.withResolvers();
    const samples=[];
    let now=10000;
    const clock=t.mock.method(Date,'now',()=>now);
    client.pair={begin(){},readyForBoost:false,opening:warm.promise,sample(){},abort(){},close(){}};
    client.third={sample:(...v)=>samples.push(v),abort(){},close(){}};
    client.request=async(url,opts,consume)=>{
      // Deliver on demand. A prefetched chunk during the initial empty
      // file creation is deliberately excluded from the speed estimate.
      const stream=new ReadableStream({pull(controller){
        now+=900;
        controller.enqueue(data);
        controller.close();
      }}, {highWaterMark:0});
      await consume(new Response(stream,{headers:{
        'X-PaperBridge-Reader':'7/test-space','X-PaperBridge-Boost':'1','Content-Length':String(data.length),
      }}));
    };
    await client.download(identity,{...manifest,sizeBytes:data.length},'memory');
    assert.equal(samples.length,0);
    if(cancel) client.abortActive();
    client.pair.readyForBoost=true;
    warm.resolve();
    await new Promise(r=>setImmediate(r));
    assert.equal(samples.length,cancel?0:1);
    clock.mock.restore();
    client.close();
  }
});

test('failed auxiliary listener never gets a bearer or blocks ordinary downloads',async()=>{
  const {PairLink}=await import('../plugin/src/paired.ts');
  let attempts=0;
  const host={setTimeout,clearTimeout,Zotero:{getMainWindow:()=>globalThis,Users:{getCurrentUserID:()=>7}}};
  const link=new PairLink(host,{daily:true,expectedUserId:'7',relay:{localPort:30000,remotePort:31000}},c=>{
    assert.equal(c.endpoint,'http://127.0.0.1:30001/');
    return {ensure:async()=>{attempts++;throw Error('port busy')},close:async()=>{}};
  });
  assert.equal(link.begin(3145728),undefined);
  assert.equal(attempts,0);
  assert.equal(await link.begin(4194304).ready,undefined);
  assert.equal(link.begin(4194304),undefined);
  assert.equal(attempts,1);
  link.close();
});

test('aborting during the concurrent connection handshake cancels both before sending', async ctx=>{
  const t=transport('http://127.0.0.1:30000/');
  t.config.maxBytes=16777216;
  t.h.Services={appinfo:{OS:'WINNT'}};
  t.h.Zotero.getMainWindow=()=>globalThis;
  t.session={boundReads:true,sealedReads:true,gzipReads:true,pairedReads:true};
  const gate=Promise.withResolvers();
  let sent=false;
  ctx.mock.method(globalThis,'fetch',async()=>{sent=true;throw Error('unexpected request')});
  t.pair={begin:()=>({id:'a'.repeat(32),ready:gate.promise}),abort:()=>gate.resolve(),close:()=>{}};
  t.h.Zotero.Users={getCurrentUserID:()=>7};
  t.beforeRequest=()=>gate.promise;
  const job=t.download(identity,{...manifest,sizeBytes:4194304},'memory');
  t.abortActive();
  await assert.rejects(job,/transport_failed/);
  assert.equal(sent,false);
  t.close();
});

test('warm SSH only on slow foreground transfers, suppress fast paths and bound idle lifetime',async ctx=>{
  const {PairLink}=await import('../plugin/src/paired.ts');
  ctx.mock.timers.enable({apis:['setTimeout','Date'],now:200000});
  const host={setTimeout,clearTimeout,Zotero:{getMainWindow:()=>globalThis,Users:{getCurrentUserID:()=>7}}};
  let starts=0,closed=0;
  const link=new PairLink(host,{expectedUserId:'7',daily:true,relay:{localPort:32000,remotePort:32010}},
    ()=>({ensure:async()=>{starts++},close:async()=>{closed++}}));
  link.sample(1024*1024,150);
  assert.equal(link.begin(9000000),undefined);
  link.sample(20000,800);
  assert.equal(starts,0);
  link.sample(1048576,800);
  link.sample(1048576,900);
  await new Promise(r=>setImmediate(r));
  assert.equal(starts,1);
  ctx.mock.timers.tick(15001);
  assert.equal(closed,1);
  assert.equal(link.begin(3300000),undefined);
  link.sample(1048576,800);
  link.abort();
  assert.equal(closed,2);
  link.close();
  link.sample(1048576,1000);
  assert.equal(starts,2);
});

test('a slow side never delays single-channel content, including late offer cleanup',async()=>{
  const t=transport('http://127.0.0.1:30000/');
  const data=Buffer.alloc(4194304,5);
  t.config.maxBytes=16777216;
  t.h.Services={appinfo:{OS:'WINNT'}};
  t.h.Zotero.getMainWindow=()=>globalThis;
  t.h.IOUtils={write:async()=>{}};
  t.session={boundReads:true,sealedReads:true,gzipReads:true,pairedReads:true};
  const gate=Promise.withResolvers();
  let released=0;
  const id='f'.repeat(32);
  t.pair={begin:()=>({id,ready:gate.promise}),sample(){},abort(){},close(){}};
  t.request=async(url,opts,consume)=>{
    assert.equal(opts.headers['X-PaperBridge-Pair'],id);
    await consume(new Response(data,{headers:{'Content-Length':String(data.length),'X-PaperBridge-Reader':'7/test-space'}}));
  };
  await t.download(identity,{...manifest,sizeBytes:data.length},'memory');
  gate.resolve({cancel(){released++}});
  await new Promise(r=>setImmediate(r));
  assert.equal(released,1);
  t.close();
});

test('426 survives a cached read session and clears only after a fresh successful handshake',async()=>{
  const events=[],headers=[];
  let mode='warn';
  const session={schemaVersion:1,userId:'7',storageNamespace:'test-space',groups:[{groupId:'123',write:true}],
    boundReads:1,publicationIndex:1,activityFeed:1,membership:{groupId:'123',deviceId:'a'.repeat(36),role:'member'}};
  const fixture=await listen((req,res)=>{
    headers.push(req.headers['x-paperbridge-version']);
    if(mode==='blocked'){
      res.writeHead(426,{'X-PaperBridge-Minimum':'0.19.1','Retry-After':'300'});
      return res.end(JSON.stringify({error:'update_required'}));
    }
    if(mode==='network'){res.writeHead(503);return res.end('{}');}
    if(req.url==='/v1/session'){
      const warning=mode==='warn'?{clientPolicy:{revision:'11111111-2222-4333-8444-555555555555',
        mode:'warn',minimum:'0.19.1',now:Date.now(),changedAt:100,enforceAt:0}}:{};
      return res.end(JSON.stringify({...session,...warning}));
    }
    res.end(JSON.stringify(manifest));
  });
  const h={pluginVersion:'0.19.0',Zotero:{getMainWindow:()=>({AbortController}),Users:{getCurrentUserID:()=>7}},setTimeout,clearTimeout};
  const c=new Transport(h,{daily:true,endpoint:fixture.url,storageNamespace:'test-space',groupIds:['123'],expectedUserId:'7',sessionToken:'b'.repeat(64),maxBytes:4096});
  c.onUpdateNotice=n=>events.push(n?.kind);
  try {
    await c.validateConnection();
    assert.equal(c.update.kind,'warn');
    assert.equal((await c.manifest(identity)).sha256,manifest.sha256);
    mode='blocked';
    await assert.rejects(c.download(identity,manifest,'unused'),e=>e.code==='update_required'&&e.minimum==='0.19.1');
    assert.equal(c.session,undefined);
    assert(c.requiresUpdate);
    const sent=headers.length;
    for (let i=0;i<10;i++) await assert.rejects(c.manifest(identity),/update_required/);
    assert.equal(headers.length,sent);
    mode='network';
    await assert.rejects(c.validateConnection(true),/transport_failed/);
    assert(c.requiresUpdate);
    mode='ok';
    await c.validateConnection(true);
    assert.deepEqual(events,['warn','required',undefined]);
    assert(!c.requiresUpdate);
    assert.equal((await c.manifest(identity)).sha256,manifest.sha256);
    assert(headers.every(v=>v===h.pluginVersion));
  }finally{c.close();await fixture.close();}
});

test('only an authenticated daily session carries the small update summary',async()=>{
  const {recordCheck,bindManager}=await import('../plugin/src/update-health.ts');
  const records=[];
  const session={schemaVersion:1,userId:'7',storageNamespace:'test-space',groups:[{groupId:'123',write:true}],
    membership:{groupId:'123',deviceId:'a'.repeat(36),role:'owner'}};
  const fixture=await listen((req,res)=>{
    records.push([req.url,req.headers['x-paperbridge-update']]);
    res.end(JSON.stringify(req.url==='/v1/session'?session:req.url==='/v1/manage'?{}:manifest));
  });
  const h={pluginVersion:'0.19.2',Zotero:{getMainWindow:()=>({AbortController}),Users:{getCurrentUserID:()=>7}},setTimeout,clearTimeout};
  const config={endpoint:fixture.url,storageNamespace:'test-space',groupIds:['123'],expectedUserId:'7',sessionToken:'b'.repeat(64),maxBytes:4096};
  const a=new Transport(h,{...config,daily:true}), b=new Transport(h,config);
  const at=Date.now();
  bindManager(h,{updateEnabled:true,shouldAutoUpdate:()=>true},{version:h.pluginVersion,isActive:true});
  recordCheck(h,at,'network');
  try {
    await a.validateConnection();await a.manifest(identity);await a.manage({action:'list'});
    await b.validateConnection();
    assert.equal(records.length,4);
    assert.deepEqual(records[0],['/v1/session','on|'+at+'|network|']);
    assert(records.slice(1).every(([,v])=>v===undefined));
  }finally{a.close();b.close();await fixture.close();}
});

test('inventory posts only keys and purpose to the bound group and denies unsupported sessions locally',async()=>{
  const seen=[];
  const server=await listen(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    seen.push([req.url,req.method,req.headers['content-type'],JSON.parse(body)]);
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({groupId:'123',purpose:'repair',generation:'initial',examined:1,unavailable:0,items:[]}));
  });
  const t=transport(server.url);
  try{
    const keys=[identity.attachmentKey];
    t.config.daily=true;
    t.session={groups:[{groupId:'123',write:true}],membership:{groupId:'123',role:'member'}};
    await assert.rejects(t.gaps('123',keys,'repair'),/gap_unsupported/);
    t.session.gapCheck=true;
    await assert.rejects(t.gaps('124',keys,'repair'),/permission_denied/);
    await assert.rejects(t.gaps('123',keys,'admin'),/permission_denied/);
    await assert.rejects(t.gaps('123',[...keys,...keys],'repair'),/invalid_batch/);
    assert.equal((await t.gaps('123',keys,'repair')).examined,1);
    assert.deepEqual(seen,[['/v1/groups/123/gaps','POST','application/json',{purpose:'repair',keys}]]);
  }finally{t.close();await server.close();}
});

test('automatic repair binds the exact revision in a single PUT without changing normal uploads',async()=>{
  const seen=[];
  const server=await listen(async(req,res)=>{
    for await(const chunk of req)void chunk;
    seen.push([req.url,req.method,req.headers['x-paperbridge-auto'],req.headers['x-paperbridge-repair']]);
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify(manifest));
  });
  const t=transport(server.url);
  const generation='12341234-1234-1234-1234-123412341234';
  const send=(revision,gen=generation)=>t.publish(identity,'sample.pdf',manifest,'aaaaaaaa-1111-2222-3333-123412341234',()=>{},gen,revision);
  try{
    t.config.daily=true;
    t.session={groups:[{groupId:'123',write:true}],membership:{groupId:'123',role:'member',policy:{generation,mode:'all',maxBytes:4096}}};
    t.h.Zotero.getMainWindow=()=>({AbortController,File:{createFromFileName:async()=>new Blob([new Uint8Array(100)])}});
    await assert.rejects(send(19),/repair_changed/);
    t.session.gapCheck=true;
    await assert.rejects(send(0),/repair_changed/);
    await assert.rejects(send(2,'stale'),/policy_changed/);
    await send(19);
    await send(undefined);
    assert.deepEqual(seen,['19',undefined].map(value=>['/v1/groups/123/items/ATTACH01','PUT',generation,value]));
  }finally{t.close();await server.close();}
});
