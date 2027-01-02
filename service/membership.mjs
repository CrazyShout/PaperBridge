import { clientPolicies, clientVersion, deviceRule, requireVersion, setClientPolicy } from './client-policy.mjs';
import { updateReader, reminderRecipient, sendReminder } from './update-health.mjs';
import { usageReader } from './usage.mjs';
import { groupPolicy, setGroupPolicy } from './policy.mjs';
import { roleChoices, roleTarget, applyRole, readerOnly } from './member-roles.mjs';
import { isIP } from 'node:net';
import { randomBytes } from 'node:crypto';
import { fail, sha, uuid } from './common.mjs';
import { validUntil, enrolled } from './sponsor.mjs';
import {
  accountSchema, accountGrant, grantAccount, accountSummary, ownerInvitation, revokeAccount, withdrawLast,
  adminCandidate, adminCheck, issueAdminCode, outstandingCodes,
} from './account-grants.mjs';

const roles = ['reader', 'member', 'admin'];
const id = /^[1-9][0-9]{0,14}$/;
const digest = /^[a-f0-9]{64}$/;
const key = /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/;
const DAY = 86400000;
const denied = () => fail(403, 'permission_denied');
function exact(data, keys) {
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    Object.keys(data).length !== keys.split(' ').length ||
    !keys.split(' ').every((key) => Object.hasOwn(data, key))
  )
    throw fail(400, 'invalid_application');
}
export function membershipSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS applications (
 request_id TEXT PRIMARY KEY, site TEXT NOT NULL, group_id TEXT NOT NULL, sponsor TEXT NOT NULL,
 recipient TEXT NOT NULL, contact TEXT NOT NULL, requested TEXT NOT NULL, device TEXT NOT NULL,
 receipt_hash TEXT NOT NULL UNIQUE, bearer_hash TEXT NOT NULL UNIQUE, created INTEGER NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','expired','cancelled','revoked')),
 role TEXT, reviewed_by TEXT, reviewed_at INTEGER, failures INTEGER NOT NULL DEFAULT 0
 );
 CREATE INDEX IF NOT EXISTS application_queue ON applications(site,status,created);
 CREATE UNIQUE INDEX IF NOT EXISTS application_device ON applications(device) WHERE status IN ('pending','approved');`);
  const fields = new Set(db.prepare('PRAGMA table_info(applications)').all().map(x=>x.name));
  if (!fields.has('admin_confirmed_by')) db.exec('ALTER TABLE applications ADD COLUMN admin_confirmed_by TEXT');
  if (!fields.has('admin_confirmed_at')) db.exec('ALTER TABLE applications ADD COLUMN admin_confirmed_at INTEGER');
  if (!fields.has('role_revision')) db.exec('ALTER TABLE applications ADD COLUMN role_revision TEXT');
  if (!fields.has('role_changed_at')) db.exec('ALTER TABLE applications ADD COLUMN role_changed_at INTEGER');
  if (!fields.has('role_changed_by')) db.exec('ALTER TABLE applications ADD COLUMN role_changed_by TEXT');
  accountSchema(db);
}
export function serverProfile(config) {
  const m = config.membership;
  if (!m) throw fail(400, 'membership_disabled');
  return {
    kind: 'paperbridge-server-v2',
    mode: 'baidu-openlist',
    siteId: m.siteId,
    groupId: m.groupId,
    origin: m.origin,
    storageNamespace: config.storageNamespace,
    hostKey: m.hostKey,
  };
}
function sponsor(store, c) {
  const rows = store.db
    .prepare(
      `SELECT s.*, ${validUntil} AS until FROM ${enrolled}
 WHERE s.user_id=? AND s.expires>0 AND ${validUntil}>?`,
    )
    .all(c.autoRenewSponsor, Date.now());
  if (
    rows.length !== 1 ||
    !rows[0].canwrite ||
    !JSON.parse(rows[0].groups_json).includes(c.membership.groupId)
  )
    throw fail(503, 'sponsor_unavailable');
  return rows[0];
}
// Prime a cold count under the existing sponsor. This path has no member
// session and cannot produce device reports, reminders or grant changes.
export async function primePapers(store, c, authority, counter) {
  if (!counter?.cold()) return;
  const account = sponsor(store,c);
  const key = store.unseal(account.sealed);
  const check = () => {
    const current = sponsor(store,c);
    if (account.owner !== current.owner || account.sealed !== current.sealed) throw denied();
  };
  const group = c.membership.groupId;
  const grant = await authority.inspect(key,group,null,true,undefined,
    {fresh:true,requireAdmin:true,beforeNetwork:check});
  check();
  if (grant.userId !== c.autoRenewSponsor || !grant.write) throw denied();
  // A partial scan retains only validated parent metadata. Never retry in
  // a tight loop or let a cold tally consume the budget for a transfer.
  return counter.read(key,check,true);
}

function matches(session, c) {
  return (
    c.membership &&
    session.issuer === c.autoRenewSponsor &&
    session.groups.length === 1 &&
    session.groups[0] === c.membership.groupId
  );
}
export function roleFor(store, c, session) {
  if (!matches(session, c)) return;
  if (session.owner === c.membership.adminDevice && session.userId === c.autoRenewSponsor && session.write)
    return 'owner';
  const grant = store.db
    .prepare(
      "SELECT role FROM applications WHERE request_id=? AND site=? AND group_id=? AND recipient=? AND status='approved'",
    )
    .get(session.owner, c.membership.siteId, c.membership.groupId, session.userId);
  return grant?.role ?? (session.write ? 'member' : 'reader');
}
function expire(db) {
  const now = Date.now();
  db.prepare(
    "UPDATE applications SET status='revoked',contact='',reviewed_at=? WHERE status='approved' AND NOT EXISTS (SELECT 1 FROM invitations i WHERE i.id=applications.request_id AND i.revoked=0)",
  ).run(now);
  db.prepare(
    "UPDATE applications SET status='expired',contact='',reviewed_at=? WHERE status='pending' AND created<=?",
  ).run(now, now - 7 * DAY);
  db.prepare(
    "DELETE FROM applications WHERE status IN ('rejected','expired','cancelled','revoked') AND reviewed_at<?",
  ).run(now - 30 * DAY);
}
export function sessionMembership(store, c, session) {
  const role = roleFor(store, c, session);
  if (!role) return;
  const m = c.membership;
  const meta = { role, groupId: m.groupId, deviceId: session.owner, policy:groupPolicy(store.db,c) };
  if (role==='member' && session.write && c.zoteroOAuthFile &&
      adminCandidate(store.db,c,session.owner)?.recipient===session.userId) meta.adminEligible=true;
  if (role === 'admin' || role === 'owner') {
    expire(store.db);
    const queue = store.db
      .prepare(
        "SELECT count(*) AS count,max(rowid) AS latest FROM applications WHERE site=? AND group_id=? AND sponsor=? AND status='pending' AND recipient<>? AND recipient<>? AND (requested<>'admin' OR ?='owner')",
      )
      .get(m.siteId, m.groupId, sponsor(store, c).owner, session.userId, c.autoRenewSponsor, role);
    meta.pending = queue.count;
    meta.notice = queue.latest ?? 0;
  }
  return meta;
}
function deviceCode(row) {
  return sha(
    [row.site, row.group_id, row.recipient, row.request_id, row.requested, row.device, row.bearer_hash].join(
      '\n',
    ),
  )
    .slice(0, 10)
    .toUpperCase();
}
function validateApplication(v) {
  exact(v, 'siteId groupId requestId userId name email requested device bearerHash');
  if (
    !['siteId', 'requestId', 'groupId', 'userId', 'name', 'email', 'requested', 'device', 'bearerHash'].every(
      (k) => typeof v[k] === 'string',
    ) ||
    !uuid.test(v.requestId) ||
    !id.test(v.userId) ||
    !roles.includes(v.requested) ||
    !key.test(v.device) ||
    !digest.test(v.bearerHash) ||
    v.name !== v.name.trim() ||
    !v.name ||
    v.name.length > 80 ||
    /[\p{C}<>]/u.test(v.name) ||
    v.email.length > 200 ||
    !/^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(v.email)
  )
    throw fail(400, 'invalid_application');
}
function getApplication(store, m, requestId, receipt) {
  if (typeof requestId !== 'string' || !uuid.test(requestId) || !digest.test(receipt || '')) throw denied();
  const row = store.db
    .prepare('SELECT * FROM applications WHERE site=? AND group_id=? AND request_id=? AND receipt_hash=?')
    .get(m.siteId, m.groupId, requestId, sha(receipt));
  if (!row) throw fail(404, 'request_missing');
  return row;
}
function response(store, c, row) {
  const m = c.membership;
  const common = {
    kind: 'paperbridge-receipt-v2',
    siteId: m.siteId,
    groupId: m.groupId,
    requestId: row.request_id,
    userId: row.recipient,
    requested: row.requested,
    status: row.status,
    created: row.created,
    reviewedAt: row.reviewed_at,
  };
  if (row.status !== 'approved') return c.zoteroOAuthFile && row.status==='pending' && row.requested!=='admin'
    ? {...common,accountRecovery:1} : common;
  const device = store.db
    .prepare(
      'SELECT revoked,recipient,device,bearer_hash FROM invitations WHERE id=? AND sponsor=? AND group_id=?',
    )
    .get(row.request_id, row.sponsor, row.group_id);
  if (
    !device ||
    device.revoked ||
    device.recipient !== row.recipient ||
    device.device !== row.device ||
    device.bearer_hash !== row.bearer_hash
  )
    return { ...common, status: 'revoked' };
  if (sponsor(store, c).owner !== row.sponsor) throw denied();
  return {
    ...common,
    role: row.role,
    storageNamespace: c.storageNamespace,
    maxBytes: c.maxBytes ?? 67108864,
    relay: {
      host: m.host,
      hostKey: m.hostKey,
      sshPort: m.sshPort,
      sshUser: c.memberUser,
      localPort: c.memberPort,
      remotePort: c.port,
    },
  };
}
async function verifyAccount(store, c, authority, account, write, guard) {
  const grant = await authority.inspect(
    store.unseal(account.sealed),
    c.membership.groupId,
    null,
    write,
    undefined,
    {
      fresh: true,
      issuer: c.autoRenewSponsor,
      recipient: guard.userId,
      beforeNetwork: guard.check,
      requireAdmin: guard.userId === c.autoRenewSponsor,
    },
  );
  guard.check();
  if (grant.userId !== guard.userId || (write && !grant.write)) throw denied();
}
async function apply(store, c, authority, input, receipt, version) {
  validateApplication(input);
  const { db } = store,
    m = c.membership;
  if (
    input.groupId !== m.groupId ||
    input.siteId !== m.siteId ||
    !digest.test(receipt || '') ||
    input.bearerHash === sha(receipt)
  )
    throw denied();
  const compatible = () => requireVersion(db,c,version);
  compatible();
  const existing = () => db.prepare('SELECT * FROM applications WHERE request_id=?').get(input.requestId);
  const retry = () => {
    const row = existing();
    if (!row) return null;
    if (
      row.receipt_hash !== sha(receipt) ||
      row.site !== m.siteId ||
      row.group_id !== m.groupId ||
      row.recipient !== input.userId ||
      row.requested !== input.requested ||
      row.bearer_hash !== input.bearerHash ||
      row.device !== input.device
    )
      throw denied();
    if (row.contact) {
      const contact = JSON.parse(store.unseal(row.contact));
      if (contact.email !== input.email || contact.name !== input.name)
        throw fail(409, 'application_conflict');
    }
    return response(store, c, row);
  };
  const prior = retry();
  if (prior) return prior;
  const account = sponsor(store, c);
  if (
    input.requestId === m.adminDevice ||
    db.prepare('SELECT 1 FROM invitations WHERE id=?').get(input.requestId)
  )
    throw fail(409, 'application_conflict');
  const check = () => {
    compatible();
    const current = sponsor(store, c);
    if (current.owner !== account.owner || current.sealed !== account.sealed) throw denied();
  };
  const capacity = () => {
    const n = db
      .prepare(
        "SELECT count(*) AS total,sum(recipient=?) AS mine FROM applications WHERE site=? AND status='pending'",
      )
      .get(input.userId, m.siteId);
    if (
      n.total >= 128 ||
      n.mine >= 3 ||
      db
        .prepare('SELECT count(*) AS total FROM applications WHERE site=? AND created>?')
        .get(m.siteId, Date.now() - DAY).total >= 256
    )
      throw fail(429, 'application_limit');
  };
  capacity();
  await verifyAccount(store, c, authority, account, false, { userId: input.userId, check });
  const duplicate = retry();
  if (duplicate) return duplicate;
  capacity();
  if (
    db
      .prepare('SELECT 1 FROM invitations WHERE device=? OR bootstrap=? OR bearer_hash=?')
      .get(input.device, input.device, input.bearerHash) ||
    db.prepare('SELECT 1 FROM sessions WHERE hash=?').get(input.bearerHash)
  )
    throw denied();
  try {
    db.prepare(
      `INSERT INTO applications(request_id,site,group_id,sponsor,recipient,contact,requested,device,receipt_hash,bearer_hash,created,status)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending')`,
    ).run(
      input.requestId,
      m.siteId,
      m.groupId,
      account.owner,
      input.userId,
      store.seal(JSON.stringify({ name: input.name, email: input.email })),
      input.requested,
      input.device,
      sha(receipt),
      input.bearerHash,
      Date.now(),
    );
  } catch (e) {
    if (e.code === 'ERR_SQLITE_ERROR' && e.errcode % 256 === 19) throw fail(409, 'application_conflict');
    throw e;
  }
  return response(store, c, existing());
}
// All decisions, including OAuth re-entry, use the same per-device SSH
// allowlist and session model. Call with a write transaction held.
function activate(db, row, role, reviewer, now, contact) {
  if (
    db.prepare("SELECT count(*) AS n FROM applications WHERE status='approved' AND site=?").get(row.site).n >=
    128
  )
    throw fail(429, 'application_limit');
  if (
    db
      .prepare('SELECT 1 FROM invitations WHERE id=? OR device=? OR bootstrap=? OR bearer_hash=?')
      .get(row.request_id, row.device, row.device, row.bearer_hash) ||
    db.prepare('SELECT 1 FROM sessions WHERE hash=?').get(row.bearer_hash)
  )
    throw fail(409, 'application_conflict');
  db.prepare(
    `INSERT INTO invitations(id,code_hash,sponsor,group_id,recipient,canwrite,deadline,bootstrap,device,bearer_hash)
    VALUES(?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    row.request_id,
    sha(randomBytes(32)),
    row.sponsor,
    row.group_id,
    row.recipient,
    Number(role !== 'reader'),
    now,
    'disabled:' + row.request_id,
    row.device,
    row.bearer_hash,
  );
  if (
    db
      .prepare(
        `UPDATE applications SET status='approved',role=?,reviewed_by=?,reviewed_at=?,contact=?
      WHERE request_id=? AND status='pending'`,
      )
      .run(role, reviewer, now, contact, row.request_id).changes !== 1
  )
    throw fail(409, 'already_reviewed');
}

async function recover(store, c, authority, identity, input, receipt, version) {
  if (!identity) throw fail(404, 'identity_disabled');
  const db = store.db,
    m = c.membership,
    start = input.action === 'account-start';
  exact(
    input,
    'action siteId groupId requestId userId requested device bearerHash' +
      (start ? '' : ' oauthToken verifier'),
  );
  const { siteId, groupId, requestId, userId, requested, device, bearerHash } = input;
  if (
    ![requestId, userId, device, bearerHash].every((v) => typeof v === 'string') ||
    siteId !== m.siteId ||
    groupId !== m.groupId ||
    !uuid.test(requestId) ||
    requestId === m.adminDevice ||
    !id.test(userId) ||
    !key.test(device) ||
    !digest.test(bearerHash) ||
    !digest.test(receipt) ||
    bearerHash === sha(receipt) ||
    !['reader', 'member'].includes(requested)
  )
    throw denied();
  requireVersion(db, c, version);
  const sponsorRow = sponsor(store, c),
    issuer = sponsorRow.owner;
  const grant = () => accountGrant(db, m, issuer, userId);
  const lookup = () => db.prepare('SELECT * FROM applications WHERE request_id=?').get(requestId);
  const match = (row) =>
    row &&
    row.site === siteId &&
    row.group_id === groupId &&
    row.sponsor === issuer &&
    row.recipient === userId &&
    row.device === device &&
    row.requested === requested &&
    row.bearer_hash === bearerHash &&
    row.receipt_hash === sha(receipt);
  const existing = lookup();
  if (existing && !match(existing)) throw denied();
  if (existing?.status === 'approved') return response(store, c, existing);
  if (
    existing &&
    (existing.status !== 'pending' || existing.failures >= 10 || existing.created <= Date.now() - 7 * DAY)
  )
    throw fail(409, 'already_reviewed');
  const binding = sha(
    JSON.stringify([
      siteId,
      groupId,
      issuer,
      requestId,
      userId,
      device,
      bearerHash,
      sha(receipt),
      requested,
      existing?.created ?? null,
    ]),
  );
  if (start) {
    // Do not disclose enrollment before Zotero authenticates this browser.
    const oauthToken = await identity.start(binding, grant()?.revision);
    return { kind: 'paperbridge-identity-v1', requestId, oauthToken };
  }
  const proof = await identity.finish(binding, input.oauthToken, input.verifier);
  if (proof.user !== userId) throw fail(403, 'identity_mismatch');
  const approved = grant();
  if (!approved || !proof.revision) throw fail(404, 'account_not_approved');
  const role = approved.role === 'reader' || requested === 'reader' ? 'reader' : 'member';
  function live() {
    requireVersion(db, c, version);
    const current = sponsor(store, c);
    if (
      proof.until <= Date.now() ||
      current.owner !== issuer ||
      current.sealed !== sponsorRow.sealed ||
      grant()?.revision !== proof.revision ||
      (userId === c.autoRenewSponsor && ownerInvitation(db, c)?.sponsor !== issuer)
    )
      throw denied();
    const row = lookup();
    if (
      existing?.created !== row?.created ||
      (row &&
        (!match(row) || row.status !== 'pending' || row.failures >= 10 || row.created <= Date.now() - 7 * DAY))
    )
      throw fail(409, 'already_reviewed');
  }
  live();
  // Check current membership, not just the cached group roster. The live
  // session and each publication still enforce Zotero's write permissions.
  await verifyAccount(store, c, authority, sponsorRow, false, { userId, check: live });
  db.exec('BEGIN IMMEDIATE');
  try {
    live();
    const now = Date.now();
    if (!lookup()) {
      if (
        db.prepare('SELECT count(*) AS n FROM applications WHERE site=? AND created>?').get(siteId, now - DAY)
          .n >= 256
      )
        throw fail(429, 'application_limit');
      db.prepare(
        `INSERT INTO applications(request_id,site,group_id,sponsor,recipient,contact,requested,
        device,receipt_hash,bearer_hash,created,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending')`,
      ).run(
        requestId,
        siteId,
        groupId,
        issuer,
        userId,
        approved.contact,
        requested,
        device,
        sha(receipt),
        bearerHash,
        now,
      );
    }
    // NULL reviewer denotes independently verified account recovery. Only
    // real administrator decisions can establish a new account grant.
    activate(db, lookup(), role, null, now, approved.contact);
    const result = response(store, c, lookup());
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    if (e.code === 'ERR_SQLITE_ERROR' && e.errcode % 256 === 19) throw fail(409, 'application_conflict');
    throw e;
  }
}

function view(store, c, manager, who, withUsage, version, papers) {
  const m = c.membership,
    db = store.db;
  const rows = db
    .prepare(
      `SELECT a.*,i.revoked FROM applications a LEFT JOIN invitations i ON i.id=a.request_id
 WHERE a.site=? AND a.group_id=? AND (a.status='pending' OR (a.status='approved' AND i.revoked=0))
 AND a.sponsor=? AND (?='owner' OR (a.recipient<>? AND COALESCE(a.role,a.requested)<>'admin'))
 ORDER BY a.status DESC, a.created DESC LIMIT 257`,
    )
    .all(m.siteId, m.groupId, sponsor(store, c).owner, manager,c.autoRenewSponsor);
  const accounts=c.zoteroOAuthFile ? accountSummary(store,c,sponsor(store,c).owner,manager,who,rows) : null;
  const requestedAdmin = accounts && manager==='owner' ? outstandingCodes(db) : null;
  const options=manager==='owner' ? roleChoices(db,c,sponsor(store,c).owner) : null;
  const metrics = withUsage ? usageReader(db,m.groupId) : null;
  const updates = metrics && updateReader(db,version,metrics.now);
  const device = id => {
    const clientVersion=metrics.version(id);
    return {usage:metrics.read(id),clientVersion,...(updates ? {update:updates(id,clientVersion)} : {})};
  };
  // Legacy invitations have no contact form. They remain operator-managed
  // and are only shown to the pinned owner, without any credential material.
  const legacy = metrics && manager === 'owner' ? db.prepare(
    `SELECT i.id,i.recipient,i.canwrite FROM invitations i
     WHERE i.sponsor=? AND i.group_id=? AND i.revoked=0 AND i.device IS NOT NULL AND i.id<>?
     AND NOT EXISTS(SELECT 1 FROM applications a WHERE a.request_id=i.id)
     ORDER BY i.rowid LIMIT 129`
  ).all(sponsor(store,c).owner,m.groupId,m.adminDevice) : [];
  return {
    ...(metrics ? {
      ...(updates ? {updateSupport:1,...(manager==='owner' ?
        {ownerUpdate:updates(m.adminDevice,metrics.version(m.adminDevice))} : {})} : {}),
      stats: {version:1, now:metrics.now, total:metrics.total, ...(papers ? {papers} : {})},
      clientPolicies: clientPolicies(db,c,metrics.now),
      ...(manager === 'owner' ? { ownerUsage: metrics.read(m.adminDevice), ownerVersion:metrics.version(m.adminDevice) } : {}),
      legacyMore: legacy.length>128,
      legacy: legacy.slice(0,128).map(d=>({
        id:d.id, userId:d.recipient, role:d.canwrite?'member':'reader', ...device(d.id),
      })),
    } : {}),
    ...(accounts ? {accountRecovery:1, inactiveAccounts:accounts.dormant} : {}),
    ...(options ? {roleManagement:1} : {}),
    role: manager,
    policy:groupPolicy(db,c),
    groupId: m.groupId,
    items: rows.map((row) => {
      const { name, email } = JSON.parse(store.unseal(row.contact));
      return {
        ...(row.status==='pending' && readerOnly(db,m,row.sponsor,row.recipient) ? {readerOnly:true} : {}),
        ...(metrics && row.status==='approved' ? device(row.request_id) : {}),
        ...options?.get(row.request_id)?.settings,
        ...(row.role_changed_at && options ? {roleChangedAt:row.role_changed_at} : {}),
        ...(accounts && row.status==='approved' ? {
          accountId:accounts.visible.get(row.recipient), viaAccount:row.reviewed_by===null,
          ...(row.role==='member' && requestedAdmin?.has(row.request_id) ? {adminChallenge:true} : {}),
          ...(row.role==='admin' && row.admin_confirmed_at ? {adminConfirmedAt:row.admin_confirmed_at} : {}),
          mayRemoveSelfDevice:manager==='owner' && row.recipient===who && row.request_id!==m.adminDevice,
        } : {}),
        ...(accounts && row.status==='pending' && row.requested!=='admin'
          ? {previouslyApproved:accounts.visible.has(row.recipient)} : {}),
        id: row.request_id,
        name,
        email,
        userId: row.recipient,
        requested: row.requested,
        role: row.role,
        status: row.status,
        created: row.created,
        reviewedAt: row.reviewed_at,
        self: row.recipient === who,
        ownerOnly: row.status === 'pending' ? row.requested === 'admin' : row.role === 'admin',
      };
    }),
  };
}

async function managementCode(store,c,authority,session,token,data,version) {
  exact(data,'action');
  const db=store.db;
  if (!c.zoteroOAuthFile || !session.write || roleFor(store,c,session)!=='member') throw denied();
  const issuer=sponsor(store,c);
  const target=adminCandidate(db,c,session.owner,issuer.owner);
  if (!target || target.recipient!==session.userId) throw denied();
  const compatible=deviceRule(db,c,session,version);
  const check=()=>{
    compatible();
    const live=store.session(token),current=sponsor(store,c);
    if (live.owner!==session.owner || live.userId!==session.userId || live.key!==session.key ||
        !live.write || current.owner!==issuer.owner || current.sealed!==issuer.sealed ||
        ownerInvitation(db,c)?.sponsor!==issuer.owner ||
        adminCandidate(db,c,live.owner,issuer.owner)?.binding!==target.binding) throw denied();
  };
  check();
  await verifyAccount(store,c,authority,issuer,true,{userId:session.userId,check});
  check();
  return issueAdminCode(db,session.owner,target.binding);
}

async function confirmAdmin(store,c,authority,issuer,session,data,check) {
  const {db}=store;
  if (!c.zoteroOAuthFile || session.owner!==c.membership.adminDevice ||
      session.userId!==c.autoRenewSponsor) throw denied();
  const candidate=()=>adminCandidate(db,c,data.id,issuer.owner);
  const target=candidate();
  if (!target) throw denied();
  const challenge=adminCheck(db,data.id,target.binding,data.code);
  const fresh=()=>{
    check();
    if (candidate()?.binding!==target.binding) throw denied();
    challenge.check();
  };
  await verifyAccount(store,c,authority,issuer,true,{userId:target.recipient,check:fresh});
  db.exec('BEGIN IMMEDIATE');
  try {
    fresh();
    challenge.consume();
    // The original receipt and recovery provenance stay intact. A later
    // recovery always begins as a member, even after a service restart.
    const change=db.prepare(`UPDATE applications SET role='admin',admin_confirmed_by=?,admin_confirmed_at=?
      WHERE request_id=? AND sponsor=? AND status='approved' AND role='member' AND reviewed_by IS NULL`)
      .run(session.owner,Date.now(),data.id,issuer.owner);
    if (change.changes!==1) throw denied();
    db.exec('COMMIT');
    return {ok:true};
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

async function manage(store, c, authority, token, session, data, withUsage, version, counter) {
  const { db } = store,
    m = c.membership;
  const role = roleFor(store, c, session);
  if (data?.action==='admin-code') return managementCode(store,c,authority,session,token,data,version);
  if (!['admin', 'owner'].includes(role) || !session.write) throw denied();
  const compatible = deviceRule(db,c,session,version);
  compatible();
  const account = sponsor(store, c);
  const check = () => {
    compatible();
    const live = store.session(token);
    const current = sponsor(store, c);
    if (
      live.owner !== session.owner ||
      live.userId !== session.userId ||
      live.key !== session.key ||
      roleFor(store, c, live) !== role ||
      current.owner !== account.owner ||
      current.sealed !== account.sealed
    )
      throw denied();
  };
  if (!['list', 'profile', 'policy', 'clients', 'remind', 'approve', 'reject', 'revoke', 'revoke-account', 'remove-device', 'confirm-admin','set-role'].includes(data?.action))
    throw fail(400, 'invalid_application');
  exact(
    data,
    ['list', 'profile'].includes(data.action)
      ? 'action'
      : data.action === 'remind' ? 'action id target'
      : data.action === 'clients' ? 'action revision mode minimum graceHours'
      : data.action === 'policy' ? 'action revision mode maxBytes retry'
      : data.action === 'confirm-admin' ? 'action id code'
      : data.action === 'set-role' ? 'action id role revision'
      : data.action === 'approve'
        ? 'action id role code'
        : 'action id',
  );
  if (['clients','confirm-admin','set-role'].includes(data.action) && role !== 'owner') throw denied();
  if (data.action==='set-role' && (!roles.includes(data.role) || typeof data.revision!=='string' ||
      !digest.test(data.revision))) throw fail(400,'invalid_role');
  await verifyAccount(store, c, authority, account, true, { userId: session.userId, check });
  if (data.action === 'clients') return setClientPolicy(db,c,data,version);
  if (data.action === 'policy') return setGroupPolicy(db,c,session.owner,data);
  if (data.action === 'profile') {
    if (role !== 'owner') throw denied();
    return serverProfile(c);
  }
  if (data.action === 'list') {
    const papers = withUsage && counter ? await counter.read(session.key, check) : undefined;
    check();
    return view(store, c, role, session.userId, withUsage, version, papers);
  }
  if (typeof data.id !== 'string' || !uuid.test(data.id)) throw denied();
  if (data.action==='set-role') {
    const live=()=>{
      check();
      if (session.owner!==m.adminDevice || session.userId!==c.autoRenewSponsor) throw denied();
      return roleTarget(db,c,account.owner,data);
    };
    const {row,rows}=live();
    // Removing privileges must work even if the recipient can no longer
    // write. Any increase requires a fresh check of both Zotero edit rights.
    if (data.role==='admin' || (data.role==='member' && rows.some(r=>r.role==='reader')))
      await verifyAccount(store,c,authority,account,true,{userId:row.recipient,check:live});
    db.exec('BEGIN IMMEDIATE');
    try {
      const result=applyRole(db,c,account.owner,session.owner,data,live());
      db.exec('COMMIT');
      return result;
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  if (data.action==='confirm-admin') return confirmAdmin(store,c,authority,account,session,data,check);
  if (data.action==='revoke-account') {
    if (!c.zoteroOAuthFile) throw denied();
    db.exec('BEGIN IMMEDIATE');
    try {
      check();
      revokeAccount(db,c,account.owner,session.owner,role,session.userId,data.id);
      db.exec('COMMIT');
      return {ok:true};
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  if (data.action==='remove-device' && !c.zoteroOAuthFile) throw denied();
  const removing=data.action==='revoke' || data.action==='remove-device';
  if (data.action === 'remind') {
    const recipient=()=>reminderRecipient(db,m,account.owner,role,session.userId,version,data);
    const userId=recipient();
    if (userId===c.autoRenewSponsor) throw denied();
    await verifyAccount(store,c,authority,account,false,{userId,check:()=>{
      check();
      if (recipient()!==userId) throw denied();
    }});
    check();
    if (recipient()!==userId) throw denied();
    return sendReminder(db,data);
  }
  const load = () =>
    db
      .prepare('SELECT * FROM applications WHERE request_id=? AND site=? AND group_id=? AND sponsor=?')
      .get(data.id, m.siteId, m.groupId, account.owner);
  const row = load();
  const valid = () => {
    check();
    const current = load();
    if (
      !current ||
      (current.recipient===c.autoRenewSponsor && !(role==='owner' && data.action==='remove-device')) ||
      (current.recipient===session.userId && !(role==='owner' && data.action==='remove-device')) ||
      current.request_id === m.adminDevice ||
      (role !== 'owner' && (current.role === 'admin' || (!current.role && current.requested === 'admin')))
    )
      throw denied();
    if (
      current.status !== (removing ? 'approved' : 'pending') ||
      (current.status === 'pending' && current.created <= Date.now() - 7 * DAY)
    )
      throw fail(409, 'already_reviewed');
    if (data.action==='approve' && data.role!=='reader' && readerOnly(db,m,account.owner,current.recipient))
      throw denied();
  };
  valid();
  if (data.action === 'approve') {
    if (
      !roles.includes(data.role) ||
      roles.indexOf(data.role) > roles.indexOf(row.requested) ||
      (data.role === 'admin' && role !== 'owner')
    )
      throw denied();
    if (typeof data.code !== 'string' || data.code !== deviceCode(row)) {
      db.prepare("UPDATE applications SET failures=failures+1 WHERE request_id=? AND status='pending'").run(
        row.request_id,
      );
      throw fail(400, 'verification_mismatch');
    }
    if (row.failures >= 10) throw fail(409, 'verification_locked');
    await verifyAccount(store, c, authority, account, data.role !== 'reader', {
      userId: row.recipient,
      check: valid,
    });
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    valid();
    const now = Date.now();
    if (data.action === 'approve') {
      if (load().failures >= 10) throw fail(409, 'verification_locked');
      activate(db,row,data.role,session.owner,now,row.contact);
      if (c.zoteroOAuthFile && row.recipient!==c.autoRenewSponsor)
        grantAccount(db,m,account.owner,row.recipient,data.role,row.contact,now);
    } else {
      if (removing) {
        db.prepare('UPDATE invitations SET revoked=1 WHERE id=?').run(row.request_id);
        // A pre-account panel offers only "revoke". Do not silently retain
        // re-entry after its last device has been withdrawn.
        if (data.action==='revoke') withdrawLast(db,row.request_id);
      }
      db.prepare(
        "UPDATE applications SET status=?,contact='',reviewed_by=?,reviewed_at=? WHERE request_id=?",
      ).run(data.action === 'reject' ? 'rejected' : 'revoked', session.owner, now, row.request_id);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { ok: true };
}

async function payload(req) {
  const length = Number(req.headers['content-length']);
  if (
    req.method !== 'POST' ||
    req.headers['content-type'] !== 'application/json' ||
    req.headers['transfer-encoding'] ||
    !Number.isSafeInteger(length) ||
    length < 2 ||
    length > 4096
  )
    throw fail(400, 'invalid_application');
  const parts = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > 4096) throw fail(413, 'invalid_application');
    parts.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw fail(400, 'invalid_application');
  }
}
// Independent of reverse proxy modules. Proxy overwrites the source header.
// Bound the number of buckets even for untrusted or rotating source addresses.
function limiter() {
  const buckets = new Map();
  const total = { credit: 128, at: 0 };
  function consume(bucket, now, capacity, interval) {
    bucket.credit = Math.min(capacity, bucket.credit + Math.max(0, now - bucket.at) / interval);
    bucket.at = now;
    if (bucket.credit < 1)
      throw Object.assign(fail(429, 'application_limit'), { retryAfter: Math.ceil(interval / 1000) });
    bucket.credit--;
  }
  return (req) => {
    const now = Date.now();
    consume(total, now, 128, 250);
    const source = req.headers['x-paperbridge-source'];
    if (source === undefined) return;
    if (typeof source !== 'string' || !isIP(source)) throw fail(400, 'invalid_application');
    let bucket = buckets.get(source);
    if (!bucket) {
      if (buckets.size >= 512) {
        for (const [ip, entry] of buckets) if (now - entry.at >= 60000) buckets.delete(ip);
        if (buckets.size >= 512) throw fail(429, 'application_limit');
      }
      bucket = { credit: 30, at: now };
      buckets.set(source, bucket);
    }
    consume(bucket, now, 30, 2000);
  };
}
export function membershipHandler(store, c, authority, counter, identity, available) {
  const admit = limiter();
  let active = 0,
    requests = 0,
    window = 0,
    added = 0;
  return async (req, token) => {
    if (!c.membership) throw fail(404, 'membership_disabled');
    const management = req.url === '/v1/manage';
    if (!management) admit(req);
    if (active >= 4 || (!management && requests >= 3)) throw fail(503, 'service_busy');
    active++;
    if (!management) requests++;
    try {
      if (!token) throw denied();
      const input = await payload(req);
      let version = req.headers['x-paperbridge-version'];
      if (!management && input && Object.hasOwn(input,'clientVersion')) {
        if (!clientVersion(input.clientVersion) || (version!==undefined && version!==input.clientVersion))
          throw fail(400,'invalid_application');
        version=input.clientVersion;
        delete input.clientVersion;
      }
      if (management) {
        const session = store.session(token);
        if (input?.action==='admin-code' && c.lowMemory && !(available?.() >= 18*1024*1024))
          throw Object.assign(fail(503,'service_busy'),{retryAfter:15});
        expire(store.db);
        return await manage(store, c, authority, token, session, input,
          req.headers['x-paperbridge-stats'] === '1', version,
          req.headers['x-paperbridge-papers'] === '1' ? counter : undefined);
      }
      if (req.url === '/v1/apply') {
        if (Date.now() - window >= 60000) {
          window = Date.now();
          added = 0;
        }
        if (++added > 20) throw fail(429, 'application_limit');
        expire(store.db);
        return await apply(store, c, authority, input, token, version);
      }
      if (req.url==='/v1/receipt' && ['account-start','account-finish'].includes(input?.action)) {
        if (identity && c.lowMemory && !(available?.() >= 18*1024*1024))
          throw Object.assign(fail(503,'service_busy'),{retryAfter:15});
        return await recover(store,c,authority,identity,input,token,version);
      }
      exact(input, 'requestId siteId groupId action');
      if (
        input.siteId !== c.membership.siteId ||
        input.groupId !== c.membership.groupId ||
        !['status', 'cancel'].includes(input.action)
      )
        throw denied();
      let row = getApplication(store, c.membership, input.requestId, token);
      if (input.action !== 'cancel' || row.status === 'approved') requireVersion(store.db,c,version);
      if (row.status === 'pending' && row.created <= Date.now() - 7 * DAY) {
        expire(store.db);
        row = getApplication(store, c.membership, input.requestId, token);
      }
      if (input.action === 'cancel' && row.status === 'pending') {
        store.db
          .prepare(
            "UPDATE applications SET status='cancelled',contact='',reviewed_at=? WHERE request_id=? AND status='pending'",
          )
          .run(Date.now(), row.request_id);
        row = getApplication(store, c.membership, input.requestId, token);
      }
      return response(store, c, row);
    } finally {
      active--;
      if (!management) requests--;
    }
  };
}
