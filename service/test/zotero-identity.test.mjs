import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile, chmod, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { identityExchange } from '../zotero-identity.mjs';

const secret = () => randomBytes(20).toString('hex');
const request = 'https://www.zotero.org/oauth/request',
  access = 'https://www.zotero.org/oauth/access';
const tokenResponse = () =>
  new Response(
    new URLSearchParams({
      oauth_callback_confirmed: 'true',
      oauth_token: secret(),
      oauth_token_secret: secret(),
    }),
  );
async function setup(t, fetcher) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pb-identity-'));
  const app = { clientKey: secret(), clientSecret: secret() },
    config = { zoteroOAuthFile: path.join(dir, 'oauth.local.json') };
  await writeFile(config.zoteroOAuthFile, JSON.stringify(app), { mode: 0o600 });
  let now = Date.now();
  const auth = await identityExchange(config, fetcher, () => now);
  t.after(async () => {
    auth.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { auth, advance: (n) => (now += n), config, app, dir };
}
test('identity exchange: signs both fixed POST endpoints and returns only identity and its bound revision', async (t) => {
  const token = secret(),
    temporary = secret(),
    verifier = secret(),
    unused = secret();
  const requests = [];
  const { auth, app } = await setup(t, async (url, options) => {
    requests.push({ url, options });
    if (url === request)
      return new Response(
        new URLSearchParams({
          oauth_token: token,
          oauth_token_secret: temporary,
          oauth_callback_confirmed: 'true',
        }),
      );
    return new Response(new URLSearchParams({ userID: '42', username: 'ignored', oauth_token_secret: unused }));
  });
  const start = await auth.start('binding', 'review1');
  assert.equal(start, token);
  const result = await auth.finish('binding', token, verifier);
  assert.deepEqual(Object.keys(result).sort(), ['revision', 'until', 'user']);
  assert.equal(result.user, '42');
  assert.equal(result.revision, 'review1');
  assert.deepEqual(
    requests.map((r) => r.url),
    [request, access],
  );
  for (const { url, options } of requests) {
    const data = new URLSearchParams(options.body);
    assert.equal(data.get('oauth_consumer_key'), app.clientKey);
    assert.equal(data.size, url === request ? 7 : 8);
    assert.equal(options.method, 'POST');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.ok(!options.body.includes(app.clientSecret) && !options.body.includes(temporary));
    assert.equal(options.headers['Content-Type'], 'application/x-www-form-urlencoded');
    const signature = data.get('oauth_signature');
    data.delete('oauth_signature');
    data.sort();
    const base = ['POST', url, data.toString()].map(encodeURIComponent).join('&');
    const expected = createHmac('sha1', app.clientSecret + '&' + (url === access ? temporary : ''))
      .update(base)
      .digest('base64');
    assert.equal(signature, expected);
  }
  await assert.rejects(auth.finish('binding', token, verifier), /identity_denied/);
  assert.equal(requests.length, 2);
});
test('identity exchange: malformed, redirected, oversized and ambiguous upstream responses fail closed', async (t) => {
  let next;
  const { auth } = await setup(t, async () => next());
  for (const bad of [
    () => Response.redirect('https://example.org/x'),
    () => new Response('x'.repeat(4100)),
    () => new Response('oauth_token=short&oauth_token_secret=short'),
    () =>
      new Response(
        'oauth_token=' + secret() + '&oauth_token_secret=' + secret() + '&oauth_callback_confirmed=false',
      ),
    () =>
      new Response(
        'oauth_token=' +
          secret() +
          '&oauth_token=' +
          secret() +
          '&oauth_callback_confirmed=true&oauth_token_secret=' +
          secret(),
      ),
  ]) {
    next = bad;
    await assert.rejects(auth.start('abc', 'r1'), /identity_unavailable/);
  }
  for (const value of [
    'userID=7&userID=8',
    'userID=7&error=denied',
    'userID=0',
    'userID=08',
    'userID=7%0A',
    'userId=7',
    'username=7',
  ]) {
    next = tokenResponse;
    const token = await auth.start('abc', 'r1');
    next = () => new Response(value);
    await assert.rejects(auth.finish('abc', token, secret()), /identity_/);
  }
});
test('identity exchange: at most two upstream calls, 12 starts per minute and 24 outstanding challenges', async (t) => {
  let calls = 0;
  const latch = Promise.withResolvers();
  const { auth, advance } = await setup(t, async () => {
    calls++;
    await latch.promise;
    return tokenResponse();
  });
  const pair = [auth.start('a', 'v'), auth.start('b', 'v')];
  await assert.rejects(auth.start('c', 'v'), /service_busy/);
  assert.equal(calls, 2);
  latch.resolve();
  const [token] = await Promise.all(pair);
  advance(60001);
  for (let i = 0; i < 12; i++) await auth.start('x', 'v');
  await assert.rejects(auth.start('full', 'v'), /application_limit/);
  advance(60001);
  for (let i = 0; i < 10; i++) await auth.start('x', 'v');
  await assert.rejects(auth.start('full', 'v'), /application_limit/);
  assert.equal(calls, 24);
  advance(300001);
  await assert.rejects(auth.finish('a', token, secret()), /identity_denied/);
  await auth.start('after-expiry', 'v');
  assert.equal(calls, 25);
});
test('identity exchange: concurrent replay, wrong receipt and deadline overrun during exchange never grant access', async (t) => {
  const latch = Promise.withResolvers();
  let count = 0;
  const { auth, advance } = await setup(t, async (url) => {
    if (url === request) return tokenResponse();
    count++;
    await latch.promise;
    return new Response('userID=42');
  });
  const token = await auth.start('abc', 'r');
  await assert.rejects(auth.finish('other', token, secret()), /identity_denied/);
  const first = auth.finish('abc', token, secret());
  await assert.rejects(auth.finish('abc', token, secret()), /identity_denied/);
  advance(300001);
  latch.resolve();
  await assert.rejects(first, /identity_denied/);
  assert.equal(count, 1);
});
test('identity exchange: optional private file, no symlinks, accidental disclosure, or extra settings', async (t) => {
  assert.equal(await identityExchange({}), undefined);
  const { app, dir, config } = await setup(t, async () => {
    throw Error();
  });
  const link = path.join(dir, 'other');
  await symlink(config.zoteroOAuthFile, link);
  await assert.rejects(identityExchange({ zoteroOAuthFile: link }), /invalid_identity_credentials/);
  await chmod(config.zoteroOAuthFile, 0o644);
  await assert.rejects(identityExchange(config), /invalid_identity_credentials/);
  await chmod(config.zoteroOAuthFile, 0o600);
  for (const value of [
    null,
    {},
    { ...app, clientKey: 'bad' },
    { ...app, clientSecret: app.clientKey },
    { ...app, callback: 'https://example.org' },
  ]) {
    await writeFile(config.zoteroOAuthFile, JSON.stringify(value));
    await assert.rejects(identityExchange(config), /invalid_identity_credentials/);
  }
});
