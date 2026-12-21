import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { posix as paths } from 'node:path';
import { CLIDrive } from '../plugin/src/cli-drive.ts';
import { validateConfig } from '../plugin/src/state.ts';

const normalized = 'drive_001#item!abc';
const pin = { parentItemKey: null, sizeBytes: 8, sha256: 'b'.repeat(64) };
const key = { storageNamespace: 'od-sample', groupId: '100', attachmentKey: 'ATTACH01' };
const leaf = '100-ATTACH01.pdf';
function config() {
  return {
    schemaVersion: 1,
    dataDir: '/data',
    profileId: randomUUID(),
    expectedUserId: '77',
    storageNamespace: key.storageNamespace,
    groupIds: ['100'],
    standardHashes: {},
    maxBytes: 128,
    oneDrive: { clientId: '', tenant: 'consumers', cliFolder: normalized, papers: { ATTACH01: pin } },
  };
}
const fault = (code) => (e) => e.code === code;
function mock() {
  const calls = [],
    files = new Map(),
    dir = '/profile/paperbridge-tools/';
  const flags = {
    uid: '77',
    folder: normalized,
    provider: 'onedrive',
    size: 8,
    content: '%PDF-abc',
    error: '',
    tampered: false,
    exists: true,
    link: false,
  };
  const binary = '51a57a38e5f45fab1ab3e0b90f97674b3d66180719bc89018ace9b99d78761f5';
  function pipe(value) {
    const data = Buffer.from(value);
    const queue = [data.subarray(0, 4), data.subarray(4)];
    return {
      async read() {
        return queue.shift() || new Uint8Array();
      },
    };
  }
  const Subprocess = {
    getEnvironment() {
      return {
        HOME: '/local',
        RCLONE_CONFIG_PB_TYPE: 'sftp',
        RCLONE_PASSWORD_COMMAND: 'bad',
        RCLONE_CONFIG: 'evil',
        PATH: '/evil',
      };
    },
    async call(opts) {
      calls.push(opts);
      const a = opts.arguments;
      let code = 0,
        out = '';
      if (a.includes('listremotes'))
        out = JSON.stringify([{ name: 'pb', type: flags.provider, source: 'file' }]);
      else if (a.includes('--dirs-only'))
        out = JSON.stringify([
          { Name: 'PaperBridge-od-sample', Path: 'PaperBridge-od-sample', ID: flags.folder, IsDir: true },
        ]);
      else if (flags.error) code = 1;
      else if (a.includes('lsjson'))
        out = JSON.stringify(
          flags.exists ? [{ Name: leaf, Path: leaf, Size: flags.size, IsDir: false }] : [],
        );
      else if (a.includes('cat')) out = flags.content;
      else assert.fail('unexpected command');
      return {
        wait: async () => ({ exitCode: code }),
        stdin: { async close() {} },
        stdout: pipe(out),
        stderr: pipe(flags.error),
        async kill() {},
      };
    },
  };
  const host = {
    Services: { appinfo: { OS: 'Darwin' } },
    PathUtils: { join: paths.join, parent: paths.dirname, split: (x) => x.split('/') },
    Zotero: {
      Profile: { dir: '/profile' },
      Users: { getCurrentUserID: () => flags.uid },
      Groups: { get: () => ({}) },
      Prefs: { get: () => false },
      File: {
        pathToFile: (x) => ({ isSymlink: () => flags.link, clone: () => ({ path: x, normalize() {} }) }),
      },
    },
    IOUtils: {
      exists: async () => true,
      stat: async () => ({ type: 'regular' }),
      computeHexDigest: async () => (flags.tampered ? 'bad' : binary),
      async write(path, data, { mode }) {
        files.set(path, Buffer.concat([mode === 'create' ? Buffer.alloc(0) : files.get(path), data]));
      },
    },
    ChromeUtils: { importESModule: () => ({ Subprocess }) },
    setTimeout,
    clearTimeout,
  };
  return { drive: new CLIDrive(host, config()), flags, calls, files, dir };
}
test('on-demand binding requires a personal account, a normalized ID and no other authentication', () => {
  validateConfig(config(), '/data');
  for (const change of [
    { cliFolder: 'bad' },
    { cliFolder: 'a#../etc' },
    { cliFolder: 'a#..' },
    { cliFolder: 'a#b#d' },
    { cliFolder: 'a#b\n' },
    { tenant: 'common' },
    { clientId: randomUUID() },
  ]) {
    const c = config();
    Object.assign(c.oneDrive, change);
    assert.throws(() => validateConfig(c, '/data'), fault('invalid_config'));
  }
});
test('helper uses pinned executable and dedicated config, excludes inherited rclone controls and checks the drive ID', async () => {
  const { drive, calls, dir, files } = mock();
  const m = await drive.manifest(key);
  await drive.download(key, m, 'out.part');
  assert.equal(files.get('out.part').toString(), '%PDF-abc');
  assert.equal(drive.operations, 4);
  assert.equal(drive.counters.downloaded, 1);
  for (const opts of calls) {
    assert.equal(opts.command, dir + 'rclone');
    assert.deepEqual(opts.arguments.slice(0, 2), ['--config', dir + 'pb.conf']);
    assert.deepEqual(opts.environment, { HOME: '/local' });
    assert.equal(opts.stderr, 'pipe');
  }
  for (const o of calls.slice(2)) {
    assert.equal(o.arguments[o.arguments.indexOf('--onedrive-root-folder-id') + 1], normalized);
  }
  assert.ok(calls.at(-1).arguments.includes('pb:' + leaf));
  assert.ok(!calls.at(-1).arguments.includes('sync'));
  assert.ok(!calls.at(-1).arguments.includes('serve'));
});
test('wrong executable and symbolic links are rejected before spawning', async () => {
  for (const [name, code] of [
    ['tampered', 'invalid_config'],
    ['link', 'symlink_rejected'],
  ]) {
    const { drive, calls, flags } = mock();
    flags[name] = true;
    await assert.rejects(drive.validateConnection(), fault(code));
    assert.equal(calls.length, 0);
  }
});
test('unknown remote type or replacement directory prevents file operations', async () => {
  for (const [name, code] of [
    ['provider', 'invalid_config'],
    ['folder', 'drive_folder'],
  ]) {
    const { drive, calls, flags } = mock();
    flags[name] = 'other';
    await assert.rejects(drive.manifest(key), fault(code));
    assert.equal(drive.connected, false);
    assert.ok(calls.every((c) => !c.arguments.includes('--onedrive-root-folder-id')));
  }
});
test('unknown PDF and changed user never start a child process', async () => {
  const { drive, flags, calls } = mock();
  await assert.rejects(drive.manifest({ ...key, attachmentKey: 'OTHERKEY' }), fault('permission_denied'));
  flags.uid = '22';
  await assert.rejects(drive.manifest(key), fault('account_changed'));
  assert.equal(calls.length, 0);
});
test('only an explicit empty listing means missing, no credential errors leak to UI', async () => {
  const { drive, flags } = mock();
  flags.exists = false;
  await assert.rejects(drive.manifest(key), fault('not_published'));
  flags.exists = true;
  flags.size = 7;
  await assert.rejects(drive.manifest(key), fault('content_conflict'));
  flags.error = 'invalid_grant https://example.invalid/?secret=HIDDEN';
  await assert.rejects(drive.manifest(key), (e) => e.code === 'needs_auth' && !e.message.includes('HIDDEN'));
  assert.equal(drive.connected, false);
});
test('a truncated or oversized child stream cannot be accepted', async () => {
  const { drive, flags } = mock();
  const m = await drive.manifest(key);
  flags.content = '%PDF-xx';
  await assert.rejects(drive.download(key, m, 'short'), fault('incomplete_download'));
  flags.content = '%PDF-xxxx';
  await assert.rejects(drive.download(key, m, 'long'), fault('invalid_size'));
  assert.equal(drive.counters.downloaded, 0);
  drive.close();
  await assert.rejects(drive.manifest(key), fault('plugin_stopped'));
});

test('rclone recovery directs users to the correct local authorization', async () => {
  const { describeError } = await import('../plugin/src/status.ts');
  assert.match(describeError('needs_auth', 'rclone'), /rclone/);
  assert.match(describeError('drive_unbound', 'rclone'), /rclone/);
  assert.doesNotMatch(describeError('needs_auth', true), /rclone/);
});
