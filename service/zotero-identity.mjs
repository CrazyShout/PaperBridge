// Identity-only OAuth 1.0a. Credentials exist only on the operator's relay.
// The plugin opens /authorize itself; the relay never selects a browser URL.
import { createHmac, randomBytes } from 'node:crypto';
import path from 'node:path';
import { checkPrivateDir, privateFile, safeFetch, fail } from './common.mjs';

const root = 'https://www.zotero.org/oauth/';
const callback = 'http://127.0.0.1:43119/paperbridge/zotero';
const opaque = (value) => typeof value === 'string' && /^[a-zA-Z0-9._~-]{1,256}$/.test(value);
const denied = () => fail(403, 'identity_denied');
const unavailable = () => fail(503, 'identity_unavailable');
const escape = (s) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const encode = (fields) =>
  Object.entries(fields)
    .map(([k, v]) => [escape(k), escape(v)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => k + '=' + v)
    .join('&');

// RFC 5849 sections 3.4 and 3.5.2. Only POST to two fixed endpoints, no
// URL parameters, duplicate OAuth fields or credentials in the request URL.
async function exchange(fetcher, app, phase, extra, temporarySecret = '') {
  const url = root + phase;
  const fields = {
    oauth_consumer_key: app.clientKey,
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_nonce: randomBytes(24).toString('hex'),
    oauth_version: '1.0',
    ...extra,
  };
  const signature = createHmac('sha1', escape(app.clientSecret) + '&' + escape(temporarySecret))
    .update('POST&' + escape(url) + '&' + escape(encode(fields)))
    .digest('base64');
  const response = await safeFetch(
    fetcher,
    url,
    {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/x-www-form-urlencoded',
      },
      body: encode({ ...fields, oauth_signature: signature }),
    },
    4096,
    12000,
  ).catch(() => {
    throw unavailable();
  });
  if (response.status !== 200) {
    if (phase === 'access' && [400, 401, 403].includes(response.status)) throw denied();
    throw unavailable();
  }
  const values = new URLSearchParams(response.bytes.toString('utf8'));
  if (values.has('error') || values.has('oauth_problem') || new Set(values.keys()).size !== values.size)
    throw unavailable();
  return values;
}

const lifetime = 5 * 60 * 1000;
export async function identityExchange(config, fetcher = globalThis.fetch, clock = Date.now) {
  if (!config.zoteroOAuthFile) return;
  await checkPrivateDir(path.dirname(config.zoteroOAuthFile));
  let app;
  try {
    const raw = await privateFile(config.zoteroOAuthFile);
    if (raw.length > 2048) throw Error();
    app = JSON.parse(raw.toString('utf8'));
    if (
      Object.keys(app).sort().join(',') !== 'clientKey,clientSecret' ||
      app.clientKey === app.clientSecret ||
      ![app.clientKey, app.clientSecret].every((v) => opaque(v) && v.length >= 10)
    )
      throw Error();
  } catch {
    throw fail(500, 'invalid_identity_credentials');
  }
  // No database or disk log of authorization URLs or temporary credentials.
  // Purge on activity and timeout. Restart drops in-flight attempts only.
  const pending = new Map();
  function forget(key) {
    clearTimeout(pending.get(key)?.timer);
    pending.delete(key);
  }
  function purge() {
    const now = clock();
    for (const [key, entry] of pending) if (entry.until <= now) forget(key);
  }
  let active = 0,
    starts = 0,
    window = 0;
  async function bounded(fn) {
    if (active >= 2) throw fail(503, 'service_busy');
    active++;
    try {
      return await fn();
    } finally {
      active--;
    }
  }
  return {
    async start(binding, revision) {
      purge();
      if (clock() >= window) {
        window = clock() + 60000;
        starts = 0;
      }
      if (starts >= 12 || pending.size + active >= 24) throw fail(429, 'application_limit');
      return bounded(async () => {
        starts++;
        const result = await exchange(fetcher, app, 'request', { oauth_callback: callback });
        const token = result.get('oauth_token'),
          secret = result.get('oauth_token_secret');
        if (
          !opaque(token) ||
          token.length < 12 ||
          !opaque(secret) ||
          secret.length < 12 ||
          pending.has(token) ||
          result.get('oauth_callback_confirmed') !== 'true'
        )
          throw unavailable();
        const timer = setTimeout(() => forget(token), lifetime);
        timer.unref();
        pending.set(token, { binding, revision, secret, until: clock() + lifetime, timer });
        return token;
      });
    },
    async finish(binding, token, verifier) {
      purge();
      const entry = pending.get(token);
      if (!entry || !opaque(verifier) || entry.binding !== binding) throw denied();
      return bounded(async () => {
        // Consume synchronously before the first network await. On a failed
        // exchange the caller can initiate a new flow, never replay this one.
        forget(token);
        const result = await exchange(
          fetcher,
          app,
          'access',
          { oauth_token: token, oauth_verifier: verifier },
          entry.secret,
        );
        const user = result.get('userID');
        if (!user || !/^[1-9]\d{0,14}$/.test(user) || clock() >= entry.until) throw denied();
        // Never persist, forward, or use a returned token as an API key.
        return { user, revision: entry.revision, until: entry.until };
      });
    },
    close() {
      for (const key of pending.keys()) forget(key);
    },
  };
}
