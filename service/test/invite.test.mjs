import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { renewSponsor, leaseStatus } from '../sponsor.mjs';
import { startService } from '../service.mjs';
import { Store } from '../store.mjs';
import { issue, redeem, revoke } from '../invite.mjs';
import { ZoteroAuthority } from '../zotero.mjs';
import { sha } from '../common.mjs';
const pub = (c) => 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + c.repeat(43);
async function setup(t) {
  const config = {
    groups: ['123'],
    storageNamespace: 'test-members',
    openlistOrigin: 'http://127.0.0.1:5000',
    stateDir: await mkdtemp(path.join(tmpdir(), 'pb-member-')),
    port: 23101,
    memberPort: 23102,
    memberUser: 'fixture_reader',
    maxBytes: 104857600,
  };
  const store = await Store.open(config);
  const cleanup = {};
  t.after(async () => {
    await cleanup.relay?.close();
    if (!store.closed) await store.close();
    await rm(config.stateDir, { recursive: true, force: true });
  });
  const original = store.addSession('dedicated-grant', ['123'], true, '7');
  const state = { owner: 7, members: [8], editing: 'members' };
  const authority = new ZoteroAuthority(config, {
    fetch: async (url) =>
      Response.json(
        new URL(url).pathname === '/keys/current'
          ? { userID: 7, access: { groups: { 123: { library: true, write: true } } } }
          : {
              id: 123,
              data: {
                id: 123,
                type: 'Private',
                owner: state.owner,
                admins: [],
                members: state.members,
                libraryEditing: state.editing,
                fileEditing: state.editing,
              },
            },
      ),
  });
  const options = {
    issuer: '7',
    recipient: '8',
    groupId: '123',
    write: true,
    host: '192.0.2.1',
    sshPort: 22,
    hostKey: pub('A'),
  };
  const create = async (overrides = {}) => issue(config, { ...options, ...overrides }, authority);
  const deviceToken = randomBytes(32).toString('hex');
  const activate = (data) =>
    redeem(store, config, authority, { device: pub('B'), bearerHash: sha(deviceToken), ...data });
  return { cleanup, config, store, state, authority, original, create, activate, deviceToken };
}
test('one invitation, two simultaneous activations, one device; issuer token is not shared', async (t) => {
  const f = await setup(t);
  const invite = await f.create();
  assert.equal(invite.userId, '8');
  assert.equal(invite.sshUser, 'fixture_reader');
  assert(!JSON.stringify(invite).includes(f.original.token));
  const both = await Promise.allSettled([f.activate(invite), f.activate(invite)]);
  assert.equal(both.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(f.store.session(f.deviceToken).userId, '8');
  assert.equal(f.store.session(f.deviceToken).issuer, '7');
  assert.throws(() => f.store.session(invite.code), /needs_auth/);
  await assert.rejects(f.activate(invite), /invite_unavailable/);
  await revoke(f.config, invite.inviteId);
  assert.throws(() => f.store.session(f.deviceToken), /needs_auth/);
  assert.equal(f.store.session(f.original.token).userId, '7');
});
test('wrong account, different group and expired invitation are not accepted', async (t) => {
  const f = await setup(t);
  const i = await f.create();
  for (const input of [
    { userId: '7' },
    { groupId: '999' },
    { storageNamespace: 'wrong-tenant' },
    { device: pub('B') + '\ninvalid' },
  ]) {
    await assert.rejects(f.activate({ ...i, ...input }));
  }
  f.store.db.exec('UPDATE invitations SET deadline=1');
  await assert.rejects(f.activate(i), /invite_unavailable/);
});
test('a recipient cannot inherit the issuer admin role, even through a cached check', async (t) => {
  const f = await setup(t);
  f.state.editing = 'admins';
  const own = await f.authority.inspect('dedicated-grant', '123', null, false);
  assert.equal(own.write, true);
  await assert.rejects(f.create(), /permission_denied/);
  const i = await f.create({ write: false });
  const info = await f.activate(i);
  assert.equal(info.groups[0].write, false);
  assert.equal(f.store.session(f.deviceToken).write, false);
  const asMember = await f.authority.inspect('dedicated-grant', '123', null, false, undefined, {
    recipient: '8',
    issuer: '7',
  });
  assert.equal(asMember.userId, '8');
  assert.equal(asMember.write, false);
  f.state.members = [];
  await assert.rejects(
    f.authority.inspect('dedicated-grant', '123', null, false, undefined, {
      fresh: true,
      recipient: '8',
      issuer: '7',
    }),
    /permission_denied/,
  );
});
test('issuer demotion, sponsor revocation, recipient removal and invite withdrawal invalidate enrollment', async (t) => {
  const f = await setup(t);
  const i = await f.create();
  f.state.owner = 8;
  f.state.members = [7];
  await assert.rejects(f.activate(i), /permission_denied/);
  f.state.owner = 7;
  f.state.members = [];
  await assert.rejects(f.activate(i), /permission_denied/);
  f.state.members = [8];
  await revoke(f.config, i.inviteId);
  await assert.rejects(f.activate(i), /invite_unavailable/);
  const j = await f.create();
  await f.activate(j);
  f.store.revokeSession(f.original.token, '7');
  assert.throws(() => f.store.session(f.deviceToken), /needs_auth/);
});

test('issued devices publish and read through HTTP with independent roles and live withdrawal', async (t) => {
  const f = await setup(t);
  const writer = await f.create(),
    reader = await f.create({ write: false });
  await f.store.close();
  const data = Buffer.from('%PDF-1.7\nnew local test paper');
  const records = new Map();
  const backend = {
    async ensure(name, bytes) {
      records.set(name, bytes);
    },
    async read(name) {
      return records.get(name);
    },
  };
  const key = 'ABCD2345';
  const originalFetch = f.authority.fetch;
  f.authority.fetch = (url, init) =>
    new URL(url).pathname.endsWith('/items/' + key)
      ? Response.json({
          key,
          version: 1,
          data: { key, itemType: 'attachment', linkMode: 'imported_file', contentType: 'application/pdf' },
        })
      : originalFetch(url, init);
  const relay = await startService({ ...f.config, port: 0 }, { backend, authority: f.authority });
  f.cleanup.relay = relay;
  const base = 'http://127.0.0.1:' + relay.port + '/v1/';
  async function join(invite, letter) {
    const token = randomBytes(32).toString('hex');
    const { code, userId, groupId, storageNamespace } = invite;
    const payload = { code, userId, groupId, storageNamespace, device: pub(letter), bearerHash: sha(token) };
    const response = await fetch(base + 'activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).groups[0].write, invite.write);
    return 'Bearer ' + token;
  }
  const read = await join(reader, 'C'),
    write = await join(writer, 'D');
  const endpoint = base + 'groups/123/items/' + key;
  function put(authorization) {
    return fetch(endpoint, {
      method: 'PUT',
      headers: {
        authorization,
        'Content-Type': 'application/pdf',
        'X-Content-SHA256': sha(data),
        'X-Operation-ID': randomUUID(),
      },
      body: data,
    });
  }
  assert.equal((await put(read)).status, 403);
  assert.equal(records.size, 0);
  assert.equal((await put(write)).status, 200);
  assert.equal(records.size, 1);
  const get = () => fetch(endpoint + '/content', { headers: { authorization: read } });
  assert.deepEqual(Buffer.from(await (await get()).arrayBuffer()), data);
  await revoke(f.config, reader.inviteId);
  assert.equal((await get()).status, 401);
  assert.equal((await fetch(base + 'session', { headers: { authorization: write } })).status, 200);
});

test('admin renewal extends only device access across old login expiry and restart', async (t) => {
  const f = await setup(t);
  const cfg = { ...f.config, autoRenewSponsor: '7' };
  const inv = await f.create();
  await f.activate(inv);
  const old = f.original.expiresAt;
  const clock = () => old - 86400000;
  assert.equal(await renewSponsor(f.store, cfg, f.authority, clock), 'renewed');
  const expected = clock() + 30 * 86400000;
  assert.equal(f.store.session(f.original.token).expiresAt, old);
  assert.equal(f.store.session(f.deviceToken).expiresAt, expected);
  assert.equal(await renewSponsor(f.store, cfg, f.authority, clock), 'current');
  assert.equal(leaseStatus(f.store.db, cfg, clock()).expiresAt, expected);
  f.store.db.exec('UPDATE sessions SET expires=1');
  await f.store.close();
  const reopened = await Store.open(cfg);
  try {
    assert.throws(() => reopened.session(f.original.token), /needs_auth/);
    assert.equal(reopened.session(f.deviceToken).expiresAt, expected);
    const next = await f.create();
    assert.ok(next.deadline > Date.now());
    await revoke(cfg, inv.inviteId);
    assert.equal(await renewSponsor(reopened, cfg, f.authority, () => expected - 86400000), 'renewed');
    assert.throws(() => reopened.session(f.deviceToken), /needs_auth/);
  } finally {
    await reopened.close();
  }
});
test('no auto-extension on demotion, lost write access, network error or expiration', async (t) => {
  const f = await setup(t),
    cfg = { ...f.config, autoRenewSponsor: '7' };
  f.state.owner = 8;
  f.state.members = [7];
  assert.equal(await renewSponsor(f.store, cfg, f.authority), 'denied');
  assert.equal(leaseStatus(f.store.db, cfg, Date.now()).expiresAt, f.original.expiresAt);
  f.state.owner = 7;
  const down = {
    inspect: async () => {
      throw Error('unavailable');
    },
  };
  assert.equal(await renewSponsor(f.store, cfg, down), 'unavailable');
  assert.equal(
    await renewSponsor(f.store, cfg, { inspect: async () => ({ userId: '7', write: false }) }),
    'denied',
  );
  assert.equal(await renewSponsor(f.store, cfg, f.authority, () => f.original.expiresAt), 'expired');
  assert.equal(await renewSponsor(f.store, f.config, down), 'disabled');
  assert.equal(f.store.db.prepare('SELECT until_ms AS untilMs FROM sponsor_leases').get().untilMs, 0);
});
test('renewal rechecks local revocation after asynchronous upstream checks', async (t) => {
  const f = await setup(t),
    cfg = { ...f.config, autoRenewSponsor: '7' };
  const authority = {
    async inspect() {
      f.store.revokeSession(f.original.token, '7');
      return { userId: '7', write: true };
    },
  };
  await assert.rejects(renewSponsor(f.store, cfg, authority), /sponsor_not_unique|sponsor_changed/);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM sponsor_leases').get().n, 0);
});

test('a blocked legacy activation can be retried without losing its invitation',async t=>{
  const f=await setup(t);
  const invite=await f.create();
  const {setClientPolicy}=await import('../client-policy.mjs');
  f.config.membership={groupId:'123',siteId:randomUUID()};
  setClientPolicy(f.store.db,f.config,{revision:'initial',mode:'required',minimum:'0.19.0',graceHours:0},'0.19.0');
  await assert.rejects(f.activate(invite),e=>e.code==='update_required'&&e.status===426);
  assert.throws(()=>f.store.session(f.deviceToken),/needs_auth/);
  await redeem(f.store,f.config,f.authority,{...invite,device:pub('B'),bearerHash:sha(f.deviceToken)},'0.19.0');
  assert.equal(f.store.session(f.deviceToken).issuer,'7');
});
