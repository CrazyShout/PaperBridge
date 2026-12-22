import { randomUUID } from 'node:crypto';
import { fail, uuid } from './common.mjs';

export function policySchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS group_policy (
    site TEXT NOT NULL, group_id TEXT NOT NULL, revision TEXT NOT NULL, generation TEXT NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('manual','pdf','all')),
    max_bytes INTEGER NOT NULL, retry INTEGER NOT NULL CHECK(retry IN (0,1)),
    changed_by TEXT NOT NULL, changed_at INTEGER NOT NULL, enabled_at INTEGER NOT NULL, PRIMARY KEY(site,group_id)
  )`);
}

function valid(p, cap) {
  return ['manual', 'pdf', 'all'].includes(p.mode) &&
    Number.isSafeInteger(p.maxBytes) && p.maxBytes >= 8 && p.maxBytes <= cap &&
    (p.maxBytes === cap || p.maxBytes % 1048576 === 0) &&
    typeof p.retry === 'boolean';
}
export function groupPolicy(db, c) {
  const m = c.membership;
  const cap = c.maxBytes ?? 67108864;
  const r = db.prepare('SELECT * FROM group_policy WHERE site=? AND group_id=?').get(m.siteId,m.groupId);
  if (!r) return {revision:'initial',generation:'initial',mode:'manual',retry:true,maxBytes:cap,enabledAt:0};
  const p = {revision:r.revision,generation:r.generation,mode:r.mode,enabledAt:r.enabled_at,retry:r.retry===1,maxBytes:Math.min(cap,r.max_bytes)};
  if (!valid(p,cap) || !uuid.test(p.revision) || !uuid.test(p.generation)) throw fail(503,'invalid_policy');
  return p;
}

// The caller has just rechecked the device and live group authority. No await
// between comparing the revision and committing it on this single writer.
export function setGroupPolicy(db,c,actor,input) {
  const m=c.membership;
  const {mode,retry,maxBytes,revision}=input;
  if (!valid(input,c.maxBytes ?? 67108864)) throw fail(400,'invalid_policy');
  const previous=groupPolicy(db,c);
  if (previous.revision!==revision) throw fail(409,'policy_changed');
  if (previous.mode===mode && previous.maxBytes===maxBytes && previous.retry===retry) return previous;
  const generation=previous.mode===mode && previous.generation!=='initial' ? previous.generation : randomUUID();
  db.prepare(`INSERT INTO group_policy VALUES(?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(site,group_id) DO UPDATE SET revision=excluded.revision,generation=excluded.generation,
    mode=excluded.mode,max_bytes=excluded.max_bytes,retry=excluded.retry,
    changed_by=excluded.changed_by,changed_at=excluded.changed_at,enabled_at=excluded.enabled_at`)
    .run(m.siteId,m.groupId,randomUUID(),generation,mode,maxBytes,Number(retry),actor,Date.now(),generation===previous.generation ? previous.enabledAt : Date.now());
  return groupPolicy(db,c);
}

export function authorizePolicy(db,c,session,groupId,metadata,generation) {
  if (c.membership?.groupId !== groupId) {
    if(generation!==undefined) throw fail(409,'policy_changed');
    return;
  }
  const policy=groupPolicy(db,c);
  if (generation!==undefined && (!session.issuer || session.issuer!==c.autoRenewSponsor ||
    generation!==policy.generation || policy.mode==='manual' ||
    (policy.mode==='pdf' && metadata.mimeType!=='application/pdf'))) throw fail(409,'policy_changed');
  if (metadata.size>policy.maxBytes) throw fail(413,'policy_size');
}
