import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { checkInvitation, sshArgs, boundGroup, enrollDevice } from '../plugin/src/invitation.ts';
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
function activationFixture() {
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
        files.set(p.join(workdir, 'device.pub'), data.hostKey);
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
  return { connect, respond, files, counts: () => [keygens, posts], win, h };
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
