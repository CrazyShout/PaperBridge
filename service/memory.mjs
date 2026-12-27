import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';

const MiB = 1024 * 1024;
const root = '/sys/fs/cgroup';
const readText = name => readFileSync(name, 'utf8').trim();

// A service can have an unlimited leaf and still share a small slice
// with the storage proxy. Always compare a limit with its own usage.
export function memoryProbe({
  linux = process.platform === 'linux', read = readText,
  available = () => process.availableMemory(),
} = {}) {
  const levels = [];
  if (linux) {
    try {
      const match = /^0::(\/[^\n]*)$/m.exec(read('/proc/self/cgroup'));
      if (match && !match[1].split('/').includes('..')) {
        let dir = path.join(root, match[1]);
        for (let depth = 0; depth < 32; depth++) {
          levels.push(dir);
          if (dir === root) break;
          dir = path.dirname(dir);
        }
      }
    } catch { /* Non-cgroup host. */ }
  }
  const bytes = raw => {
    if (raw === 'max') return Infinity;
    const n = Number(raw);
    if (!raw || !Number.isSafeInteger(n) || n < 0) throw Error('invalid memory counter');
    return n;
  };
  let constrained = new Set();
  return () => {
    let room = available();
    if (!Number.isFinite(room) || room < 0) return 0;
    for (const dir of levels) {
      try {
        const cap = Math.min(bytes(read(dir + '/memory.high')), bytes(read(dir + '/memory.max')));
        if (cap === Infinity) continue;
        constrained.add(dir);
        const current = bytes(read(dir + '/memory.current'));
        if (!Number.isFinite(current)) return 0;
        room = Math.min(room, cap - current);
      } catch {
        // A once-readable constraint disappearing is not a recovery.
        if (constrained.has(dir)) return 0;
      }
    }
    if (linux) {
      try {
        const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(read('/proc/meminfo'));
        if (m) room = Math.min(room, Number(m[1]) * 1024);
      } catch { /* Fall back to the process limit. */ }
    }
    return Math.max(0,room);
  };
}

// An idle, verified, unlinked file can stay open on disk even when its
// pages are released. No shell, credentials, paths or attachment IDs.
// One short-lived helper at a time, with a portable eviction fallback.
let busy = false, disabled = false;
export async function releasePages(file) {
  if (process.platform !== 'linux' || disabled || busy || file.fd < 0) return false;
  busy = true;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 0 || info.uid !== process.getuid()) return false;
    await file.datasync();
    const child = spawn('/usr/bin/dd', ['if=/proc/self/fd/0','iflag=nocache','count=0','status=none'], {
      stdio:[file.fd, 'ignore', 'ignore'], env:{LC_ALL:'C'}, timeout:1000, killSignal:'SIGKILL',
    });
    const ok = await new Promise(resolve => {
      child.once('error', () => resolve(false));
      child.once('close', status => resolve(status === 0));
    });
    if (!ok) disabled = true;
    return ok;
  } catch { return false; }
  finally { busy = false; }
}

// Shrink immediately, grow one level at a time after sustained recovery.
// The effective ceiling never exceeds the private readCacheBytes setting.
export class MemoryBudget {
  constructor(ceiling, probe = memoryProbe(), now = () => performance.now()) {
    this.ceiling = ceiling;
    this.probe = probe;
    this.now = now;
    this.level = 0;
    this.room = Infinity;
    this.paused = false;
    this.refresh();
  }
  // Check a short-lived allocation without moving the hysteresis timers
  // or changing the idle-cache target behind the maintenance loop.
  availableNow() {
    try {
      const bytes = this.probe();
      if (Number.isFinite(bytes) && bytes > 0) return bytes;
    } catch { /* A failed pressure check cannot authorize extra work. */ }
    return 0;
  }
  refresh() {
    const now = this.now();
    this.room = this.availableNow();
    const m = this.room / MiB;
    const desired = m < 10 ? 3 : m < 18 ? 2 : m < 48 ? 1 : 0;
    if (desired >= this.level || m < [0,56,26,18][this.level]) {
      this.level = Math.max(this.level,desired);
      this.recoverAt = undefined;
    } else {
      this.recoverAt ??= now + 5000;
      if (now >= this.recoverAt) { this.level--; this.recoverAt = undefined; }
    }
    if (m < 36) { this.paused = true; this.resumeAt = undefined; }
    else if (m < 44) this.resumeAt = undefined;
    else if (this.paused) {
      this.resumeAt ??= now + 5000;
      if (now >= this.resumeAt) this.paused = false;
    }
    return Math.min(this.ceiling, [Infinity,24*MiB,8*MiB,0][this.level]);
  }
}
