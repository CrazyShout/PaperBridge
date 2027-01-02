#!/usr/bin/env node
// The command path has no dependency overrides: enrollment always contacts official Zotero APIs.
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { privateFile, configCheck, fail, checkPrivateDir, createPrivate } from './common.mjs';
import { startService, enroll, renew } from './service.mjs';
import { serverProfile } from './membership.mjs';
import { issue, revoke } from './invite.mjs';
import { Store } from './store.mjs';
import { resetClientPolicy } from './client-policy.mjs';
import { inspectState } from './status.mjs';
import { backupState, restoreState } from './backup.mjs';
const allowed = new Set([
  'membership',
  'zoteroOAuthFile',
  'stateDir',
  'storageNamespace',
  'groups',
  'closedMembershipGroups',
  'port',
  'openlistOrigin',
  'openlistTokenFile',
  'maxBytes',
  'maxSpoolBytes',
  'lowMemory',
  'memberPort',
  'memberUser',
  'openlistMount',
  'autoRenewSponsor',
  'readCacheBytes',
  'warmRecent',
  'warmLinks',
  'baiduExactReads',
  'standardHashes',
]);
export async function loadConfig(file) {
  if (!path.isAbsolute(file)) throw fail(400, 'config_requires_absolute_path');
  const parent = await lstat(path.dirname(file));
  if (
    !parent.isDirectory() ||
    parent.isSymbolicLink() ||
    parent.uid !== process.getuid() ||
    parent.mode & 0o077
  )
    throw fail(500, 'unsafe_config_directory');
  let config;
  try {
    config = JSON.parse((await privateFile(file)).toString('utf8'));
  } catch (e) {
    if (e.status) throw e;
    throw fail(400, 'invalid_configuration');
  }
  if (
    !config ||
    Array.isArray(config) ||
    typeof config !== 'object' ||
    Object.keys(config).some((k) => !allowed.has(k))
  )
    throw fail(400, 'unknown_configuration_field');
  configCheck(config);
  if (config.memberPort && !config.memberUser) throw fail(400, 'missing_member_user');
  if (!path.isAbsolute(config.openlistTokenFile || '')) throw fail(400, 'invalid_openlist_token_file');
  return config;
}
export async function main(args) {
  const [command, file, flag, ...rest] = args;
  const writing = flag === '--write';
  const enrollmentArgs = args.slice(writing ? 3 : 2);
  const output = enrollmentArgs[1];
  const count = { 'reset-client-policy': 2, profile: 3, invite: 4, withdraw: 3, start: 2, status: 2, backup: 3, restore: 4, renew: 4, revoke: 3 };
  const valid =
    command === 'enroll'
      ? enrollmentArgs.length === 0 ||
        (enrollmentArgs.length === 2 && enrollmentArgs[0] === '--output' && path.isAbsolute(output))
      : Object.hasOwn(count, command) &&
        args.length === count[command] &&
        args.slice(2).every((p) => path.isAbsolute(p));
  if (!file || !valid)
    throw fail(
      400,
      'usage: node service/cli.mjs start|status|enroll|renew|revoke|invite|withdraw|profile|backup|restore|reset-client-policy /absolute/private/config.json [options]',
    );
  const config = await loadConfig(file);
  if (command === 'reset-client-policy') {
    const store = await Store.open(config, { create: false });
    try {
      resetClientPolicy(store.db,config);
      process.stdout.write('Client version policy disabled. Upload policy and authorizations retained.\n');
    } finally { await store.close(); }
    return;
  }
  if (command === 'profile') {
    await checkPrivateDir(path.dirname(flag));
    await createPrivate(flag, Buffer.from(JSON.stringify(serverProfile(config),null,2)+'\n'));
    process.stdout.write('Server profile exported. No credentials included.\n');
    return;
  }
  if (command === 'invite' || command === 'withdraw') {
    const opts = JSON.parse((await privateFile(flag)).toString('utf8'));
    if (command === 'withdraw') {
      await revoke(config, opts.inviteId);
      process.stdout.write('Device and invitation disabled.\n');
      return;
    }
    await checkPrivateDir(path.dirname(rest[0]));
    const invite = await issue(config, opts);
    try {
      await createPrivate(rest[0], Buffer.from(JSON.stringify(invite) + '\n'));
    } catch (e) {
      await revoke(config, invite.inviteId);
      throw e;
    }
    process.stdout.write(JSON.stringify({ inviteId: invite.inviteId, deadline: invite.deadline }) + '\n');
    return;
  }
  if (command === 'backup' || command === 'restore') {
    const result =
      command === 'backup' ? await backupState(config, flag) : await restoreState(config, flag, rest[0]);
    process.stdout.write(JSON.stringify(result) + '\n');
    return;
  }
  if (command === 'status') {
    const report = await inspectState(config);
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    if (report.issues.length) process.exitCode = 2;
    return;
  }
  if (command === 'revoke') {
    await checkPrivateDir(path.dirname(flag));
    const previous = JSON.parse((await privateFile(flag)).toString('utf8'));
    const store = await Store.open(config, { create: false });
    try {
      store.revokeSession(previous.token, String(previous.userId));
    } finally {
      await store.close();
    }
    process.stdout.write(JSON.stringify({ revoked: true }) + '\n');
    return;
  }
  if (command === 'enroll' || command === 'renew') {
    if (command === 'enroll' && output) await checkPrivateDir(path.dirname(output));
    if (process.stdin.isTTY) throw fail(400, 'enrollment_requires_key_via_stdin');
    let key = '';
    for await (const chunk of process.stdin) {
      key += chunk.toString('utf8');
      if (key.length > 258) throw fail(400, 'invalid_enrollment');
    }
    const memberFile = (session) =>
      JSON.stringify({
        ...session,
        storageNamespace: config.storageNamespace,
        localPort: config.port || 28475,
      }) + '\n';
    if (command === 'renew') {
      await checkPrivateDir(path.dirname(flag));
      await checkPrivateDir(path.dirname(rest[0]));
      const previous = JSON.parse((await privateFile(flag)).toString('utf8'));
      const result = await renew(config, previous.token, key.trim(), async (next) => {
        if (next.userId !== String(previous.userId)) throw fail(403, 'identity_changed');
        await createPrivate(rest[0], Buffer.from(memberFile(next)));
      });
      process.stdout.write(JSON.stringify({ renewed: true, expiresAt: result.expiresAt }) + '\n');
      return;
    }
    if (!output && process.stdout.isTTY) throw fail(400, 'redirect_enrollment_to_private_file');
    const save = output
      ? async (session) => createPrivate(output, Buffer.from(memberFile(session)))
      : undefined;
    const session = await enroll(config, key.trim(), config.groups, { write: writing }, {}, save);
    key = '';
    process.stdout.write(
      JSON.stringify(output ? { enrolled: true, expiresAt: session.expiresAt } : session) + '\n',
    );
    return;
  }
  const running = await startService(config);
  process.stdout.write(`PaperBridge local manifest service: http://127.0.0.1:${running.port}\n`);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await running.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`PaperBridge: ${e.status ? e.code || e.message : 'operation_failed'}\n`);
    process.exitCode = 1;
  });
