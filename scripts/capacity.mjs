// Local OpenList only. The eight test identities have no external credentials.
import { enroll, startService } from '../service/service.mjs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
const root = path.resolve(process.argv[2]);
assert.match(path.basename(root), /^paperbridge-openlist-[a-zA-Z0-9_-]+$/);
const fixture = JSON.parse(await readFile(path.join(root, 'fixture.json')));
assert.equal(fixture.mode, 'local-driver');
const config = {
  stateDir: path.join(root, 'state'),
  storageNamespace: 'local-capacity',
  lowMemory: true,
  maxBytes: 104857600,
  maxSpoolBytes: 268435456,
  readCacheBytes: 33554432,
  groups: ['999000001'],
  port: 0,
  openlistOrigin: 'http://127.0.0.1:' + fixture.port,
  openlistTokenFile: path.join(root, 'local-service-token'),
};
const deps = {
  authority: {
    async inspect(key, g, item, write, parent) {
      assert.equal(g, config.groups[0]);
      assert.match(key, /^local-user-[1-8]$/);
      return {
        userId: key.slice(-1),
        write: true,
        metadata: { key: item, version: 1, parentItemKey: parent ?? null, hasOfficialFile: false },
      };
    },
  },
};
const sessions = [];
for (let i = 1; i <= 8; i++)
  sessions.push((await enroll(config, 'local-user-' + i, config.groups, { write: true }, deps)).token);
const server = await startService(config, deps);
await writeFile(path.join(root, 'local.json'), JSON.stringify({ sessions, port: server.port }), {
  flag: 'wx',
  mode: 0o600,
});
process.on('SIGTERM', async () => {
  await server.close();
  process.exit(0);
});
