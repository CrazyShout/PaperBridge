import { setImmediate as yieldTurn } from 'node:timers/promises';
import { stored } from './formats.mjs';
import { fail } from './common.mjs';

// Group metadata only. No table has a member, device, transfer or reader.
// Publications are immutable. Their Zotero parent and trash status can change.
export function paperSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS paper_parents(
      identity TEXT PRIMARY KEY REFERENCES manifests(identity) ON DELETE CASCADE,
      item_version INTEGER NOT NULL, paper TEXT
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS group_paper_keys(
      group_id TEXT NOT NULL, paper TEXT NOT NULL, PRIMARY KEY(group_id,paper)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS group_papers(
      group_id TEXT PRIMARY KEY, total INTEGER NOT NULL, position INTEGER NOT NULL,
      library_version INTEGER NOT NULL, checked INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS count_new_paper AFTER INSERT ON manifests
      WHEN json_extract(NEW.json,'$.mimeType')='application/pdf'
       AND EXISTS(SELECT 1 FROM group_papers WHERE group_id=json_extract(NEW.json,'$.groupId'))
    BEGIN
      INSERT INTO group_paper_keys(group_id,paper)
        VALUES(json_extract(NEW.json,'$.groupId'),
          coalesce(json_extract(NEW.json,'$.parentItemKey'), json_extract(NEW.json,'$.attachmentKey')))
        ON CONFLICT DO NOTHING;
      UPDATE group_papers SET total=total+changes() WHERE group_id=json_extract(NEW.json,'$.groupId');
    END;`);
}

const keyOK = k => typeof k === 'string' && /^[A-Z0-9]{8}$/.test(k);
const valid = n => Number.isSafeInteger(n) && n >= 0;
const incomplete = () => fail(503, 'paper_count_incomplete');
function versions(page) {
  const data = page?.data;
  if (!data || Array.isArray(data) || typeof data !== 'object' || !valid(page.version) ||
      !valid(page.count) || page.count > 16000 || Object.keys(data).length !== page.count)
    throw incomplete();
  for (const k in data) {
    if (!keyOK(k) || !valid(data[k]) || data[k] === 0 || data[k] > page.version) throw incomplete();
  }
  return data;
}

// One per service. Authorized stats requests share one refresh with startup.
// Two small version maps, one bounded detail page, and one set of parent keys.
// Cache confirmed metadata as we go so even a short scan can make progress.
// Only a complete, consistent count can replace the last successful snapshot.
export function paperCounter(db, group, authority, room, now = Date.now) {
  const position = db.prepare('SELECT coalesce(max(seq),0) n FROM publications WHERE group_id=?');
  const latest = db.prepare('SELECT * FROM group_papers WHERE group_id=?');
  const save = db.prepare('INSERT OR REPLACE INTO group_papers VALUES(?,?,?,?,?)');
  const existing = db.prepare('SELECT paper FROM group_paper_keys WHERE group_id=?');
  const insert = db.prepare('INSERT INTO group_paper_keys VALUES(?,?)');
  const remove = db.prepare('DELETE FROM group_paper_keys WHERE group_id=? AND paper=?');
  const remember = db.prepare('INSERT OR REPLACE INTO paper_parents VALUES(?,?,?)');
  const batch = db.prepare(`SELECT p.seq,p.identity,pp.item_version,pp.paper,
    json_extract(m.json,'$.mimeType') AS type FROM publications p
    JOIN manifests m ON p.identity=m.identity LEFT JOIN paper_parents pp ON pp.identity=p.identity
    WHERE p.group_id=? AND p.seq>? AND p.seq<=? ORDER BY p.seq LIMIT 96`);
  const last = () => position.get(group).n;
  let flight, retryAt = 0, controller, stopped = false;
  const available = () => {
    try { return !stopped && room() >= 24 * 1048576; } catch { return false; }
  };
  async function scan(key, check, signal) {
    const end = last();
    const guard = () => {
      check();
      if (signal.aborted || !available()) throw incomplete();
    };
    let pages = 0;
    const read = (kind, keys) => {
      guard();
      if (++pages > 34) throw incomplete();
      return authority.paperPage(key, group, kind, keys, guard, signal);
    };
    const a = await read('attachments');
    const attachments = versions(a);
    const previous = latest.get(group);
    if (previous && a.version < previous.library_version) throw incomplete();
    if (previous && previous.position === end && previous.library_version === a.version) {
      guard();
      if (last() !== end) throw incomplete();
      save.run(group,previous.total,end,a.version,now());
      return;
    }
    const b = await read('parents');
    const parents = versions(b);
    if (b.version !== a.version) throw incomplete();
    const papers = new Set();
    const add = paper => {
      if (paper && Object.hasOwn(parents, paper)) papers.add(paper);
    };
    const pending = [];
    async function resolve() {
      if (!pending.length) return;
      const page = await read('details', pending);
      guard();
      if (page.version !== a.version || !Array.isArray(page.data) ||
          page.count !== pending.length || page.data.length !== pending.length) throw incomplete();
      const seen = new Set();
      const updates = [];
      for (const entry of page.data) {
        const k = entry?.key, data = entry?.data;
        if (!data || !pending.includes(k) || seen.has(k) || k !== data.key ||
            entry.version !== attachments[k] || data.version !== entry.version ||
            data.itemType !== 'attachment' || data.deleted ||
            typeof data.contentType !== 'string' || typeof data.linkMode !== 'string' ||
            (data.parentItem != null && !keyOK(data.parentItem))) throw incomplete();
        seen.add(k);
        const paper = stored(data) && data.contentType === 'application/pdf' ? data.parentItem || k : null;
        add(paper);
        updates.push([group + '/' + k, entry.version, paper]);
      }
      // This transaction contains no awaits. Never hold a read lock over HTTP.
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of updates) remember.run(...row);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      pending.length = 0;
    }
    let cursor = 0;
    while (cursor < end) {
      guard();
      const rows = batch.all(group, cursor, end);
      if (!rows.length) throw incomplete();
      for (const r of rows) {
        cursor = r.seq;
        if (r.type !== 'application/pdf') continue;
        const k = r.identity.slice(group.length + 1);
        if (!r.identity.startsWith(group + '/') || !keyOK(k)) throw incomplete();
        if (!Object.hasOwn(attachments, k)) continue;
        if (r.item_version === attachments[k]) add(r.paper);
        else pending.push(k);
        if (pending.length === 24) await resolve();
      }
      await yieldTurn();
    }
    await resolve();
    guard();
    if (last() !== end) throw incomplete();
    // The publication trigger adds new parents immediately for singles and
    // packs. Keep the last checked cursor until a full reconciliation handles
    // trash, restoration and reparenting. Apply only the difference on disk.
    const count = papers.size;
    const removed = [];
    for (const row of existing.iterate(group)) if (!papers.delete(row.paper)) removed.push(row.paper);
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const paper of removed) remove.run(group,paper);
      for (const paper of papers) insert.run(group,paper);
      save.run(group,count,end,a.version,now());
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function snapshot(stale) {
    const row = latest.get(group);
    return row ? { total:row.total, checked:row.checked, stale:stale || last() !== row.position }
      : { total:null, checked:null, stale:true };
  }
  return {
    cold() { return !latest.get(group) && last() !== 0 && available(); },
    async read(key, check, background = false) {
      check();
      const prior = latest.get(group);
      // A new committed publication bypasses the short read-through cache.
      if (prior && prior.position === last() && prior.checked <= now() && now()-prior.checked < 30000)
        return snapshot(false);
      if (!flight) {
        if (now() < retryAt || !available()) return snapshot(true);
        controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(background ? 30000 : 9000)]);
        flight = scan(key,check,signal).then(() => true, () => {
          retryAt = now() + 5000;
          return false;
        }).finally(() => { flight = controller = undefined; });
      }
      // A cold start must not stall approvals. The service owns the scan,
      // and every waiter rechecks its own authorization after yielding.
      let timer;
      try {
        const completed = background ? await flight : await Promise.race([flight,
          new Promise(resolve => { timer = setTimeout(resolve, 2500, false); timer.unref(); })]);
        check();
        return snapshot(!completed);
      } finally { clearTimeout(timer); }
    },
    async stop() { stopped = true; controller?.abort(); await flight; },
  };
}
