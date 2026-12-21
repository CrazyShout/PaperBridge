import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { currentTask, validateConfig, validateState } from '../plugin/src/state.ts';
import { identityKey } from '../shared/model.ts';

function example() {
  const config = {
    schemaVersion: 1,
    profileId: randomUUID(),
    dataDir: '/isolated',
    storageNamespace: 'review-only',
    groupIds: ['123'],
    expectedUserId: '7',
    autoUpload: true,
    maxBytes: 1024,
    standardHashes: {},
    endpoint: 'http://127.0.0.1:28475/',
    sessionToken: 'b'.repeat(64),
  };
  const id = { storageNamespace: config.storageNamespace, groupId: '123', attachmentKey: 'ATTACH01' };
  const key = identityKey(id);
  const task = {
    operationId: randomUUID(),
    userId: '7',
    profileId: config.profileId,
    state: 'ready',
    kind: 'upload',
    groupId: id.groupId,
    attachmentKey: id.attachmentKey,
  };
  const manifest = {
    ...id,
    schemaVersion: 1,
    zoteroAPIOrigin: 'https://api.zotero.org',
    libraryType: 'group',
    contentRevision: 1,
    manifestRevision: 1,
    parentItemKey: null,
    status: 'ready',
    sha256: 'f'.repeat(64),
    sizeBytes: 8,
    mimeType: 'application/pdf',
  };
  const state = {
    schemaVersion: 1,
    profileId: config.profileId,
    userId: '7',
    manifests: { [key]: manifest },
    tasks: { [key]: task },
    conflicts: {},
  };
  return {
    config,
    state,
    task,
    key,
    manifest,
    paths: { join: path.posix.join, parent: path.posix.dirname, filename: path.posix.basename },
  };
}
test('state validation accepts bound operation, manifest, quarantine and snapshot paths', () => {
  const { config, state, task, key, paths } = example();
  task.snapshot = paths.join(config.dataDir, 'group-cloud-sync', 'staging', task.operationId + '.pdf');
  state.conflicts[key] = paths.join(
    config.dataDir,
    'group-cloud-sync',
    'conflicts',
    task.attachmentKey + '-' + randomUUID() + '.pdf',
  );
  validateConfig(config, config.dataDir);
  assert.equal(validateState(state, config, paths), state);
  assert.equal(currentTask(key, task, config, '7'), true);
  assert.equal(currentTask(key, task, { ...config, storageNamespace: 'changed-space' }, '7'), false);
});
test('persisted task corruption never silently creates new upload work', () => {
  for (const delta of [
    { kind: undefined },
    { kind: 'copy' },
    { operationId: '../invalid' },
    { groupId: '234' },
    { attachmentKey: 'ATTACH02' },
    { parentItemKey: 12345678 },
    { nextAttemptAt: -12 },
    { attempts: 1.5 },
    { error: 'untrusted error and value' },
    { state: 'go' },
    { userId: '8' },
    { snapshot: '/elsewhere/test.pdf' },
  ]) {
    const { config, state, task, paths } = example();
    Object.assign(task, delta);
    assert.throws(() => validateState(state, config, paths), /invalid_state/);
  }
});
test('reused operation ID, mismatched content identity and cross-profile state stop activation', () => {
  const { config, state, task, key, paths, manifest } = example();
  const verify = (v: any) => validateState(v, config, paths);
  assert.throws(
    () => verify({ ...state, retiredTasks: { [task.operationId]: { ...task } } }),
    /invalid_state/,
  );
  assert.throws(() => verify({ ...state, profileId: randomUUID() }), /invalid_state/);
  assert.throws(() => verify({ ...state, userId: '8' }), /account_changed/);
  assert.throws(
    () => verify({ ...state, manifests: { [key]: { ...manifest, groupId: '456' } } }),
    /invalid_state/,
  );
  assert.throws(
    () => verify({ ...state, conflicts: { [key]: '/elsewhere/ATTACH01-' + randomUUID() + '.pdf' } }),
    /invalid_state/,
  );
});
test('config types and bounds reject ambiguous or malformed grants before startup', () => {
  const { config } = example();
  for (const change of [
    { profileId: [config.profileId] },
    { expectedUserId: 7 },
    { groupIds: ['123', '123'] },
    { groupIds: [123] },
    { autoUpload: 'false' },
    { maxBytes: 536870913 },
    { standardHashes: { ATTACH01: 'stale' } },
    { dataDir: '/other' },
  ])
    assert.throws(() => validateConfig({ ...config, ...change }, config.dataDir), /invalid_config/);
});
