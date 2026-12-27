import { versionHeader } from './client-version.ts';
import { GateError } from '../../shared/model.ts';
import type { Config, Host } from './host.ts';

export interface ExtraLink {
  ensure(): Promise<void>;
  close(): Promise<void>;
}
export type Pair = { id: string; response: Response; cancel(): void };

// The second listener is created by the same pinned SSH implementation.
// Never trust a port, address, or URL from an HTTP response.
export class PairLink {
  private link?: ExtraLink;
  private controller?: AbortController;
  private idle?: ReturnType<typeof setTimeout>;
  private closed = false;
  private busy = false;
  private retryAt = 0;
  private fastUntil = 0;
  private warming?: Promise<void>;
  private pending?: Promise<void>;
  private connected = false;
  constructor(private h: Host, private c: Config, private create: (config: Config) => ExtraLink,
    private lane: 1 | 2 = 1) {}
  private allowed() {
    const relay = this.c.relay;
    return !this.closed && !this.busy && this.c.daily && relay && relay.localPort + this.lane <= 65535 &&
      relay.localPort + this.lane !== relay.remotePort && Date.now() >= Math.max(this.retryAt,this.fastUntil) &&
      String(this.h.Zotero.Users.getCurrentUserID() || '') === this.c.expectedUserId;
  }
  private endpoint() {
    const relay = this.c.relay!;
    const port = relay.localPort + this.lane;
    const endpoint = 'http://127.0.0.1:' + port + '/';
    this.link ??= this.create({ ...this.c, endpoint, relay: { ...relay, localPort: port } });
    return endpoint;
  }
  private expire() {
    if (this.idle) this.h.clearTimeout(this.idle);
    if (!this.closed) this.idle = this.h.setTimeout(() => this.stop(), this.lane === 2 ? 8000 : 15000);
  }
  // Start extra forwards in order. A third handshake must never compete
  // with the one providing the normal second lane.
  get readyForBoost() { return this.connected && !!this.link && !this.closed; }
  get opening() { return this.warming; }
  // A slow single transfer can pay for SSH setup in the background.
  // No secondary HTTP request or document identity is sent here.
  sample(bytes: number, elapsed: number) {
    if (bytes < 256 * 1024 || elapsed <= 0 || this.closed) return;
    const speed = bytes * 1000 / elapsed;
    // Do not classify a burst of already-buffered stripes as a fast path.
    // On a slow, active pair, keep the existing idle listener alive for
    // the next request without opening a second listener or fetching data.
    if (this.lane === 2 && elapsed < 210) return;
    if (speed >= 4 * 1024 * 1024) {
      this.fastUntil = Date.now() + 30000;
      return;
    }
    if (elapsed < 210 || speed > (this.lane === 2 ? 2.5 : 3) * 1024 * 1024) return;
    this.fastUntil = 0;
    if (!this.allowed()) return;
    if (this.lane === 2 && this.readyForBoost) this.expire();
    if (this.link || this.warming) return;
    try {
      this.endpoint();
      const link = this.link!;
      this.pending = link.ensure();
      const timer = this.h.setTimeout(() => {
        if (this.link === link && !this.busy) this.failed();
      }, 5000);
      const warm = this.pending.then(() => {
        if (this.link === link) this.connected = true;
        if (this.link === link && !this.busy) this.expire();
      }).catch(() => {
        if (this.link === link && !this.busy) this.failed();
      }).finally(() => {
        this.h.clearTimeout(timer);
        if (this.warming === warm) this.warming = this.pending = undefined;
      });
      this.warming = warm;
    } catch { this.failed(); }
  }
  begin(size: number, leaseUntil = 0) {
    // A leased, already-started SSH handshake can still finish during
    // admission. Never cold-start lane three from begin().
    if (this.lane === 2 && (size < 4 * 1024 * 1024 || Date.now() >= leaseUntil ||
        (!this.readyForBoost && !(this.warming && this.link)))) return;
    if (size < 3 * 1024 * 1024 || size > 16 * 1024 * 1024 ||
        (!this.link && size < 4 * 1024 * 1024) || !this.allowed()) return;
    const win = this.h.Zotero.getMainWindow();
    const id = Array.from(win.crypto.getRandomValues(new win.Uint8Array(16)) as Uint8Array,
      x => x.toString(16).padStart(2,'0')).join('');
    let unused = false;
    return { id, ready: this.offer(id, () => unused || (leaseUntil > 0 && Date.now() >= leaseUntil)),
      discard: () => { unused = true; } };
  }
  private async offer(id: string, expired: () => boolean): Promise<Pair | undefined> {
    if (!this.allowed()) return;
    const win = this.h.Zotero.getMainWindow();
    this.busy = true;
    if (this.idle) this.h.clearTimeout(this.idle);
    const ctrl: AbortController = this.controller = new win.AbortController();
    const reset = () => {
      if (this.controller !== ctrl) return;
      this.controller = undefined;
      this.busy = false;
      ctrl.abort();
      this.expire();
    };
    // A cold, still opening forward can finish during a long primary GET.
    // This timer never gates that GET or an unpaired response.
    const timer = this.h.setTimeout(() => ctrl.abort(), this.connected ? 2300 : 5000);
    let lifetime: ReturnType<typeof setTimeout> | undefined;
    try {
      const endpoint = this.endpoint();
      const link = this.link!;
      await Promise.race([this.pending ?? link.ensure(), new Promise<never>((_,reject) =>
        ctrl.signal.addEventListener('abort', () => reject(new GateError('transport_failed')), {once:true}))]);
      if (ctrl.signal.aborted || this.closed || this.link !== link ||
          String(this.h.Zotero.Users.getCurrentUserID() || '') !== this.c.expectedUserId)
        throw new GateError('account_changed');
      this.connected = true;
      if (expired()) { reset(); return; }
      const response = await fetch(endpoint + 'v1/paired', {
        credentials:'omit', redirect:'error', cache:'no-store', signal:ctrl.signal,
        headers:{ ...versionHeader(this.h.pluginVersion), Authorization: 'Bearer ' + this.c.sessionToken, 'X-PaperBridge-Pair':id },
      });
      // A capacity refusal isn't a failed SSH handshake. Back off briefly,
      // and let the ordinary response update the server grant.
      if (this.lane === 2 && response.status === 503) {
        this.retryAt = Date.now() + 3000;
        reset();
        await response.body?.cancel().catch(()=>{});
        return;
      }
      if (response.status !== 200 || !response.body || response.headers.get('X-PaperBridge-Pair') !== id ||
          response.headers.has('Content-Encoding') || response.headers.has('Content-Length'))
        throw new GateError('invalid_metadata');
      lifetime = this.h.setTimeout(() => ctrl.abort(), this.c.maxBytes >= 104857600 ? 600000 : 60000);
      return { id, response, cancel:() => {
        if (lifetime) this.h.clearTimeout(lifetime);
        reset();
      } };
    } catch {
      reset();
      this.failed();
      return;
    } finally {
      this.h.clearTimeout(timer);
    }
  }
  private failed() {
    this.retryAt = Date.now() + 60000;
    this.stop();
  }
  private stop() {
    this.connected = false;
    this.warming = this.pending = undefined;
    const previous = this.link;
    this.link = undefined;
    if (this.idle) this.h.clearTimeout(this.idle);
    void previous?.close().catch(() => {});
  }
  abort() { this.controller?.abort(); this.stop(); }
  close() { this.closed = true; this.abort(); }
}

const block = 65536;
function position(lane: number, n: number, width: number) {
  return (Math.floor(n / block) * width + lane) * block + n % block;
}

// The primary stream ends with the usual 72-byte trailer. Keep those
// bytes out of the alternating payload, including for an odd final block.
export async function receivePair(main: Response, side: Response, target: Uint8Array, progress: (n:number)=>void,
  third?: Response) {
  const readers = (third ? [main,side,third] : [main,side]).map(r=>r.body!.getReader());
  const count = readers.map(()=>0);
  const total = () => count.reduce((sum,n)=>sum+n,0);
  const trailer = new Uint8Array(72);
  let held = 0;
  const copy = (lane:number, data:Uint8Array) => {
    let off = 0;
    while (off < data.length) {
      const pos = position(lane, count[lane], readers.length);
      const take = Math.min(block - count[lane] % block, data.length - off);
      if (pos + take > target.length - 72) throw new GateError('invalid_size');
      target.set(data.subarray(off, off + take), pos);
      off += take;
      count[lane] += take;
    }
  };
  async function consume(lane:number) {
    let padding = lane ? 1024 : 0;
    for (;;) {
      const {done, value} = await readers[lane].read();
      if (done) break;
      if (lane) {
        const skip = Math.min(padding,value.length);
        if (skip && value.subarray(0,skip).some(x=>x!==0)) throw new GateError('invalid_metadata');
        padding -= skip;
        copy(lane,value.subarray(skip));
      }
      else {
        const available = Math.max(0, held + value.length - 72);
        const shift = Math.min(available, held);
        copy(0,trailer.subarray(0,shift));
        trailer.copyWithin(0,shift,held);
        held -= shift;
        copy(0,value.subarray(0,available-shift));
        trailer.set(value.subarray(available-shift),held);
        held += value.length - (available-shift);
      }
      progress(total());
    }
    if (padding) throw new GateError('incomplete_download');
  }
  try {
    await Promise.all(readers.map((_,i)=>consume(i)));
    const n = total(), cycle = readers.length * block;
    if (held !== 72 || count.some((bytes,i)=>bytes !== Math.floor(n/cycle)*block +
        Math.max(0, Math.min(block,n%cycle - i*block)))) throw new GateError('incomplete_download');
    target.set(trailer,n);
    return n+72;
  } finally {
    await Promise.all(readers.map(r=>r.cancel().catch(()=>{})));
    trailer.fill(0);
  }
}
