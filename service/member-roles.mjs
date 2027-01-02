import { randomUUID } from 'node:crypto';
import { fail, sha } from './common.mjs';
import { discardAdminCode } from './account-grants.mjs';

const denied = () => fail(403, 'permission_denied');
const changed = () => fail(409, 'role_changed');

// Read at most one page of live, application-backed devices. Keep a single
// version per account decision, independent of heartbeats and transfer counts.
// Neither the client nor a receipt can choose the scope of a change.
export function roleChoices(db, c, sponsor, user) {
  const m = c.membership;
  const entries = db
    .prepare(
      `
    SELECT a.request_id id,a.recipient,a.role,a.requested,a.reviewed_by,
      a.role_revision,a.device,a.bearer_hash,i.canwrite,
      i.device=a.device AND i.bearer_hash=a.bearer_hash AND
      i.sponsor=a.sponsor AND i.recipient=a.recipient AND i.group_id=a.group_id AS matches,
      g.revision,g.role AS restored,g.privileged,u.seen IS NOT NULL AS connected
    FROM applications a JOIN invitations i ON i.id=a.request_id
    LEFT JOIN account_grants g ON g.site=a.site AND g.group_id=a.group_id
      AND g.sponsor=a.sponsor AND g.recipient=a.recipient
    LEFT JOIN device_usage u ON u.device_id=a.request_id
    WHERE a.site=? AND a.group_id=? AND a.sponsor=? AND a.status='approved' AND i.revoked=0
      AND a.recipient<>? AND a.request_id<>? AND (? IS NULL OR a.recipient=?)
    ORDER BY a.recipient,a.request_id LIMIT 129`,
    )
    .all(m.siteId, m.groupId, sponsor, c.autoRenewSponsor, m.adminDevice, user ?? null, user ?? null);
  if (entries.length > 128) throw fail(429, 'application_limit');
  const byUser = new Map(),
    result = new Map();
  for (const r of entries) {
    if (!byUser.has(r.recipient)) byUser.set(r.recipient, []);
    byUser.get(r.recipient).push(r);
  }
  for (const rows of byUser.values()) {
    if (
      rows.some(
        (r) =>
          !r.matches ||
          !['reader', 'member', 'admin'].includes(r.role) ||
          !!r.canwrite !== (r.role !== 'reader'),
      )
    )
      continue;
    const revision = sha(
      JSON.stringify([m.siteId, m.groupId, m.adminDevice, sponsor, rows.map(({ connected, ...r }) => r)]),
    );
    const admins = rows.filter((r) => r.role === 'admin').length;
    for (const r of rows) {
      const settings = {
        roleRevision: sha(revision + r.id),
        roleDevices: rows.length,
        roleAdmins: admins,
        // A previously privileged account needs the separate replacement
        // check on a recovered computer. Its other sessions stay ordinary.
        requiresCode: !!(r.privileged && r.reviewed_by === null && r.role === 'member'),
        canPromote: !!r.connected && !(r.privileged && r.reviewed_by === null && r.role === 'member'),
      };
      result.set(r.id, { row: r, rows, settings });
    }
  }
  return result;
}

export function roleTarget(db, c, sponsor, data) {
  const m = c.membership;
  const target = db
    .prepare('SELECT recipient FROM applications WHERE request_id=? AND site=? AND group_id=? AND sponsor=?')
    .get(data.id, m.siteId, m.groupId, sponsor);
  if (!target) throw denied();
  const entry = roleChoices(db, c, sponsor, target.recipient).get(data.id);
  if (!entry) throw denied();
  const { row, settings } = entry;
  if (settings.roleRevision !== data.revision) throw changed();
  if (data.role === row.role) throw fail(400, 'invalid_role');
  if (data.role === 'admin' && settings.requiresCode) throw denied();
  // A brand new unclaimed approval may still have a pending lower-role
  // receipt. Wait for the initial device handshake before granting more.
  if (data.role !== 'reader' && (row.role === 'reader' || data.role === 'admin') && !settings.canPromote)
    throw fail(409, 'role_not_connected');
  if (
    data.role === 'member' &&
    entry.rows.some((r) => r.role === 'reader' && r.requested === 'reader' && !r.connected)
  )
    throw fail(409, 'role_not_connected');
  return entry;
}

// An earlier request can predate a read-only decision by the owner.
export function readerOnly(db, m, sponsor, user) {
  return !!db
    .prepare(
      `SELECT 1 FROM account_grants WHERE site=? AND group_id=? AND sponsor=?
    AND recipient=? AND role='reader' AND role_set_at IS NOT NULL
    UNION ALL SELECT 1 FROM applications a JOIN invitations i ON i.id=a.request_id
    WHERE a.site=? AND a.group_id=? AND a.sponsor=? AND a.recipient=? AND a.status='approved'
    AND a.role='reader' AND a.role_revision IS NOT NULL AND i.revoked=0 LIMIT 1`,
    )
    .get(m.siteId, m.groupId, sponsor, user, m.siteId, m.groupId, sponsor, user);
}

export function applyRole(db, c, sponsor, reviewer, data, target) {
  const { row, rows } = target;
  const m = c.membership,
    now = Date.now(),
    revision = randomUUID();
  const admin = data.role === 'admin';
  const reader = data.role === 'reader';
  const write = !reader;
  const device = db.prepare(`UPDATE invitations SET canwrite=? WHERE id=? AND sponsor=?
    AND group_id=? AND recipient=? AND device=? AND bearer_hash=? AND revoked=0`);
  const member =
    db.prepare(`UPDATE applications SET role=?,role_revision=?,role_changed_at=?,role_changed_by=?,
      admin_confirmed_by=?,admin_confirmed_at=?
      WHERE request_id=? AND sponsor=? AND site=? AND group_id=? AND recipient=? AND status='approved'`);
  // Base attachment access is shared. Granting management only promotes the
  // selected device. Returning to member/reader ends management on all devices.
  for (const d of rows) {
    const role = admin ? (d.id === row.id ? 'admin' : d.role) : data.role;
    if (role === d.role) continue;
    if (
      device.run(Number(role !== 'reader'), d.id, sponsor, m.groupId, d.recipient, d.device, d.bearer_hash)
        .changes !== 1 ||
      member.run(
        role,
        revision,
        now,
        reviewer,
        role === 'admin' ? reviewer : null,
        role === 'admin' ? now : null,
        d.id,
        sponsor,
        m.siteId,
        m.groupId,
        d.recipient,
      ).changes !== 1
    )
      throw changed();
  }
  if (row.revision) {
    const grant = db.prepare(`UPDATE account_grants SET revision=?,role=?,privileged=?,role_set_at=?
       WHERE site=? AND group_id=? AND sponsor=? AND recipient=? AND revision=?`);
    if (
      grant.run(
        revision,
        write ? 'member' : 'reader',
        Number(admin),
        now,
        m.siteId,
        m.groupId,
        sponsor,
        row.recipient,
        row.revision,
      ).changes !== 1
    )
      throw changed();
  }
  // A pre-existing unmanaged invitation must never restore write access
  // after a read-only decision. Do not enable legacy writers on promotion.
  if (reader)
    db.prepare(
      `UPDATE invitations SET canwrite=0 WHERE group_id=? AND sponsor=?
    AND recipient=? AND revoked=0 AND id<>?`,
    ).run(m.groupId, sponsor, row.recipient, m.adminDevice);
  for (const d of rows) discardAdminCode(db, d.id);
  return { ok: true, id: data.id, role: data.role };
}
