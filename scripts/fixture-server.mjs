// P1 loopback test transport. NO real Zotero authorization; never expose to a network.
import http from 'node:http';
import { createReadStream } from 'node:fs';
import { open, mkdir, readFile, writeFile, link, stat, appendFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

const digest = async file => {
  const hash = createHash('sha256'); let sizeBytes = 0;
  for await (const chunk of createReadStream(file)) { hash.update(chunk); sizeBytes += chunk.length; }
  return { sha256: hash.digest('hex'), sizeBytes };
};
const load = async file => { try { return JSON.parse(await readFile(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
async function immutableJSON(file, value) {
  const temp = file + '.' + randomUUID() + '.tmp';
  const handle = await open(temp, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); } finally { await handle.close(); }
  try { await link(temp, file); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  // P1 retains staging, including temporary metadata, for failure investigation.
}
const fail = (code, message) => Object.assign(new Error(message), { status: code });
export async function startFixtureServer(config) {
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(config.storageNamespace) || !path.isAbsolute(config.root)) throw Error('Invalid configuration');
  const maxBytes = config.maxBytes || 64 * 1024 * 1024, maxSpoolBytes = config.maxSpoolBytes || 512 * 1024 * 1024;
  const dirs = Object.fromEntries(['objects', 'manifests', 'operations', 'staging'].map(k => [k, path.join(config.root, k)]));
  for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true, mode: 0o700 });
  let serial = Promise.resolve();
  const audit = event => appendFile(path.join(config.root, 'audit.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n', { mode: 0o600 });
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    let entry;
    try {
      if (req.headers.origin) throw fail(403, 'browser_origin_rejected');
      const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
      entry = config.sessions.find(s => /^[a-f0-9]{64}$/.test(token) && timingSafeEqual(Buffer.from(s.token), Buffer.from(token)));
      if (!entry) throw fail(401, 'needs_auth');
      const match = /^\/v1\/groups\/([1-9][0-9]{0,14})\/items\/([A-Z0-9]{8})(\/content)?$/.exec(req.url);
      if (!match) throw fail(400, 'invalid_path');
      const [, groupId, attachmentKey, content] = match;
      if (!entry.groups.includes(groupId)) throw fail(403, 'permission_denied');
      const key = groupId + '-' + attachmentKey;
      const mf = path.join(dirs.manifests, key + '.json');
      const readManifest = () => load(mf);
      if (req.method === 'GET') {
        const manifest = await readManifest();
        if (!manifest) throw fail(404, 'not_published');
        if (!content) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(manifest)); return; }
        const file = path.join(dirs.objects, key + '-' + manifest.sha256 + '.pdf');
        const actual = await digest(file).catch(() => { throw fail(503, 'object_missing'); });
        if (actual.sha256 !== manifest.sha256 || actual.sizeBytes !== manifest.sizeBytes) throw fail(503, 'object_corrupt');
        res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Length', String(manifest.sizeBytes));
        await audit({ action: 'download', actor: entry.id, groupId, attachmentKey, sha256: manifest.sha256, bytes: manifest.sizeBytes });
        await pipeline(createReadStream(file), res); return;
      }
      if (req.method !== 'PUT' || content) throw fail(405, 'method_not_allowed');
      if (!entry.write) throw fail(403, 'permission_denied');
      const sha256 = String(req.headers['x-content-sha256'] || '');
      const operationId = String(req.headers['x-operation-id'] || '');
      const parentItemKey = String(req.headers['x-parent-key'] || '') || null;
      const sizeBytes = Number(req.headers['content-length']);
      if (!/^[a-f0-9]{64}$/.test(sha256) || !/^[a-f0-9-]{36}$/.test(operationId)
        || (parentItemKey !== null && !/^[A-Z0-9]{8}$/.test(parentItemKey))) throw fail(400, 'invalid_headers');
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 8 || sizeBytes > maxBytes) throw fail(413, 'invalid_size');
      const perform = async () => {
        // One writer, bounded staging quota. This is a local filesystem, never a cloud mount.
        let staged = 0;
        for (const f of await readdir(dirs.staging)) staged += (await stat(path.join(dirs.staging, f))).size;
        if (staged + sizeBytes > maxSpoolBytes) throw fail(507, 'staging_full');
        const opFile = path.join(dirs.operations, operationId + '.json');
        const previous = await load(opFile);
        if (previous && (previous.actor !== entry.id || previous.key !== key || previous.sha256 !== sha256 || previous.sizeBytes !== sizeBytes)) throw fail(409, 'operation_conflict');
        const temp = path.join(dirs.staging, randomUUID() + '.pdf');
        const handle = await open(temp, 'wx', 0o600);
        const hash = createHash('sha256'); let received = 0, signature = Buffer.alloc(0);
        try {
          for await (const chunk of req) {
            if (signature.length < 5) signature = Buffer.concat([signature, chunk.subarray(0, 5 - signature.length)]);
            received += chunk.length;
            if (received > sizeBytes || received > maxBytes) throw fail(413, 'invalid_size');
            hash.update(chunk); await handle.writeFile(chunk);
            config.onUploadChunk?.({ groupId, attachmentKey, received });
          }
          await handle.sync();
        } finally { await handle.close(); }
        if (signature.toString() !== '%PDF-') throw fail(400, 'not_pdf');
        if (received !== sizeBytes || hash.digest('hex') !== sha256) throw fail(422, 'digest_mismatch');
        const object = path.join(dirs.objects, key + '-' + sha256 + '.pdf');
        try { await link(temp, object); } catch (e) { if (e.code !== 'EEXIST') throw e; }
        const actual = await digest(object);
        if (actual.sha256 !== sha256 || actual.sizeBytes !== sizeBytes) throw fail(422, 'readback_mismatch');
        const existing = await readManifest();
        if (existing && (existing.sha256 !== sha256 || existing.sizeBytes !== sizeBytes)) throw fail(409, 'content_conflict');
        const manifest = existing || { schemaVersion: 1, zoteroAPIOrigin: 'https://api.zotero.org',
          storageNamespace: config.storageNamespace, libraryType: 'group', groupId, attachmentKey,
          parentItemKey, manifestRevision: 1, contentRevision: 1, status: 'ready', sha256, sizeBytes, mimeType: 'application/pdf' };
        if (!existing) await immutableJSON(mf, manifest);
        await immutableJSON(opFile, { actor: entry.id, key, sha256, sizeBytes, manifest });
        await audit({ action: 'publish', actor: entry.id, groupId, attachmentKey, sha256, bytes: sizeBytes, reused: !!existing });
        return manifest;
      };
      const operation = serial.catch(() => {}).then(perform); serial = operation;
      const manifest = await operation;
      if (config.dropNextCommitResponse) { config.dropNextCommitResponse = false; res.destroy(); return; }
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(manifest));
    } catch (e) {
      if (!res.headersSent) { res.statusCode = e.status || 500; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ error: e.status ? e.message : 'internal_error' })); }
      else res.destroy();
    }
  });
  server.requestTimeout = 60000;
  server.headersTimeout = 15000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.port ?? 0, '127.0.0.1', resolve); });
  return { server, port: server.address().port, drain: () => serial.catch(() => {}), close: () => new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); }) };
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw Error('Usage: node scripts/fixture-server.mjs /absolute/path/to/config.json');
  const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
  const running = await startFixtureServer(config);
  console.log(`P1 TEST ONLY: listening on http://127.0.0.1:${running.port}`);
  process.on('SIGTERM', () => running.close());
}
