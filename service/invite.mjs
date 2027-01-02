import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isIPv4 } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { sha, fail, checkMemberUser, checkPrivateDir, privateFileStat } from './common.mjs';
import { requireVersion } from './client-policy.mjs';
import { withdrawLast } from './account-grants.mjs';
import { validUntil, enrolled } from './sponsor.mjs';
import { ZoteroAuthority } from './zotero.mjs';

const keyPattern = /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/;
const id = /^[1-9][0-9]{0,14}$/;
export function schema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS invitations(
     id TEXT PRIMARY KEY, code_hash TEXT UNIQUE NOT NULL, sponsor TEXT NOT NULL, group_id TEXT NOT NULL,
     recipient TEXT NOT NULL, canwrite INTEGER NOT NULL, deadline INTEGER NOT NULL,
     bootstrap TEXT NOT NULL, device TEXT UNIQUE, bearer_hash TEXT UNIQUE, revoked INTEGER NOT NULL DEFAULT 0
   );`);
}
const lookup = `SELECT i.*,s.user_id AS issuer,s.sealed,${validUntil} AS expires,s.groups_json,s.canwrite AS grant_write
 FROM invitations i JOIN sessions s ON s.owner=i.sponsor LEFT JOIN sponsor_leases l ON l.owner=s.owner
 WHERE i.revoked=0 AND s.expires>0 AND ${validUntil}>?`;
function eligible(row) {
  return row && JSON.parse(row.groups_json).includes(row.group_id) && (!row.canwrite || row.grant_write);
}
export function deviceSession(store, hash) {
  const r = store.db.prepare(lookup + ' AND i.bearer_hash=? AND i.device IS NOT NULL').get(Date.now(), hash);
  if (!eligible(r)) throw fail(401, 'needs_auth');
  return {
    owner: r.id,
    userId: r.recipient,
    issuer: r.issuer,
    groups: [r.group_id],
    write: !!r.canwrite,
    expiresAt: r.expires,
    key: store.unseal(r.sealed),
  };
}
export async function redeem(store, config, authority, data, version) {
  if (
    !data ||
    typeof data.code !== 'string' ||
    !/^[a-f0-9]{64}$/.test(data.code) ||
    typeof data.bearerHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(data.bearerHash) ||
    data.bearerHash === sha(data.code) ||
    typeof data.device !== 'string' ||
    !keyPattern.test(data.device) ||
    data.storageNamespace !== config.storageNamespace
  )
    throw fail(400, 'invalid_invite');
  const live = () => {
    const row = store.db
      .prepare(lookup + ' AND i.code_hash=? AND i.device IS NULL AND i.deadline>?')
      .get(Date.now(), sha(data.code), Date.now());
    if (
      !eligible(row) ||
      !config.groups.includes(row.group_id) ||
      row.recipient !== data.userId ||
      row.group_id !== data.groupId ||
      row.bootstrap === data.device
    )
      throw fail(403, 'invite_unavailable');
    if (row.group_id === config.membership?.groupId) requireVersion(store.db,config,version);
    return row;
  };
  const r = live();
  const grant = await authority.inspect(store.unseal(r.sealed), r.group_id, null, !!r.canwrite, undefined, {
    fresh: true,
    recipient: r.recipient,
    issuer: r.issuer,
    beforeNetwork: live,
  });
  if (grant.userId !== r.recipient || (r.canwrite && !grant.write)) throw fail(403, 'permission_denied');
  const current = live();
  if (current.sealed !== r.sealed) throw fail(403, 'invite_unavailable');
  const changed = store.db
    .prepare(
      'UPDATE invitations SET device=?, bearer_hash=? WHERE id=? AND device IS NULL AND revoked=0 AND deadline>?',
    )
    .run(data.device, data.bearerHash, r.id, Date.now());
  if (changed.changes !== 1) throw fail(403, 'invite_unavailable');
  return {
    schemaVersion: 1,
    storageNamespace: config.storageNamespace,
    userId: r.recipient,
    groups: [{ groupId: r.group_id, write: !!r.canwrite }],
    expiresAt: r.expires,
    maxBytes: config.maxBytes ?? 67108864,
  };
}
export async function issue(config, options, authority = new ZoteroAuthority(config)) {
  const { issuer, recipient, groupId, write, host, sshPort, hostKey } = options;
  const sshUser = checkMemberUser(config.memberUser);
  if (
    !config.memberPort ||
    !isIPv4(host) ||
    !Number.isInteger(sshPort) ||
    sshPort < 1 ||
    sshPort > 65535 ||
    !keyPattern.test(hostKey) ||
    typeof write !== 'boolean' ||
    ![issuer, recipient, groupId].every((x) => typeof x === 'string' && id.test(x)) ||
    !config.groups.includes(groupId) ||
    !config.port
  )
    throw fail(400, 'invalid_invitation_options');
  const file = path.join(config.stateDir, 'manifest.sqlite');
  await checkPrivateDir(config.stateDir);
  await privateFileStat(file);
  const db = new DatabaseSync(file);
  const dir = await mkdtemp(path.join(tmpdir(), 'pb-join-'));
  try {
    db.exec('PRAGMA busy_timeout=3000');
    const ns = db.prepare("SELECT value FROM meta WHERE name='namespace'").get()?.value;
    if (ns !== config.storageNamespace) throw fail(400, 'namespace_mismatch');
    const rows = db
      .prepare(
        `SELECT s.owner,s.groups_json,s.canwrite,s.sealed,${validUntil} AS expires FROM ${enrolled} WHERE s.user_id=? AND s.expires>0 AND ${validUntil}>?`,
      )
      .all(issuer, Date.now() + 60000)
      .filter((r) => JSON.parse(r.groups_json).includes(groupId) && (!write || r.canwrite));
    if (rows.length !== 1) throw fail(403, 'enrollment_required');
    const r = rows[0];
    const { Store } = await import('./store.mjs');
    const { privateFile } = await import('./common.mjs');
    const key = await privateFile(path.join(config.stateDir, 'key-encryption-key'));
    const store = new Store(db, key, null, null);
    const grant = await authority.inspect(store.unseal(r.sealed), groupId, null, write, undefined, {
      fresh: true,
      recipient,
      issuer,
    });
    key.fill(0);
    if (grant.userId !== recipient || (write && !grant.write)) throw fail(403, 'permission_denied');
    const code = randomBytes(32).toString('hex'),
      inviteId = randomUUID(),
      deadline = Math.min(Date.now() + 86400000, r.expires);
    const keyfile = path.join(dir, 'join');
    execFileSync(
      '/usr/bin/ssh-keygen',
      ['-q', '-t', 'ed25519', '-N', '', '-C', 'PaperBridge', '-f', keyfile],
      { stdio: 'ignore' },
    );
    const bootstrap = (await readFile(keyfile + '.pub', 'utf8')).trim().split(' ').slice(0, 2).join(' ');
    if (!keyPattern.test(bootstrap)) throw fail(400, 'invalid_bootstrap');
    const joinKey = (await readFile(keyfile)).toString('base64');
    db.prepare(
      'INSERT INTO invitations(id,code_hash,sponsor,group_id,recipient,canwrite,deadline,bootstrap) VALUES (?,?,?,?,?,?,?,?)',
    ).run(inviteId, sha(code), r.owner, groupId, recipient, Number(write), deadline, bootstrap);
    return {
      kind: 'paperbridge-invite-v1',
      inviteId,
      host,
      sshUser,
      sshPort,
      hostKey,
      localPort: config.memberPort,
      remotePort: config.port,
      storageNamespace: ns,
      userId: recipient,
      groupId,
      write,
      deadline,
      code,
      joinKey,
    };
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
}
export async function revoke(config, inviteId) {
  if (typeof inviteId !== 'string' || !/^[a-f0-9-]{36}$/.test(inviteId)) throw fail(400, 'invalid_invite');
  const file = path.join(config.stateDir, 'manifest.sqlite');
  await privateFileStat(file);
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=3000');
    if (db.prepare("SELECT value FROM meta WHERE name='namespace'").get()?.value !== config.storageNamespace)
      throw fail(400, 'namespace_mismatch');
    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare('UPDATE invitations SET revoked=1 WHERE id=? AND revoked=0').run(inviteId).changes !== 1)
        throw fail(404,'invite_unavailable');
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_grants'").get())
        withdrawLast(db,inviteId);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  } finally {
    db.close();
  }
}
