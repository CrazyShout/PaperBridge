// Invoked by the native smoke runner, with a new private directory on every run.
import { enroll, startService, renew } from '../service/service.mjs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
const root = path.resolve(process.argv[2]);
if (!/^paperbridge-smoke-[\w-]+$/.test(path.basename(root))) throw Error('test directory required');
const config = {
  stateDir: path.join(root, 'state'),
  storageNamespace: 'synthetic-smoke',
  groups: ['999000001'],
  port: 0,
  openlistOrigin: 'http://127.0.0.1:5244',
};
const objects = new Map();
const deps = {
  authority: {
    async inspect(key, group, item, write, parent) {
      return {
        userId: '900001',
        write: true,
        metadata: { key: item, version: 1, parentItemKey: parent ?? null, hasOfficialFile: false },
      };
    },
  },
  backend: {
    async ensure(object, bytes) {
      objects.set(object, bytes);
    },
    async read(object) {
      if (!objects.has(object)) throw Error('no synthetic object');
      return objects.get(object);
    },
  },
};
const session = await enroll(config, 'local-fixture-only', config.groups, { write: true }, deps);
let replacement;
await renew(
  config,
  session.token,
  'synthetic-renewal',
  async (next) => {
    replacement = next;
  },
  deps,
);
const server = await startService(config, deps);
await writeFile(
  path.join(root, 'session.json'),
  JSON.stringify({ ...replacement, previousToken: session.token, port: server.port }),
  { mode: 0o600, flag: 'wx' },
);
console.log('ready');
process.once('SIGTERM', () => server.close());
process.once('SIGINT', () => server.close());
