import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../store.mjs';
import { serverProfile } from '../membership.mjs';
import { sha, fail, configCheck } from '../common.mjs';
import { startService } from '../service.mjs';
import { ZoteroAuthority } from '../zotero.mjs';

const pub = () => 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + randomBytes(32).toString('base64').slice(0, 43);
const secret = () => randomBytes(32).toString('hex');
async function fixture(t) {
  const config = {
    stateDir: await mkdtemp(path.join(tmpdir(), 'pb-approvals-')),
    storageNamespace: 'unit_test_ns',
    port: 0,
    groups: ['123'],
    memberPort: 31554,
    memberUser: 'testforward',
    openlistOrigin: 'http://127.0.0.1:8106',
    autoRenewSponsor: '7',
    membership: {
      siteId: randomUUID(),
      groupId: '123',
      origin: 'https://join.example.org',
      hostKey: pub(),
      adminDevice: randomUUID(),
      host: '8.8.4.4',
      sshPort: 22,
    },
  };
  const s = await Store.open(config);
  const sponsor = s.addSession('unit_grant', ['123'], true, '7'),
    owner = s.renewalTarget(sponsor.token).owner;
  const admin = secret();
  function device(id, user, token) {
    s.db
      .prepare('INSERT INTO invitations VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, sha(secret()), owner, '123', user, 1, 0, pub(), pub(), sha(token), 0);
  }
  device(config.membership.adminDevice, '7', admin);
  const sibling = secret();
  device(randomUUID(), '7', sibling);
  const state = { owner: 7, admins: [], members: [8, 9, 10, 11, 12], editing: 'members' };
  await s.close();
  const authority = new ZoteroAuthority(config, {
    fetch: async (url) =>
      Response.json(
        new URL(url).pathname === '/keys/current'
          ? { userID: 7, access: { groups: { 123: { library: true, write: true } } } }
          : {
              id: 123,
              data: {
                id: 123,
                owner: state.owner,
                members: state.members,
                admins: state.admins,
                type: 'Private',
                libraryEditing: state.editing,
                fileEditing: state.editing,
              },
            },
      ),
  });
  const run = () => startService(config, { authority, backend: {} });
  const running = await run();
  let current = running;
  t.after(async () => {
    await current.close();
    await rm(config.stateDir, { recursive: true, force: true });
  });
  const http = async (route, token, data, expected = 200, headers = {}) => {
    const result = await fetch('http://127.0.0.1:' + current.port + '/v1/' + route, {
      method: data ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...headers },
      body: data ? JSON.stringify(data) : undefined,
    });
    const json = await result.json();
    assert.equal(result.status, expected, route + ' ' + JSON.stringify(json));
    return json;
  };
  const manage = (token, payload, status) => http('manage', token, payload, status);
  function client(userId = '8', requested = 'member') {
    const token = secret(),
      receipt = secret(),
      requestId = randomUUID(),
      device = pub(),
      siteId = config.membership.siteId,
      groupId = '123';
    const input = {
      requestId,
      siteId,
      groupId,
      userId,
      name: '王 三',
      email: 'member@example.org',
      requested,
      device,
      bearerHash: sha(token),
    };
    const apply = (expect, extra = {}) => http('apply', receipt, { ...input, ...extra }, expect);
    const status = (action = 'status', expect = 200, credential = receipt) =>
      http('receipt', credential, { requestId, siteId, groupId, action }, expect);
    const code = sha([siteId, groupId, userId, requestId, requested, device, input.bearerHash].join('\n'))
      .slice(0, 10)
      .toUpperCase();
    const decide = (action = 'approve', expect = 200, reviewer = admin, extra = {}) =>
      manage(
        reviewer,
        {
          action,
          id: requestId,
          ...(action === 'approve' ? { role: requested, code } : {}),
          ...extra,
        },
        expect,
      );
    return { token, receipt, requestId, input, apply, status, code, decide };
  }
  return {
    authority,
    client,
    admin,
    config,
    state,
    db: running.store.db,
    manage,
    http,
    sponsor,
    sibling,
    restart: async () => {
      await current.close();
      current = await run();
    },
  };
}

test('generic file has no credentials and never conveys privileges', async (t) => {
  const f = await fixture(t);
  const profile = serverProfile(f.config);
  assert.deepEqual(Object.keys(profile).sort(), [
    'groupId',
    'hostKey',
    'kind',
    'mode',
    'origin',
    'siteId',
    'storageNamespace',
  ]);
  for (const origin of [
    'http://example.org',
    'https://localhost',
    'https://a.org/../v1',
    'https://u:p@a.org',
    'https://a.org?x=1',
  ])
    assert.throws(() => configCheck({ ...f.config, membership: { ...f.config.membership, origin } }));
  for (const who of [f.sibling, f.sponsor.token]) {
    await f.manage(who, { action: 'list' }, 403);
  }
  const meta = (await f.http('session', f.admin)).membership;
  assert.equal(meta.role, 'owner');
  assert.equal(meta.pending, 0);
  const c = f.client();
  await c.apply(400, { role: 'owner' });
  await c.apply(400, { requested: 'owner' });
  await c.apply(400, { email: 'bad' });
  await c.apply(403, { groupId: '456' });
  await c.apply(403, { siteId: randomUUID() });
  await c.apply(403, { userId: '99' });
  await f.http('apply', c.receipt, c.input, 403, { Origin: 'https://untrusted.invalid' });
  await f.http('manage', c.token, { action: 'list' }, 401);
});
test('request, stable acknowledgement, encrypted contact, independent receipt and restart', async (t) => {
  const f = await fixture(t),
    c = f.client();
  const first = await c.apply();
  assert.equal(first.status, 'pending');
  assert.deepEqual(await c.apply(), first);
  assert.equal((await f.http('session', f.admin)).membership.pending, 1);
  assert(!f.db.prepare('SELECT contact FROM applications').get().contact.includes(c.input.email));
  await c.status('status', 404, secret());
  await f.http('session', c.token, undefined, 401);
  const list = await f.manage(f.admin, { action: 'list' });
  assert.equal(list.items[0].name, '王 三');
  assert.equal(list.items[0].email, c.input.email);
  for (const s of [c.receipt, c.token, c.code, c.input.device]) assert(!JSON.stringify(list).includes(s));
  await c.decide('approve', 400, f.admin, { code: 'bad-code' });
  await c.decide('approve', 403, f.admin, { role: 'admin' });
  await c.decide();
  await c.decide('approve', 409);
  assert.equal((await f.http('session', f.admin)).membership.pending, 0);
  assert.equal((await c.status()).role, 'member');
  assert.equal((await f.http('session', c.token)).groups[0].write, true);
  await f.manage(c.token, { action: 'list' }, 403);
  await f.restart();
  assert.equal((await c.status()).status, 'approved');
  assert.equal((await f.http('session', c.token)).membership.role, 'member');
  await c.decide('revoke');
  assert.equal((await c.status()).status, 'revoked');
  await f.http('session', c.token, undefined, 401);
});
test('owner can delegate review but only owner grants admin; readonly cannot publish', async (t) => {
  const f = await fixture(t),
    admin = f.client('8', 'admin'),
    another = f.client('9', 'admin'),
    normal = f.client('10'),
    self = f.client('8'),
    reader = f.client('11', 'reader');
  for (const c of [admin, another, normal, self, reader]) await c.apply();
  await admin.decide();
  assert.equal((await f.http('session', admin.token)).membership.role, 'admin');
  await f.manage(admin.token, { action: 'profile' }, 403);
  const visible = (await f.manage(admin.token, { action: 'list' })).items;
  assert(visible.some((r) => r.id === normal.requestId));
  assert(!visible.some((r) => r.id === another.requestId));
  await another.decide('approve', 403, admin.token);
  await self.decide('approve', 403, admin.token);
  await normal.decide('approve', 200, admin.token, { role: 'reader' });
  await reader.decide('approve', 403, admin.token, { role: 'member' });
  await reader.decide('reject', 200, admin.token);
  assert.equal((await reader.status()).status, 'rejected');
  assert.equal((await f.http('session', normal.token)).groups[0].write, false);
  await f.manage(normal.token, { action: 'list' }, 403);
  await admin.decide('revoke');
  await f.manage(admin.token, { action: 'list' }, 401);
});
test('expired and cancelled requests cannot be revived or approved', async (t) => {
  const f = await fixture(t),
    c = f.client(),
    e = f.client('9');
  await c.apply();
  await e.apply();
  assert.equal((await c.status('cancel')).status, 'cancelled');
  await c.decide('approve', 409);
  f.db
    .prepare('UPDATE applications SET created=? WHERE request_id=?')
    .run(Date.now() - 8 * 86400000, e.requestId);
  assert.equal((await e.status()).status, 'expired');
  await e.decide('approve', 409);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM applications WHERE contact<>''").get().n, 0);
});
test('live member, editor and reviewer permissions are checked again, even during approval', async (t) => {
  const f = await fixture(t),
    c = f.client();
  await c.apply();
  f.state.members = [];
  await c.decide('approve', 403);
  f.state.members = [8];
  f.state.editing = 'admins';
  await c.decide('approve', 403);
  f.state.editing = 'members';
  const inspect = f.authority.inspect.bind(f.authority);
  f.authority.inspect = async (...args) => {
    const result = await inspect(...args);
    if (args[5]?.recipient === '8')
      f.db.prepare('UPDATE invitations SET revoked=1 WHERE id=?').run(f.config.membership.adminDevice);
    return result;
  };
  await c.decide('approve', 401);
  assert.equal((await c.status()).status, 'pending');
  await f.http('session', c.token, undefined, 401);
});
test('one reviewer wins concurrent decisions, no self-approval', async (t) => {
  const f = await fixture(t),
    c = f.client(),
    mine = f.client('7');
  await mine.apply();
  await mine.decide('approve', 403);
  await c.apply();
  const results = await Promise.allSettled([c.decide(), c.decide()]);
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM invitations WHERE id=?').get(c.requestId).n, 1);
});

test('bounded public receipt rate leaves other sources and device management usable', async (t) => {
  const f = await fixture(t),
    c = f.client();
  await c.apply();
  const query = { siteId: c.input.siteId, groupId: '123', requestId: c.requestId, action: 'status' };
  const check = (source, status) =>
    f.http('receipt', c.receipt, query, status, { 'X-PaperBridge-Source': source });
  await check('untrusted', 400);
  let fixed = Date.now();
  t.mock.method(Date, 'now', () => fixed);
  for (let n = 0; n < 30; n++) await check('192.0.2.1', 200);
  await check('192.0.2.1', 429);
  await check('192.0.2.2', 200);
  await f.manage(f.admin, { action: 'list' });
  fixed += 2000;
  await check('192.0.2.1', 200);
});
