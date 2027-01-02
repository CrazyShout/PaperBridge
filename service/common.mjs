import { isIPv4 } from 'node:net';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';
export const fail = (status, code) => Object.assign(new Error(code), { status, code });
export const sha = (b) => createHash('sha256').update(b).digest('hex');
export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export function mountName(c) {
  const name = c.openlistMount === undefined ? 'paperbridge' : c.openlistMount;
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(name))
    throw fail(400, 'invalid_openlist_mount');
  return name;
}
export function checkMemberUser(name) {
  if (typeof name !== 'string' || !/^[a-z_][a-z0-9_-]{0,31}$/.test(name) || name === 'root')
    throw fail(400, 'invalid_member_user');
  return name;
}
export function configCheck(c) {
  if (
    !c ||
    typeof c.stateDir !== 'string' ||
    !path.isAbsolute(c.stateDir) ||
    typeof c.storageNamespace !== 'string' ||
    !/^[a-zA-Z0-9_-]{8,64}$/.test(c.storageNamespace) ||
    !Array.isArray(c.groups) ||
    !c.groups.length ||
    c.groups.length > 100 ||
    new Set(c.groups).size !== c.groups.length ||
    c.groups.some((g) => typeof g !== 'string' || !/^[1-9][0-9]{0,14}$/.test(g))
  )
    throw fail(400, 'invalid_configuration');
  if (
    c.closedMembershipGroups !== undefined &&
    (!Array.isArray(c.closedMembershipGroups) ||
      c.closedMembershipGroups.some((id) => !c.groups.includes(id)) ||
      new Set(c.closedMembershipGroups).size !== c.closedMembershipGroups.length)
  )
    throw fail(400, 'invalid_closed_membership_groups');
  if (c.zoteroOAuthFile !== undefined && (!c.membership || typeof c.zoteroOAuthFile !== 'string' ||
      !path.isAbsolute(c.zoteroOAuthFile) || /[\r\n\0]/.test(c.zoteroOAuthFile)))
    throw fail(400, 'invalid_identity_file');
  if (c.membership !== undefined) {
    const m = c.membership;
    if (
      !m ||
      Object.keys(m).sort().join(',') !== 'adminDevice,groupId,host,hostKey,origin,siteId,sshPort' ||
      !c.memberPort ||
      !c.memberUser ||
      !c.autoRenewSponsor ||
      !c.groups.includes(m.groupId) ||
      !['adminDevice', 'groupId', 'host', 'hostKey', 'origin', 'siteId'].every(
        (k) => typeof m[k] === 'string' && !/[\r\n]/.test(m[k]),
      ) ||
      !uuid.test(m.adminDevice) ||
      !uuid.test(m.siteId) ||
      !Number.isInteger(m.sshPort) ||
      m.sshPort < 1 ||
      m.sshPort > 65535 ||
      !/^https:\/\/[a-z0-9.-]+(?::[1-9]\d{0,4})?$/.test(m.origin) ||
      !/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/.test(m.hostKey) ||
      !isIPv4(m.host) ||
      (c.maxBytes ?? 67108864) > 104857600 ||
      (c.port !== 0 && (!c.port || c.port < 1024))
    )
      throw fail(400, 'invalid_membership');
    try {
      const origin = new URL(m.origin);
      if (origin.origin !== m.origin || (origin.hostname!==m.host && !/^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(origin.hostname))
          || origin.hostname.endsWith('.localhost') || origin.hostname.endsWith('.local')) throw Error();
    } catch {
      throw fail(400, 'invalid_membership');
    }
  }
  mountName(c);
  if (c.memberUser !== undefined) checkMemberUser(c.memberUser);
  if (
    c.autoRenewSponsor !== undefined &&
    (!c.memberPort ||
      typeof c.autoRenewSponsor !== 'string' ||
      !/^[1-9][0-9]{0,14}$/.test(c.autoRenewSponsor))
  )
    throw fail(400, 'invalid_sponsor');
  if (
    c.readCacheBytes !== undefined &&
    (!c.lowMemory ||
      !Number.isSafeInteger(c.readCacheBytes) ||
      c.readCacheBytes < 0 ||
      c.readCacheBytes > 64 * 1024 * 1024 ||
      c.readCacheBytes + (c.maxBytes ?? 67108864) > (c.maxSpoolBytes ?? 536870912))
  )
    throw fail(400, 'invalid_cache_limit');
  if (
    c.warmRecent !== undefined &&
    (!c.autoRenewSponsor ||
      !c.readCacheBytes ||
      !Number.isSafeInteger(c.warmRecent) ||
      c.warmRecent < 0 ||
      c.warmRecent > 5)
  )
    throw fail(400, 'invalid_warm_count');
  if (c.baiduExactReads !== undefined &&
      (typeof c.baiduExactReads !== 'boolean' || (c.baiduExactReads && !c.lowMemory)))
    throw fail(400, 'invalid_exact_reads');
  if (c.warmLinks !== undefined &&
      (!c.lowMemory || !c.autoRenewSponsor || !Number.isSafeInteger(c.warmLinks) ||
        c.warmLinks < 0 || c.warmLinks > 12))
    throw fail(400, 'invalid_warm_links');
  if (c.port !== undefined && (!Number.isInteger(c.port) || c.port < 0 || c.port > 65535))
    throw fail(400, 'invalid_port');
  if (
    c.memberPort !== undefined &&
    (!Number.isInteger(c.memberPort) ||
      c.memberPort < 1024 ||
      c.memberPort > 65535 ||
      c.memberPort === c.port)
  )
    throw fail(400, 'invalid_member_port');
  for (const [key, value] of [
    ['maxBytes', c.maxBytes ?? 67108864],
    ['maxSpoolBytes', c.maxSpoolBytes ?? 536870912],
  ])
    if (!Number.isSafeInteger(value) || value < 8) throw fail(400, `invalid_${key}`);
  if (c.lowMemory !== undefined && typeof c.lowMemory !== 'boolean') throw fail(400, 'invalid_low_memory');
  if (c.lowMemory && (c.maxBytes ?? 67108864) > (c.maxSpoolBytes ?? 536870912))
    throw fail(400, 'invalid_spool_limit');
  if (c.maxBytes > 512 * 1024 * 1024) throw fail(400, 'invalid_maxBytes');
  if (
    c.standardHashes !== undefined &&
    (!c.standardHashes ||
      Array.isArray(c.standardHashes) ||
      typeof c.standardHashes !== 'object' ||
      Object.entries(c.standardHashes).some(
        ([id, hash]) =>
          !/^[1-9][0-9]{0,14}\/[A-Z0-9]{8}$/.test(id) ||
          !c.groups.includes(id.split('/')[0]) ||
          typeof hash !== 'string' ||
          !/^[a-f0-9]{64}$/.test(hash),
      ))
  )
    throw fail(400, 'invalid_standard_hashes');
  loopback(c.openlistOrigin);
  return c;
}
export function loopback(input) {
  if (typeof input !== 'string' || !/^http:\/\/127\.0\.0\.1(?::[1-9][0-9]{0,4})?\/?$/.test(input))
    throw fail(400, 'invalid_loopback_origin');
  let u;
  try {
    u = new URL(input);
  } catch {
    throw fail(400, 'invalid_loopback_origin');
  }
  if (
    u.protocol !== 'http:' ||
    u.hostname !== '127.0.0.1' ||
    u.username ||
    u.password ||
    u.pathname !== '/' ||
    u.search ||
    u.hash
  )
    throw fail(400, 'invalid_loopback_origin');
  return u.origin;
}
export async function privateDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await checkPrivateDir(dir);
}
export async function checkPrivateDir(dir) {
  const s = await lstat(dir);
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid() || s.mode & 0o077)
    throw fail(500, 'unsafe_state_directory');
}
export async function privateFileStat(file) {
  const s = await lstat(file);
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || s.uid !== process.getuid() || s.mode & 0o077)
    throw fail(500, 'unsafe_private_file');
  return s;
}
export async function privateFile(file) {
  const s = await privateFileStat(file);
  if (s.size > 1048576) throw fail(500, 'private_file_too_large');
  return readFile(file);
}
export async function createPrivate(file, bytes) {
  const h = await open(file, 'wx', 0o600);
  try {
    await h.writeFile(bytes);
    await h.sync();
  } finally {
    await h.close();
  }
}
export async function boundedBody(response, max) {
  const chunks = [];
  let total = 0;
  try {
    for await (const b of response.body || []) {
      total += b.length;
      if (total > max) throw fail(503, 'upstream_too_large');
      chunks.push(b);
    }
    return Buffer.concat(chunks);
  } finally {
    if (!response.body?.locked) await response.body?.cancel().catch(() => {});
  }
}
export async function safeFetch(fetcher, url, options, max, timeout = 15000) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    timer.unref?.();
    try {
      const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
      const r = await fetcher(url, { ...options, redirect: 'error', signal });
      if (r.status >= 300 && r.status < 400) {
        await r.body?.cancel();
        throw fail(503, 'upstream_redirect_rejected');
      }
      const bytes = await boundedBody(r, max);
      return { status: r.status, ok: r.ok, bytes, headers: r.headers };
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    if (e.status) throw e;
    throw fail(503, 'upstream_unavailable');
  }
}
