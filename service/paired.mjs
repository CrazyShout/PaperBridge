import { fail } from './common.mjs';

// A second authenticated socket carries alternating blocks of the same
// sealed response. There is still one reader, verifier and release decision.
export function pairPool() {
  const waiting = new Map();
  function offer(token, id, res, lane = 1) {
    const key = lane + ':' + token;
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) || waiting.has(key) || waiting.size >= 8)
      throw fail(503, 'service_busy');
    const entry = { id, res };
    const clear = () => {
      if (waiting.get(key) === entry) waiting.delete(key);
      clearTimeout(entry.timer);
      res.off('close', clear);
    };
    entry.clear = clear;
    entry.timer = setTimeout(() => { clear(); res.destroy(); }, 190000);
    entry.timer.unref();
    waiting.set(key, entry);
    res.once('close', clear);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('X-PaperBridge-Pair', id);
    // Gecko may wait for body data before resolving fetch. The other
    // request cannot start until it resolves. Send a fixed empty preamble
    // containing no document data, even when the grant is later denied.
    res.write(Buffer.alloc(1024));
  }
  function available(token, id, lane = 1) {
    const entry = waiting.get(lane + ':' + token);
    return !!entry && entry.id === id && !entry.res.destroyed;
  }
  function take(token, id, lane = 1) {
    if (!available(token, id, lane)) return;
    const entry = waiting.get(lane + ':' + token);
    entry.clear();
    return entry.res;
  }
  return {
    offer, take, available,
    close() {
      for (const entry of waiting.values()) {
        entry.clear();
        entry.res.destroy();
      }
    },
  };
}

export const stripe = 64 * 1024;
export function pairedOutput(main, side) {
  const sockets = [main,...(Array.isArray(side) ? side : [side])];
  let position = 0, closed = false;
  const disconnect = () => {
    if (!closed) {
      closed = true;
      for (const socket of sockets) socket.destroy();
    }
  };
  for (const socket of sockets) socket.once('close', disconnect);
  const detach = () => {
    closed = true;
    for (const socket of sockets) socket.off('close', disconnect);
  };
  return {
    async write(data) {
      let off = 0;
      while (off < data.length) {
        const target = sockets[Math.floor(position / stripe) % sockets.length];
        const n = Math.min(data.length - off, stripe - position % stripe);
        if (closed || target.destroyed) throw fail(503,'interrupted');
        await new Promise((resolve, reject) => {
          const close = () => reject(fail(503, 'interrupted'));
          target.once('close', close);
          target.write(data.subarray(off, off + n), err => {
            target.off('close', close);
            if (err) reject(err);
            else resolve();
          });
        });
        off += n;
        position += n;
      }
    },
    finish(trailer) {
      if (closed || sockets.some(s=>s.destroyed)) throw fail(503,'interrupted');
      detach();
      for (const socket of sockets.slice(1)) socket.end();
      main.end(trailer);
    },
    cancel() {
      if (closed) return;
      detach();
      for (const socket of sockets.slice(1)) socket.destroy();
    },
  };
}
