import { compressedBlocks, sealedRead } from './sealed.mjs';
import { pairPool } from './paired.mjs';
import { deviceUsage, flushUsage } from './usage.mjs';
import { fetchEntry, parsePack, publishPack } from './pack.mjs';
import { sessionUpdate } from './update-health.mjs';
import { clientPolicy, deviceRule, observeVersion } from './client-policy.mjs';
import { authorizePolicy, groupPolicy } from './policy.mjs';
import { checkGaps, authorizeRepair } from './gaps.mjs';
import { membershipHandler, primePapers, roleFor, sessionMembership } from './membership.mjs';
import { identityExchange } from './zotero-identity.mjs';
import { seedAccounts, clearAdminCodes } from './account-grants.mjs';
import { formats, leaf, validPrefix } from './formats.mjs';
import http from 'node:http';
import { scheduleSponsor } from './sponsor.mjs';
import { redeem } from './invite.mjs';
import { pipeline } from 'node:stream/promises';
import { ReadCache, blocks } from './read-cache.mjs';
import { paperCounter } from './papers.mjs';
import { MemoryBudget, memoryProbe, releasePages } from './memory.mjs';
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
// Selection never mutates the queue: speculation, failed lookups and
// cancellations must not consume an older reader's fairness allowance.
// Up to eight arrivals can share the first short collection window.
// Stable ties preserve arrival order.
export function nextReader(readers, now, excluded, previousDevice) {
  let best = -1, score = Infinity;
  // Only rotate across devices when every waiting request is a verified
  // cache candidate. Preserve the earlier size policy for mixed queues.
  const rotate = previousDevice !== undefined && readers.length > 1 &&
    readers.every(r => r.hot?.());
  for (let i = 0; i < readers.length; ++i) {
    const reader = readers[i];
    const protectedTurn = reader.passed >= 2 || now - reader.queuedAt >= 8000;
    if (reader.identity !== excluded) {
      const rank = reader.rank() + (rotate && reader.device === previousDevice ? 4 : 0);
      if (rank < score) {
        best = i;
        score = rank;
      }
    }
    // A protected request forms a barrier even when it is not at the front.
    if (protectedTurn || score === 0) break;
  }
  return best;
}

export async function startService(config, injected = {}) {
  configCheck(config);
  const store = await Store.open(config, { create: false });
  let backend, authority, identity;
  try {
    identity = await identityExchange(config, injected.identityFetch);
    if (identity) seedAccounts(store,config);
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
  const spool = new Spool(config);
  const budget = config.lowMemory && (config.readCacheBytes || config.warmLinks)
    ? new MemoryBudget(config.readCacheBytes ?? 0, injected.memoryProbe) : undefined;
  const cache = new ReadCache(spool, config.readCacheBytes, undefined, budget,
    injected.releasePages ?? releasePages);
  const pairs = pairPool();
  const pairPort = config.memberPort && config.memberPort < 65535 && config.memberPort + 1 !== config.port &&
    config.lowMemory && config.membership && backend instanceof OpenListBackend ? config.memberPort + 1 : 0;
  const thirdPort = pairPort && pairPort < 65535 && pairPort + 1 !== config.port ? pairPort + 1 : 0;
  // Only one device may prepare the optional third forward. Its idle
  // lifetime is shorter than this lease. Never add another provider read.
  let boostOwner, boostUntil = 0;
  const spare = () => budget && budget.level < 2 && !queuedWrites && !feeds && !closing &&
    budget.availableNow() >= 28 * 1048576;
  let activations = 0,
    feeds = 0,
    comparing = false,
    downloads = 0,
    queuedWrites = 0;
  let serial = Promise.resolve(),
    closing, linkScan;
  const pending = new Set();
  const probe = budget ? () => budget.availableNow() : injected.memoryProbe ?? memoryProbe();
  const counter = config.membership && paperCounter(store.db, config.membership.groupId, authority,
    () => closing || queuedWrites || downloads || comparing || feeds >= 2 ? 0 : probe());
  const membership = membershipHandler(store,config,authority,counter,identity,probe);
  const packCapable = config.lowMemory && config.membership && typeof backend.readSlice === 'function';
  function enqueueWrite(req, perform) {
    if (queuedWrites >= 8) throw Object.assign(fail(503, 'service_busy'), { retryAfter: 2 });
    req.pause();
    queuedWrites++;
    linkScan?.abort();
    const job = serial.catch(() => {}).then(perform).finally(() => { queuedWrites--; });
    serial = job;
    return job;
  }
  // At most one pending link preparation. Skip requests that are already
  // covered by the active file or an idle cache entry.
  const readers = [];
  // Never spend a waiting socket on a third lane during a burst. The
  // existing second lane and queue keep their ordinary admission rules.
  const canBoost = () => !readers.length && !draining && spare();
  let transferring, preparing, sending, draining, collecting, lastDevice;
  const schedule = config.lowMemory && cache.limit && backend instanceof OpenListBackend;
  function dispatch(index, handoff) {
    for (let i = 0; i < index; i++) readers[i].passed++;
    lastDevice = readers[index].device;
    readers[index](handoff);
  }
  // The previous response still owns its descriptor. Only a verified
  // response past its live check may lend the foreground slot.
  function advanceCached() {
    if (!sending || draining || !readers.length || readers[0].identity === sending.identity ||
        closing || queuedWrites || feeds || budget?.level >= 2 ||
        process.availableMemory() < 48 * 1024 * 1024) return;
    const index = nextReader(readers, performance.now(), sending.identity, lastDevice);
    if (index < 0 || !readers[index].bound) return;
    draining = sending;
    sending = transferring = undefined;
    dispatch(index);
  }
  function prepareNext() {
    advanceCached();
    if (!transferring || transferring.attempted || preparing || closing || queuedWrites || feeds || budget?.paused) return;
    // One attempt per foreground turn and one per waiter. An expired
    // attempt further back in the queue must not block later turns.
    const candidates = readers.filter(r => r.prepare && r.identity !== transferring.identity &&
      r.identity !== draining?.identity &&
      !readers.some(other => !other.prepare && other.identity === r.identity) && r.canPrepare());
    const head = candidates[nextReader(candidates, performance.now())];
    if (!head) return;
    const prepare = head.prepare;
    head.prepare = undefined;
    transferring.attempted = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    timer.unref();
    const job = { head, controller };
    preparing = job;
    // Hints never authorize delivery. A failed or late hint falls back to
    // the ordinary admission and lookup path without holding up the queue.
    job.done = prepare(controller.signal, transferring.lookup, job).catch(() => {}).finally(() => {
      clearTimeout(timer);
      preparing = undefined;
      prepareNext();
    });
  }
  function transferringBody(identity, turn, lookup) {
    if (!config.lowMemory || !cache.limit || !(backend instanceof OpenListBackend)) return;
    if (transferring?.identity !== identity) transferring = { identity, lookup, attempted: false };
    sending = turn;
    prepareNext();
  }
  function acquire(res, wait, identity, prepare, canPrepare, bound, rank, coldLarge, device, hot) {
    linkScan?.abort();
    if (!collecting && downloads < (config.lowMemory ? 1 : 2)) {
      if (schedule && bound && !res.destroyed && coldLarge()) {
        // Collect just the initial burst. Further arrivals cannot extend
        // this window. Never pause an active read or hold a scratch file.
        collecting = setTimeout(() => {
          collecting = undefined;
          if (!readers.length) return;
          downloads++;
          dispatch(nextReader(readers, performance.now()));
        }, 50);
      } else {
        lastDevice = device;
        downloads++;
        return;
      }
    }
    const busy = () => Object.assign(fail(503, 'service_busy'), { retryAfter: 2 });
    if (!wait || readers.length + (collecting ? 0 : 1) + (draining ? 1 : 0) >= 8 || res.destroyed) throw busy();
    return new Promise((resolve, reject) => {
      const remove = (promote = false) => {
        clearTimeout(timer);
        res.off('close', cancel);
        const n = readers.indexOf(grant);
        if (n !== -1) readers.splice(n, 1);
        if (preparing?.head === grant) {
          const job = preparing;
          if (promote && job.claim && !job.controller.signal.aborted && !budget?.paused && spare())
            job.claim();
          else job.controller.abort();
        }
      };
      const cancel = () => {
        remove();
        if (collecting && !readers.length) {
          clearTimeout(collecting);
          collecting = undefined;
        }
        reject(busy());
        prepareNext();
      };
      const grant = (handoff) => {
        remove(!handoff);
        resolve(handoff);
      };
      grant.identity = identity;
      grant.device = device;
      grant.hot = hot;
      grant.prepare = prepare;
      grant.canPrepare = canPrepare;
      grant.bound = bound;
      grant.queuedAt = performance.now();
      grant.passed = 0;
      grant.rank = rank;
      const timer = setTimeout(
        cancel,
        config.readCacheBytes && config.maxBytes >= 104857600 ? 180000 : 20000,
      );
      readers.push(grant);
      res.once('close', cancel);
      prepareNext();
    });
  }
  async function release(handoff, turn) {
    if (turn && draining === turn) {
      draining = undefined;
      turn.done.resolve();
      advanceCached();
      return;
    }
    sending = transferring = undefined;
    // Keep the foreground reservation until both checked-out files have
    // returned. A duplicate must not race a draining file back to storage.
    if (draining) await draining.done.promise;
    // A one-shot descriptor already belongs to the original adjacent
    // request. Never redirect it to a different document or member.
    const abandoned = handoff && readers[0] !== handoff.receiver;
    if (abandoned) {
      try { await handoff.slot.close(); }
      finally { await release(); }
      return;
    }
    if (readers.length) dispatch(handoff || !schedule ? 0 : nextReader(readers, performance.now(), undefined, lastDevice), handoff);
    else { downloads--; lastDevice = undefined; }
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
    let usage, direction, payloadBytes;
    try {
      const address = server.address();
      if (!address || closing) throw fail(503, 'service_busy');
      const extra = thirdPort && req.headers.host === '127.0.0.1:' + thirdPort;
      const sideRequest = pairPort && req.method === 'GET' && req.url === '/v1/paired' &&
        (extra || req.headers.host === '127.0.0.1:' + pairPort);
      if (
        req.headers.origin ||
        (!sideRequest && req.headers.host !== `127.0.0.1:${address.port}` &&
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
          json(await redeem(store, config, authority, input, req.headers['x-paperbridge-version']));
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
      const version = req.headers['x-paperbridge-version'];
      const compatible = deviceRule(store.db,config,session,version);
      const handshake = req.method === 'GET' && req.url === '/v1/session';
      if (handshake) observeVersion(store.db,config,session,version);
      compatible();
      if (sideRequest) {
        if (!session.issuer || !sessionMembership(store,config,session)) throw fail(403, 'device_required');
        if (extra && (!canBoost() || boostOwner !== session.owner || performance.now() >= boostUntil))
          throw fail(503, 'service_busy');
        pairs.offer(token, req.headers['x-paperbridge-pair'], res, extra ? 2 : 1);
        return;
      }
      const subject = session.issuer ? { issuer: session.issuer, recipient: session.userId } : {};
      if (config.memberPort && req.headers.host === '127.0.0.1:' + config.memberPort && !session.issuer)
        throw fail(403, 'device_required');
      usage = deviceUsage(store.db, config, session);
      if (handshake) {
        const groups = [];
        for (const group of session.groups) {
          if (!config.groups.includes(group)) throw fail(403, 'permission_denied');
          const verified = await authority.inspect(session.key, group, null, false, undefined, {
            ...subject,
            checkDeviceSession: !!session.issuer && !!budget,
            canRetry: () => !res.destroyed && !downloads && spare(),
            beforeNetwork: () => {
              compatible();
              const current = store.session(token);
              if (current.owner !== session.owner || current.userId !== session.userId ||
                  current.key !== session.key || !current.groups.includes(group))
                throw fail(401, 'needs_auth');
            },
          });
          if (verified.userId !== session.userId) throw fail(403, 'identity_changed');
          groups.push({ groupId: group, write: verified.write });
        }
        compatible();
        const live = store.session(token);
        if (live.owner !== session.owner || live.userId !== session.userId || live.key !== session.key)
          throw fail(401,'needs_auth');
        for (const g of groups) g.write=live.write && g.write;
        const membershipInfo = sessionMembership(store,config,live);
        usage?.connected();
        json({
          ...(membershipInfo ? { deviceStats: 1, activityFeed: 1, gapCheck: 1, clientPolicy:sessionUpdate(
            store.db,live.owner,version,req.headers['x-paperbridge-update'],clientPolicy(store.db,config,version),res) } : {}),
          ...(membershipInfo ? {membership: membershipInfo} : {}),
          schemaVersion: 1,
          userId: session.userId,
          storageNamespace: config.storageNamespace,
          groups,
          expiresAt: session.expiresAt,
          publicationIndex: 1,
          attachmentFormats: formats,
          boundReads: 1,
          ...(config.lowMemory ? { gzipReads: 1 } : {}),
          ...(config.lowMemory && backend instanceof OpenListBackend ? { sealedReads: 1 } : {}),
          ...(pairPort && membershipInfo && session.issuer ? { pairedReads: 1 } : {}),
          ...(packCapable && membershipInfo ? { smallPacks: 1 } : {}),
          previousTokenSha256: store.previousHash(session.owner),
          maxBytes: config.maxBytes ?? 67108864,
        });
        return;
      }
      const gaps=/^\/v1\/groups\/([1-9][0-9]{0,14})\/gaps$/.exec(req.url);
      if (gaps) {
        // One small comparison at a time, no file reads and no waiting list.
        if (comparing || feeds>=2 || (budget && budget.level>=2))
          throw Object.assign(fail(503,'service_busy'),{retryAfter:5});
        const role=roleFor(store,config,session);
        const check=()=>{
          compatible();
          const live=store.session(token);
          if (live.owner!==session.owner || live.userId!==session.userId || live.key!==session.key ||
              !live.write || !role || roleFor(store,config,live)!==role)
            throw fail(403,'permission_denied');
        };
        comparing=true;
        feeds++;
        linkScan?.abort();
        try {json(await checkGaps(req,gaps[1],{config,store,session,role,check,authority}));}
        finally {feeds--;comparing=false;}
        return;
      }
      const packed = /^\/v1\/groups\/([1-9][0-9]{0,14})\/packs$/.exec(req.url);
      if (packed) {
        if (!packCapable || req.method !== 'PUT') throw fail(405, 'method_not_allowed');
        direction = 'up';
        const pack = parsePack(req, config, packed[1], session);
        const result = await enqueueWrite(req, () => publishPack(req, pack, {
          config, store, authority, backend, spool, cache, session, token, usage, compatible,
        }));
        json(result);
        return;
      }
      const feed =
        /^\/v1\/groups\/([1-9][0-9]{0,14})\/changes\?since=(0|[a-f0-9]{24}\.(?:0|[1-9][0-9]{0,15}))$/.exec(
          req.url,
        );
      const history = /^\/v1\/groups\/([1-9][0-9]{0,14})\/uploads\?before=(0|[1-9][0-9]{0,15})$/.exec(req.url);
      if ((feed || history) && req.method === 'GET') {
        const [, group, since] = feed || history;
        if (history && (!usage || !Number.isSafeInteger(Number(since)))) throw fail(403, 'permission_denied');
        if (!session.groups.includes(group) || !config.groups.includes(group))
          throw fail(403, 'permission_denied');
        if (feeds >= 2) throw Object.assign(fail(503, 'service_busy'), { retryAfter: 2 });
        const check = () => {
          compatible();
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
        linkScan?.abort();
        try {
          const ctx = { ...subject, beforeNetwork: check };
          const page = history ? store.recent(group, Number(since)) : store.changes(group, since);
          const items = page.rows.map((row) => {
            const m = verifyRecord(config, row.identity, JSON.parse(row.json), row.object);
            if (m.groupId !== group) throw fail(500, 'invalid_manifest_record');
            return m;
          });
          // Check group access even on an empty page. Never expose a provider path.
          const allowed = await authority.inspect(session.key, group, null, false, undefined, {
            ...ctx,
            fresh: !!history || items.length > 0,
            batch: items.map((m) => m.attachmentKey),
          });
          check();
          if (allowed.userId !== session.userId) throw fail(403, 'identity_changed');
          const entries = items.filter((m) => allowed.visible?.has(m.attachmentKey) &&
            (m.mimeType === 'application/pdf' || req.headers['x-paperbridge-formats'] === '2'));
          if (items.length && !allowed.visible) throw fail(503, 'invalid_metadata');
          if (history) {
            // The winning object's logical operation ID survives replays,
            // imports and packed uploads. Return only visible publications.
            const uploads = [];
            for (const row of page.rows) {
              const attachmentKey = row.identity.split('/')[1];
              if (!allowed.visible?.has(attachmentKey)) continue;
              const op = store.operation(row.object.split('/')[5]);
              if (!op || op.state !== 'committed' || op.identity !== row.identity ||
                  op.object !== row.object || op.manifest !== row.json) throw fail(500,'invalid_operation_record');
              const {userId, identity} = JSON.parse(op.binding);
              if (identity !== row.identity || typeof userId !== 'string' || !/^[1-9][0-9]{0,14}$/.test(userId))
                throw fail(500, 'invalid_operation_record');
              const {mimeType,sizeBytes} = JSON.parse(row.json);
              uploads.push({attachmentKey,userId,mimeType,sizeBytes,at:row.committed_at});
            }
            json({groupId:group, uploads, next:page.more ? page.rows.at(-1).seq : null});
            return;
          }
          // The incoming cursor acknowledges the *previous* durable page. A response
          // may never reach the device, and filtered entries still advance the feed.
          if (usage) {
            const [tag, n] = since.split('.');
            const pos = Number(n);
            if (since === '0' || tag !== page.cursor.split('.')[0]) usage.index(0);
            else if (Number.isSafeInteger(pos) && store.db.prepare(
              'SELECT coalesce(max(seq),0) >= ? AS valid FROM publications WHERE group_id=?'
            ).get(pos,group).valid) {
              usage.index(pos);
              if (!page.more && since === page.cursor && req.headers['x-paperbridge-coverage'])
                usage.coverage(req.headers['x-paperbridge-coverage']);
            }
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
          const bytes = payloadBytes ?? Number(res.getHeader('Content-Length'));
          if (res.statusCode === 200 && Number.isSafeInteger(bytes) && bytes > 0)
            usage.downloaded(bytes);
        });
        res.once('close', () => {
          if (!complete && direction) usage.failed('down', {code:'ERR_STREAM_PREMATURE_CLOSE'});
        });
      }
      const metadata = req.method === 'PUT' ? validateMetadata(req, config) : null;
      const checkSession = (write) => {
        compatible();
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
      const readContext = {
          beforeNetwork: () => checkSession(false),
          canRetry: () => !res.destroyed && (!budget || spare()),
        },
        writeContext = { beforeNetwork: () => checkSession(true) };
      if (req.method !== 'GET' && (req.method !== 'PUT' || content)) throw fail(405, 'method_not_allowed');
      if (metadata) checkSession(true);
      const authorize = async (write, parent, options = {}) => {
        checkSession(write);
        const current = await authority.inspect(session.key, groupId, attachmentKey, write, parent, {
          ...subject,
          ...(write ? writeContext : readContext),
          ...options,
          ...(write && req.headers['x-paperbridge-repair']!==undefined ? {repair:true} : {}),
        });
        checkSession(write);
        if (current.userId !== session.userId) throw fail(403, 'identity_changed');
        if (write && current.write !== true) throw fail(403, 'permission_denied');
        if (write && req.headers['x-paperbridge-repair']!==undefined)
          authorizeRepair(req,session,groupPolicy(store.db,config),current.metadata);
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
        const wantsGzip = m => config.lowMemory && binding && req.headers['x-paperbridge-gzip'] === '1' &&
          req.headers['x-paperbridge-sha256'] === m.sha256 && m.mimeType === 'application/pdf' &&
          m.sizeBytes >= 131072 && m.sizeBytes <= 16 * 1024 * 1024;
        const pairId = req.headers['x-paperbridge-pair'];
        const offerBoost = m => {
          if (!thirdPort || !session.issuer || !wantsGzip(m) || m.sizeBytes < 1048576 ||
              req.headers['x-paperbridge-boost'] !== '1' || !canBoost()) return;
          const now = performance.now();
          if (now < boostUntil && boostOwner !== session.owner) return;
          boostOwner = session.owner;
          boostUntil = now + 20000;
          res.setHeader('X-PaperBridge-Boost','1');
        };
        const takeSide = m => {
          if (!pairPort || !session.issuer || !pairId || !wantsGzip(m) || m.sizeBytes < 3 * 1024 * 1024 ||
              req.headers['x-paperbridge-sealed'] !== '1') return;
          const side = pairs.take(token, pairId);
          if (side) res.setHeader('X-PaperBridge-Pair', pairId);
          const id = req.headers['x-paperbridge-third'];
          if (side && id && id !== pairId && m.sizeBytes >= 4 * 1048576 &&
              boostOwner === session.owner && performance.now() < boostUntil && canBoost()) {
            const third = pairs.take(token, id, 2);
            if (third) {
              res.setHeader('X-PaperBridge-Third', id);
              return [side,third];
            }
          }
          return side;
        };
        const contentHeaders = (manifest) => {
          res.setHeader('Content-Type', manifest.mimeType === 'application/pdf' ? manifest.mimeType : 'application/octet-stream');
          res.setHeader('Content-Disposition', 'attachment');
        };
        // Keep an unfinished hint private to this waiter. A completed
        // lookup can still save a round trip if its HEAD loses the turn.
        let located, locating, finishingLookup;
        const prepare = async (queueSignal, foregroundLookup, job) => {
          const guard = () => {
            queueSignal.throwIfAborted();
            if (closing || res.destroyed || queuedWrites || feeds || budget?.paused) throw fail(503, 'queue_interrupted');
            checkSession(false);
          };
          guard();
          const entry = store.manifest(identity);
          if (!entry || entry.object.includes('#') || !cache.eligible(entry)) return;
          const m = entry.manifest;
          if (m.mimeType !== 'application/pdf' || m.sizeBytes < 131072 ||
              m.sizeBytes > (config.maxBytes ?? 67108864) ||
              req.headers['x-paperbridge-sha256'] !== m.sha256 ||
              cache.entries.has(cache.key(entry)) || backend.hasProxy(entry.object)) return;
          verifyRecord(config, identity, m, entry.object);
          // Populate only normal, short-lived admission state. The new
          // holder still checks its own session and grant after dequeue.
          await authorize(false, undefined, { fresh: true, beforeNetwork: guard, queueSignal });
          guard();
          // Overlap authorization, but leave a cold directory traversal to
          // the foreground. A failed lookup must not start a speculative one.
          if (foregroundLookup) {
            const cancelled = Promise.withResolvers();
            const stop = () => cancelled.resolve(false);
            queueSignal.addEventListener('abort', stop, { once: true });
            try {
              if (!await Promise.race([foregroundLookup, cancelled.promise])) return;
            } finally { queueSignal.removeEventListener('abort', stop); }
            guard();
          }
          // On promotion only this reader can finish its own in-flight
          // lookup. Cap the grace period inside the existing queue budget.
          // No HEAD or provider body may start on a promoted hint.
          job.claim = () => {
            const stop = () => job.controller.abort();
            const timer = setTimeout(stop, 250);
            timer.unref();
            res.once('close', stop);
            finishingLookup = job.done.finally(() => {
              clearTimeout(timer);
              res.off('close', stop);
            });
          };
          await backend.prepareLink(entry.object, m, {
            beforeNetwork: guard, queueSignal,
            onLocated: sign => {
              job.claim = undefined;
              guard();
              if (sign) located = { object: entry.object, sign };
              return !finishingLookup;
            },
            onRejected: () => { located = undefined; },
          });
        };
        const pinned = !!binding && /^[a-f0-9]{64}$/.test(req.headers['x-paperbridge-sha256'] ?? '');
        const canPrepare = () => {
          if (!pinned) return false;
          try {
            const entry = store.manifest(identity);
            return entry && !entry.object.includes('#') && cache.eligible(entry) &&
              entry.manifest.mimeType === 'application/pdf' && entry.manifest.sizeBytes >= 131072 &&
              entry.manifest.sha256 === req.headers['x-paperbridge-sha256'] &&
              !cache.entries.has(cache.key(entry)) && !backend.hasProxy(entry.object);
          } catch { return false; } // A failed hint cannot fail the active download.
        };
        const turn = reading && pinned && config.lowMemory && cache.limit
          ? { identity, done: Promise.withResolvers() } : undefined;
        // Never trust a client-provided size, cache flag, or priority.
        // Re-evaluate at dispatch; a duplicate may have become a hit.
        const rank = () => {
          if (!pinned) return 5;
          try {
            const entry = store.manifest(identity);
            if (!entry || entry.manifest.sha256 !== req.headers['x-paperbridge-sha256']) return 5;
            const m = verifyRecord(config, identity, entry.manifest, entry.object);
            const slot = cache.entries.get(cache.key(entry));
            const small = m.sizeBytes <= 2 * 1024 * 1024;
            if (slot && slot.until > cache.now()) return small ? 0 : m.sizeBytes <= 8 * 1024 * 1024 ? 1 : 3;
            return small ? 2 : m.sizeBytes <= 4 * 1024 * 1024 ? 3 : 4;
          } catch { return 5; } // Normal admission still validates the record.
        };
        const coldLarge = () => rank() === 4 && canPrepare();
        const hot = () => {
          if (!pinned) return false;
          try {
            const entry = store.manifest(identity);
            if (!entry || entry.manifest.sha256 !== req.headers['x-paperbridge-sha256']) return false;
            verifyRecord(config, identity, entry.manifest, entry.object);
            // A checked-out hit will rejoin the cache on return. Its
            // duplicate must still wait for that specific descriptor.
            return cache.resident(entry) || sending?.hit === cache.key(entry) || draining?.hit === cache.key(entry);
          } catch { return false; }
        };
        let handoff = reading ? await acquire(res, !!binding, identity, prepare, canPrepare,
          pinned, rank, coldLarge, session.owner, hot) : undefined;
        let outgoing;
        const shareNext = (entry, slot) => {
          if (cache.limit && !cache.eligible(entry) && readers[0]?.identity === identity) {
            outgoing = { entry, slot, receiver: readers[0] };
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
                await verifyStream(blocks(handoff.slot.file, handoff.slot.size, true), cachedCandidate.manifest);
                hit = handoff.slot;
                handoff = undefined;
              } else hit = await cache.hit(cachedCandidate);
              if (hit) {
                try {
                  const checked = performance.now();
                  // A clean-page hint may overlap the live permission check,
                  // but must finish before sending or returning the file.
                  const thirdId = req.headers['x-paperbridge-third'];
                  const cooling = thirdPort && session.issuer && pairId && thirdId && thirdId !== pairId &&
                    boostOwner === session.owner && performance.now() < boostUntil &&
                    pairs.available(token, pairId) && pairs.available(token, thirdId, 2) &&
                    wantsGzip(cachedCandidate.manifest) && !readers.length && !draining &&
                    !queuedWrites && !feeds && !closing && req.headers['x-paperbridge-sealed'] === '1'
                    ? cache.coolVerified(hit) : undefined;
                  try { await authorize(false, undefined, { fresh: true }); }
                  finally { if (cooling) await cooling; }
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
                  offerBoost(cachedCandidate.manifest);
                  const smallHit = cache.eligible(cachedCandidate) && hit.size <= 8 * 1024 * 1024 &&
                    cachedCandidate.manifest.mimeType === 'application/pdf';
                  if (turn && smallHit) turn.hit = cache.key(cachedCandidate);
                  transferringBody(identity, smallHit ? turn : undefined);
                  const side = takeSide(cachedCandidate.manifest);
                  if (side) {
                    payloadBytes = hit.size;
                    const body = sealedRead(res, hit.file, cachedCandidate.manifest, () => checkSession(false), true, side);
                    try {
                      body.written(hit.size);
                      await body.finish([0, checked - admittedAt, performance.now() - checked],
                        () => checkSession(false), () => authorize(false, undefined, { fresh: true }));
                    } finally { await body.close(); }
                    return;
                  }
                  if (cache.eligible(cachedCandidate) && wantsGzip(cachedCandidate.manifest) &&
                      /(?:^|,)\s*gzip\s*(?:,|$)/i.test(req.headers['accept-encoding'] || '')) {
                    payloadBytes = hit.size;
                    res.setHeader('X-PaperBridge-Gzip', '1');
                    res.setHeader('Content-Encoding', 'gzip');
                    await pipeline(compressedBlocks(blocks(hit.file, hit.size, true)), res);
                  } else {
                    res.setHeader('Content-Length', String(hit.size));
                    await pipeline(blocks(hit.file, hit.size), res);
                  }
                } finally {
                  if (cache.eligible(cachedCandidate)) await cache.remember(cachedCandidate, hit);
                  else if (!shareNext(cachedCandidate, hit)) await hit.close();
                }
                return;
              }
            }
          }
          // A waiting member can use the one reserved background API
          // slot during admission. Its own grant is checked independently.
          if (turn && schedule && canPrepare()) {
            locating = Promise.withResolvers();
            readContext.onProxyReady = () => locating.resolve(true);
            transferringBody(identity, undefined, locating.promise);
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
          if (finishingLookup) {
            await finishingLookup;
            if (res.destroyed) return;
          }
          checkSession(false);
          if (config.lowMemory || entry.object.includes('#')) {
            if (entry.manifest.sizeBytes > (config.maxBytes ?? 67108864)) throw fail(413, 'invalid_size');
            const slot = await spool.openScratch(entry.manifest.sizeBytes);
            const file = slot.file;
            let retain = false, sealed, abortRead;
            try {
              try {
                const m = entry.manifest;
                if (binding && backend instanceof OpenListBackend && !entry.object.includes('#') &&
                    req.headers['x-paperbridge-sealed'] === '1' && req.headers['x-paperbridge-sha256'] === m.sha256 &&
                    m.mimeType === 'application/pdf' && m.sizeBytes >= 131072 && m.sizeBytes <= 16 * 1024 * 1024) {
                  sealed = sealedRead(res, file, m, () => {
                    offerBoost(m);
                    checkSession(false);
                    payloadBytes = m.sizeBytes;
                    res.setHeader('X-PaperBridge-Cache', cache.eligible(entry) ? 'miss' : 'bypass');
                    res.setHeader('X-PaperBridge-Queue-Ms', String(Math.round(admittedAt - started)));
                  }, wantsGzip(m), () => takeSide(m));
                  readContext.onWritten = sealed.written;
                }
                readContext.readHint = !!(config.readCacheBytes || config.warmLinks) && !entry.object.includes('#');
                if (binding && config.lowMemory && backend instanceof OpenListBackend &&
                    !entry.object.includes('#') && m.mimeType === 'application/pdf' &&
                    req.headers['x-paperbridge-sha256'] === m.sha256) {
                  const client = new AbortController();
                  abortRead = () => client.abort();
                  res.once('close', abortRead);
                  if (res.destroyed) abortRead();
                  readContext.clientSignal = client.signal;
                  if (located?.object === entry.object) readContext.queuedSign = located.sign;
                  readContext.canRetrySlow = spare;
                  readContext.beforeResume = async () => {
                    client.signal.throwIfAborted();
                    await authorize(false, undefined, { fresh: true });
                    client.signal.throwIfAborted();
                  };
                }
                if (!locating) transferringBody(identity);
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
              // A slow desktop must not hold the provider slot after
              // readback, digest and grant checks. Keep both the existing
              // 8 MiB overlap cap and the single-draining-response limit.
              if (turn && cache.eligible(entry) && entry.manifest.mimeType === 'application/pdf' &&
                  entry.manifest.sizeBytes <= 8 * 1024 * 1024 && !res.destroyed)
                transferringBody(identity, turn);
              if (sealed) {
                await sealed.finish([admitted - admittedAt, verifiedAt - admitted, now - verifiedAt],
                  () => checkSession(false), () => authorize(false, undefined, { fresh: true }));
                retain = true;
                return;
              }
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
              if (abortRead) res.off('close', abortRead);
              await sealed?.close();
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
            locating?.resolve(false);
            try {
              if (handoff) await handoff.slot.close();
            } finally {
              await release(outgoing, turn);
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
        if (e.status === 426 && e.code === 'update_required')
          res.setHeader('X-PaperBridge-Minimum',e.minimum);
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
  let timer, maintenance, warming, deferredBodies = false, deferredLinks = false;
  const canWarm = () => !closing && !budget?.paused && !downloads && !queuedWrites &&
    !readers.length && !feeds;
  // One pass over the most recent committed objects only. Use the same
  // reader slot, scratch quota and verified stream as a foreground miss.
  // Hold no user grants and never expose content before authorization.
  async function warm(linksOnly = false) {
    if ((!config.warmRecent && !config.warmLinks) || !config.autoRenewSponsor) return;
    await stopSponsor.initial;
    if (closing || warming) return;
    const controller = new AbortController();
    warming = controller;
    try {
      await cache.rebalance();
      if (budget?.paused) controller.abort();
      if (!controller.signal.aborted) await warmPass(linksOnly,controller.signal);
    } finally {
      if (!closing && (controller.signal.aborted || budget?.paused)) {
        if (!linksOnly && config.warmRecent) deferredBodies = true;
        if (config.warmLinks) deferredLinks = true;
      }
      warming = undefined;
    }
  }
  async function warmPass(linksOnly, signal) {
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
      .all(linksOnly ? 0 : (config.warmRecent ?? 0));
    let remaining = cache.target - cache.bytes;
    for (const { identity } of rows) {
      if (!canWarm() || signal.aborted) return;
      const entry = store.manifest(identity);
      if (
        !entry ||
        !allowed.includes(entry.manifest.groupId) ||
        !config.groups.includes(entry.manifest.groupId) ||
        entry.manifest.sizeBytes > remaining || cache.resident(entry) ||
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
        { fresh: true, requireAdmin: true, queueSignal: signal },
      );
      if (
        verified.userId !== config.autoRenewSponsor ||
        closing || budget?.paused || signal.aborted ||
        downloads ||
        queuedWrites ||
        readers.length
      )
        return;
      downloads++;
      let slot;
      try {
        slot = await spool.openScratch(entry.manifest.sizeBytes);
        if (signal.aborted || budget?.paused) return;
        await fetchEntry(backend, entry, {clientSignal:signal, queueSignal:signal}, slot.file);
        if (signal.aborted || budget?.paused) return;
        await cache.remember(entry, slot);
        slot = undefined;
        remaining -= entry.manifest.sizeBytes;
      } catch {
        if (!signal.aborted) console.error('PaperBridge recent object unavailable');
      } finally {
        try {
          await slot?.close();
        } finally {
          await release();
        }
      }
    }
    if (!config.warmLinks || !(backend instanceof OpenListBackend)) return;
    // A live reader, feed or write must not compete with speculative work.
    // Only the link pass is interruptible here, not a running body read.
    linkScan = new AbortController();
    const interrupted = AbortSignal.any([signal, linkScan.signal]);
    try {
      await prepareRecentLinks(grant, allowed, interrupted);
    } catch (error) {
      if (!interrupted.aborted) throw error;
    } finally {
      linkScan = undefined;
    }
  }
  async function prepareRecentLinks(grant, allowed, signal) {
    // A bounded scan by publication order. Never use members' reading history.
    const recent = store.db.prepare(
      'SELECT identity FROM publications ORDER BY seq DESC LIMIT 1024'
    ).all();
    let left = config.warmLinks;
    const deferred = [];
    const idle = () => canWarm() && !signal.aborted;
    const guard = () => {
      if (!idle() || !store.db.prepare(
        `SELECT 1 FROM sessions s JOIN sponsor_leases l ON s.owner=l.owner WHERE s.sealed=?
         AND s.user_id=? AND s.groups_json=? AND s.expires>0 AND l.until_ms>? AND l.result='renewed'`
      ).get(grant.sealed,config.autoRenewSponsor,grant.groups_json,Date.now())) throw fail(503,'warm_interrupted');
    };
    let cursor = 0;
    const select = again => {
      while (idle() && (again ? deferred.length : left && cursor < recent.length)) {
        const prior = again ? deferred.shift() : undefined;
        const identity = again ? prior.identity : recent[cursor++].identity;
        const entry = store.manifest(identity);
        if (!entry || entry.object.includes('#')) continue;
        const m = entry.manifest;
        if (m.mimeType !== 'application/pdf' || m.sizeBytes < 131072 ||
            m.sizeBytes > (config.maxBytes ?? 67108864) || !allowed.includes(m.groupId) ||
            !config.groups.includes(m.groupId)) continue;
        verifyRecord(config, identity, m, entry.object);
        if (cache.entries.has(cache.key(entry))) continue;
        // Count known signatures too. A tick must not walk the whole library.
        if (!again) left--;
        if (!backend.hasProxy(entry.object)) return { identity, entry, m, prior };
      }
    };
    const stop = new AbortController();
    const checkSignal = AbortSignal.any([signal, stop.signal]);
    const check = async candidate => {
      const {m} = candidate;
      guard();
      const verified = await authority.inspect(store.unseal(grant.sealed), m.groupId, m.attachmentKey,
        false, undefined, { fresh: true, requireAdmin: true, beforeNetwork: guard, queueSignal:checkSignal });
      if (verified.userId !== config.autoRenewSponsor) throw fail(503, 'warm_interrupted');
      return candidate;
    };
    // Overlap at most one sequential Zotero check with a first-pass
    // HEAD. No second OpenList request starts until that HEAD finishes.
    let pendingCheck;
    try {
      for (const again of [false, true]) {
        while (idle()) {
          const current = pendingCheck ? await pendingCheck : select(again);
          if (!current) break;
          if (!pendingCheck) await check(current);
          pendingCheck = undefined;
          guard();
          const { identity, entry, m, prior } = current;
          if (store.manifest(identity)?.object !== entry.object) return;
          let located;
          const timeout = AbortSignal.timeout(again ? 6800 : 5400);
          const limited = AbortSignal.any([signal, timeout]);
          try {
            await backend.prepareLink(entry.object, m, {
              beforeNetwork: guard, queueSignal:limited, background:true, secondPass:again,
              queuedSign: prior?.object === entry.object ? prior.sign : undefined,
              onLocated: sign => {
                located = sign;
                if (again || !idle() || !budget || budget.availableNow() < 48 * 1048576) return;
                const next = select(false);
                if (!next) return;
                pendingCheck = check(next);
                // Observe early failure immediately, then propagate it at handoff.
                pendingCheck.catch(() => {});
              },
            });
          } catch (e) {
            if (!idle() || !(e?.name === 'AbortError' ||
                (timeout.aborted && e?.code === 'upstream_unavailable'))) throw e;
            if (!again && deferred.length < config.warmLinks)
              deferred.push({identity, object:entry.object, sign:located});
          }
        }
      }
    } finally {
      if (pendingCheck) {
        stop.abort();
        await pendingCheck.catch(() => {});
      }
    }
  }
  const stopSponsor = scheduleSponsor(store, config, authority);
  let refresh;
  const warmError = error => {
    if (!budget?.paused && !closing && error?.code !== 'warm_interrupted') console.error('PaperBridge recent cache unavailable');
  };
  if (budget) {
    timer = setInterval(() => {
      if (closing || maintenance) return;
      maintenance = cache.rebalance().then(() => {
        if (budget.paused) {
          warming?.abort();
          preparing?.controller.abort();
        } else if ((deferredBodies || deferredLinks) && canWarm() && !warming && !refresh) {
          const linksOnly = !deferredBodies;
          deferredBodies = deferredLinks = false;
          refresh = warm(linksOnly).catch(warmError).finally(() => { refresh = undefined; });
        }
      }).catch(warmError).finally(() => { maintenance = undefined; });
    }, 1000);
    timer.unref();
  }
  const warmed = warm()
    .catch(warmError)
    .finally(() => {
      if (config.warmRecent)
        console.error(
          'PaperBridge startup cached ' + cache.entries.size + ' objects (' + cache.bytes + ' bytes)',
        );
    });
  const primed = counter && !injected.authority ? warmed.then(async () => {
    await stopSponsor.initial;
    if (!closing && canWarm()) await primePapers(store,config,authority,counter);
  }).catch(() => { /* An explicit stats request can finish an interrupted scan. */ }) : undefined;
  // Ordinary periodic scans only refresh links. A paused startup pass
  // can resume at idle and skips verified descriptors still in the cache.
  let linkTimer;
  if (config.warmLinks) {
    refresh = warmed.finally(() => { refresh = undefined; });
    linkTimer = setInterval(() => {
      if (refresh || closing || downloads || queuedWrites || readers.length || feeds) return;
      refresh = warm(true).catch(warmError).finally(() => { refresh = undefined; });
    }, 15 * 60 * 1000);
    linkTimer.unref();
  }
  return {
    server,
    store,
    warmed,
    port: server.address().port,
    close() {
      if (closing) return closing;
      clearInterval(linkTimer);
      clearInterval(timer);
      warming?.abort();
      const stoppingCount = counter?.stop();
      pairs.close();
      preparing?.controller.abort();
      closing = (async () => {
        await new Promise((resolve) => {
          server.close(resolve);
          server.closeIdleConnections();
        });
        // A disconnected HTTP client does not cancel a pending provider read.
        // Keep the writer lock and SQLite handle until all handlers are finished.
        await Promise.allSettled([...pending]);
        identity?.close();
        clearAdminCodes(store.db);
        await flushUsage(store.db);
        await maintenance;
        await preparing?.done;
        await Promise.all([stopSponsor(), stoppingCount, primed]);
        await warmed;
        await refresh;
        if (!injected.authority) authority.close();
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
