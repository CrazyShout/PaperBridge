import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openIdentity, validCallback, authorizationURL } from '../plugin/src/account-login.ts';

const request = randomUUID(),
  verifier = randomUUID();
const callback = '/paperbridge/zotero';
const query = 'oauth_token=' + request + '&oauth_verifier=' + verifier;
function fixture() {
  let handler: any,
    stop = 0,
    opened = '',
    abort = () => {},
    expire = () => {},
    cleanup = 0,
    active = true;
  const h: any = {
    ChromeUtils: {
      importESModule: () => ({
        HttpServer: class {
          registerPathHandler(name: string, fn: any) {
            assert.equal(name, callback);
            handler = fn;
          }
          registerPrefixHandler(name: string) {
            assert.equal(name, '/');
          }
          start(port: number) {
            assert.equal(port, 43119);
          }
          stop() {
            stop++;
            return Promise.resolve();
          }
        },
      }),
    },
    setTimeout(fn: any, ms: number) {
      assert.ok(ms <= 300000);
      expire = fn;
      return 1;
    },
    clearTimeout() {},
    Zotero: {
      launchURL(url: string) {
        opened = url;
      },
    },
  };
  function run() {
    return openIdentity(
      h,
      request,
      () => {
        if (!active) throw Error('account_changed');
      },
      (cancel) => {
        abort = cancel;
        return () => {
          cleanup++;
        };
      },
    );
  }
  function send(raw = query, overrides = {}) {
    let status = 0,
      body = '';
    handler(
      {
        path: callback,
        queryString: raw,
        method: 'GET',
        httpVersion: '1.1',
        getHeader: () => '127.0.0.1:43119',
        hasHeader: (k: string) => k === 'Host',
        ...overrides,
      },
      {
        setStatusLine: (_: any, n: number) => {
          status = n;
        },
        setHeader() {},
        write: (v: string) => {
          body += v;
        },
      },
    );
    assert.ok(!body.includes(verifier) && !body.includes(request));
    return status;
  }
  return {
    run,
    send,
    h,
    abort: () => abort(),
    expire: () => expire(),
    switch: () => {
      active = false;
    },
    opened: () => opened,
    cleanup: () => [stop, cleanup],
  };
}
test('identity-only browser URL has no server-selected origin, callback or library privileges', () => {
  const url = new URL(authorizationURL(request));
  assert.equal(url.origin + url.pathname, 'https://www.zotero.org/oauth/authorize');
  assert.deepEqual(Object.fromEntries(url.searchParams), { oauth_token: request, identity: '1' });
  for (const bad of [
    '',
    {},
    'x',
    request + '&identity=0',
    request + '#bad',
    request + '\n',
    request.repeat(12),
  ])
    assert.throws(() => authorizationURL(bad as string));
});
test('only the matching, unambiguous callback can yield a verifier', () => {
  assert.equal(validCallback(query, request), verifier);
  for (const bad of [
    query + '&oauth_token=' + request,
    query + '&oauth_verifier=two',
    query.replace(request, randomUUID()),
    query.replace(verifier, ''),
    query + '&error=denied',
    query + '&redirect=evil',
    query + '%0d',
    query + '%2F',
    query.repeat(50),
  ])
    assert.equal(validCallback(bad, request), undefined);
});
test('isolated local callback refuses wrong hosts, methods and requests, closes once after matching', async () => {
  const f = fixture(),
    p = f.run();
  assert.equal(f.opened(), authorizationURL(request));
  for (const bad of [
    { path: '/trace' },
    { getHeader: () => 'wrong' },
    { method: 'POST' },
    { queryString: 'oauth_token=bad' },
  ])
    assert.equal(f.send(query, bad), 400);
  assert.equal(f.send(), 200);
  assert.equal(await p, verifier);
  assert.equal(f.send(), 400);
  f.abort();
  assert.deepEqual(f.cleanup(), [1, 1]);
});
test('cancel, timeout, sign-out and a local port conflict fail closed and do not leak browser data', async () => {
  for (const type of ['abort', 'expire', 'switch', 'busy', 'launch']) {
    const f = fixture();
    if (type === 'busy')
      f.h.ChromeUtils.importESModule = () => ({
        HttpServer: class {
          start() {
            throw Error('busy');
          }
        },
      });
    if (type === 'launch')
      f.h.Zotero.launchURL = () => {
        throw Error('private');
      };
    const p = f.run();
    if (type === 'switch') {
      f.switch();
      f.send();
    } else if (type === 'abort') f.abort();
    else if (type === 'expire') f.expire();
    await assert.rejects(p, /identity_|account_changed/);
    if (type === 'busy') assert.equal(f.opened(), '');
    else assert.deepEqual(f.cleanup(), [1, 1]);
  }
});
