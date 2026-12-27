import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fail, uuid, mountName } from './common.mjs';
import { formats, leaf } from './formats.mjs';
import { verifyStream } from './spool.mjs';
import { authorizePolicy } from './policy.mjs';

export const packLimit = 2 * 1024 * 1024;
export const packType = 'application/x-paperbridge-pack';
const key = /^[A-Z0-9]{8}$/;
const hash = /^[0-9a-f]{64}$/;
const bad = () => { throw fail(500, 'invalid_manifest_record'); };

// Reserve a directory slot in the same transaction as the orphan records.
// Count *attempts*, not publications: even an interrupted PUT may have created
// a file. The exact bucket lives in each extent and survives retries/restores.
function reserveBucket(db, group) {
  const key = 'pack-bucket:' + group;
  const current = db.prepare('SELECT value FROM meta WHERE name=?').get(key);
  let id = randomUUID(), used = 0;
  if (current) {
    const [previous, count, extra] = current.value.split(':');
    if (!uuid.test(previous) || !/^[1-9][0-9]{0,2}$/.test(count) || Number(count) > 128 || extra !== undefined)
      throw fail(500, 'invalid_operation_record');
    if (Number(count) < 128) {
      id = previous;
      used = Number(count);
    }
  }
  db.prepare('INSERT OR REPLACE INTO meta(name,value) VALUES (?,?)').run(key, id + ':' + (used + 1));
  return id;
}

// The public manifest never carries offsets, sibling keys or a provider URL.
// A private logical object keeps the usual operation path plus a bounded extent.
export function extent(object, size) {
  if (!object.includes('#')) return null;
  const [logical, tag, first, operation, start, length, digest, extra] = object.split('#');
  const offset = Number(start), total = Number(length);
  if (!(tag === 'pb1' && key.test(first) || tag === 'pb2' && uuid.test(first)) || extra !== undefined ||
      !Number.isSafeInteger(size) || size < 8 || !uuid.test(operation) ||
      !hash.test(digest) || !Number.isSafeInteger(offset) || !Number.isSafeInteger(total) ||
      String(offset) !== start || String(total) !== length || offset < 8 ||
      size > 1048576 || offset + size > total || total > packLimit + 8) bad();
  const root = logical.split('/').slice(0, 4).join('/');
  const cloud = tag === 'pb1' ? root + '/' + first + '/' + operation + '/pack.bin'
    : root + '/packs-' + first + '/' + operation + '.bin';
  return { logical, cloud, offset, total, digest };
}

export function parsePack(req, config, groupId, session) {
  const raw = req.headers['x-paperbridge-pack'];
  const generation = req.headers['x-paperbridge-auto'];
  if (!config.lowMemory || config.membership?.groupId !== groupId || !session.issuer ||
      !session.groups.includes(groupId) || !session.write || !uuid.test(generation))
    throw fail(403, 'permission_denied');
  if (req.headers['content-type'] !== packType || typeof raw !== 'string' || raw.length > 4096)
    throw fail(400, 'invalid_pack');
  let rows;
  try { rows = JSON.parse(raw); } catch { throw fail(400, 'invalid_pack'); }
  if (!Array.isArray(rows) || rows.length < 2 || rows.length > 8) throw fail(400, 'invalid_pack');
  const keys = new Set(), ids = new Set();
  let sizeBytes = 8;
  const parts = rows.map((row) => {
    if (!Array.isArray(row) || row.length !== 7) throw fail(400, 'invalid_pack');
    const [attachmentKey, parentItemKey, mimeType, size, sha256, op, version] = row;
    if (typeof attachmentKey !== 'string' || !key.test(attachmentKey) || keys.has(attachmentKey) ||
        (parentItemKey !== null && (typeof parentItemKey !== 'string' || !key.test(parentItemKey))) ||
        !formats.includes(mimeType) || !Number.isSafeInteger(size) || size < 8 || size > 1048576 ||
        typeof sha256 !== 'string' || !hash.test(sha256) || typeof op !== 'string' || !uuid.test(op) ||
        ids.has(op) || !Number.isSafeInteger(version) || version < 1) throw fail(400, 'invalid_pack');
    keys.add(attachmentKey);
    ids.add(op);
    const offset = sizeBytes;
    sizeBytes += size;
    const identity = groupId + '/' + attachmentKey;
    const logical = '/' + mountName(config) + '/' + config.storageNamespace + '/' + identity + '/' + op + '/' + leaf(mimeType);
    const binding = JSON.stringify({
      owner: session.owner, userId: session.userId, identity, sha256, sizeBytes: size,
      ...(mimeType !== 'application/pdf' ? { mimeType } : {}), parentItemKey,
    });
    const manifest = {
      schemaVersion: 1, zoteroAPIOrigin: 'https://api.zotero.org', storageNamespace: config.storageNamespace,
      libraryType: 'group', groupId, attachmentKey, parentItemKey, manifestRevision: 1,
      contentRevision: 1, status: 'ready', sha256, sizeBytes: size, mimeType,
    };
    return { identity, op, logical, offset, version, binding, manifest };
  });
  if (sizeBytes > Math.min(packLimit + 8, config.maxBytes ?? 67108864) ||
      String(sizeBytes) !== req.headers['content-length']) throw fail(413, 'invalid_size');
  return { parts, sizeBytes, generation, groupId };
}

async function stage(req, spool, pack, consume) {
  const name = path.join(spool.dir, randomUUID() + '.part');
  const release = await spool.reserve(pack.sizeBytes, [name]);
  let file;
  try {
    file = await open(name, 'wx+', 0o600);
    const hash = createHash('sha256');
    let n = 0;
    for await (const chunk of req) {
      n += chunk.length;
      if (n > pack.sizeBytes) throw fail(422, 'incomplete_payload');
      hash.update(chunk);
      await file.writeFile(chunk);
    }
    if (n !== pack.sizeBytes) throw fail(422, 'incomplete_payload');
    const prefix = Buffer.alloc(8);
    await file.read(prefix, 0, 8, 0);
    if (prefix.toString('hex') !== '50425041434b310a') throw fail(422, 'invalid_pack');
    await file.sync();
    for (const { manifest, offset } of pack.parts)
      await verifyStream(createReadStream(name, { start: offset, end: offset + manifest.sizeBytes - 1 }),
        manifest, null, 'invalid_pack');
    return await consume(name, hash.digest('hex'));
  } catch (e) {
    if (['ENOSPC', 'EDQUOT'].includes(e.code)) throw fail(507, 'staging_full');
    if (e.code === 'invalid_pack') throw fail(422, 'invalid_pack');
    throw e;
  } finally {
    try {
      if (file) {
        try { await file.close(); } finally { await unlink(name); }
      }
    } finally { release(); }
  }
}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    fn();
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export async function* slice(file, offset, size) {
  for (let at = 0; at < size;) {
    const buf = Buffer.allocUnsafe(Math.min(65536, size - at));
    const { bytesRead } = await file.read(buf, 0, buf.length, offset + at);
    if (!bytesRead) throw fail(503, 'object_corrupt');
    at += bytesRead;
    yield buf.subarray(0, bytesRead);
  }
}

// Keep the existing per-item download and cache contract, including the final
// authorization check in the caller. Never send neighboring bytes to a member.
export async function fetchEntry(backend, entry, context, file) {
  const e = extent(entry.object, entry.manifest.sizeBytes);
  if (!e) return backend.readVerified(entry.object, entry.manifest, context, file);
  return backend.readSlice(e, entry.manifest, context, file);
}

export async function publishPack(req, pack, env) {
  const { config, store, authority, backend, spool, cache, session, token } = env;
  const { groupId, parts, generation, sizeBytes } = pack;
  function check() {
    env.compatible();
    const live = store.session(token);
    if (live.owner !== session.owner || live.key !== session.key || live.userId !== session.userId ||
        live.issuer !== session.issuer || !live.groups.includes(groupId) || !live.write)
      throw fail(403, 'permission_denied');
    for (const { manifest: m } of parts)
      authorizePolicy(store.db, config, live, groupId, { mimeType: m.mimeType, size: m.sizeBytes }, generation);
  }
  const ctx = { beforeNetwork: check };
  async function authorize() {
    check();
    const grant = await authority.inspect(session.key, groupId, null, true, undefined, {
      ...ctx, issuer: session.issuer, recipient: session.userId, fresh: true,
      packKeys: parts.map(({ manifest }) => manifest.attachmentKey),
    });
    check();
    if (!grant.write || grant.userId !== session.userId) throw fail(403, 'permission_denied');
    for (const { identity, version, manifest: m } of parts) {
      const z = grant.packMetadata?.get(m.attachmentKey);
      if (!z || z.parent !== m.parentItemKey || z.type !== m.mimeType ||
          !Number.isSafeInteger(z.version) || z.version < 1 || z.version > version ||
          (z.official && config.standardHashes?.[identity] !== m.sha256))
        throw fail(409, 'pack_split');
    }
  }
  await authorize();
  return stage(req, spool, pack, async (name, digest) => {
    check();
    const first = parts[0];
    const previous = store.operation(first.op);
    const reference = (p, tag, anchor) =>
      [p.logical, tag, anchor, first.op, p.offset, sizeBytes, digest].join('#');
    const [, tag, anchor] = previous ? previous.object.split('#') : [];
    if (previous && !(tag === 'pb1' && anchor === first.manifest.attachmentKey ||
                      tag === 'pb2' && uuid.test(anchor))) throw fail(409, 'pack_split');
    const expected = { sizeBytes, mimeType: packType, sha256: digest };
    let found = 0, committed = 0;
    for (const p of parts) {
      if (previous) p.object = reference(p, tag, anchor);
      const prior = store.operation(p.op);
      const live = store.manifest(p.identity);
      if (prior && (prior.binding !== p.binding || prior.identity !== p.identity || prior.object !== p.object))
        throw fail(409, 'pack_split');
      if (prior) found++;
      if (live) {
        if (prior?.state !== 'committed' || live.object !== p.object ||
            prior.manifest !== JSON.stringify(p.manifest) || prior.manifest !== JSON.stringify(live.manifest))
          throw fail(409, 'pack_split');
        committed++;
      } else if (prior?.state === 'committed') throw fail(500, 'invalid_operation_record');
    }
    const reply = { entries: parts.map(p => p.manifest) };
    if (committed === parts.length) {
      env.usage?.uploaded(0, 0);
      return reply;
    }
    if (committed || (found && found !== parts.length)) throw fail(409, 'pack_split');
    check();
    transaction(store.db, () => {
      const bucket = found ? null : reserveBucket(store.db, groupId);
      for (const p of parts) {
        if (!found) p.object = reference(p, 'pb2', bucket);
        store.stage(p.op, p.binding, p.identity, p.object);
        store.state(p.op, 'orphan');
      }
    });
    const { cloud } = extent(first.object, first.manifest.sizeBytes);
    await backend.putSnapshot(cloud, name, expected, ctx, !found);
    await spool.readScratch(sizeBytes, async (verified) => {
      await backend.readVerified(cloud, expected, ctx, verified);
      for (const p of parts) await verifyStream(slice(verified, p.offset, p.manifest.sizeBytes), p.manifest);
      await authorize();
      check();
      transaction(store.db, () => {
        const insert = store.db.prepare('INSERT INTO manifests(identity,json,object) VALUES(?,?,?)');
        const commit = store.db.prepare("UPDATE operations SET state='committed',manifest=? WHERE id=?");
        for (const p of parts) {
          const json = JSON.stringify(p.manifest);
          insert.run(p.identity, json, p.object);
          commit.run(json, p.op);
        }
        env.usage?.uploaded(parts.length, parts.reduce((n,p) => n + p.manifest.sizeBytes, 0));
      });
      for (const p of parts) {
        if (!cache.eligible(p)) continue;
        let slot;
        try {
          slot = await spool.openScratch(p.manifest.sizeBytes);
          await verifyStream(slice(verified, p.offset, p.manifest.sizeBytes), p.manifest, slot.file);
          await cache.remember({ object: p.object, manifest: p.manifest }, slot);
          slot = undefined;
        } catch { /* The durable publication does not depend on the read cache. */ }
        finally { await slot?.close(); }
      }
    });
    return reply;
  });
}
