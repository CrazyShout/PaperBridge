// Prepare a single synthetic item in a fresh persistent store. The client
// never receives this file unless it actually requests it over loopback.
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { enroll, startService } from '../service/service.mjs';
import { sha } from '../service/common.mjs';

const root = path.resolve(process.argv[2]);
if (!/^paperbridge-smoke-[\w-]+$/.test(path.basename(root))) throw Error('test only');
const data = await readFile(new URL('./fixtures/plain.pdf', import.meta.url));
const name = path.join(root, 'restart-session.json');
const first = process.argv[3] === 'seed';
const config = {
  stateDir: path.join(root, 'restart-state'),
  storageNamespace: 'synthetic-smoke',
  groups: ['999000001'],
  openlistOrigin: 'http://127.0.0.1:5244',
  port: 0,
};
const record = async (kind) =>
  appendFile(
    path.join(root, 'restart-events.jsonl'),
    JSON.stringify({ kind, phase: first ? 'seed' : 'resume' }) + '\n',
    { mode: 0o600 },
  );
const deps = {
  authority: {
    async inspect(key, group, item, write, parent) {
      if (
        group !== '999000001' ||
        (item && item !== 'RETRY234') ||
        (parent !== undefined && parent !== 'PARENT23')
      )
        throw Error('wrong synthetic scope');
      return {
        userId: '900001',
        write: true,
        metadata: { key: item, version: 1, hasOfficialFile: false, parentItemKey: 'PARENT23' },
      };
    },
  },
  backend: {
    async ensure(object, bytes) {
      if (!first || !bytes.equals(data)) throw Error('unexpected write');
      await writeFile(path.join(root, 'fixture-object.pdf'), bytes, { flag: 'wx', mode: 0o600 });
      await record('upload');
    },
    async read() {
      const bytes = await readFile(path.join(root, 'fixture-object.pdf'));
      await record('read');
      return bytes;
    },
  },
};
if (first) {
  const session = await enroll(config, 'restart-synthetic-only', config.groups, { write: true }, deps);
  const server = await startService(config, deps);
  try {
    const r = await fetch('http://127.0.0.1:' + server.port + '/v1/groups/999000001/items/RETRY234', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + session.token,
        'Content-Type': 'application/pdf',
        'X-Operation-ID': randomUUID(),
        'X-Parent-Key': 'PARENT23',
        'X-Content-SHA256': sha(data),
      },
      body: data,
    });
    if (!r.ok) throw Error('fixture publication failed');
    await r.json();
    await writeFile(name, JSON.stringify({ ...session, port: server.port, fixtureHash: sha(data) }), {
      mode: 0o600,
      flag: 'wx',
    });
  } finally {
    await server.close();
  }
} else {
  if (process.argv[3] !== 'resume') throw Error('unknown mode');
  const session = JSON.parse(await readFile(name, 'utf8'));
  const server = await startService({ ...config, port: session.port }, deps);
  console.log('ready');
  process.once('SIGTERM', () => server.close());
  process.once('SIGINT', () => server.close());
}
