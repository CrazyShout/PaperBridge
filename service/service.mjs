import { deviceUsage } from './usage.mjs';
import { fetchEntry, parsePack, publishPack } from './pack.mjs';
import { authorizePolicy } from './policy.mjs';
import { membershipHandler, sessionMembership } from './membership.mjs';
import { formats, leaf, validPrefix } from './formats.mjs';
import http from 'node:http';
import { scheduleSponsor } from './sponsor.mjs';
import { redeem } from './invite.mjs';
import { pipeline } from 'node:stream/promises';
import { ReadCache, blocks } from './read-cache.mjs';
import { Spool, verifySnapshot, verifyStream } from './spool.mjs';
import { readFile, open, unlink, link } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { Store } from './store.mjs';
import { verifyRecord } from './integrity.mjs';
import { ZoteroAuthority } from './zotero.mjs';
import { OpenListBackend } from './openlist.mjs';
import { mountName, fail, sha, uuid, privateFile, privateFileStat, configCheck } from './common.mjs';
function dependencies(config, injected) {
  return { authority: injected.authority || new ZoteroAuthority(config), backend: injected.backend };
}
export async function enroll(config, key, groups, grants = { write: false }, injected = {}, saveNewSession) {
  configCheck(config);
  if (
    typeof key !== 'string' ||
    key.length < 8 ||
    key.length > 256 ||
    /\s/.test(key) ||
    !Array.isArray(groups) ||
    !groups.length ||
    groups.some((g) => !config.groups.includes(g)) ||
    typeof grants.write !== 'boolean'
  )
    throw fail(400, 'invalid_enrollment');
  const { authority } = dependencies(config, injected);
  let userId;
  for (const group of groups) {
    const verified = await authority.inspect(key, group, null, grants.write, undefined, { fresh: true });
    if (grants.write && !verified.write) throw fail(403, 'permission_denied');
    if (userId && userId !== verified.userId) throw fail(403, 'identity_changed');
    userId = verified.userId;
  }
  const store = await Store.open(config);
  try {
    const token = randomBytes(32).toString('hex');
    const scope = [...new Set(groups)];
    if (saveNewSession) await saveNewSession({ token, userId, groups: scope, write: grants.write });
    return store.addSession(key, scope, grants.write, userId, undefined, token);
  } finally {
    await store.close();
  }
}
export async function renew(config, previousToken, key, saveNewSession, injected = {}) {
  configCheck(config);
  if (
    typeof key !== 'string' ||
    key.length < 8 ||
    key.length > 256 ||
    /\s/.test(key) ||
    typeof saveNewSession !== 'function'
  )
    throw fail(400, 'invalid_enrollment');
  const store = await Store.open(config, { create: false });
  try {
    const target = store.renewalTarget(previousToken);
    const { authority } = dependencies(config, injected);
    if (!target.groups.length) throw fail(403, 'permission_denied');
    for (const group of target.groups) {
      if (!config.groups.includes(group)) throw fail(403, 'permission_denied');
      const grant = await authority.inspect(key, group, null, target.write, undefined, { fresh: true });
      if (grant.userId !== target.userId || (target.write && !grant.write))
        throw fail(403, 'permission_denied');
    }
    const token = randomBytes(32).toString('hex');
    // Save the replacement privately before invalidating the current session.
    // A failed write leaves the previous bearer untouched.
    const { userId, groups, write } = target;
    await saveNewSession({ token, userId, groups, write });
    const expiresAt = store.rotateSession(previousToken, key, target, token);
    return { expiresAt };
  } finally {
    await store.close();
  }
}

async function stageBody(req, config, metadata, committed, spool) {
  const expected = Number(req.headers['content-length']),
    max = config.maxBytes ?? 67108864;
  if (!Number.isSafeInteger(expected) || expected < 8 || expected > max) throw fail(413, 'invalid_size');
  const staging = path.join(config.stateDir, 'staging');
  const file = path.join(staging, metadata.op + '.pdf'),
    scratch = path.join(staging, randomUUID() + '.part');
  let h, existing, release;
  if (!committed) {
    try {
      existing = await privateFileStat(file);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    if (!existing) {
      release = await spool.reserve(expected, [scratch, file]);
      try {
        h = await open(scratch, 'wx', 0o600);
      } catch (e) {
        release();
        if (e.code === 'ENOSPC' || e.code === 'EDQUOT') throw fail(507, 'staging_full');
        throw e;
      }
    }
  }
  const hash = createHash('sha256');
  let prefix = Buffer.alloc(0),
    complete = false;
  let length = 0;
  try {
    for await (const chunk of req) {
      length += chunk.length;
      if (length > expected || length > max) throw fail(413, 'invalid_size');
      if (prefix.length < 256) prefix = Buffer.concat([prefix, chunk.subarray(0, 256 - prefix.length)]);
      hash.update(chunk);
      if (h) await h.writeFile(chunk);
    }
    if (length !== expected || !validPrefix(prefix, metadata.mimeType) || hash.digest('hex') !== metadata.digest)
      throw fail(422, 'invalid_pdf_or_digest');
    if (h) await h.sync();
    complete = true;
  } catch (e) {
    if (e.status) throw e;
    if (e.code === 'ENOSPC' || e.code === 'EDQUOT') throw fail(507, 'staging_full');
    throw fail(422, 'incomplete_payload');
  } finally {
    if (h) {
      try {
        await h.close();
        if (complete) await link(scratch, file);
      } finally {
        try {
          await unlink(scratch);
        } finally {
          release();
        }
      }
    }
  }
  if (committed) return null;
  if (existing && existing.size !== expected) throw fail(503, 'staging_corrupt');
  if (config.lowMemory) {
    await verifySnapshot(file, { sizeBytes: expected, sha256: metadata.digest, mimeType: metadata.mimeType });
    return { file, created: !!h };
  }
  const bytes = await readFile(file);
  if (
    bytes.length !== expected ||
    !validPrefix(bytes, metadata.mimeType) ||
    sha(bytes) !== req.headers['x-content-sha256']
  )
    throw fail(503, 'staging_corrupt');
  return { bytes, created: !!h, file };
}
function validateMetadata(req, config) {
  const digest = req.headers['x-content-sha256'],
    op = req.headers['x-operation-id'],
    parent = req.headers['x-parent-key'] || null;
  if (
    typeof digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(digest) ||
    typeof op !== 'string' ||
    !uuid.test(op) ||
    (parent !== null && (typeof parent !== 'string' || !/^[A-Z0-9]{8}$/.test(parent)))
  )
    throw fail(400, 'invalid_headers');
  const size = Number(req.headers['content-length']);
  if (config.maxBytes === 104857600 && Number.isSafeInteger(size) && size > config.maxBytes)
    throw fail(413, 'pdf_over_limit');
  if (!Number.isSafeInteger(size) || size < 8 || size > (config.maxBytes ?? 67108864))
    throw fail(413, 'invalid_size');
  const mimeType = (req.headers['content-type'] ?? 'application/pdf').toLowerCase();
  if (!formats.includes(mimeType))
    throw fail(415, 'unsupported_attachment');
  return { digest, op, parent, size, mimeType };
}
function verify(bytes, manifest) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
  if (
    bytes.length !== manifest.sizeBytes ||
    sha(bytes) !== manifest.sha256 ||
    !validPrefix(bytes, manifest.mimeType)
  )
    throw fail(503, 'object_corrupt');
  return bytes;
}
export async function startService(config, injected = {}) {
  configCheck(config);
  const store = await Store.open(config, { create: false });
  let backend, authority;
  try {
    ({ authority, backend } = dependencies(config, injected));
    if (!backend) {
      const token = (await privateFile(config.openlistTokenFile)).toString('utf8').trim();
      backend = new OpenListBackend(config, token);
    }
  } catch (e) {
    await store.close();
    throw e;
  }
  if (
    config.lowMemory &&
    (typeof backend.readVerified !== 'function' || typeof backend.putSnapshot !== 'function')
  ) {
    await store.close();
    throw fail(400, 'streaming_backend_required');
  }
  const membership = membershipHandler(store,config,authority);
  const spool = new Spool(config);
  const cache = new ReadCache(spool, config.readCacheBytes);
  let activations = 0,
    feeds = 0,
    downloads = 0,
    queuedWrites = 0;
  let serial = Promise.resolve(),
    closing;
  const pending = new Set();
  const packCapable = config.lowMemory && config.membership && typeof backend.readSlice === 'function';
  function enqueueWrite(req, perform) {
    if (queuedWrites >= 8) throw Object.assign(fail(503, 'service_busy'), { retryAfter: 2 });
    req.pause();
    queuedWrites++;
    const job = serial.catch(() => {}).then(perform).finally(() => { queuedWrites--; });
    serial = job;
    return job;
  }
  // Only negotiated content requests can wait. Queued clients own no file,
  // upstream call, or byte reservation until handed the single reader slot.
  const readers = [];
  function acquire(res, wait, identity) {
    if (downloads < (config.lowMemory ? 1 : 2)) {
      downloads++;
      return;
    }
    const busy = () => Object.assign(fail(503, 'service_busy'), { retryAfter: 2 });
    if (!wait || readers.length >= 7 || res.destroyed) throw busy();
    return new Promise((resolve, reject) => {
      const remove = () => {
        clearTimeout(timer);
        res.off('close', cancel);
        const n = readers.indexOf(grant);
        if (n !== -1) readers.splice(n, 1);
      };
      const cancel = () => {
        remove();
        reject(busy());
      };
      const grant = (handoff) => {
        remove();
        resolve(handoff);
      };
      grant.identity = identity;
      const timer = setTimeout(
        cancel,
        config.readCacheBytes && config.maxBytes >= 104857600 ? 180000 : 20000,
      );
      readers.push(grant);
      res.once('close', cancel);
    });
  }
  function release(handoff) {
    if (readers.length) readers[0](handoff);
    else downloads--;
  }
  const server = http.createServer((req, res) => {
    const job = handle(req, res);
    pending.add(job);
    job.then(
      () => pending.delete(job),
      () => {
        pending.delete(job);
        res.destroy();
      },
    );
  });
  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    const json = (value) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(value));
    };
    let usage, direction;
    try {
      const address = server.address();
      if (!address || closing) throw fail(503, 'service_busy');
      if (
        req.headers.origin ||
        (req.headers.host !== `127.0.0.1:${address.port}` &&
          !(config.memberPort && req.headers.host === '127.0.0.1:' + config.memberPort))
      )
        throw fail(403, 'browser_origin_rejected');
      if (config.memberPort && req.method === 'POST' && req.url === '/v1/activate') {
        if (
          req.headers['content-type'] !== 'application/json' ||
          !Number.isSafeInteger(Number(req.headers['content-length'])) ||
          Number(req.headers['content-length']) > 2048
        )
          throw fail(400, 'invalid_invite');
        if (activations >= 2) throw fail(503, 'service_busy');
        activations++;
        try {
          let data = '';
          for await (const chunk of req) {
            data += chunk.toString('utf8');
            if (data.length > 2048) throw fail(400, 'invalid_invite');
          }
          let input;
          try {
            input = JSON.parse(data);
          } catch {
            throw fail(400, 'invalid_invite');
          }
          json(await redeem(store, config, authority, input));
          return;
        } finally {
          activations--;
        }
      }
      const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '')?.[1];
      if (['/v1/apply','/v1/receipt','/v1/manage'].includes(req.url)) {
        json(await membership(req,token));
        return;
      }
      const session = store.session(token);
      const subject = session.issuer ? { issuer: session.issuer, recipient: session.userId } : {};
      if (config.memberPort && req.headers.host === '127.0.0.1:' + config.memberPort && !session.issuer)
        throw fail(403, 'device_required');
      usage = deviceUsage(store.db, config, session);
      if (req.method === 'GET' && req.url === '/v1/session') {
        const groups = [];
        for (const group of session.groups) {
          if (!config.groups.includes(group)) throw fail(403, 'permission_denied');
          const verified = await authority.inspect(session.key, group, null, false, undefined, {
            ...subject,
            beforeNetwork: () => store.session(token),
          });
          if (verified.userId !== session.userId) throw fail(403, 'identity_changed');
          groups.push({ groupId: group, write: session.write && verified.write });
        }
        const live = store.session(token);
        if (live.owner !== session.owner || live.userId !== session.userId || live.key !== session.key)
          throw fail(401,'needs_auth');
        const membershipInfo = sessionMembership(store,config,live);
        usage?.connected();
        json({
          ...(membershipInfo ? { deviceStats: 1 } : {}),
          ...(membershipInfo ? {membership: membershipInfo} : {}),
          schemaVersion: 1,
          userId: session.userId,
          storageNamespace: config.storageNamespace,
          groups,
          expiresAt: session.expiresAt,
          publicationIndex: 1,
          attachmentFormats: formats,
          boundReads: 1,
          ...(packCapable && membershipInfo ? { smallPacks: 1 } : {}),
          previousTokenSha256: store.previousHash(session.owner),
          maxBytes: config.maxBytes ?? 67108864,
        });
        return;
      }
      const packed = /^\/v1\/groups\/([1-9][0-9]{0,14})\/packs$/.exec(req.url);
      if (packed) {
        if (!packCapable || req.method !== 'PUT') throw fail(405, 'method_not_allowed');
        direction = 'up';
        const pack = parsePack(req, config, packed[1], session);
        const result = await enqueueWrite(req, () => publishPack(req, pack, {
          config, store, authority, backend, spool, cache, session, token, usage,
        }));
        json(result);
        return;
      }
      const feed =
        /^\/v1\/groups\/([1-9][0-9]{0,14})\/changes\?since=(0|[a-f0-9]{24}\.(?:0|[1-9][0-9]{0,15}))$/.exec(
          req.url,
        );
      if (feed && req.method === 'GET') {
        const [, group, since] = feed;
        if (!session.groups.includes(group) || !config.groups.includes(group))
          throw fail(403, 'permission_denied');
        if (feeds >= 2) throw Object.assign(fail(503, 'service_busy'), { retryAfter: 2 });
        const check = () => {
          const live = store.session(token);
          if (
            live.owner !== session.owner ||
            live.userId !== session.userId ||
            live.key !== session.key ||
            !live.groups.includes(group)
          )
            throw fail(401, 'needs_auth');
        };
        feeds++;
        try {
          const ctx = { ...subject, beforeNetwork: check };
          const page = store.changes(group, since);
          const items = page.rows.map((row) => {
            const m = verifyRecord(config, row.identity, JSON.parse(row.json), row.object);
            if (m.groupId !== group) throw fail(500, 'invalid_manifest_record');
            return m;
          });
          // Check group access even on an empty page. Never expose a provider path.
          const allowed = await authority.inspect(session.key, group, null, false, undefined, {
            ...ctx,
            fresh: items.length > 0,
            batch: items.map((m) => m.attachmentKey),
          });
          check();
          if (allowed.userId !== session.userId) throw fail(403, 'identity_changed');
          const entries = items.filter((m) => allowed.visible?.has(m.attachmentKey) &&
            (m.mimeType === 'application/pdf' || req.headers['x-paperbridge-formats'] === '2'));
          if (items.length && !allowed.visible) throw fail(503, 'invalid_metadata');
          // The incoming cursor acknowledges the *previous* durable page. A response
          // may never reach the device, and filtered entries still advance the feed.
          if (usage) {
            const [tag, n] = since.split('.');
            const pos = Number(n);
            if (since === '0' || tag !== page.cursor.split('.')[0]) usage.index(0);
            else if (Number.isSafeInteger(pos) && store.db.prepare(
              'SELECT coalesce(max(seq),0) >= ? AS valid FROM publications WHERE group_id=?'
            ).get(pos,group).valid) usage.index(pos);
          }
          json({
            schemaVersion: 1,
            storageNamespace: config.storageNamespace,
            groupId: group,
            cursor: page.cursor,
            more: page.more,
            entries,
          });
          return;
        } finally {
          feeds--;
        }
      }
      const match = /^\/v1\/groups\/([1-9][0-9]{0,14})\/items\/([A-Z0-9]{8})(\/content|\/metadata)?$/.exec(
        req.url,
      );
      if (!match) throw fail(400, 'invalid_path');
      const [, groupId, attachmentKey, content] = match;
      const identity = groupId + '/' + attachmentKey;
      if (!session.groups.includes(groupId) || !config.groups.includes(groupId))
        throw fail(403, 'permission_denied');
      if (req.method === 'PUT' && !content) direction = 'up';
      if (req.method === 'GET' && content === '/content') direction = 'down';
      if (direction === 'down' && usage) {
        // Finish covers cache hits, queued handoffs, range, stream and buffered
        // responses. A socket close without finish must not count payload bytes.
        let complete = false;
        res.once('finish', () => {
          complete = true;
          const bytes = Number(res.getHeader('Content-Length'));
          if (res.statusCode === 200 && Number.isSafeInteger(bytes) && bytes > 0)
            usage.downloaded(bytes);
        });
        res.once('close', () => {
          if (!complete && direction) usage.failed('down', {code:'ERR_STREAM_PREMATURE_CLOSE'});
        });
      }
      const metadata = req.method === 'PUT' ? validateMetadata(req, config) : null;
      const checkSession = (write) => {
        const current = store.session(token);
        if (
          current.owner !== session.owner ||
          current.userId !== session.userId ||
          current.key !== session.key
        )
          throw fail(401, 'needs_auth');
        if (!current.groups.includes(groupId) || (write && !current.write))
          throw fail(403, 'permission_denied');
        if (write) authorizePolicy(store.db,config,current,groupId,metadata,req.headers['x-paperbridge-auto']);
        return current;
      };
      const readContext = { beforeNetwork: () => checkSession(false) },
        writeContext = { beforeNetwork: () => checkSession(true) };
      if (req.method !== 'GET' && (req.method !== 'PUT' || content)) throw fail(405, 'method_not_allowed');
      if (metadata) checkSession(true);
      const authorize = async (write, parent, options = {}) => {
        checkSession(write);
        const current = await authority.inspect(session.key, groupId, attachmentKey, write, parent, {
          ...subject,
          ...(write ? writeContext : readContext),
          ...options,
        });
        checkSession(write);
        if (current.userId !== session.userId) throw fail(403, 'identity_changed');
        if (write && current.write !== true) throw fail(403, 'permission_denied');
        if (options.includeMetadata) {
          const m = current.metadata;
          if (
            !m ||
            m.key !== attachmentKey ||
            !Number.isSafeInteger(m.version) ||
            m.version < 1 ||
            typeof m.hasOfficialFile !== 'boolean' ||
            (m.parentItemKey !== null &&
              (typeof m.parentItemKey !== 'string' || !/^[A-Z0-9]{8}$/.test(m.parentItemKey)))
          )
            throw fail(503, 'invalid_metadata');
          if (write && (m.mimeType ?? 'application/pdf') !== metadata.mimeType) throw fail(415, 'unsupported_attachment');
          if (write && m.parentItemKey !== parent) throw fail(403, 'attachment_unavailable');
        }
        if (
          write &&
          current.metadata.hasOfficialFile &&
          !store.manifest(identity) &&
          config.standardHashes?.[identity] !== metadata.digest
        )
          throw fail(409, 'legacy_requires_consensus');
        return current;
      };
      if (req.method === 'GET') {
        const binding = req.headers['x-paperbridge-reader'];
        if (binding !== undefined) {
          if (content !== '/content' || binding !== session.userId + '/' + config.storageNamespace)
            throw fail(403, 'identity_changed');
          res.setHeader('X-PaperBridge-Reader', binding);
        }
        const started = performance.now();
        const reading = content === '/content';
        const contentHeaders = (manifest) => {
          res.setHeader('Content-Type', manifest.mimeType === 'application/pdf' ? manifest.mimeType : 'application/octet-stream');
          res.setHeader('Content-Disposition', 'attachment');
        };
        // Pass an oversized verified scratch file directly to the next
        // queued reader of the same item. No large object stays idle.
        let handoff = reading ? await acquire(res, !!binding, identity) : undefined;
        let outgoing;
        const shareNext = (entry, slot) => {
          if (cache.limit && !cache.eligible(entry) && readers[0]?.identity === identity) {
            outgoing = { entry, slot };
            return true;
          }
          return false;
        };
        try {
          if (reading && res.destroyed) return;
          const admittedAt = performance.now();
          // A cache hit needs just one live check, after local integrity
          // verification and immediately before delivery. Misses still
          // require both admission and a post-provider check.
          const cachedCandidate = reading && cache.limit ? store.manifest(identity) : null;
          if (cachedCandidate) {
            verifyRecord(config, identity, cachedCandidate.manifest, cachedCandidate.object);
            if (
              !req.headers['x-paperbridge-sha256'] ||
              req.headers['x-paperbridge-sha256'] === cachedCandidate.manifest.sha256
            ) {
              let hit;
              if (handoff && cache.key(handoff.entry) === cache.key(cachedCandidate)) {
                await verifyStream(blocks(handoff.slot.file, handoff.slot.size), cachedCandidate.manifest);
                hit = handoff.slot;
                handoff = undefined;
              } else hit = await cache.hit(cachedCandidate);
              if (hit) {
                try {
                  const checked = performance.now();
                  await authorize(false, undefined, { fresh: true });
                  checkSession(false);
                  if (res.destroyed) return;
                  res.setHeader('X-PaperBridge-Queue-Ms', String(Math.round(admittedAt - started)));
                  res.setHeader('X-PaperBridge-Cache', cache.eligible(cachedCandidate) ? 'hit' : 'shared');
                  res.setHeader(
                    'Server-Timing',
                    'admit;dur=0, storage;dur=' +
                      Math.round(checked - admittedAt) +
                      ', recheck;dur=' +
                      Math.round(performance.now() - checked),
                  );
                  contentHeaders(cachedCandidate.manifest);
                  res.setHeader('Content-Length', String(hit.size));
                  await pipeline(blocks(hit.file, hit.size), res);
                } finally {
                  if (cache.eligible(cachedCandidate)) await cache.remember(cachedCandidate, hit);
                  else if (!shareNext(cachedCandidate, hit)) await hit.close();
                }
                return;
              }
            }
          }
          const inspected = await authorize(
            false,
            undefined,
            content === '/metadata' ? { fresh: true, includeMetadata: true } : { boundRead: !!binding },
          );
          if (content === '/metadata') {
            const { key, version, parentItemKey, hasOfficialFile } = inspected.metadata;
            json({ key, version, parentItemKey, hasOfficialFile, mimeType: inspected.metadata.mimeType });
            return;
          }
          const admitted = performance.now();
          const entry = store.manifest(identity);
          if (!entry) throw fail(404, 'not_published');
          verifyRecord(config, identity, entry.manifest, entry.object);
          if (!content) {
            json(entry.manifest);
            return;
          }
          if (
            req.headers['x-paperbridge-sha256'] !== undefined &&
            req.headers['x-paperbridge-sha256'] !== entry.manifest.sha256
          )
            throw fail(409, 'content_conflict');
          if (res.destroyed) return;
          checkSession(false);
          if (config.lowMemory || entry.object.includes('#')) {
            if (entry.manifest.sizeBytes > (config.maxBytes ?? 67108864)) throw fail(413, 'invalid_size');
            const slot = await spool.openScratch(entry.manifest.sizeBytes);
            const file = slot.file;
            let retain = false;
            try {
              try {
                const method = await fetchEntry(backend, entry, readContext, file);
                if (method === 'stream' || method === 'range') res.setHeader('X-PaperBridge-Extent', method);
              } catch (e) {
                if (e.status === 404) throw fail(503, 'object_missing');
                throw e;
              }
              if (res.destroyed) return;
              const verifiedAt = performance.now();
              await authorize(false, undefined, { fresh: true });
              const now = performance.now();
              res.setHeader('X-PaperBridge-Queue-Ms', String(Math.round(admittedAt - started)));
              res.setHeader(
                'Server-Timing',
                'admit;dur=' +
                  Math.round(admitted - admittedAt) +
                  ', storage;dur=' +
                  Math.round(verifiedAt - admitted) +
                  ', recheck;dur=' +
                  Math.round(now - verifiedAt),
              );
              checkSession(false);
              if (res.destroyed) return;
              contentHeaders(entry.manifest);
              res.setHeader('Content-Length', String(entry.manifest.sizeBytes));
              res.setHeader('X-PaperBridge-Cache', cache.eligible(entry) ? 'miss' : 'bypass');
              await pipeline(blocks(file, slot.size), res);
              retain = true;
            } finally {
              if (retain && cache.eligible(entry)) await cache.remember(entry, slot);
              else if (!retain || !shareNext(entry, slot)) await slot.close();
            }
            return;
          }
          let bytes;
          try {
            bytes = verify(await backend.read(entry.object, readContext), entry.manifest);
          } catch (e) {
            if (e.status === 404) throw fail(503, 'object_missing');
            throw e;
          }
          await authorize(false, undefined, { fresh: true });
          checkSession(false);
          contentHeaders(entry.manifest);
          res.setHeader('Content-Length', String(bytes.length));
          await new Promise((resolve) => {
            if (res.destroyed) return resolve();
            res.once('close', resolve);
            res.end(bytes, resolve);
          });
        } finally {
          if (reading) {
            try {
              if (handoff) await handoff.slot.close();
            } finally {
              release(outgoing);
            }
          }
        }
        return;
      }
      // Pause queued request bodies; one process serializes local staging + all publication decisions.
      const perform = async () => {
        if (req.destroyed && !req.complete) throw fail(422, 'incomplete_payload');
        await authorize(true, metadata.parent, { includeMetadata: true });
        const binding = JSON.stringify({
          owner: session.owner,
          userId: session.userId,
          identity,
          sha256: metadata.digest,
          sizeBytes: metadata.size,
          ...(metadata.mimeType !== 'application/pdf' ? { mimeType: metadata.mimeType } : {}),
          parentItemKey: metadata.parent,
        });
        const object = `/${mountName(config)}/${config.storageNamespace}/${groupId}/${attachmentKey}/${metadata.op}/${leaf(metadata.mimeType)}`;
        const prior = store.operation(metadata.op);
        if (prior?.binding !== undefined && prior.binding !== binding) throw fail(409, 'operation_conflict');
        if (prior && (prior.object !== object || prior.identity !== identity))
          throw fail(500, 'invalid_operation_record');
        const existing = store.manifest(identity);
        if (existing) verifyRecord(config, identity, existing.manifest, existing.object);
        if (
          prior?.state === 'committed' &&
          (!existing || prior.manifest !== JSON.stringify(existing.manifest))
        )
          throw fail(500, 'invalid_operation_record');
        // Bind the ID only after admission. Invalid PDFs, conflicts and full
        // spools should never create durable work or reserve a fresh ID.
        const staged = await stageBody(req, config, metadata, !!existing, spool);
        const manifest = {
          schemaVersion: 1,
          zoteroAPIOrigin: 'https://api.zotero.org',
          storageNamespace: config.storageNamespace,
          libraryType: 'group',
          groupId,
          attachmentKey,
          parentItemKey: metadata.parent,
          manifestRevision: 1,
          contentRevision: 1,
          status: 'ready',
          sha256: metadata.digest,
          sizeBytes: metadata.size,
          mimeType: metadata.mimeType,
        };
        if (existing) {
          if (
            existing.manifest.mimeType !== manifest.mimeType ||
            existing.manifest.sha256 !== manifest.sha256 ||
            existing.manifest.sizeBytes !== manifest.sizeBytes ||
            existing.manifest.parentItemKey !== manifest.parentItemKey
          )
            throw fail(409, 'content_conflict');
          await authorize(true, metadata.parent, { includeMetadata: true });
          checkSession(true);
          store.stage(metadata.op, binding, identity, object);
          return store.commit(metadata.op, identity, manifest, existing.object, usage);
        }
        if (!staged) throw fail(500, 'incomplete_state');
        const op = store.stage(metadata.op, binding, identity, object);
        const { bytes } = staged;
        let candidate;
        try {
          checkSession(true);
          if (config.lowMemory) {
            store.state(metadata.op, 'orphan');
            // A durable prior operation may have already reached storage.
            await backend.putSnapshot(op.object, staged.file, manifest, writeContext, !prior);
          } else if (backend.putIfAbsent) {
            store.state(metadata.op, 'orphan');
            await backend.putIfAbsent(op.object, bytes, manifest, writeContext);
          } else if (op.state === 'orphan' || op.state === 'verified') {
            await backend.prepare?.(op.object, writeContext);
            checkSession(true);
            try {
              verify(await backend.read(op.object, writeContext), manifest);
            } catch (e) {
              if (e.status !== 404) throw e;
              checkSession(true);
              await backend.ensure(op.object, bytes, manifest, writeContext);
            }
          } else {
            store.state(metadata.op, 'orphan');
            await backend.ensure(op.object, bytes, manifest, writeContext);
          }
          // Always independently read the entire remote candidate; backend ACK alone is insufficient.
          checkSession(true);
          if (config.lowMemory) {
            // Reuse the mandatory independent cloud readback for the next member.
            // Failure to reserve extra cache space cannot block a publication.
            if (cache.eligible({ manifest })) {
              try {
                candidate = await spool.openScratch(manifest.sizeBytes);
              } catch (e) {
                if (!['service_busy', 'staging_full'].includes(e.code)) throw e;
              }
            }
            await backend.readVerified(op.object, manifest, writeContext, candidate?.file);
          } else verify(await backend.read(op.object, writeContext), manifest);
          store.state(metadata.op, 'verified');
          await authorize(true, metadata.parent, { includeMetadata: true });
          checkSession(true);
          const committed = store.commit(metadata.op, identity, manifest, op.object, usage);
          if (candidate) {
            await cache.remember({ object: op.object, manifest: committed }, candidate);
            candidate = undefined;
          }
          // Only reclaim scratch created by this successful request. Do not
          // touch recovered snapshots, conflicting versions or cloud objects.
          if (staged.created) await unlink(staged.file).catch(() => {});
          return committed;
        } catch (e) {
          store.state(metadata.op, 'orphan');
          throw e;
        } finally {
          await candidate?.close();
        }
      };
      json(await enqueueWrite(req, perform));
    } catch (e) {
      if (direction) {
        usage?.failed(direction, e);
        direction = undefined;
      }
      req.resume();
      if (!res.headersSent) {
        res.statusCode = Number.isInteger(e.status) && e.status >= 400 && e.status < 600 ? e.status : 500;
        if (Number.isSafeInteger(e.retryAfter) && e.retryAfter > 0)
          res.setHeader('Retry-After', String(e.retryAfter));
        json({ error: e.status && /^[a-z_]{1,60}$/.test(e.code || '') ? e.code : 'internal_error' });
      } else res.destroy();
    }
  }
  server.requestTimeout = config.lowMemory && config.maxBytes >= 104857600 ? 600000 : 60000;
  server.headersTimeout = 15000;
  server.timeout = server.requestTimeout;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port ?? 28475, '127.0.0.1', resolve);
    });
  } catch (e) {
    await store.close();
    throw e;
  }
  // One pass over the most recent committed objects only. Use the same
  // reader slot, scratch quota and verified stream as a foreground miss.
  // Hold no user grants and never expose content before authorization.
  async function warm() {
    if (!config.warmRecent || !config.autoRenewSponsor) return;
    await stopSponsor.initial;
    if (closing) return;
    const authorized = store.db
      .prepare(
        `SELECT s.sealed,s.groups_json FROM sessions s JOIN sponsor_leases l ON s.owner=l.owner
      WHERE s.user_id=? AND s.expires>0 AND l.until_ms>? AND l.result='renewed'`,
      )
      .all(config.autoRenewSponsor, Date.now());
    if (authorized.length !== 1) return;
    const grant = authorized[0],
      allowed = JSON.parse(grant.groups_json);
    const rows = store.db
      .prepare('SELECT identity FROM publications ORDER BY seq DESC LIMIT ?')
      .all(config.warmRecent);
    let remaining = cache.limit;
    for (const { identity } of rows) {
      if (closing || downloads || queuedWrites || readers.length) return;
      const entry = store.manifest(identity);
      if (
        !entry ||
        !allowed.includes(entry.manifest.groupId) ||
        !config.groups.includes(entry.manifest.groupId) ||
        entry.manifest.sizeBytes > remaining ||
        entry.manifest.sizeBytes > (config.maxBytes ?? 67108864)
      )
        continue;
      verifyRecord(config, identity, entry.manifest, entry.object);
      const m = entry.manifest;
      const verified = await authority.inspect(
        store.unseal(grant.sealed),
        m.groupId,
        m.attachmentKey,
        false,
        undefined,
        { fresh: true, requireAdmin: true },
      );
      if (
        verified.userId !== config.autoRenewSponsor ||
        closing ||
        downloads ||
        queuedWrites ||
        readers.length
      )
        return;
      downloads++;
      let slot;
      try {
        slot = await spool.openScratch(entry.manifest.sizeBytes);
        await fetchEntry(backend, entry, {}, slot.file);
        await cache.remember(entry, slot);
        slot = undefined;
        remaining -= entry.manifest.sizeBytes;
      } catch {
        console.error('PaperBridge recent object unavailable');
      } finally {
        try {
          await slot?.close();
        } finally {
          release();
        }
      }
    }
  }
  const stopSponsor = scheduleSponsor(store, config, authority);
  const warmed = warm()
    .catch(() => console.error('PaperBridge recent cache unavailable'))
    .finally(() => {
      if (config.warmRecent)
        console.error(
          'PaperBridge startup cached ' + cache.entries.size + ' objects (' + cache.bytes + ' bytes)',
        );
    });
  return {
    server,
    store,
    warmed,
    port: server.address().port,
    close() {
      if (closing) return closing;
      closing = (async () => {
        await new Promise((resolve) => {
          server.close(resolve);
          server.closeIdleConnections();
        });
        // A disconnected HTTP client does not cancel a pending provider read.
        // Keep the writer lock and SQLite handle until all handlers are finished.
        await Promise.allSettled([...pending]);
        await stopSponsor();
        await warmed;
        try {
          await cache.close();
        } finally {
          await store.close();
        }
      })();
      return closing;
    },
  };
}
