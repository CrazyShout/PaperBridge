// Synthetic membership and either in-memory or isolated Local-driver OpenList storage.
// Native clients exchange real PDF bytes through the HTTP / SQLite service.
import { enroll, startService } from '../service/service.mjs';
import { writeFile, readFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { OpenListBackend } from '../service/openlist.mjs';
import { sha, fail } from '../service/common.mjs';

const root = path.resolve(process.argv[2]);
if (!/^paperbridge-pair-[a-f0-9]+$/.test(path.basename(root)))
  throw Error('fresh pair-test directory required');
const config = {
  stateDir: path.join(root, 'state'),
  storageNamespace: 'synthetic-pair',
  groups: ['999000001'],
  port: 0,
  openlistOrigin: 'http://127.0.0.1:5244',
};
const objects = new Map(),
  events = path.join(root, 'events.jsonl');
const audit = async (event) => appendFile(events, JSON.stringify(event) + '\n', { mode: 0o600 });
const deps = {
  authority: {
    async inspect(key, group, item, write, parent, context) {
      const userId =
        key === 'synthetic-mac-key' ? '900001' : key === 'synthetic-windows-key' ? '900002' : null;
      if (!userId || group !== '999000001' || (item && !['APDF2345', 'BPDF2345'].includes(item)))
        throw fail(403, 'permission_denied');
      if (write && item && item[0] !== (userId === '900001' ? 'A' : 'B'))
        throw fail(403, 'permission_denied');
      const value = { userId, write: true };
      if (item && context.includeMetadata)
        value.metadata = { key: item, version: 1, parentItemKey: null, hasOfficialFile: false };
      return value;
    },
  },
  backend: {
    async ensure(object, bytes) {
      if (objects.has(object)) throw Error('unexpected duplicate PUT');
      objects.set(object, Buffer.from(bytes));
      await audit({ kind: 'upload', key: object.split('/')[4], bytes: bytes.length, hash: sha(bytes) });
    },
    async read(object) {
      const bytes = objects.get(object);
      if (!bytes) throw fail(404, 'cloud_absent');
      await audit({ kind: 'read', key: object.split('/')[4], bytes: bytes.length, hash: sha(bytes) });
      return bytes;
    },
  },
};
if (process.argv[3]) {
  const fixture = path.resolve(process.argv[3]);
  if (
    !/^paperbridge-openlist-[a-zA-Z0-9_-]+$/.test(path.basename(fixture)) ||
    path.dirname(fixture) !== path.dirname(root)
  )
    throw Error('test provider required');
  const data = JSON.parse(await readFile(path.join(fixture, 'fixture.json'), 'utf8'));
  if (data.mode !== 'local-driver' || !Number.isInteger(data.port) || data.port < 1024 || data.port > 65535)
    throw Error('local fixture required');
  config.openlistOrigin = 'http://127.0.0.1:' + data.port;
  const token = await readFile(path.join(fixture, 'local-service-token'), 'utf8');
  const cloud = new OpenListBackend(config, token, {
    fetch: async (url, opts) => {
      const p = new URL(url);
      if (p.origin !== config.openlistOrigin) throw Error('wrong host');
      const result = await fetch(url, opts);
      if (p.pathname === '/api/fs/put') {
        const object = decodeURIComponent(opts.headers['File-Path']);
        const bytes = opts.body;
        await audit({
          kind: 'upload',
          provider: 'OpenList Local',
          key: object.split('/')[4],
          bytes: bytes.length,
          hash: sha(bytes),
        });
      }
      return result;
    },
  });
  deps.backend = {
    putIfAbsent: (...args) => cloud.putIfAbsent(...args),
    async read(object, ctx) {
      const bytes = await cloud.read(object, ctx);
      const actual = await readFile(path.join(fixture, 'objects', ...object.split('/').slice(2)));
      if (!actual.equals(bytes)) throw Error('stored bytes disagree');
      await audit({
        kind: 'read',
        provider: 'OpenList Local',
        key: object.split('/')[4],
        bytes: bytes.length,
        hash: sha(bytes),
      });
      return bytes;
    },
  };
}
const a = await enroll(config, 'synthetic-mac-key', config.groups, { write: true }, deps);
const b = await enroll(config, 'synthetic-windows-key', config.groups, { write: true }, deps);
const server = await startService(config, deps);
for (const [role, session] of [
  ['A', a],
  ['B', b],
])
  await writeFile(
    path.join(root, role + '.json'),
    JSON.stringify({
      ...session,
      fixture: 'paperbridge-pair',
      storage: process.argv[3] ? 'OpenList Local' : 'memory',
      port: server.port,
    }),
    {
      flag: 'wx',
      mode: 0o600,
    },
  );
console.log('ready', server.port);
process.once('SIGTERM', () => server.close());
process.once('SIGINT', () => server.close());
