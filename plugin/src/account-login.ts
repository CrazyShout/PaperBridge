import type { Host } from './host.ts';
import { GateError } from '../../shared/model.ts';

// Must exactly match the callback registered by the server operator. This
// listener is independent of the Zotero Connector and the user's Local API.
const port = 43119;
const path = '/paperbridge/zotero';
const opaque = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9._~-]{1,256}$/.test(value);

export function authorizationURL(token: string) {
  if (!opaque(token) || token.length < 12) throw new GateError('invalid_receipt');
  // Never open a service-supplied link. identity=1 does not request an API key.
  return 'https://www.zotero.org/oauth/authorize?oauth_token=' + encodeURIComponent(token) + '&identity=1';
}

export function validCallback(query: string, token: string) {
  if (typeof query !== 'string' || query.length > 1024 || !opaque(token)) return;
  const values = new URLSearchParams(query);
  const verifier = values.get('oauth_verifier');
  if (query.split('&').length !== 2 || values.get('oauth_token') !== token || !opaque(verifier)) return;
  return verifier;
}

export type WaitForIdentity = (cancel: () => void) => () => void;

export function openIdentity(
  h: Host,
  token: string,
  live: () => void,
  waiting: WaitForIdentity,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = authorizationURL(token);
    let http: any,
      listening = false,
      done = false,
      timer: ReturnType<typeof setTimeout> | undefined;
    let cleanup: (() => void) | undefined;
    function finish(error?: unknown, verifier?: string) {
      if (done) return;
      done = true;
      if (timer !== undefined) h.clearTimeout(timer);
      if (listening) {
        try {
          void Promise.resolve(http.stop()).catch(() => {});
        } catch {
          /* already closed */
        }
      }
      try {
        cleanup?.();
      } finally {
        if (!verifier) reject(error ?? new GateError('identity_cancelled'));
        else resolve(verifier);
      }
    }
    function reply(req: any, res: any) {
      let verifier;
      if (
        !done &&
        req.path === path &&
        req.method === 'GET' &&
        req.hasHeader('Host') &&
        req.getHeader('Host') === '127.0.0.1:' + port &&
        !req.hasHeader('Origin') &&
        (!req.hasHeader('Sec-Fetch-Mode') || req.getHeader('Sec-Fetch-Mode') === 'navigate')
      )
        verifier = validCallback(req.queryString, token);
      try {
        if (verifier) live();
      } catch (e) {
        verifier = undefined;
        finish(e);
      }
      res.setStatusLine(req.httpVersion, verifier ? 200 : 400, verifier ? 'OK' : 'Bad Request');
      res.setHeader('Content-Type', 'text/html; charset=utf-8', false);
      res.setHeader('Cache-Control', 'no-store', false);
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; sandbox", false);
      res.setHeader('Referrer-Policy', 'no-referrer', false);
      res.setHeader('X-Content-Type-Options', 'nosniff', false);
      // HttpServer.write accepts byte strings. Only static ASCII is returned.
      res.write(
        '<!doctype html><meta charset="utf-8"><title>PaperBridge</title><h1>PaperBridge</h1>' +
          (verifier
            ? '<p>&#35831;&#36820;&#22238; Zotero &#26597;&#30475;&#39564;&#35777;&#32467;&#26524;&#12290;</p>'
            : '<p>Return to Zotero and start again.</p>'),
      );
      if (verifier) finish(undefined, verifier);
    }
    try {
      live();
      const { HttpServer } = h.ChromeUtils.importESModule('chrome://remote/content/server/httpd.sys.mjs');
      if (typeof h.Zotero.launchURL !== 'function') throw Error();
      http = new HttpServer();
      // Cover built-in diagnostics as well as the default root handler.
      http.registerPrefixHandler('/', reply);
      http.registerPathHandler(path, reply);
      http.start(port); // Gecko HttpServer.start binds IPv4 loopback only.
      listening = true;
      cleanup = waiting(() => finish(new GateError('identity_cancelled')));
      if (done) {
        cleanup();
        return;
      }
      timer = h.setTimeout(() => finish(new GateError('identity_expired')), 270000);
      live();
      void Promise.resolve(h.Zotero.launchURL(url)).catch(() => finish(new GateError('identity_browser')));
    } catch (e) {
      finish(e instanceof GateError ? e : new GateError(listening ? 'identity_browser' : 'identity_listener'));
    }
  });
}
