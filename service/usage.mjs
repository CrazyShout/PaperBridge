// One row per live device. No request log, file identifiers, source addresses
// or free-form error text. The only index position is a group feed watermark.
export function usageSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS device_usage(
    device_id TEXT PRIMARY KEY REFERENCES invitations(id) ON DELETE CASCADE,
    seen INTEGER NOT NULL, checked INTEGER, position INTEGER,
    uploads INTEGER NOT NULL DEFAULT 0, up_bytes INTEGER NOT NULL DEFAULT 0,
    downloads INTEGER NOT NULL DEFAULT 0, down_bytes INTEGER NOT NULL DEFAULT 0,
    last_at INTEGER, direction TEXT CHECK(direction IN ('up','down')),
    result TEXT CHECK(result IN ('ok','unchanged','permission','busy','cloud','integrity',
      'conflict','missing','policy','interrupted','invalid','capacity','service'))
  ) WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS clear_device_usage AFTER UPDATE OF revoked ON invitations
    WHEN NEW.revoked<>0 BEGIN DELETE FROM device_usage WHERE device_id=NEW.id; END;
  DELETE FROM device_usage WHERE NOT EXISTS
    (SELECT 1 FROM invitations i WHERE i.id=device_id AND i.revoked=0 AND i.device IS NOT NULL);`);
}

function category(error) {
  if (['object_corrupt','cloud_readback_mismatch','integrity_failed','staging_corrupt'].includes(error?.code))
    return 'integrity';
  if (['policy_changed','policy_size','pdf_over_limit'].includes(error?.code)) return 'policy';
  if (['service_busy','authorization_backoff'].includes(error?.code)) return 'busy';
  if (['incomplete_payload','ERR_STREAM_PREMATURE_CLOSE','ECONNRESET'].includes(error?.code)) return 'interrupted';
  if (/^(cloud_|object_missing)/.test(error?.code ?? '')) return 'cloud';
  return ({400:'invalid',401:'permission',403:'permission',404:'missing',409:'conflict',
    413:'policy',415:'invalid',422:'integrity',429:'busy',507:'capacity'})[error?.status] ?? 'service';
}

// Only a validated device session selects the row. Never resurrect a grant
// revoked during a stream. Counters are advisory and cannot authorize anything.
export function deviceUsage(db, config, session) {
  const m = config.membership;
  if (!m || !session.issuer || session.issuer !== config.autoRenewSponsor ||
      session.groups.length !== 1 || session.groups[0] !== m.groupId) return;
  const id = session.owner;
  function update(fields = '', values = [], change = 'seen=excluded.seen', when = '') {
    try {
      const now = Date.now();
      db.prepare(`INSERT INTO device_usage(device_id,seen${fields})
        SELECT id,?${',?'.repeat(values.length)} FROM invitations
        WHERE id=? AND group_id=? AND recipient=? AND revoked=0 AND device IS NOT NULL
        ON CONFLICT(device_id) DO UPDATE SET ${change} ${when}`)
        .run(now,...values,id,m.groupId,session.userId);
    } catch {
      // Never expose request data in diagnostics. The transfer is authoritative.
    }
  }
  function transfer(direction, result, count = 0, bytes = 0) {
    const up = direction === 'up';
    update(',last_at,direction,result,uploads,up_bytes,downloads,down_bytes',
      [Date.now(),direction,result,up ? count : 0,up ? bytes : 0,up ? 0 : count,up ? 0 : bytes],
      `seen=excluded.seen,last_at=excluded.last_at,direction=excluded.direction,result=excluded.result,
       uploads=uploads+excluded.uploads,up_bytes=up_bytes+excluded.up_bytes,
       downloads=downloads+excluded.downloads,down_bytes=down_bytes+excluded.down_bytes`);
  }
  return {
    connected() { update('', [], 'seen=excluded.seen', 'WHERE excluded.seen-seen>=15000'); },
    index(position) {
      update(',checked,position',[Date.now(),position],'seen=excluded.seen,checked=excluded.checked,position=excluded.position');
    },
    uploaded(count, bytes) { transfer('up', count ? 'ok' : 'unchanged', count, bytes); },
    downloaded(bytes) { transfer('down','ok',1,bytes); },
    failed(direction, error) { transfer(direction,category(error)); },
  };
}

// Called only on an explicit, freshly authorized administrator list request.
// Count publications (including skipped tombstones), never cached files.
export function usageReader(db, group) {
  const total = db.prepare('SELECT count(*) n FROM publications WHERE group_id=?').get(group).n;
  const at = db.prepare('SELECT count(*) n FROM publications WHERE group_id=? AND seq<=?');
  const get = db.prepare('SELECT * FROM device_usage WHERE device_id=?');
  const counts = new Map();
  const now = Date.now();
  function read(id) {
    const r = get.get(id);
    if (!r) return null;
    if (r.position !== null && !counts.has(r.position))
      counts.set(r.position, at.get(group,r.position).n);
    return {
      seen: r.seen, checked: r.checked, indexed: counts.get(r.position) ?? null,
      uploads: r.uploads, upBytes: r.up_bytes, downloads: r.downloads, downBytes: r.down_bytes,
      lastAt: r.last_at, direction: r.direction, result: r.result,
    };
  }
  return { total, now, read };
}
