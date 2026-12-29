import test from 'node:test';
import assert from 'node:assert/strict';
import { Transfers } from '../plugin/src/transfers.ts';
import { Activity } from '../plugin/src/activity.ts';
import { queueSummary } from '../plugin/src/status.ts';

function hold() {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  return { held, release };
}
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

test('viewAttachment and Reader.open both pass a stalled unrelated upload', async () => {
  const scheduler = new Transfers(), upload = hold();
  const events: string[] = [];
  const publish = scheduler.run('write', 'A', async () => {
    events.push('PUT');
    await upload.held;
    events.push('published');
  });
  const open = scheduler.run('read', 'B', async () => events.push('downloaded'));
  const next = scheduler.run('write', 'C', async () => events.push('next PUT'));
  await turn();
  const reader = scheduler.run('read', 'B', async () => events.push('verified'));
  await turn();
  assert.deepEqual(events, ['PUT', 'downloaded', 'verified']);
  upload.release();
  await Promise.all([publish, open, next, reader]);
  assert.deepEqual(events, ['PUT', 'downloaded', 'verified', 'published', 'next PUT']);
});

for (const first of ['write', 'read'] as const) {
  test(first + ' holds same attachment until completion even on failure', async () => {
    const scheduler = new Transfers(), block = hold();
    const failure = scheduler.run(first, 'A', async () => {
      await block.held;
      throw Error('bad transfer');
    });
    let started = false;
    const retry = scheduler.run(first === 'write' ? 'read' : 'write', 'A', async () => { started = true; });
    await turn();
    assert.equal(started, false);
    block.release();
    await assert.rejects(failure, /bad transfer/);
    await retry;
    assert.equal(started, true);
    await scheduler.idle();
    assert.equal((scheduler as any).byKey.size, 0);
  });
}

test('profile changes hold both lanes and idle drains every outstanding operation', async () => {
  const scheduler = new Transfers(), a = hold(), b = hold(), settings = hold();
  const events: string[] = [];
  scheduler.run('read', 'A', () => a.held);
  scheduler.run('write', 'B', () => b.held);
  scheduler.exclusive(async () => {
    events.push('config');
    await settings.held;
  });
  scheduler.run('read', 'C', async () => events.push('read'));
  scheduler.run('write', 'D', async () => events.push('write'));
  const drained = scheduler.idle().then(() => events.push('idle'));
  a.release();
  await turn();
  assert.deepEqual(events, []);
  b.release();
  await turn();
  assert.deepEqual(events, ['config']);
  settings.release();
  await drained;
  assert.deepEqual(events, ['config', 'read', 'write', 'idle']);
});

test('download waits, percentages and last timing are distinct from live upload and stale timers', () => {
  let scheduled = 0, cleared = 0;
  const host = {
    setTimeout: () => ++scheduled,
    clearTimeout: () => ++cleared,
  };
  const activity = new Activity(host as any, () => {});
  const background = activity.begin('ATTACH01', false);
  background.stage('上传并核验');
  const foreground = activity.begin('ATTACH02', true);
  foreground.stage('等待云端');
  assert.match(activity.describe(Date.now() + 2100).label, /等待云端 2s/);
  foreground.stage('接收文件', 37);
  const active = activity.describe();
  assert.equal(active.label, '接收文件 37%');
  assert.ok(active.details.some(line => line.includes('上传并核验')));
  foreground.stage('校验文件');
  foreground.finish(true);
  const complete = activity.describe();
  assert.match(complete.label, /上传并核验/);
  assert.match(complete.details.join('\n'), /最近下载 ATTACH02.*\n.*等待云端.*接收文件.*校验文件/);
  background.finish();
  assert.equal(activity.describe().label, '');
  assert.equal(scheduled, 1);
  assert.equal(cleared, 1);
  activity.stop();
  assert.deepEqual(activity.describe().details, []);
});

test('retry and action counts remain separate while another transfer is running', () => {
  const current = { operationId: 'local', userId: '7', profileId: 'p', kind: 'download' as const };
  const view = queueSummary([
    { ...current, state: 'retry_wait', nextAttemptAt: 4000, error: 'service_busy' },
    { ...current, state: 'conflict', error: 'content_conflict' },
    { ...current, state: 'ready' },
  ], '手动发布', 1000, '等待云端');
  assert.equal(view.summary, '手动发布 · 等待云端 · 待办 1 · 需处理 1');
  assert.ok(view.details.some(line => line.includes('3 秒后可重试')));
});

test('status has a bounded issue list and a missing-file shortcut beyond the visible rows', () => {
  const base = {operationId:'op',userId:'7',profileId:'p',kind:'download' as const};
  const view=queueSummary([
    ...Array.from({length:8},(_,i)=>({...base,attachmentKey:'FILE000'+i,state:'blocked' as const,error:'policy_size'})),
    {...base,attachmentKey:'GAP00001',state:'waiting_metadata',error:'not_published'},
    {...base,attachmentKey:'OLD00001',state:'ready',error:'not_published'},
  ],'手动发布');
  assert.equal(view.issues.length,8);
  assert.equal(view.remaining,1);
  assert.equal(view.hasMissing,true);
  assert.equal(view.pending,1);
  assert.equal(view.attention,8);
  assert.equal(view.issues[0].key,'FILE0000');
  assert.equal(view.issues[0].task,'下载');
  assert.equal(view.details[0],'下载 FILE0000  '+view.issues[0].message);
  assert.equal(queueSummary([{...base,state:'ready',error:'not_published'}],'').hasMissing,false);
});
