import test from 'node:test';
import assert from 'node:assert/strict';
import { failed, due, ready, type Task } from '../plugin/src/queue.ts';
const task = (): Task => ({
  operationId: 'operation',
  userId: '7',
  profileId: 'profile',
  state: 'uploading',
  snapshot: 'retained.pdf',
});
test('interrupted persisted work resumes only for matching account and profile', () => {
  const t = task();
  assert.ok(due(t, '7', 'profile'));
  assert.ok(!due(t, '8', 'profile'));
  assert.ok(!due(t, '7', 'other'));
});
test('transient errors retain operation/snapshot and use bounded persistent backoff', () => {
  const t = task();
  failed(t, 'transport_failed', 1000);
  assert.equal(t.nextAttemptAt, 3000);
  assert.ok(!due(t, '7', 'profile', 2999));
  assert.ok(due(t, '7', 'profile', 3000));
  for (let i = 0; i < 20; i++) failed(t, 'transport_failed', 1000);
  assert.equal(t.nextAttemptAt, 61000);
  assert.equal(t.operationId, 'operation');
  assert.equal(t.snapshot, 'retained.pdf');
});
for (const code of [
  'permission_denied',
  'account_changed',
  'content_conflict',
  'parent_changed',
  'attachment_deleted',
])
  test('terminal error does not automatically retry ' + code, () => {
    const t = task();
    failed(t, code, 0);
    assert.equal(due(t, '7', 'profile', 1e9), false);
  });
test('successful completion clears backoff and error', () => {
  const t = task();
  failed(t, 'transport_failed');
  ready(t);
  assert.equal(t.error, undefined);
  assert.equal(due(t, '7', 'profile'), false);
});

test('invalid PDF, full disk or missing cloud objects wait for human repair instead of looping', () => {
  for (const code of [
    'staging_full',
    'disk_full',
    'invalid_size',
    'object_missing',
    'object_corrupt',
    'snapshot_missing',
    'unsafe_filename',
  ]) {
    const t = task();
    failed(t, code, 0);
    assert.equal(t.state, 'blocked');
    assert.equal(due(t, '7', 'profile', 1e10), false);
  }
  const t = task();
  failed(t, 'authorization_backoff', 1000, 120000);
  assert.equal(due(t, '7', 'profile', 120999), false);
  assert.ok(due(t, '7', 'profile', 121000));
});

test('required updates pause instead of cancelling immutable uploads even if automatic retries are off',()=>{
  const t=task();
  t.auto={generation:'pending',observedAt:1,retry:false};
  t.pack='one,two';
  failed(t,'update_required',50,300000);
  assert.equal(t.state,'retry_wait');
  assert.equal(t.nextAttemptAt,300050);
  assert.equal(t.operationId,'operation');
  assert.equal(t.pack,'one,two');
  assert.equal(t.snapshot,'retained.pdf');
});
