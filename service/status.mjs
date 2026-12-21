import { leaseStatus } from './sponsor.mjs';
import { DatabaseSync } from 'node:sqlite';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { auditRecords } from './integrity.mjs';
import { checkPrivateDir, configCheck, privateFileStat } from './common.mjs';

// Safe to run while the service is stopped. No Store.open, credential reads,
// provider requests, lock acquisition, directory creation or permission changes.
export async function inspectState(config, now = Date.now()) {
  configCheck(config);
  const result = {
    schemaVersion: 1,
    issues: [],
    writerLock: false,
    staging: {
      bytes: 0,
      files: 0,
      partialFiles: 0,
      limitBytes: config.maxSpoolBytes ?? 536870912,
    },
  };
  const { stateDir } = config;
  try {
    await checkPrivateDir(stateDir);
  } catch {
    result.issues.push('state_directory_unavailable');
    return result;
  }
  try {
    await lstat(path.join(stateDir, '.restore-incomplete'));
    result.issues.push('restore_incomplete');
    return result;
  } catch (e) {
    if (e.code !== 'ENOENT') {
      result.issues.push('state_directory_unavailable');
      return result;
    }
  }
  try {
    await lstat(path.join(stateDir, 'writer.lock'));
    result.writerLock = true;
  } catch (e) {
    if (e.code !== 'ENOENT') result.issues.push('lock_status_unknown');
  }
  for (const [file, code, size] of [
    [path.join(stateDir, 'key-encryption-key'), 'state_key_unavailable', 32],
    [config.openlistTokenFile, 'openlist_token_unavailable', null],
  ]) {
    try {
      const s = await privateFileStat(file);
      if (!s.size || (size && s.size !== size)) result.issues.push(code);
    } catch {
      result.issues.push(code);
    }
  }
  const staging = path.join(stateDir, 'staging');
  try {
    await checkPrivateDir(staging);
    for (const name of await readdir(staging)) {
      const st = await lstat(path.join(staging, name));
      if (!st.isFile()) {
        result.issues.push('unsafe_staging_entry');
        continue;
      }
      result.staging.bytes += st.size;
      result.staging.files++;
      if (name.endsWith('.part')) result.staging.partialFiles++;
    }
    if (result.staging.bytes >= result.staging.limitBytes) result.issues.push('staging_full');
    else if (result.staging.bytes >= result.staging.limitBytes * 0.8)
      result.issues.push('staging_almost_full');
  } catch {
    result.issues.push('staging_unavailable');
  }
  let db;
  try {
    const file = path.join(stateDir, 'manifest.sqlite');
    await privateFileStat(file);
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA query_only=ON; BEGIN');
    result.integrity = db.prepare('PRAGMA quick_check(1)').get().quick_check === 'ok';
    if (!result.integrity) result.issues.push('database_integrity_failed');
    if (db.prepare("SELECT value FROM meta WHERE name='namespace'").get()?.value !== config.storageNamespace)
      result.issues.push('namespace_mismatch');
    if (!db.prepare("SELECT value FROM meta WHERE name='epoch'").get()?.value)
      result.issues.push('missing_epoch');
    result.sessions = {
      ...db
        .prepare(
          'SELECT count(*) AS total, count(*) FILTER (WHERE expires<=?) AS expired, count(*) FILTER (WHERE expires>? AND expires<=?) AS expiringWithinWeek FROM sessions',
        )
        .get(now, now, now + 7 * 86400000),
    };
    if (result.sessions.total === 0) result.issues.push('no_sessions');
    else if (result.sessions.total === result.sessions.expired) result.issues.push('all_sessions_expired');
    else if (result.sessions.expired) result.issues.push('expired_sessions');
    if (result.sessions.expiringWithinWeek) result.issues.push('sessions_expiring_soon');
    if (config.autoRenewSponsor) {
      result.sponsor = leaseStatus(db, config, now);
      if (result.sponsor.result !== 'renewed' || result.sponsor.due) result.issues.push('sponsor_attention');
    }
    result.manifests = db.prepare('SELECT count(*) AS total FROM manifests').get().total;
    result.references = auditRecords(db, config);
    if (result.references.invalidManifests || result.references.invalidOperations)
      result.issues.push('invalid_database_references');
    result.operations = Object.fromEntries(
      db
        .prepare('SELECT state,count(*) AS total FROM operations GROUP BY state')
        .all()
        .map((r) => [r.state, r.total]),
    );
    result.uncommittedWithPublishedItem = db
      .prepare(
        "SELECT count(*) AS total FROM operations o JOIN manifests m ON m.identity=o.identity WHERE o.state!='committed'",
      )
      .get().total;
    if (result.operations.orphan || result.operations.verified || result.operations.staged)
      result.issues.push('uncommitted_operations');
    db.exec('COMMIT');
  } catch {
    result.issues.push('database_unavailable');
  } finally {
    db?.close();
  }
  return result;
}
