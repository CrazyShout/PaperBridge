import { updateSchema } from './update-health.mjs';
import { clientSchema } from './client-policy.mjs';
import { paperSchema } from './papers.mjs';
import { usageSchema } from './usage.mjs';
import { policySchema } from './policy.mjs';
import { membershipSchema } from './membership.mjs';
import { leaseSchema } from './sponsor.mjs';
import { schema, deviceSession } from './invite.mjs';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, createCipheriv, createDecipheriv } from 'node:crypto';
import { lstat, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  privateDir,
  privateFile,
  privateFileStat,
  createPrivate,
  configCheck,
  fail,
  sha,
} from './common.mjs';

const SESSION_LIFETIME = 30 * 86400000;

async function existingFile(file) {
  try {
    return await privateFileStat(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function releaseLock(lock, file) {
  try {
    const held = await lock.stat(),
      current = await lstat(file);
    if (held.dev !== current.dev || held.ino !== current.ino) throw fail(503, 'writer_lock_changed');
    await unlink(file);
  } finally {
    await lock.close();
  }
}
export class Store {
  static async open(config, { create = true } = {}) {
    configCheck(config);
    await privateDir(config.stateDir);
    if (await existingFile(path.join(config.stateDir, '.restore-incomplete')))
      throw fail(500, 'restore_incomplete');
    await privateDir(path.join(config.stateDir, 'staging'));
    const lockPath = path.join(config.stateDir, 'writer.lock');
    let lock;
    try {
      lock = await open(lockPath, 'wx', 0o600);
    } catch (e) {
      if (e.code === 'EEXIST') throw fail(503, 'writer_locked');
      throw e;
    }
    let db, key;
    try {
      await lock.writeFile(JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
      await lock.sync();
      const keyPath = path.join(config.stateDir, 'key-encryption-key');
      const file = path.join(config.stateDir, 'manifest.sqlite');
      const dbInfo = await existingFile(file),
        keyInfo = await existingFile(keyPath);
      // A partial restore must never be mistaken for a fresh installation.
      if (!!dbInfo !== !!keyInfo || dbInfo?.size === 0) throw fail(500, 'incomplete_state');
      if (!dbInfo) {
        if (!create) throw fail(500, 'state_not_initialized');
        await createPrivate(keyPath, randomBytes(32));
        await createPrivate(file, Buffer.alloc(0));
      }
      key = await privateFile(keyPath);
      if (key.length !== 32) throw fail(500, 'invalid_encryption_key');
      db = new DatabaseSync(file);
      if (dbInfo) {
        const names = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
          .map((r) => r.name);
        if (!['meta', 'sessions', 'operations', 'manifests'].every((name) => names.includes(name)))
          throw fail(500, 'incomplete_state');
        if (
          db.prepare("SELECT value FROM meta WHERE name='namespace'").get()?.value !== config.storageNamespace
        )
          throw fail(500, 'namespace_mismatch');
        if (!db.prepare("SELECT value FROM meta WHERE name='epoch'").get()?.value)
          throw fail(500, 'incomplete_state');
        verifySessionKeys(db, key);
      }
      db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS meta(name TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,owner TEXT NOT NULL,user_id TEXT NOT NULL,groups_json TEXT NOT NULL,canwrite INTEGER NOT NULL,sealed TEXT NOT NULL,expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS manifests(identity TEXT PRIMARY KEY,json TEXT NOT NULL,object TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY,binding TEXT NOT NULL,identity TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('staged','verified','committed','orphan')),object TEXT NOT NULL,manifest TEXT);
   `);
      db.prepare('INSERT OR IGNORE INTO meta VALUES (?,?)').run('namespace', config.storageNamespace);
      db.prepare('INSERT OR IGNORE INTO meta VALUES (?,?)').run('epoch', randomUUID());
      // Immutable publications only. A durable sequence survives VACUUM and restarts.
      // The trigger keeps commits from an older writer visible after a rollback.
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS publications(
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          group_id TEXT NOT NULL, identity TEXT NOT NULL UNIQUE);
        CREATE INDEX IF NOT EXISTS group_sequence ON publications(group_id,seq);
        CREATE TABLE IF NOT EXISTS publication_times(
          identity TEXT PRIMARY KEY REFERENCES manifests(identity) ON DELETE CASCADE,
          committed_at INTEGER NOT NULL) WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS stamp_publication AFTER INSERT ON manifests BEGIN
          INSERT INTO publication_times VALUES(new.identity,CAST(unixepoch('subsec')*1000 AS INTEGER));
        END;
        CREATE TRIGGER IF NOT EXISTS record_publication AFTER INSERT ON manifests BEGIN
          INSERT INTO publications(group_id,identity)
          VALUES(substr(new.identity,1,instr(new.identity,'/')-1),new.identity);
        END;
        INSERT INTO publications(group_id,identity)
          SELECT substr(identity,1,instr(identity,'/')-1),identity FROM manifests m
          WHERE NOT EXISTS (SELECT 1 FROM publications p WHERE p.identity=m.identity)
          ORDER BY rowid;
        COMMIT;`);
      leaseSchema(db);
      schema(db);
      membershipSchema(db);
      policySchema(db);
      usageSchema(db);
      paperSchema(db);
      clientSchema(db);
      updateSchema(db);
      return new Store(db, key, lock, lockPath);
    } catch (e) {
      key?.fill(0);
      try {
        db?.close();
      } finally {
        await releaseLock(lock, lockPath);
      }
      throw e;
    }
  }
  constructor(db, key, lock, lockPath) {
    Object.assign(this, { db, key, lock, lockPath, closed: false });
  }
  seal(plain) {
    const iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return JSON.stringify({
      iv: iv.toString('hex'),
      tag: cipher.getAuthTag().toString('hex'),
      data: encrypted.toString('hex'),
    });
  }
  unseal(sealed) {
    return unsealKey(this.key, sealed);
  }
  addSession(
    key,
    groups,
    write,
    userId,
    lifetime = SESSION_LIFETIME,
    token = randomBytes(32).toString('hex'),
  ) {
    const owner = randomUUID(),
      expiresAt = Date.now() + lifetime;
    this.db
      .prepare(
        'INSERT INTO sessions(hash,owner,user_id,groups_json,canwrite,sealed,expires) VALUES (?,?,?,?,?,?,?)',
      )
      .run(sha(token), owner, userId, JSON.stringify(groups), Number(write), this.seal(key), expiresAt);
    return { token, userId, groups, write, expiresAt };
  }
  // Offline administrator operation only. A previous bearer locates a row but
  // cannot grant access. The caller must verify a fresh upstream key first.
  renewalTarget(token) {
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw fail(401, 'needs_auth');
    const row = this.db
      .prepare('SELECT owner,user_id,groups_json,canwrite FROM sessions WHERE hash=?')
      .get(sha(token));
    if (!row) throw fail(401, 'needs_auth');
    return {
      owner: row.owner,
      userId: row.user_id,
      groups: JSON.parse(row.groups_json),
      write: !!row.canwrite,
    };
  }
  revokeSession(token, userId) {
    const target = this.renewalTarget(token);
    if (target.userId !== userId) throw fail(403, 'identity_changed');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM sponsor_leases WHERE owner=?').run(target.owner);
      this.db.prepare('DELETE FROM account_grants WHERE sponsor=?').run(target.owner);
      this.db.prepare('DELETE FROM sessions WHERE hash=? AND owner=?').run(sha(token), target.owner);
      this.db.prepare('DELETE FROM meta WHERE name=?').run('previous:' + target.owner);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  rotateSession(previousToken, key, target, token) {
    const expiresAt = Date.now() + SESSION_LIFETIME;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db
        .prepare(
          'UPDATE sessions SET hash=?, sealed=?, expires=? WHERE hash=? AND owner=? AND user_id=? AND groups_json=? AND canwrite=?',
        )
        .run(
          sha(token),
          this.seal(key),
          expiresAt,
          sha(previousToken),
          target.owner,
          target.userId,
          JSON.stringify(target.groups),
          Number(target.write),
        );
      if (result.changes !== 1) throw fail(401, 'needs_auth');
      this.db.prepare('DELETE FROM sponsor_leases WHERE owner=?').run(target.owner);
      this.db
        .prepare('INSERT OR REPLACE INTO meta(name,value) VALUES(?,?)')
        .run('previous:' + target.owner, sha(previousToken));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return expiresAt;
  }
  session(token) {
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw fail(401, 'needs_auth');
    const row = this.db.prepare('SELECT * FROM sessions WHERE hash=?').get(sha(token));
    if (!row) return deviceSession(this, sha(token));
    if (row.expires <= Date.now()) throw fail(401, 'needs_auth');
    return {
      owner: row.owner,
      userId: row.user_id,
      groups: JSON.parse(row.groups_json),
      write: !!row.canwrite,
      expiresAt: row.expires,
      key: this.unseal(row.sealed),
    };
  }
  previousHash(owner) {
    return this.db.prepare('SELECT value FROM meta WHERE name=?').get('previous:' + owner)?.value;
  }
  manifest(identity) {
    const r = this.db.prepare('SELECT * FROM manifests WHERE identity=?').get(identity);
    return r ? { manifest: JSON.parse(r.json), object: r.object } : null;
  }
  changes(group, cursor) {
    const epoch = this.db.prepare("SELECT value FROM meta WHERE name='epoch'").get().value;
    const tag = sha(epoch + '/' + group).slice(0, 24);
    const [prefix, number] = cursor.split('.');
    const after = prefix === tag ? Number(number) : 0;
    if (!Number.isSafeInteger(after) || after < 0) throw fail(400, 'invalid_cursor');
    const rows = this.db
      .prepare(
        `SELECT p.seq,p.identity,m.json,m.object FROM publications p
      JOIN manifests m ON m.identity=p.identity WHERE p.group_id=? AND p.seq>?
      ORDER BY p.seq LIMIT 25`,
      )
      .all(group, after);
    const more = rows.length > 24;
    if (more) rows.pop();
    return { rows, cursor: tag + '.' + (rows.at(-1)?.seq ?? after), more };
  }
  recent(group, before) {
    const rows = this.db.prepare(
      `SELECT p.seq,p.identity,m.json,m.object,t.committed_at
       FROM publications p JOIN manifests m ON p.identity=m.identity
       LEFT JOIN publication_times t ON p.identity=t.identity
       WHERE p.group_id=? AND p.seq<? ORDER BY p.seq DESC LIMIT 25`
    ).all(group, before || Number.MAX_SAFE_INTEGER);
    const more = rows.length > 24;
    if (more) rows.pop();
    return { rows, more };
  }
  operation(id) {
    return this.db.prepare('SELECT * FROM operations WHERE id=?').get(id);
  }
  operations() {
    return this.db.prepare('SELECT * FROM operations').all();
  }
  stage(id, binding, identity, object) {
    const previous = this.operation(id);
    if (previous) {
      if (previous.binding !== binding) throw fail(409, 'operation_conflict');
      return previous;
    }
    this.db
      .prepare('INSERT INTO operations(id,binding,identity,state,object) VALUES (?,?,?,?,?)')
      .run(id, binding, identity, 'staged', object);
    return this.operation(id);
  }
  state(id, state) {
    this.db.prepare("UPDATE operations SET state=? WHERE id=? AND state!='committed'").run(state, id);
  }
  commit(id, identity, manifest, object, usage) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.manifest(identity);
      if (
        existing &&
        (existing.manifest.mimeType !== manifest.mimeType ||
          existing.manifest.sha256 !== manifest.sha256 ||
          existing.manifest.sizeBytes !== manifest.sizeBytes ||
          existing.manifest.parentItemKey !== manifest.parentItemKey)
      )
        throw fail(409, 'content_conflict');
      const result = existing?.manifest || manifest;
      if (!existing)
        this.db.prepare('INSERT INTO manifests VALUES (?,?,?)').run(identity, JSON.stringify(result), object);
      this.db
        .prepare("UPDATE operations SET state='committed',manifest=? WHERE id=?")
        .run(JSON.stringify(result), id);
      usage?.uploaded(existing ? 0 : 1, existing ? 0 : result.sizeBytes);
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.key.fill(0);
    try {
      this.db.close();
    } finally {
      await releaseLock(this.lock, this.lockPath);
    }
  }
}

export function verifySessionKeys(db, key) {
  try {
    for (const row of db.prepare('SELECT sealed FROM sessions').iterate()) unsealKey(key, row.sealed);
  } catch {
    throw fail(500, 'state_key_mismatch');
  }
}

function unsealKey(key, sealed) {
  const s = JSON.parse(sealed),
    d = createDecipheriv('aes-256-gcm', key, Buffer.from(s.iv, 'hex'));
  d.setAuthTag(Buffer.from(s.tag, 'hex'));
  return Buffer.concat([d.update(Buffer.from(s.data, 'hex')), d.final()]).toString('utf8');
}
