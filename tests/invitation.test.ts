import { verificationText, parseVerification } from '../plugin/src/join.ts';
import { Application, validForm, storeReceipt, exportServer } from '../plugin/src/applications.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  checkInvitation,
  parseProfile,
  sshArgs,
  boundGroup,
  enrollDevice,
  runKeygen,
} from '../plugin/src/invitation.ts';
import { validHeader } from '../plugin/src/files.ts';
const data = {
  kind: 'paperbridge-invite-v1',
  inviteId: randomUUID(),
  groupId: '123',
  userId: '42',
  write: true,
  deadline: Date.now() + 60000,
  host: '8.8.8.8',
  sshUser: 'group_member',
  sshPort: 22,
  localPort: 11222,
  remotePort: 11223,
  hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + 'A'.repeat(43),
  code: '0'.repeat(64),
  joinKey: 'A'.repeat(400),
  storageNamespace: 'sample-space',
};
test('invitation is data only and is validated before enrollment', () => {
  assert.equal(checkInvitation(data), data);
  for (const change of [
    { extra: 1 },
    { code: 'bad' },
    { deadline: 0 },
    { write: 'true' },
    { groupId: 1 },
    { sshUser: 'root' },
    { sshUser: '-x' },
    { sshUser: 'someone\n' },
    { sshPort: 0 },
    { localPort: 21 },
    { remotePort: 0 },
    { hostKey: data.hostKey + '\ncommand' },
    ...[
      '::1',
      'hostname',
      '127.0.0.1',
      '10.0.0.1',
      '192.168.1.1',
      '172.21.0.1',
      '169.254.169.254',
      '-F',
      '8.8.8.8:8',
    ].map((host) => ({ host })),
  ])
    assert.throws(() => checkInvitation({ ...data, ...change }));
  const args = sshArgs(data, 'device');
  assert(
    args.includes('StrictHostKeyChecking=yes') &&
      args.includes('IdentityAgent=none') &&
      args.includes('127.0.0.1:11222:127.0.0.1:11223'),
  );
  assert(!args.join(' ').includes(data.code) && !args.join(' ').includes(data.joinKey));
});
test('matching account, live group and unarchived library are all required', () => {
  const lib = { libraryType: 'group', archived: false };
  const h: any = {
    Zotero: {
      Groups: {
        getLibraryIDFromGroupID: (n: number) => (n === 123 ? 4 : false),
        getGroupIDFromLibraryID: () => 123,
      },
      Libraries: { get: () => lib },
      Users: { getCurrentUserID: () => 42 },
    },
  };
  assert.equal(boundGroup(h, '42', '123'), lib);
  assert.throws(() => boundGroup(h, '55', '123'));
  assert.throws(() => boundGroup(h, '42', '234'));
  lib.archived = true;
  assert.throws(() => boundGroup(h, '42', '123'));
});
test('native attachment headers cannot silently change types', () => {
  const pdf = Buffer.from('%PDF-1.7\n');
  assert(validHeader(pdf, 'application/pdf'));
  assert(!validHeader(pdf, 'image/png'));
  assert(validHeader(Buffer.from('<!doctype html>'), 'text/html'));
  assert(!validHeader(Buffer.from('not a document'), 'text/html'));
  assert(validHeader(Buffer.from('89504e470d0a1a0a', 'hex'), 'image/png'));
});

// In-memory device filesystem and simulated pinned connection. Never use real keys.
function activationFixture(devicePublic=data.hostKey) {
  const p = path.posix;
  const root = '/fixture/profile';
  const files = new Map<string, string>([[root, '']]);
  const io = {
    exists: async (name: string) =>
      name === '/usr/bin/ssh-keygen' || name === '/usr/bin/ssh' || files.has(name),
    getChildren: async (dir: string) => [...files.keys()].filter((k) => p.dirname(k) === dir),
    stat: async (name: string) => ({ type: files.get(name) ? 'regular' : 'directory' }),
    makeDirectory: async (name: string) => {
      files.set(name, '');
    },
    setPermissions: async () => {},
    readUTF8: async (name: string) => files.get(name),
    readJSON: async (name: string) => JSON.parse(files.get(name)!),
    writeUTF8: async (name: string, s: string, options: any) => {
      if (options.mode === 'create') assert(!files.has(name));
      files.set(name, s);
    },
    move: async (a: string, b: string, { noOverwrite }: any) => {
      assert(noOverwrite && files.has(a) && !files.has(b));
      files.set(b, files.get(a)!);
      files.delete(a);
    },
    remove: async (name: string) => {
      files.delete(name);
    },
  };
  let keygens = 0,
    granted = false,
    posts = 0,
    deviceRequest: any;
  const subprocess = {
    getEnvironment: () => ({}),
    call: async ({ command, workdir, arguments: argv }: any) => {
      const done = Promise.withResolvers<any>();
      const stdin = { close: async () => {} };
      const result = { wait: () => done.promise, kill: async () => done.resolve({ exitCode: 0 }), stdin };
      if (command === '/usr/bin/ssh-keygen') {
        keygens++;
        files.set(p.join(workdir, 'device'), 'test fixture');
        files.set(p.join(workdir, 'device.pub'), devicePublic);
        done.resolve({ exitCode: 0 });
        return result;
      }
      assert.equal(command, '/bin/sh');
      const allowed = argv.includes('join') || granted;
      const lines = [
        allowed
          ? 'Local forwarding listening on 127.0.0.1 port 11222.\nEntering interactive session'
          : 'Permission denied',
      ];
      return { ...result, stderr: { read: async () => new TextEncoder().encode(lines.shift() || '') } };
    },
  };
  const f = (name: string): any => ({
    path: name,
    clone: () => f(name),
    normalize: () => {},
    isSymlink: () => false,
  });
  const win = {
    Uint8Array,
    AbortController,
    crypto,
    atob: () =>
      ['-----BEGIN OPENSSH', 'PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n'].join(' '),
  };
  const h: any = {
    setTimeout,
    clearTimeout,
    IOUtils: io,
    PathUtils: { parent: p.dirname, filename: p.basename, join: p.join, split: (q: string) => q.split('/') },
    ChromeUtils: { importESModule: () => ({ Subprocess: subprocess }) },
    Components: {
      interfaces: {},
      classes: {
        '@mozilla.org/security/hash;1': {
          createInstance: () => {
            const hash = createHash('sha256');
            return {
              init: () => {},
              update: (s: any) => hash.update(s),
              finish: () => hash.digest('latin1'),
            };
          },
        },
      },
    },
    Services: {
      appinfo: { OS: 'Darwin' },
      uuid: { generateUUID: () => '{' + randomUUID() + '}' },
      prompt: { confirm: () => true },
    },
    Zotero: {
      getMainWindow: () => win,
      File: { pathToFile: f },
      Profile: { dir: root },
      DataDirectory: { dir: '/fixture/data' },
      Groups: { getLibraryIDFromGroupID: () => 7, getGroupIDFromLibraryID: () => 123 },
      Users: { getCurrentUserID: () => 42 },
      Libraries: { get: () => ({ libraryType: 'group', name: 'Example' }) },
      Sync: { Runner: {} },
    },
  };
  const connect = () => enrollDevice(h, win, data, () => true);
  const respond = async (url: string, req: any, dropFirst: boolean) => {
    if (url.endsWith('/activate')) {
      posts++;
      const body = JSON.parse(req.body);
      if (!deviceRequest) deviceRequest = body;
      assert.deepEqual(deviceRequest, body);
      if (dropFirst && posts === 1) throw Error('dropped before delivery');
      granted = true;
      throw Error('lost acknowledgement');
    }
    assert(granted && url.endsWith('/session'));
    assert.equal(
      createHash('sha256').update(req.headers.Authorization.split(' ')[1]).digest('hex'),
      deviceRequest.bearerHash,
    );
    return Response.json({
      schemaVersion: 1,
      groups: [{ groupId: '123', write: true }],
      storageNamespace: data.storageNamespace,
      userId: '42',
      boundReads: 1,
      publicationIndex: 1,
      attachmentFormats: ['application/pdf', 'text/html', 'image/png'],
      maxBytes: 104857600,
    });
  };
  return {
    connect,
    respond,
    files,
    counts: () => [keygens, posts],
    win,
    h,
    grant: () => {
      granted = true;
    },
  };
}
for (const dropped of [true, false])
  test(
    'activation reuses the device when ' + (dropped ? 'the request' : 'the acknowledgement') + ' is lost',
    async (t) => {
      const fixture = activationFixture();
      t.mock.method(globalThis, 'fetch', (url: string, opts: any) => fixture.respond(url, opts, dropped));
      if (dropped) {
        await assert.rejects(fixture.connect(), /member_denied/);
        assert([...fixture.files.keys()].some((k) => k.endsWith('/pending.json')));
        assert(![...fixture.files.keys()].some((k) => k.endsWith('/join')));
        await assert.rejects(
          enrollDevice(fixture.h, fixture.win, { ...data, host: '8.8.4.4' }, () => true),
          /invalid_config/,
        );
      }
      const result = await fixture.connect();
      assert.equal(result?.autoUpload, false);
      assert.deepEqual(fixture.counts(), [1, dropped ? 2 : 1]);
      assert(![...fixture.files.keys()].some((k) => k.endsWith('/join') || k.endsWith('/pending.json')));
      assert(![...fixture.files.values()].some((s) => s.includes(data.code) || s.includes(data.joinKey)));
      await assert.rejects(fixture.connect(), /already_configured/);
    },
  );

const profile = {
  kind: 'paperbridge-server-v2',
  mode: 'baidu-openlist',
  siteId: randomUUID(),
  groupId: '123',
  origin: 'https://join.example.org',
  storageNamespace: data.storageNamespace,
  hostKey: data.hostKey,
};
const person = { name: '测试用户', email: 'member@example.org', requested: 'member' as const };
test('choose the correct profile parser and never accept role fields or credentials from a common file', () => {
  assert.equal(parseProfile(profile), profile);
  assert.equal(parseProfile({...profile,origin:'https://8.8.8.8'}).kind,'paperbridge-server-v2');
  assert.equal(parseProfile(data), data);
  for (const extra of [
    { write: true },
    { role: 'owner' },
    { joinKey: 'fake' },
    { sshUser: 'root' },
    { mode: 'unknown' },
    { userId: '42' },
    { origin: 'http://join.example.org' },
    { origin: 'https://user:pass@example.org' },
    { origin: 'https://127.0.0.1' },
    { origin: 'https://join.example.org/?q=1' },
  ])
    assert.throws(() => parseProfile({ ...profile, ...extra }));
  for (const change of [
    { email: 'x' },
    { name: ' ' },
    { name: 'a\nb' },
    { name: 'a\u202E' },
    { requested: 'owner' },
  ])
    assert.throws(() => validForm({ ...person, ...change } as any));
});
function applicationFixture(t: any) {
  const f = activationFixture();
  let active = true;
  const saved = '/fixture/profile/paperbridge/request.json',
    binding = '/fixture/profile/paperbridge/binding.json';
  const status: any = { stage: 'pending', contact: null, requests: 0, receipt: '', corrupt: false };
  t.mock.method(globalThis, 'fetch', async (url: string, opts: any) => {
    const auth = opts.headers.Authorization.split(' ')[1];
    if (url.startsWith(profile.origin + '/paperbridge/v1/')) {
      assert.equal(opts.redirect, 'error');
      assert.equal(opts.credentials, 'omit');
      const input = JSON.parse(opts.body);
      if (url.endsWith('/apply')) {
        assert.equal(input.userId, '42');
        assert(!opts.body.includes('PRIVATE KEY'));
        assert(f.files.has(saved));
        status.receipt = auth;
        if (status.contact) assert.deepEqual(input, status.contact);
        status.contact = input;
        status.requests++;
        if (status.drop) {
          status.drop = false;
          throw Error('lost response');
        }
      } else {
        assert.equal(auth, status.receipt);
        assert.deepEqual(Object.keys(input).sort(), ['action', 'groupId', 'requestId', 'siteId']);
        if (input.action === 'cancel') status.stage = 'cancelled';
      }
      const entry = status.contact;
      return Response.json({
        kind: 'paperbridge-receipt-v2',
        siteId: entry.siteId,
        requestId: entry.requestId,
        groupId: entry.groupId,
        requested: entry.requested,
        userId: status.corrupt ? '43' : '42',
        status: status.stage,
        role: status.role || 'member',
        maxBytes: 104857600,
        storageNamespace: data.storageNamespace,
        relay: {
          host: data.host,
          hostKey: data.hostKey,
          sshUser: data.sshUser,
          sshPort: data.sshPort,
          localPort: data.localPort,
          remotePort: data.remotePort,
        },
      });
    }
    assert.equal(url, 'http://127.0.0.1:11222/v1/session');
    assert.notEqual(auth, status.receipt);
    assert.equal(createHash('sha256').update(auth).digest('hex'), status.contact.bearerHash);
    return Response.json({
      schemaVersion: 1,
      storageNamespace: data.storageNamespace,
      userId: '42',
      groups: [{ groupId: '123', write: true }],
      boundReads: 1,
      publicationIndex: 1,
      maxBytes: 104857600,
      attachmentFormats: ['application/pdf', 'text/html', 'image/png'],
      membership: { role: 'member', deviceId: status.contact.requestId, groupId: '123' },
    });
  });
  const app = () => new Application(f.h, () => active);
  return {
    ...f,
    app,
    status,
    saved,
    binding,
    stop: () => {
      active = false;
    },
  };
}
test('approval survives restart and activates only after a matching SSH device session', async (t) => {
  const f = applicationFixture(t),
    a = f.app();
  await a.submit(profile as any, person);
  assert(!f.files.has(f.binding));
  assert.equal(a.current?.status, 'pending');
  assert.equal(a.current?.userId, '42');
  assert(!f.files.get(f.saved)?.includes(person.email));
  assert(!f.files.get(f.saved)?.includes(person.name));
  assert.equal(
    a.current?.code,
    createHash('sha256')
      .update(
        ['siteId', 'groupId', 'userId', 'requestId', 'requested', 'device', 'bearerHash']
          .map((k) => f.status.contact[k])
          .join('\n'),
      )
      .digest('hex')
      .slice(0, 10)
      .toUpperCase(),
  );
  const b = f.app();
  await b.restore();
  assert.deepEqual(b.current, a.current);
  f.status.stage = 'approved';
  f.status.corrupt = true;
  await assert.rejects(b.poll(), /invalid_receipt/);
  assert(!f.files.has(f.binding));
  f.status.corrupt = false;
  f.status.role = 'admin';
  await assert.rejects(b.poll(), /invalid_receipt/);
  assert(!f.files.has(f.binding));
  f.status.role = 'member';
  await assert.rejects(b.poll(), /member_denied/);
  assert(!f.files.has(f.binding));
  f.grant();
  const config = await b.poll();
  assert.equal(b.grantedRole, 'member');
  assert.equal(config?.autoUpload, false);
  assert(f.files.has(f.binding));
  assert(!f.files.has(f.saved));
  assert.equal(f.counts()[0], 1);
});
test('dropped submit retries with the original device and avoids account switch', async (t) => {
  const f = applicationFixture(t),
    a = f.app();
  f.status.drop = true;
  await assert.rejects(a.submit(profile as any, person), /approval_offline/);
  const b = f.app();
  await b.restore();
  await b.poll();
  assert.equal(f.counts()[0], 1);
  assert.equal(f.status.requests, 2);
  f.h.Zotero.Users.getCurrentUserID = () => 99;
  assert.equal(b.current, undefined);
  await assert.rejects(b.poll(), /account_changed/);
});
for (const status of ['cancelled', 'rejected', 'expired'])
  test(status + ' clears local contact data and permits a new application', async (t) => {
    const f = applicationFixture(t),
      a = f.app();
    await a.submit(profile as any, person);
    f.status.stage = status;
    await a.poll(status === 'cancelled');
    assert(!a.pending);
    assert.equal(a.current?.status, status);
    assert(!f.files.get(f.saved)?.includes(person.email));
    assert(!f.files.has(f.binding));
    const b = f.app();
    await b.restore();
    assert.equal(b.current?.status, status);
    f.status.contact = null;
    f.status.stage = 'pending';
    await b.submit(profile as any, person);
    assert(b.pending);
  });

test('real SQLite, service, Transport and SSH allowlist retain account recovery across lost acknowledgement', async (t) => {
  const { Store } = await import('../service/store.mjs');
  const { startService } = await import('../service/service.mjs');
  const { serverProfile } = await import('../service/membership.mjs');
  const { Transport } = await import('../plugin/src/transport.ts');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { spawnSync } = await import('node:child_process');
  const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
  const root = await mkdtemp(path.join(tmpdir(), 'pb-group-flow-'));
  const adminToken = hash(randomUUID()),
    adminDevice = randomUUID();
  const cfg: any = {
    storageNamespace: profile.storageNamespace,
    openlistOrigin: 'http://127.0.0.1:5344',
    memberPort: data.localPort,
    groups: ['123'],
    memberUser: data.sshUser,
    stateDir: root,
    port: 0,
    autoRenewSponsor: '7',
    maxBytes: 104857600,
    membership: {
      siteId: profile.siteId,
      groupId: '123',
      origin: profile.origin,
      hostKey: profile.hostKey,
      adminDevice,
      host: '8.8.4.4',
      sshPort: 22,
    },
  };
  const s = await Store.open(cfg);
  const original = s.addSession('only-local', ['123'], true, '7');
  s.db
    .prepare('INSERT INTO invitations VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(
      adminDevice,
      hash(randomUUID()),
      s.renewalTarget(original.token).owner,
      '123',
      '7',
      1,
      0,
      'disabled',
      'admin-fixture',
      hash(adminToken),
      0,
    );
  await s.close();
  const authority = {
    async inspect(_k: string, _g: string, item: string, _w: boolean, _p: any, context: any) {
      const userId = context.recipient ?? '7';
      return {
        userId,
        write: true,
        ...(item ? { metadata: { key: item, version: 1, parentItemKey: null, hasOfficialFile: false } } : {}),
      };
    },
  };
  const objects = new Map();
  const backend = {
    async ensure(key: string, bytes: Buffer) {
      objects.set(key, bytes);
    },
    async read(key: string) {
      return objects.get(key);
    },
  };
  cfg.zoteroOAuthFile=path.join(root,'oauth.local.json');
  await writeFile(cfg.zoteroOAuthFile,JSON.stringify({clientKey:hash(randomUUID()),clientSecret:hash(randomUUID())}),{mode:0o600});
  const verifier=randomUUID(),oauthToken=randomUUID();
  const run = await startService(cfg, { authority, backend, identityFetch:async(url:string,opts:any)=>{
    if(url==='https://www.zotero.org/oauth/request')
      return new Response(new URLSearchParams({oauth_token:oauthToken,oauth_token_secret:randomUUID(),oauth_callback_confirmed:'true'}));
    assert.equal(url,'https://www.zotero.org/oauth/access');
    assert.equal(new URLSearchParams(opts.body).get('oauth_verifier'),verifier);
    return new Response('userID=42');
  } });
  t.after(async () => {
    await run.close();
    await rm(root, { recursive: true, force: true });
  });
  cfg.port = run.port;
  const configFile = path.join(root, 'fixture.json');
  await writeFile(configFile, JSON.stringify(cfg), { mode: 0o600 });
  const f = activationFixture(),
    a = new Application(f.h, () => true);
  const local = 'http://127.0.0.1:' + run.port + '/';
  const fetchImpl = globalThis.fetch;
  let dropAcknowledgement=false,ordinaryRequests=0;
  t.mock.method(globalThis, 'fetch', async (url: string, opts: any) => {
    assert(
      url.startsWith(profile.origin + '/paperbridge/v1/') ||
        url.startsWith('http://127.0.0.1:11222/v1/') ||
        url.startsWith(local + 'v1/'),
    );
    if (url.startsWith(profile.origin)) {
      // Reproduce the old Nginx allowlist which only forwarded content type and bearer.
      delete opts.headers['X-PaperBridge-Version'];
    }
    if (url.endsWith('/apply')) ordinaryRequests++;
    const reply=await fetchImpl(local + 'v1/' + url.split('/v1/')[1], opts);
    if(dropAcknowledgement && url.endsWith('/receipt') && JSON.parse(opts.body).action==='account-finish'){
      dropAcknowledgement=false;
      await reply.body?.cancel();
      throw Error('lost acknowledgement');
    }
    return reply;
  });
  f.h.pluginVersion='0.19.0';
  const admin = new Transport({ ...f.h, pluginVersion:'0.19.2', Zotero: { ...f.h.Zotero, Users: { getCurrentUserID: () => 7 } } }, {
    daily: true,
    sessionToken: adminToken,
    groupIds: ['123'],
    expectedUserId: '7',
    storageNamespace: cfg.storageNamespace,
    endpoint: local,
    inviteId: adminDevice,
    maxBytes: 104857600,
  } as any);
  const ver={action:'clients',minimum:'0.19.0',mode:'required',revision:'initial',graceHours:0};
  const rule=await admin.manage(ver);
  await a.submit(serverProfile(cfg), person);
  const message=parseVerification(verificationText(a.current!))!;
  assert.equal(message.group,profile.groupId);
  assert.equal(message.userId,'42');
  const code = message.code;
  const pending = JSON.parse(f.files.get('/fixture/profile/paperbridge/request.json')!);
  const ssh = () =>
    spawnSync(
      'python3',
      ['-I', '-B', 'scripts/member_keys.py', configFile, cfg.memberUser, pending.device.split(' ')[1]],
      { encoding: 'utf8' },
    ).stdout;
  assert.equal(ssh(), '');
  const shared = await admin.manage({ action: 'profile' });
  assert.deepEqual(shared, profile);
  const list = await admin.manage({ action: 'list' });
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].email, person.email);
  const id = list.items[0].id;
  assert.equal(message.device,id.slice(0,8));
  await admin.manage({ action: 'approve', id, code, role: 'member' });
  assert.match(ssh(), /permitopen=.*command="\/bin\/false"/);
  f.grant();
  const harder=await admin.manage({...ver,revision:rule.revision,minimum:'0.19.1'});
  await assert.rejects(a.poll(),(e:any)=>e.minimum==='0.19.1'&&e.code==='update_required');
  assert(a.pending);
  f.h.pluginVersion='0.19.1';
  const conf = await a.poll();
  assert(conf);
  const member = new Transport(f.h, conf);
  await member.validateConnection();
  assert.equal(member.session!.membership!.role, 'member');
  await assert.rejects(member.manage({ action: 'list' }), /permission_denied/);
  const setRole=async(role:string)=>{
    const current=await admin.manage({action:'list'});
    const target=current.items.find((x:any)=>x.id===id);
    const change={action:'set-role',id,role,revision:target.roleRevision};
    await assert.rejects(member.manage(change),/permission_denied/);
    await admin.manage(change);
    await member.validateConnection(true);
    assert.equal(member.session?.membership?.role,role);
    assert.equal(member.session?.groups[0].write,role!=='reader');
  };
  await setRole('admin');
  assert.equal((await member.manage({action:'list'})).role,'admin');
  await setRole('reader');
  await assert.rejects(member.manage({action:'list'}),/permission_denied/);
  await setRole('member');
  assert.match(ssh(), /permitopen=.*command="\/bin\/false"/);
  const bytes = Buffer.from('%PDF-1.7\nsynthetic group fixture\n%%EOF');
  const fileUrl = local + 'v1/groups/123/items/TEST1234';
  const headers = { Authorization: 'Bearer ' + conf.sessionToken, 'X-PaperBridge-Version':'0.19.1' };
  const upload = await fetchImpl(fileUrl, {
    method: 'PUT',
    headers: {
      ...headers,
      'Content-Type': 'application/pdf',
      'X-Content-SHA256': hash(bytes),
      'X-Operation-ID': randomUUID(),
    },
    body: bytes,
  });
  assert.equal(upload.status, 200);
  const read = await fetchImpl(fileUrl + '/content', { headers });
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), bytes);
  const raised=await admin.manage({...ver,revision:harder.revision,minimum:'0.19.2'});
  await assert.rejects(member.validateConnection(true),/update_required/);
  assert.equal(member.update?.minimum,'0.19.2');
  assert.equal((await fetchImpl(fileUrl+'/content',{headers})).status,426);
  await admin.manage({...ver,revision:raised.revision,mode:'off',minimum:'0.19.2'});
  await member.validateConnection(true);
  assert(!member.requiresUpdate);
  assert.equal(member.session?.membership?.role,'member');
  // A clean install has its own keys and receipt. Drop the OAuth acknowledgement
  // after commit and then restart, as when Zotero quits just after browser login.
  const beforeRecovery=ordinaryRequests;
  const replacement=activationFixture(data.hostKey.slice(0,-43)+'B'.repeat(43));
  const other=replacement.h;
  other.pluginVersion='0.22.0';
  const originalImport=other.ChromeUtils.importESModule;
  let callback:any,launches=0;
  other.ChromeUtils.importESModule=(uri:string)=>uri.endsWith('/httpd.sys.mjs')?{
    HttpServer:class {
      registerPrefixHandler() {}
      registerPathHandler(_path:string,fn:any){ callback=fn; }
      start() {}
      stop(){return Promise.resolve();}
    }
  }:originalImport(uri);
  other.Zotero.launchURL=(url:string)=>{
    assert.equal(url,'https://www.zotero.org/oauth/authorize?oauth_token='+oauthToken+'&identity=1');
    launches++;
    callback({method:'GET',path:'/paperbridge/zotero',queryString:'oauth_token='+oauthToken+'&oauth_verifier='+verifier,
      httpVersion:'1.1',hasHeader:(s:string)=>s==='Host',getHeader:()=> '127.0.0.1:43119'},
      {setStatusLine:(_:any,status:number)=>assert.equal(status,200),setHeader(){},write(){}});
  };
  const attempt=new Application(other,()=>true);
  dropAcknowledgement=true;
  await assert.rejects(attempt.recover(serverProfile(cfg),()=>()=>{}),/approval_offline/);
  const recoveryFile=replacement.files.get('/fixture/profile/paperbridge/request.json')!;
  for (const forbidden of [oauthToken,verifier,person.name,person.email]) assert(!recoveryFile.includes(forbidden));
  assert.equal(JSON.parse(recoveryFile).status,'resolving');
  const replacementGrant=JSON.parse(recoveryFile);
  const keyCheck=()=>spawnSync('python3',['-I','-B','scripts/member_keys.py',configFile,cfg.memberUser,
    replacementGrant.device.split(' ')[1]],{encoding:'utf8'}).stdout;
  assert.match(keyCheck(),/permitopen=.*command="\/bin\/false"/);
  replacement.grant();
  const reboot=new Application(other,()=>true);
  await reboot.restore();
  const resumed=await reboot.poll();
  assert(resumed && resumed.expectedUserId===conf.expectedUserId);
  assert.notEqual(resumed.profileId,conf.profileId);
  assert.notEqual(resumed.sessionToken,conf.sessionToken);
  assert.equal(ordinaryRequests,beforeRecovery);
  assert.equal(launches,1);
  assert.equal(replacement.counts()[0],1);
  const reports=await admin.manage({action:'list'});
  assert.equal(reports.items.length,2);
  assert(reports.items.every((d:any)=>d.status==='approved'&&d.userId==='42'));
  const newHeaders={Authorization:'Bearer '+resumed.sessionToken,'X-PaperBridge-Version':other.pluginVersion};
  assert.deepEqual(Buffer.from(await (await fetchImpl(fileUrl+'/content',{headers:newHeaders})).arrayBuffer()),bytes);
  const secondUrl=local+'v1/groups/123/items/TEST5678',newBytes=Buffer.from('%PDF-1.7\nrecovered device\n%%EOF');
  const uploadAgain=await fetchImpl(secondUrl,{method:'PUT',headers:{
    ...newHeaders,'Content-Type':'application/pdf','X-Content-SHA256':hash(newBytes),'X-Operation-ID':randomUUID(),
  },body:newBytes});
  assert.equal(uploadAgain.status,200);
  assert.deepEqual(Buffer.from(await (await fetchImpl(secondUrl+'/content',{headers})).arrayBuffer()),newBytes);
  await admin.manage({action:'remove-device',id:resumed.profileId});
  assert.equal(keyCheck(),'');
  assert.equal((await fetchImpl(fileUrl+'/content',{headers:newHeaders})).status,401);
  assert.equal((await fetchImpl(fileUrl+'/content',{headers})).status,200);
  await admin.manage({ action: 'revoke', id });
  assert.equal(ssh(), '');
  assert.equal((await fetchImpl(fileUrl + '/content', { headers })).status, 401);
  assert.equal(objects.size, 2);
  admin.close();
  member.close();
});

test('a fast Windows key generator may close stdin first but still requires a successful exit and valid key', async () => {
  const EOF=0xff7a0001;
  async function generate(errorCode: number | undefined, exitCode=0, published=data.hostKey, advertised=EOF) {
    const { h }=activationFixture();
    const service=h.ChromeUtils.importESModule('').Subprocess;
    h.Services.appinfo.OS='WINNT';
    h.PathUtils={parent:path.win32.dirname,join:path.win32.join};
    h.IOUtils.exists=async()=>true;
    h.IOUtils.readUTF8=async()=>published;
    service.ERROR_END_OF_FILE=advertised;
    service.getEnvironment=()=>({SystemRoot:'C:\\Windows'});
    service.call=async()=>({
      stdin:{close:async()=>{throw Object.assign(Error('File closed'),{errorCode});}},
      wait:async()=>({exitCode}),
      kill:async()=>{},
    });
    return runKeygen(h,'fixture');
  }
  assert.equal(await generate(EOF),data.hostKey);
  await assert.rejects(generate(EOF,1),/keygen_failed/);
  await assert.rejects(generate(EOF,0,'invalid'),/keygen_failed/);
  await assert.rejects(generate(undefined),/keygen_failed/);
  await assert.rejects(generate(12345),/keygen_failed/);
  await assert.rejects(generate(EOF,0,data.hostKey,12345),/keygen_failed/);
});

test('a fresh private session scopes the temporary management code to one confirmed device and user', async t => {
  const { Transport }=await import('../plugin/src/transport.ts');
  const { h }=activationFixture();
  const profileId=randomUUID();
  const conf:any={daily:true,inviteId:profileId,profileId,expectedUserId:'42',groupIds:['123'],
    storageNamespace:profile.storageNamespace, maxBytes:104857600,sessionToken:'1'.repeat(64),
    relay:{hostKey:profile.hostKey},endpoint:'http://127.0.0.1:11222/'};
  const transport=new Transport(h,conf);
  let eligible=false,role='member',write=true,calls=0,user='42',switchUser=false;
  let code='BCDCFF9922';
  h.Zotero.Users.getCurrentUserID=()=>Number(user);
  t.mock.method(globalThis,'fetch',async (url:string,opt:any)=>{
    assert.equal(opt.headers.Authorization,'Bearer '+conf.sessionToken);
    if(url===conf.endpoint+'v1/session')return Response.json({
      schemaVersion:1,userId:'42',groups:[{groupId:'123',write}],storageNamespace:conf.storageNamespace,
      membership:{groupId:'123',deviceId:profileId,role,...(eligible?{adminEligible:true}:{})},
    });
    assert.equal(url,conf.endpoint+'v1/manage');
    assert.deepEqual(JSON.parse(opt.body),{action:'admin-code'});
    calls++;
    if(switchUser)user='99';
    return Response.json({code,until:Date.now()+300000});
  });
  try {
    await assert.rejects(transport.adminCode(),/permission_denied/);
    eligible=true;write=false;
    await assert.rejects(transport.adminCode(),/permission_denied/);
    assert.equal(calls,0);
    write=true;
    assert.equal(await transport.adminCode(),code);
    assert(!JSON.stringify(transport.session).includes(code));
    code='not-a-code';
    await assert.rejects(transport.adminCode(),/invalid_metadata/);
    eligible=false;role='admin';
    await transport.validateConnection(true);
    await assert.rejects(transport.manage({action:'confirm-admin',id:profileId,code}),/permission_denied/);
    eligible=true;
    await assert.rejects(transport.adminCode(),/invalid_metadata/);
    role='member';switchUser=true;
    await assert.rejects(transport.adminCode(),/account_changed/);
    assert.equal(calls,3);
  } finally {transport.close();}
});

test('identity receipt is local, informational and never an importable server credential', async () => {
  const f = activationFixture();
  const app = f.h;
  const conf: any = {
    profileId: randomUUID(),
    groupIds: ['123'],
    expectedUserId: '42',
    storageNamespace:profile.storageNamespace,
    maxBytes: 104857600,
    sessionToken: 'a'.repeat(64),
    relay: { hostKey: profile.hostKey },
  };
  const info = { role: 'owner', deviceId: randomUUID(), groupId: '123' } as const;
  await storeReceipt(app, conf, info, true);
  const receiptFile = [...f.files.keys()].find((p) => p.endsWith('/membership.paperbridge'))!;
  const receipt = JSON.parse(f.files.get(receiptFile)!);
  assert.equal(receipt.role, 'owner');
  assert(!JSON.stringify(receipt).includes(conf.sessionToken));
  assert.throws(() => parseProfile(receipt));
  await storeReceipt(app, conf, undefined, false);
  assert.equal(JSON.parse(f.files.get(receiptFile)!).role, 'unconfirmed');
  const dest = '/fixture/export.paperbridge';
  app.ChromeUtils.importESModule = () => ({
    FilePicker: class {
      init() {}
      appendFilter() {}
      async show() {
        return 0;
      }
      returnOK = 0;
      returnReplace = 2;
      file = dest;
    },
  });
  app.Services.prompt.alert = () => {};
  const tr: any = { manage: async () => profile };
  await exportServer(app, f.win, conf, tr, () => true);
  assert.deepEqual(JSON.parse(f.files.get(dest)!), profile);
  await assert.rejects(
    exportServer(app, f.win, conf, tr, () => true),
    /new_filename/,
  );
  tr.manage = async () => ({ ...profile, role: 'owner' });
  await assert.rejects(
    exportServer(app, f.win, conf, tr, () => true),
    /bad_server/,
  );
});
