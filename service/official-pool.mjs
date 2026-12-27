import { connect as dial } from 'node:tls';
import { connect, sensitiveHeaders, constants } from 'node:http2';
import { fail } from './common.mjs';

const host = 'api.zotero.org';
const origin = 'https://' + host;
const unavailable = () => fail(503, 'authorization_unavailable');

// One TLS session for the official origin only. The caller owns the shared
// four-request limit, the single response deadline and the body size limit.
// An interrupted GET cancels only its own stream, never another grant.
export class OfficialPool {
  #session;
  #draining;
  #opening;
  #socket;
  #closed = false;
  #legacy = false;
  #active = new WeakMap();
  constructor(lookup, fallback, openSocket = dial) {
    this.lookup = lookup;
    this.fallback = fallback;
    this.openSocket = openSocket;
  }
  get ready() {
    return !!this.#session && !this.#session.closed && !this.#session.destroyed;
  }
  #open() {
    return new Promise((resolve, reject) => {
      const socket = this.#socket = this.openSocket({
        host, port: 443, servername: host, lookup: this.lookup,
        rejectUnauthorized: true, ALPNProtocols: ['h2', 'http/1.1'],
      });
      const timer = setTimeout(() => socket.destroy(), 8000);
      timer.unref?.();
      const stop = () => {
        clearTimeout(timer);
        socket.off('error', aborted);
        socket.off('close', aborted);
        socket.off('secureConnect', secure);
        this.#socket = undefined;
      };
      const aborted = () => {
        stop();
        socket.destroy();
        reject(unavailable());
      };
      const secure = () => {
        if (this.#closed || !socket.authorized) return aborted();
        stop();
        // Negotiate before sending a request or a key. Never replay a
        // received status, redirect or partial response via the fallback.
        if (socket.alpnProtocol !== 'h2') {
          socket.destroy();
          this.#legacy = true;
          resolve();
          return;
        }
        try {
          const session = this.#session = connect(origin, {
            createConnection: () => socket,
            maxSessionMemory: 2, maxHeaderListPairs: 64, maxDeflateDynamicTableSize: 0,
            settings: {enablePush: false, headerTableSize: 0, maxHeaderListSize: 16384},
          });
          session.on('error', () => session.destroy());
          session.on('goaway', () => session.close());
          session.once('close', () => {
            if (this.#session === session) this.#session = undefined;
            if (this.#draining === session) this.#draining = undefined;
          });
          session.setTimeout(30000, () => session.close());
          session.unref();
          resolve(session);
        } catch {
          socket.destroy();
          reject(unavailable());
        }
      };
      socket.once('error', aborted);
      socket.once('close', aborted);
      socket.once('secureConnect', secure);
    });
  }
  async fetch(url, options) {
    const target = new URL(url);
    if (target.origin !== origin || target.username || target.password) throw fail(400, 'invalid_official_path');
    if (this.#closed) throw unavailable();
    const { headers, signal, onReused, beforeSend } = options;
    signal.throwIfAborted();
    if (this.#legacy) return this.fallback(url, options);
    const reused = this.ready;
    let session = this.#session;
    if (!reused) {
      // On GOAWAY, let existing streams finish. At most one old connection
      // may drain alongside the new one. No stream is ever replayed here.
      if (session && !session.destroyed) {
        if (this.#draining && !this.#draining.destroyed) throw unavailable();
        this.#draining = session;
        this.#session = undefined;
      }
      this.#opening ??= this.#open().finally(() => { this.#opening = undefined; });
      const cancelled = Promise.withResolvers();
      const abort = () => cancelled.reject(signal.reason);
      signal.addEventListener('abort', abort, {once:true});
      try { session = await Promise.race([this.#opening, cancelled.promise]); }
      finally { signal.removeEventListener('abort', abort); }
      signal.throwIfAborted();
      if (beforeSend) await beforeSend();
      signal.throwIfAborted();
      if (this.#closed) throw unavailable();
      if (this.#legacy) return this.fallback(url, options);
    }
    if (!this.ready || session !== this.#session) throw unavailable();
    return new Promise((resolve, reject) => {
      const stream = session.request({
        ':authority': host, ':scheme': 'https', ':method': 'GET', ':path': target.pathname + target.search,
        'zotero-api-key': headers['Zotero-API-Key'],
        'zotero-api-version': headers['Zotero-API-Version'],
        accept: headers.Accept, 'accept-encoding': 'identity',
        [sensitiveHeaders]: ['zotero-api-key', ':path'],
      }, { endStream: true, signal });
      session.ref();
      this.#active.set(session, (this.#active.get(session) ?? 0) + 1);
      let received = false;
      stream.on('error', reject);
      stream.once('close', () => {
        const left = this.#active.get(session) - 1;
        this.#active.set(session, left);
        if (!left && !session.destroyed) session.unref();
        if (!received) reject(unavailable());
      });
      if (reused) onReused?.();
      stream.once('response', fields => {
        received = true;
        const status = fields[':status'];
        const body = {
          async *[Symbol.asyncIterator]() {
            let size = 0;
            for await (const chunk of stream) {
              size += chunk.length;
              yield chunk;
            }
            if (stream.aborted || stream.rstCode || !stream.readableEnded ||
                (fields['content-length'] !== undefined && String(size) !== fields['content-length']))
              throw unavailable();
          },
          async cancel() {
            if (!stream.readableEnded && !stream.closed) stream.close(constants.NGHTTP2_CANCEL);
            // A cancelled stream may still own unread DATA even after
            // END_STREAM. Release it without waiting for session shutdown.
            if (!stream.destroyed) stream.destroy();
          },
        };
        resolve({status, ok:status >= 200 && status < 300, body,
          headers:{get:name => fields[name.toLowerCase()]}});
      });
    });
  }
  close() {
    this.#closed = true;
    this.#socket?.destroy();
    this.#draining?.destroy();
    this.#session?.destroy();
  }
}
