// Offline only. The backup contains sensitive state and never goes in the source archive.
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, lstat, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { checkPrivateDir, createPrivate, privateFile, privateFileStat, fail } from './common.mjs';
import { auditRecords } from './integrity.mjs';
import { Store, verifySessionKeys } from './store.mjs';

const mainFiles = ['manifest.sqlite', 'key-encryption-key'];
const safeName = /^[a-zA-Z0-9_-]+\.(?:pdf|part)$/;
const marker = '.restore-incomplete';
async function copyVerified(source, target) {
  const info = await privateFileStat(source);
  const writer = await open(target, 'wx', 0o600);
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    for await (const chunk of createReadStream(source)) {
      bytes += chunk.length;
      hash.update(chunk);
      await writer.writeFile(chunk);
    }
    await writer.sync();
  } finally {
    await writer.close();
  }
  const digest = hash.digest('hex');
  if (bytes !== info.size || digest !== (await digestFile(target))) throw fail(500, 'backup_copy_failed');
  return { bytes, sha256: digest };
}
async function digestFile(file) {
  const h = createHash('sha256');
  for await (const data of createReadStream(file)) h.update(data);
  return h.digest('hex');
}
async function freshDirectory(dest, source) {
  if (
    typeof dest !== 'string' ||
    !path.isAbsolute(dest) ||
    path.resolve(dest) === path.resolve(source) ||
    path.resolve(dest).startsWith(path.resolve(source) + path.sep)
  )
    throw fail(400, 'new_destination_required');
  await checkPrivateDir(path.dirname(dest));
  try {
    await mkdir(dest, { mode: 0o700 });
  } catch (e) {
    if (e.code === 'EEXIST') throw fail(400, 'new_destination_required');
    throw e;
  }
  await createPrivate(path.join(dest, marker), Buffer.from('Incomplete. Do not activate.\n'));
  await mkdir(path.join(dest, 'staging'), { mode: 0o700 });
}
async function filesAt(root) {
  await checkPrivateDir(root);
  const staging = path.join(root, 'staging');
  await checkPrivateDir(staging);
  const files = [...mainFiles];
  for (const name of (await readdir(staging)).sort()) {
    if (!safeName.test(name)) throw fail(400, 'unexpected_staging_name');
    files.push('staging/' + name);
  }
  return files;
}
function validateDatabase(db, config) {
  const namespace = config.storageNamespace;
  if (db.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok')
    throw fail(500, 'database_integrity_failed');
  const meta = db.prepare('SELECT value FROM meta WHERE name=?');
  if (meta.get('namespace')?.value !== namespace || !meta.get('epoch')?.value)
    throw fail(500, 'namespace_mismatch');
  const refs = auditRecords(db, config);
  if (refs.invalidManifests || refs.invalidOperations) throw fail(500, 'invalid_database_references');
  return {
    manifests: db.prepare('SELECT count(*) as n FROM manifests').get().n,
    operations: db.prepare('SELECT count(*) as n FROM operations').get().n,
  };
}
export async function backupState(config, destination) {
  const store = await Store.open(config, { create: false });
  try {
    const counts = validateDatabase(store.db, config);
    const names = await filesAt(config.stateDir);
    await freshDirectory(destination, config.stateDir);
    const files = {};
    for (const name of names)
      files[name] = await copyVerified(path.join(config.stateDir, name), path.join(destination, name));
    await createPrivate(
      path.join(destination, 'backup.json'),
      Buffer.from(
        JSON.stringify(
          {
            schemaVersion: 1,
            storageNamespace: config.storageNamespace,
            createdAt: new Date().toISOString(),
            files,
          },
          null,
          2,
        ) + '\n',
      ),
    );
    await unlink(path.join(destination, marker));
    return { verified: true, files: names.length, ...counts };
  } finally {
    await store.close();
  }
}
export async function restoreState(config, source, destination) {
  if (!path.isAbsolute(source)) throw fail(400, 'absolute_backup_required');
  try {
    await lstat(path.join(source, marker));
    throw fail(400, 'backup_incomplete');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const names = await filesAt(source);
  const index = JSON.parse((await privateFile(path.join(source, 'backup.json'))).toString());
  if (
    index.schemaVersion !== 1 ||
    index.storageNamespace !== config.storageNamespace ||
    !index.files ||
    Object.keys(index.files).length !== names.length ||
    names.some((name) => !Object.hasOwn(index.files, name))
  )
    throw fail(400, 'backup_inventory_mismatch');
  await freshDirectory(destination, source);
  for (const name of names) {
    const actual = await copyVerified(path.join(source, name), path.join(destination, name));
    if (index.files[name]?.bytes !== actual.bytes || index.files[name]?.sha256 !== actual.sha256)
      throw fail(500, 'backup_checksum_mismatch');
  }
  const db = new DatabaseSync(path.join(destination, 'manifest.sqlite'));
  let counts;
  try {
    counts = validateDatabase(db, config);
    const key = await privateFile(path.join(destination, 'key-encryption-key'));
    try {
      if (key.length !== 32) throw fail(500, 'invalid_encryption_key');
      verifySessionKeys(db, key);
    } finally {
      key.fill(0);
    }
    // A backup may predate revocation or rotation. Never reactivate historic grants.
    db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='invitations'").get())
      db.exec('UPDATE invitations SET revoked=1');
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='group_policy'").get())
      db.exec('DELETE FROM group_policy');
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='client_policy'").get())
      db.exec('DELETE FROM client_policy');
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='applications'").get())
      db.exec('DELETE FROM applications');
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sponsor_leases'").get())
      db.exec('DELETE FROM sponsor_leases');
    for (const table of ['account_grants','group_papers','paper_parents','group_paper_keys']) {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
        db.exec('DELETE FROM ' + table);
    }
    db.prepare("UPDATE meta SET value=? WHERE name='epoch'").run(randomUUID());
    db.exec("UPDATE sessions SET expires=0; DELETE FROM meta WHERE name LIKE 'previous:%'; COMMIT");
  } finally {
    db.close();
  }
  await unlink(path.join(destination, marker));
  return { verified: true, epochRotated: true, sessionsExpired: true, ...counts };
}
