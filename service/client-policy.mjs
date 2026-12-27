import { randomUUID } from 'node:crypto';
import { fail, uuid } from './common.mjs';

// Compatibility policy, not software attestation. A version never grants
// access. Device identity and live Zotero checks are still required.
export const firstReportingVersion = '0.19.0';
const stable = /^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/;
export function clientVersion(value) {
  return typeof value === 'string' && value.length <= 17 && stable.test(value) ? value : '';
}
export function meets(version, floor) {
  if (!clientVersion(version) || !clientVersion(floor)) return false;
  const a = version.split('.'), b = floor.split('.');
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return Number(a[i]) > Number(b[i]);
  return true;
}
function compare(a,b) {
  return a.minimum === b.minimum ? 0 : meets(a.minimum,b.minimum) ? -1 : 1;
}

export function clientSchema(db) {
  db.exec('CREATE TABLE IF NOT EXISTS client_policy (' +
    'site TEXT NOT NULL, group_id TEXT NOT NULL, revision TEXT NOT NULL, rules TEXT NOT NULL, ' +
    'PRIMARY KEY(site,group_id)) WITHOUT ROWID; ' +
    'CREATE TABLE IF NOT EXISTS device_versions (' +
    'device_id TEXT PRIMARY KEY REFERENCES invitations(id) ON DELETE CASCADE, ' +
    'version TEXT NOT NULL) WITHOUT ROWID; ' +
    'CREATE TRIGGER IF NOT EXISTS clear_device_version AFTER UPDATE OF revoked ON invitations ' +
    'WHEN NEW.revoked<>0 BEGIN DELETE FROM device_versions WHERE device_id=NEW.id; END; ' +
    'DELETE FROM device_versions WHERE NOT EXISTS (SELECT 1 FROM invitations i ' +
    'WHERE i.id=device_versions.device_id AND i.revoked=0 AND i.device IS NOT NULL);');
}

const maxRules = 64;
const queries = new WeakMap();
const malformed = () => fail(503,'invalid_client_policy');
function rulesFor(db, config) {
  const m = config.membership;
  if (!m) throw fail(404,'membership_disabled');
  let cache = queries.get(db);
  if (!cache) {
    cache = {get:db.prepare('SELECT revision,rules FROM client_policy WHERE site=? AND group_id=?')};
    queries.set(db,cache);
  }
  const row = cache.get.get(m.siteId,m.groupId);
  if (!row) return {revision:'initial',rules:[]};
  if (cache.raw === row.rules && cache.parsed?.revision === row.revision) return cache.parsed;
  if (!uuid.test(row.revision) || typeof row.rules !== 'string' || row.rules.length > 16384) throw malformed();
  let rules;
  try { rules = JSON.parse(row.rules); } catch { throw malformed(); }
  if (!Array.isArray(rules) || rules.length > maxRules || rules.some(r =>
    !r || Object.keys(r).sort().join(',') !== 'changedAt,enforceAt,minimum,mode' ||
    !['warn','required'].includes(r.mode) || !meets(r.minimum,firstReportingVersion) ||
    !Number.isSafeInteger(r.changedAt) || r.changedAt < 1 ||
    !Number.isSafeInteger(r.enforceAt) || (r.mode === 'required'
      ? r.enforceAt < r.changedAt || r.enforceAt > r.changedAt + 7*86400000 : r.enforceAt !== 0)) ||
    new Set(rules.map(r=>r.minimum)).size !== rules.length) throw malformed();
  cache.raw = row.rules;
  cache.parsed = Object.freeze({revision:row.revision,rules:Object.freeze(rules.sort(compare).map(Object.freeze))});
  return cache.parsed;
}

export function clientPolicies(db, config, now = Date.now()) {
  return {...rulesFor(db,config),now};
}

// An optional new release never lowers a previous floor. Each request uses
// server time, even while queued, and a stricter release can have a grace period.
export function clientPolicy(db, config, version, now = Date.now()) {
  const {revision,rules} = rulesFor(db,config);
  const active = rules.find(r=>r.mode==='required' && r.enforceAt<=now);
  // Give notice for the first applicable deadline, breaking ties in favor
  // of the higher release. Once it takes effect the active floor wins.
  const upcoming = rules.filter(r=>r.mode==='required' && r.enforceAt>now && !meets(version,r.minimum))
    .reduce((next,r)=>!next || r.enforceAt<next.enforceAt ? r : next,undefined);
  const warning = rules.find(r=>r.mode==='warn' && !meets(version,r.minimum));
  const selected = active && !meets(version,active.minimum) ? active : upcoming ?? warning ?? active;
  return {revision,now,...(selected ?? {mode:'off',minimum:'',enforceAt:0,changedAt:0})};
}

export function setClientPolicy(db,config,input,ownerVersion,now = Date.now()) {
  const {mode,minimum,graceHours,revision} = input;
  if (!['off','warn','required'].includes(mode) || !meets(minimum,firstReportingVersion) ||
      !meets(ownerVersion,minimum) || ![0,24,72,168].includes(graceHours) ||
      (mode !== 'required' && graceHours !== 0)) throw fail(400,'invalid_client_policy');
  const before = rulesFor(db,config);
  if (before.revision !== revision) throw fail(409,'client_policy_changed');
  const rules = before.rules.filter(r=>r.minimum!==minimum);
  if (mode !== 'off') {
    if (rules.length >= maxRules) throw fail(409,'client_policy_limit');
    rules.push({mode,minimum,changedAt:now,enforceAt:mode==='required' ? now+graceHours*3600000 : 0});
  }
  const m = config.membership;
  db.prepare('INSERT INTO client_policy(site,group_id,revision,rules) VALUES(?,?,?,?) ' +
    'ON CONFLICT(site,group_id) DO UPDATE SET revision=excluded.revision,rules=excluded.rules')
    .run(m.siteId,m.groupId,randomUUID(),JSON.stringify(rules.sort(compare)));
  return clientPolicies(db,config,now);
}

export function resetClientPolicy(db,config) {
  // Offline recovery with the service stopped. Invalidate old editor snapshots.
  const m = config.membership;
  if (!m) throw fail(404,'membership_disabled');
  db.prepare("INSERT INTO client_policy(site,group_id,revision,rules) VALUES(?,?,?,'[]') " +
    "ON CONFLICT(site,group_id) DO UPDATE SET revision=excluded.revision,rules='[]'")
    .run(m.siteId,m.groupId,randomUUID());
  return clientPolicies(db,config);
}

export function requireVersion(db,config,version) {
  const {rules} = rulesFor(db,config);
  const now = Date.now();
  const floor = rules.find(r=>r.mode==='required' && r.enforceAt<=now);
  if (floor && !meets(version,floor.minimum))
    throw Object.assign(fail(426,'update_required'),{minimum:floor.minimum,retryAfter:300});
}

// Scope enforcement by the device grant, never by the HTTP Host or item path.
export function deviceRule(db,config,session,version) {
  const m = config.membership;
  if (!m || !session.issuer || session.groups.length !== 1 || session.groups[0] !== m.groupId)
    return () => {};
  return () => requireVersion(db,config,version);
}

export function observeVersion(db,config,session,version) {
  const m = config.membership;
  if (!m || !session.issuer || session.issuer !== config.autoRenewSponsor ||
      session.groups.length !== 1 || session.groups[0] !== m.groupId) return;
  // Only an authenticated device can address a row. Keep the last version,
  // never a request history, user agent, or filesystem path.
  try {
    db.prepare('INSERT INTO device_versions(device_id,version) ' +
      'SELECT id,? FROM invitations WHERE id=? AND group_id=? AND recipient=? ' +
      'AND revoked=0 AND device IS NOT NULL ON CONFLICT(device_id) DO UPDATE SET ' +
      'version=excluded.version WHERE version<>excluded.version')
      .run(clientVersion(version),session.owner,m.groupId,session.userId);
  } catch { /* A missing statistic cannot allow or deny a transfer. */ }
}
