import { randomUUID } from 'node:crypto';
import { clientVersion, meets, firstReportingVersion } from './client-policy.mjs';
import { fail } from './common.mjs';

const DAY = 86400000;
const canReport = version => meets(version,'0.19.2');
const modes = ['on','global_off','plugin_off','unknown'];
const outcomes = ['current','available','timeout','network','offline','http','invalid','incompatible',
  'manager','security','download','hash','package','install','interrupted'];
// No free text, links or event history. At most one small row per device.
// The invitation determines the recipient for both directions.
export function updateSchema(db) {
  db.exec('CREATE TABLE IF NOT EXISTS device_updates (' +
    'device_id TEXT PRIMARY KEY REFERENCES invitations(id) ON DELETE CASCADE, ' +
    "version TEXT NOT NULL DEFAULT '', health TEXT NOT NULL DEFAULT '', " +
    "revision TEXT NOT NULL DEFAULT '', target TEXT NOT NULL DEFAULT '', " +
    'sent INTEGER NOT NULL DEFAULT 0, fetched INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID; ' +
    'CREATE TRIGGER IF NOT EXISTS clear_device_updates AFTER UPDATE OF revoked ON invitations ' +
    'WHEN NEW.revoked<>0 BEGIN DELETE FROM device_updates WHERE device_id=NEW.id; END; ' +
    'DELETE FROM device_updates WHERE NOT EXISTS (SELECT 1 FROM invitations i ' +
    'WHERE i.id=device_updates.device_id AND i.revoked=0 AND i.device IS NOT NULL);');
}

export function readHealth(raw,now) {
  if (typeof raw!=='string' || raw.length>80) return;
  const fields=raw.split('|');
  const [automatic,stamp,result,offer]=fields;
  if (fields.length!==4 || !modes.includes(automatic)) return;
  if (result==='never') return stamp==='0' && !offer ? {automatic,checkedAt:0,result,offer:''} : undefined;
  const checkedAt=Number(stamp);
  if (!outcomes.includes(result) || !/^\d{13}$/.test(stamp) || checkedAt>now+300000 ||
      (result==='available' ? !clientVersion(offer) : offer!=='')) return;
  return {automatic,checkedAt,result,offer};
}

const get = db=>db.prepare('SELECT * FROM device_updates WHERE device_id=?');
function reminderState(row,version,now) {
  if (meets(version,row.target)) return 'updated';
  if (now>=row.sent+7*DAY) return 'expired';
  return row.fetched ? 'sent' : 'pending';
}

export function updateReader(db,managerVersion,now) {
  if (!canReport(managerVersion)) return;
  const query=get(db);
  return (id,version) => {
    const row=query.get(id);
    return {
      health: row && row.version===version && readHealth(row.health,now) || null,
      reminder: row?.target ? {target:row.target,sentAt:row.sent,fetchedAt:row.fetched,
        state:reminderState(row,version,now)} : null,
    };
  };
}

// Called only after a successful session and live group/device checks.
// Advisory data must never grant or deny access, or weaken any unmet rule.
export function sessionUpdate(db,device,version,raw,policy,res) {
  try {
    if (canReport(version) && readHealth(raw,policy.now)) {
      db.prepare('INSERT INTO device_updates(device_id,version,health) VALUES(?,?,?) ' +
        'ON CONFLICT(device_id) DO UPDATE SET version=excluded.version,health=excluded.health ' +
        'WHERE version<>excluded.version OR health<>excluded.health').run(device,version,raw);
    }
    if (!meets(version,firstReportingVersion) || (policy.mode!=='off' && !meets(version,policy.minimum)))
      return policy;
    const row=get(db).get(device);
    if (!row?.target || !meets(row.target,firstReportingVersion) || meets(version,row.target) ||
        policy.now>=row.sent+7*DAY || (row.fetched && policy.now>=row.fetched+3600000)) return policy;
    // Keep the toolbar action available across short session refreshes.
    // A completed HTTP response does not prove that a human read a notice.
    if (!row.fetched) res.once('finish',()=>{
      try {
        db.prepare('UPDATE device_updates SET fetched=? WHERE device_id=? AND revision=? AND fetched=0')
          .run(Date.now(),device,row.revision);
      } catch { /* Best effort. */ }
    });
    return {mode:'warn',minimum:row.target,changedAt:row.sent,now:policy.now,revision:row.revision,enforceAt:0};
  } catch { return policy; }
}

// Perform the same scope and role checks before and after the live permission
// lookup. The last check and write are synchronous in the sole service writer.
export function reminderRecipient(db,m,sponsor,manager,who,version,data,now=Date.now()) {
  if (!canReport(version) || !meets(version,data.target) || !canReport(data.target))
    throw fail(400,'invalid_reminder');
  const row=db.prepare('SELECT i.recipient,v.version,d.sent,a.request_id,a.role,a.site,a.status,' +
    'a.sponsor,a.group_id,a.recipient AS applicant FROM invitations i ' +
    'LEFT JOIN applications a ON a.request_id=i.id LEFT JOIN device_versions v ON v.device_id=i.id ' +
    'LEFT JOIN device_updates d ON d.device_id=i.id WHERE i.id=? AND i.group_id=? AND i.sponsor=? ' +
    'AND i.revoked=0 AND i.device IS NOT NULL').get(data.id,m.groupId,sponsor);
  if (!row || data.id===m.adminDevice || row.recipient===who ||
      (row.request_id ? row.site!==m.siteId || row.group_id!==m.groupId || row.sponsor!==sponsor ||
        row.applicant!==row.recipient || row.status!=='approved' ||
        (manager!=='owner' && !['reader','member'].includes(row.role)) : manager!=='owner'))
    throw fail(403,'permission_denied');
  if (!meets(row.version,firstReportingVersion) || meets(row.version,data.target))
    throw fail(409,'reminder_unavailable');
  if (row.sent && now<row.sent+DAY) throw fail(409,'reminder_cooldown');
  return row.recipient;
}
export function sendReminder(db,data) {
  const sentAt=Date.now();
  db.prepare('INSERT INTO device_updates(device_id,revision,target,sent) VALUES(?,?,?,?) ' +
    'ON CONFLICT(device_id) DO UPDATE SET revision=excluded.revision,target=excluded.target,' +
    'sent=excluded.sent,fetched=0').run(data.id,randomUUID(),data.target,sentAt);
  return {target:data.target,sentAt};
}
