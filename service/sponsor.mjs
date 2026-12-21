import { fail } from './common.mjs';

const day = 86400000;
const interval = 6 * 3600000;

// Keep the original direct login deadline independent of the device lease.
// SQLite joins also require the original enrollment and its owner to exist.
export const validUntil = 'max(s.expires,coalesce(l.until_ms,0))';
export const enrolled = 'sessions s LEFT JOIN sponsor_leases l ON l.owner=s.owner';
export function leaseSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS sponsor_leases(
    owner TEXT PRIMARY KEY, until_ms INTEGER NOT NULL, checked_ms INTEGER NOT NULL, result TEXT NOT NULL
  )`);
}
function target(db, user) {
  const rows = db
    .prepare(
      `SELECT s.*,l.until_ms,l.checked_ms,l.result,${validUntil} AS deadline FROM ${enrolled}
    WHERE s.user_id=? AND s.expires>0`,
    )
    .all(user);
  if (rows.length !== 1) throw fail(403, 'sponsor_not_unique');
  return rows[0];
}
export function leaseStatus(db, config, now) {
  if (!config.autoRenewSponsor) return;
  try {
    const row = target(db, config.autoRenewSponsor);
    return {
      expiresAt: row.deadline,
      checkedAt: row.checked_ms ?? null,
      result: row.deadline <= now ? 'expired' : (row.result ?? 'pending'),
      due: row.deadline <= now + 7 * day,
    };
  } catch {
    return { result: 'unavailable' };
  }
}
export async function renewSponsor(store, config, authority, now = Date.now) {
  const user = config.autoRenewSponsor;
  if (!user) return 'disabled';
  const r = target(store.db, user);
  const start = now();
  if (r.deadline <= start) return 'expired';
  if (r.until_ms && r.deadline > start + 7 * day && r.result === 'renewed') return 'current';
  const groups = JSON.parse(r.groups_json);
  const live = () => {
    const current = target(store.db, user);
    if (
      current.owner !== r.owner ||
      current.sealed !== r.sealed ||
      current.hash !== r.hash ||
      current.groups_json !== r.groups_json ||
      current.canwrite !== r.canwrite ||
      current.deadline !== r.deadline ||
      now() >= r.deadline
    )
      throw fail(403, 'sponsor_changed');
  };
  const save = (until, result) => {
    store.db.exec('BEGIN IMMEDIATE');
    try {
      live();
      store.db
        .prepare('INSERT OR REPLACE INTO sponsor_leases(owner,until_ms,checked_ms,result) VALUES (?,?,?,?)')
        .run(r.owner, until, now(), result);
      store.db.exec('COMMIT');
    } catch (e) {
      store.db.exec('ROLLBACK');
      throw e;
    }
    return result;
  };
  try {
    if (!groups.length || groups.some((g) => !config.groups.includes(g)))
      throw fail(403, 'permission_denied');
    const key = store.unseal(r.sealed);
    for (const group of groups) {
      const grant = await authority.inspect(key, group, null, !!r.canwrite, undefined, {
        fresh: true,
        requireAdmin: true,
        beforeNetwork: live,
      });
      if (grant.userId !== user || (r.canwrite && !grant.write)) throw fail(403, 'permission_denied');
    }
  } catch (e) {
    return save(r.until_ms ?? 0, e.status === 403 ? 'denied' : 'unavailable');
  }
  return save(Math.max(r.deadline, start + 30 * day), 'renewed');
}
export function scheduleSponsor(store, config, authority) {
  if (!config.autoRenewSponsor) return async () => {};
  let task;
  const tick = () => {
    if (task) return;
    task = renewSponsor(store, config, authority)
      .catch(() => 'unavailable')
      .then((result) => {
        if (result !== 'current') console.error('PaperBridge sponsor lease ' + result);
      })
      .finally(() => {
        task = undefined;
      });
  };
  const timer = setInterval(tick, interval);
  timer.unref();
  tick();
  return Object.assign(
    async () => {
      clearInterval(timer);
      await task;
    },
    { initial: task },
  );
}
