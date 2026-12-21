import test from 'node:test';
import assert from 'node:assert/strict';
import { identityKey, validateManifest, validateLeaf, assertBinding, classify, ORIGIN } from '../shared/model.ts';
const identity = { storageNamespace: 'deployment-test', groupId: '123456', attachmentKey: 'ABCD1234' };
const manifest = { ...identity, schemaVersion: 1, zoteroAPIOrigin: ORIGIN, libraryType: 'group', parentItemKey: 'EFGH5678',
  manifestRevision: 1, contentRevision: 1, status: 'ready', sha256: 'a'.repeat(64), sizeBytes: 1000, mimeType: 'application/pdf' } as const;
test('identity includes origin, namespace, remote group and attachment key', () => {
  assert.equal(identityKey(identity), 'https://api.zotero.org/deployment-test/groups/123456/ABCD1234');
  assert.notEqual(identityKey(identity), identityKey({ ...identity, groupId: '654321' }));
  assert.notEqual(identityKey(identity), identityKey({ ...identity, attachmentKey: 'ABCD1235' }));
});
test('path and identity traversal is rejected', () => {
  for (const value of ['../12345', '/1234567', 'ABCD%2F1', '__proto__']) assert.throws(() => identityKey({ ...identity, attachmentKey: value }));
  for (const value of ['0', '-2', '1/2', '1e4']) assert.throws(() => identityKey({ ...identity, groupId: value }));
});
test('manifest enforces fixed immutable content and bounded lengths', () => {
  assert.equal(validateManifest(manifest, identity, 1000), manifest);
  for (const change of [{ contentRevision: 2 }, { manifestRevision: 2 }, { status: 'uploading' }, { sha256: 'abc' },
    { sizeBytes: 1001 }, { sizeBytes: 2.5 }, { zoteroAPIOrigin: 'https://evil.example' }, { attachmentKey: 'DCBA4321' }]) {
    assert.throws(() => validateManifest({ ...manifest, ...change } as any, identity, 1000));
  }
});
test('unsafe Windows and POSIX display names cannot become local paths', () => {
  for (const leaf of ['..', '.', '../a', '/a', 'C:\\a.pdf', 'a/b', 'x\0.pdf', 'NUL.pdf', 'COM1.pdf', 'a.', 'a ']) assert.throws(() => validateLeaf(leaf));
  assert.equal(validateLeaf('中文 paper.pdf'), '中文 paper.pdf');
});
test('account/profile rebinding pauses existing tasks', () => {
  const task = { userId: '100', profileId: 'profile-a' };
  assert.doesNotThrow(() => assertBinding(task, '100', 'profile-a'));
  for (const [u, p] of [['', 'profile-a'], ['101', 'profile-a'], ['100', 'profile-b']]) assert.throws(() => assertBinding(task, u, p));
});
test('error categories preserve conflict and metadata waiting semantics', () => {
  assert.equal(classify('content_conflict'), 'conflict');
  assert.equal(classify('legacy_requires_consensus'), 'conflict');
  assert.equal(classify('not_published'), 'waiting_metadata');
  assert.equal(classify('attachment_deleted'), 'cancelled');
  assert.equal(classify('permission_denied'), 'needs_auth');
  assert.equal(classify('network_down'), 'retry_wait');
});
