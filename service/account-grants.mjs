import { randomBytes, randomUUID } from 'node:crypto';
import { fail, sha } from './common.mjs';

// A grant is scoped to one site, library, sponsor enrollment and Zotero user.
// No bearer, public key or name supplied by a new device can create one.
export function accountSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS account_grants (
    site TEXT NOT NULL, group_id TEXT NOT NULL, sponsor TEXT NOT NULL, recipient TEXT NOT NULL,
    revision TEXT NOT NULL UNIQUE, role TEXT NOT NULL CHECK(role IN ('reader','member')),
    privileged INTEGER NOT NULL, contact TEXT NOT NULL, approved_at INTEGER NOT NULL,
    PRIMARY KEY (site, group_id, sponsor, recipient)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS account_devices ON applications(site,group_id,sponsor,recipient,status);`);
  if (
    !db
      .prepare('PRAGMA table_info(account_grants)')
      .all()
      .some((x) => x.name === 'role_set_at')
  )
    db.exec('ALTER TABLE account_grants ADD COLUMN role_set_at INTEGER');
}

function scope(m, sponsor) {
  return [m.siteId, m.groupId, sponsor];
}
const where = 'site=? AND group_id=? AND sponsor=?';
export function accountGrant(db, m, sponsor, user) {
  return db
    .prepare('SELECT * FROM account_grants WHERE ' + where + ' AND recipient=?')
    .get(...scope(m, sponsor), user);
}

// Management is a separate, per-device decision. Only a restored writer
// with an existing administrator history can ask the pinned owner. The code
// goes to the requesting device over its private session, never into a receipt,
// the owner list, the database or the public application endpoint.
const confirmation = new WeakMap();
function clearCode(entries, device) {
  clearTimeout(entries.get(device)?.timer);
  entries.delete(device);
}
function codes(db) {
  let entries = confirmation.get(db);
  if (!entries) confirmation.set(db, (entries = new Map()));
  const now = Date.now();
  for (const [key, entry] of entries) if (entry.until <= now) clearCode(entries, key);
  return entries;
}
export function clearAdminCodes(db) {
  const entries = confirmation.get(db);
  if (entries) for (const id of entries.keys()) clearCode(entries, id);
  confirmation.delete(db);
}
export function discardAdminCode(db, id) {
  const entries = confirmation.get(db);
  if (entries) clearCode(entries, id);
}
export function adminCandidate(db, c, device, issuer) {
  if (!c.zoteroOAuthFile || device === c.membership.adminDevice) return;
  const m = c.membership;
  const row = db
    .prepare(
      `
    SELECT a.recipient, a.sponsor, a.device, a.bearer_hash, g.revision
    FROM applications a JOIN invitations i ON i.id=a.request_id
    JOIN account_grants g ON g.site=a.site AND g.group_id=a.group_id AND g.sponsor=a.sponsor
      AND g.recipient=a.recipient
    WHERE a.request_id=? AND a.site=? AND a.group_id=? AND a.status='approved'
      AND a.requested='member' AND a.role='member' AND a.reviewed_by IS NULL
      AND g.privileged=1 AND g.role='member' AND i.canwrite=1 AND i.revoked=0
      AND i.recipient=a.recipient AND i.sponsor=a.sponsor AND i.group_id=a.group_id
      AND i.device=a.device AND i.bearer_hash=a.bearer_hash`,
    )
    .get(device, m.siteId, m.groupId);
  if (!row || (issuer && row.sponsor !== issuer)) return;
  return {
    recipient: row.recipient,
    binding: sha(JSON.stringify([m.siteId, m.groupId, m.adminDevice, device, row])),
  };
}

export function issueAdminCode(db, device, binding) {
  const pending = codes(db);
  if (pending.size >= 128 && !pending.has(device)) throw fail(429, 'application_limit');
  clearCode(pending, device);
  const code = randomBytes(5).toString('hex').toUpperCase();
  const timer = setTimeout(() => clearCode(pending, device), 300000);
  timer.unref();
  const entry = { binding, hash: sha(code), until: Date.now() + 300000, failures: 0, timer };
  pending.set(device, entry);
  return { code, until: entry.until };
}

export function outstandingCodes(db) {
  return new Set(codes(db).keys());
}

export function adminCheck(db, device, binding, code) {
  const pending = codes(db);
  const entry = pending.get(device);
  const check = () => {
    if (!entry || pending.get(device) !== entry || entry.binding !== binding || entry.until <= Date.now())
      throw fail(409, 'admin_code_expired');
  };
  check();
  if (typeof code !== 'string' || !/^[A-F0-9]{10}$/.test(code) || sha(code) !== entry.hash) {
    if (++entry.failures >= 5) clearCode(pending, device);
    throw fail(400, 'admin_code_mismatch');
  }
  return {
    check,
    consume() {
      check();
      clearCode(pending, device);
    },
  };
}

// Legacy withdrawal never expressed an intention to preserve recovery.
// A revoked last device must not retain a stale recovery grant on restart.
export function withdrawLast(db, id) {
  db.prepare(
    `DELETE FROM account_grants WHERE EXISTS (
    SELECT 1 FROM invitations i WHERE i.id=? AND i.revoked=1 AND i.device IS NOT NULL
    AND i.sponsor=account_grants.sponsor AND i.group_id=account_grants.group_id
    AND i.recipient=account_grants.recipient)
    AND NOT EXISTS (SELECT 1 FROM invitations i WHERE i.revoked=0 AND i.device IS NOT NULL
    AND i.sponsor=account_grants.sponsor AND i.group_id=account_grants.group_id
    AND i.recipient=account_grants.recipient)`,
  ).run(id);
}
export function grantAccount(db, m, sponsor, user, role, contact, now) {
  const current = accountGrant(db, m, sponsor, user);
  // A manual reader grant can never silently become a writer. Promotion of
  // management privileges remains a separate, explicit device decision.
  const level = role === 'reader' || current?.role === 'reader' ? 'reader' : 'member';
  const protectedAccount = Number(role === 'admin' || !!current?.privileged);
  if (current && level === current.role && protectedAccount === current.privileged) return;
  // One pinned owner in addition to the site's 128 member decisions.
  if (!current && db.prepare('SELECT count(*) n FROM account_grants WHERE site=?').get(m.siteId).n >= 129)
    throw fail(429, 'application_limit');
  db.prepare(
    `INSERT INTO account_grants
    (site,group_id,sponsor,recipient,revision,role,privileged,contact,approved_at)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(site,group_id,sponsor,recipient) DO UPDATE SET
    revision=excluded.revision, role=excluded.role, privileged=excluded.privileged`,
  ).run(...scope(m, sponsor), user, randomUUID(), level, protectedAccount, contact, now);
}

// Upgrade once per process, including a later opt-in. Only active grants
// with an actual human review can be promoted. Skip invitations, restored
// enrollments, pending entries and any record whose device material disagrees.
// A current sponsor lease is required separately for every recovery.
export function seedAccounts(store, c) {
  const db = store.db,
    m = c.membership;
  db.exec('BEGIN IMMEDIATE');
  try {
    const rows = db
      .prepare(
        `SELECT a.* FROM applications a JOIN invitations i ON i.id=a.request_id
      JOIN sessions s ON s.owner=a.sponsor
      WHERE a.site=? AND a.group_id=? AND i.sponsor=a.sponsor AND i.group_id=a.group_id
      AND i.recipient=a.recipient AND i.device=a.device AND i.bearer_hash=a.bearer_hash
      AND i.revoked=0 AND i.canwrite=(a.role<>'reader') AND a.status='approved'
      AND a.role IN ('admin','member','reader') AND a.contact<>'' AND a.reviewed_by IS NOT NULL
      AND a.reviewed_at IS NOT NULL AND s.user_id=? AND s.expires>0 AND a.recipient<>?
      ORDER BY a.reviewed_at ASC LIMIT 129`,
      )
      .all(m.siteId, m.groupId, c.autoRenewSponsor, c.autoRenewSponsor);
    if (rows.length > 128) throw fail(429, 'application_limit');
    for (const r of rows) {
      // Historical device decisions must not override a later owner edit.
      const prior = accountGrant(db, m, r.sponsor, r.recipient);
      if (prior?.role_set_at && r.reviewed_at <= prior.role_set_at) continue;
      grantAccount(db, m, r.sponsor, r.recipient, r.role, r.contact, r.reviewed_at);
    }
    // The pinned owner has no application. Only ordinary group access may
    // be recovered, always conditional on the owner device still being live.
    const owner = ownerInvitation(db, c);
    if (owner)
      grantAccount(
        db,
        m,
        owner.sponsor,
        owner.recipient,
        'admin',
        store.seal(JSON.stringify({ name: '主管理员账号', email: '' })),
        Date.now(),
      );
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function ownerInvitation(db, c) {
  const m = c.membership;
  return db
    .prepare(
      `SELECT i.sponsor,i.recipient FROM invitations i JOIN sessions s ON s.owner=i.sponsor
    WHERE i.id=? AND i.group_id=? AND i.recipient=? AND s.user_id=i.recipient AND s.expires>0
    AND i.revoked=0 AND i.canwrite=1 AND i.device IS NOT NULL AND i.bearer_hash IS NOT NULL`,
    )
    .get(m.adminDevice, m.groupId, c.autoRenewSponsor);
}

export function accountSummary(store, c, sponsor, manager, who, rows) {
  const m = c.membership;
  const accounts = store.db
    .prepare('SELECT * FROM account_grants WHERE ' + where + ' LIMIT 129')
    .all(...scope(m, sponsor));
  const visible = new Map(),
    dormant = [];
  const active = new Set(rows.filter((row) => row.status === 'approved').map((row) => row.recipient));
  for (const a of accounts) {
    if (a.recipient === c.autoRenewSponsor || (a.privileged && manager !== 'owner')) continue;
    visible.set(a.recipient, a.revision);
    if (!active.has(a.recipient)) {
      const { name } = JSON.parse(store.unseal(a.contact));
      dormant.push({ name, userId: a.recipient, id: a.revision, role: a.role, self: a.recipient === who });
    }
  }
  return { visible, dormant };
}

export function revokeAccount(db, c, sponsor, reviewer, manager, who, revision) {
  const m = c.membership;
  const a = db
    .prepare('SELECT * FROM account_grants WHERE ' + where + ' AND revision=?')
    .get(...scope(m, sponsor), revision);
  if (
    !a ||
    a.recipient === who ||
    a.recipient === c.autoRenewSponsor ||
    (a.privileged && manager !== 'owner')
  )
    throw fail(403, 'permission_denied');
  const args = [...scope(m, sponsor), a.recipient];
  // Keep a pending promotion visible only to its original reviewer. A
  // delegate cannot affect an administrator or that promotion indirectly.
  if (
    manager !== 'owner' &&
    db
      .prepare(
        `SELECT 1 FROM applications WHERE ${where} AND recipient=?
    AND ((status='approved' AND role='admin') OR (status='pending' AND requested='admin'))`,
      )
      .get(...args)
  )
    throw fail(403, 'permission_denied');
  db.prepare(
    `UPDATE invitations SET revoked=1 WHERE sponsor=? AND group_id=? AND recipient=?
    AND id<>? AND revoked=0`,
  ).run(sponsor, m.groupId, a.recipient, m.adminDevice);
  db.prepare(
    `UPDATE applications SET status=CASE status WHEN 'approved' THEN 'revoked' ELSE 'rejected' END,
    reviewed_at=?,reviewed_by=?,contact='' WHERE ${where} AND recipient=? AND status IN ('approved','pending')`,
  ).run(Date.now(), reviewer, ...args);
  db.prepare('DELETE FROM account_grants WHERE ' + where + ' AND recipient=?').run(...args);
}
