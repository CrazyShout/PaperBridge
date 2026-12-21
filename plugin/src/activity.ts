import type { Host } from './host.ts';

export type Stage = '排队' | '检查本地' | '获取清单' | '等待云端' | '接收文件' | '校验文件' | '准备上传' | '上传并核验';
type Entry = { key: string; stage: Stage; start: number; since: number; percent?: number };
type LastRead = { key: string; total: number; timings: string[] };

// UI only. Never persist titles, file paths, URLs, or network responses.
export class Activity {
  private entries = new Map<Entry, boolean>();
  private timer?: ReturnType<typeof setTimeout>;
  private last?: LastRead;
  private stopped = false;

  constructor(private host: Host, private refresh: () => void) {}

  private update() {
    if (this.stopped) return;
    this.refresh();
    if (this.entries.size && !this.timer) {
      this.timer = this.host.setTimeout(() => {
        this.timer = undefined;
        this.update();
      }, 1000);
    } else if (!this.entries.size) this.stopTimer();
  }

  private stopTimer() {
    if (this.timer) this.host.clearTimeout(this.timer);
    this.timer = undefined;
  }

  stop() {
    this.stopped = true;
    this.stopTimer();
    this.entries.clear();
    this.last = undefined;
  }

  begin(key: string, read: boolean) {
    const start = Date.now(), timings: string[] = [];
    const row: Entry = { key, stage: '排队', start, since: start };
    this.entries.set(row, read);
    this.update();
    const record = () => {
      const now = Date.now();
      timings.push(row.stage + ' ' + Math.max(0, now - row.since) + ' ms');
      row.since = now;
    };
    return {
      stage: (stage: Stage, percent?: number) => {
        if (row.stage !== stage) record();
        else if (percent === row.percent) return;
        row.stage = stage;
        row.percent = percent;
        this.update();
      },
      finish: (downloaded = false) => {
        if (!this.entries.delete(row)) return;
        if (downloaded) {
          record();
          this.last = { key, total: Date.now() - start, timings };
        }
        this.update();
      },
    };
  }

  describe(now = Date.now()) {
    // Prefer a foreground read over a simultaneous background publication.
    const rows = Array.from(this.entries).sort(([a, ar], [b, br]) =>
      Number(br) - Number(ar) || Number(a.stage === '排队') - Number(b.stage === '排队'));
    const details: string[] = [];
    let label = '';
    for (const [row, read] of rows.slice(0, 5)) {
      const elapsed = Math.max(0, Math.floor((now - row.start) / 1000));
      const progress = row.percent === undefined ? (elapsed ? ' ' + elapsed + 's' : '') : ' ' + row.percent + '%';
      if (!label) label = row.stage + progress;
      details.push((read ? '打开 ' : '发布 ') + row.key + ' · ' + row.stage + progress);
    }
    if (rows.length > 5) details.push('另有 ' + (rows.length - 5) + ' 项');
    if (this.last) {
      const { key, total, timings } = this.last;
      details.push('最近下载 ' + key + ' · ' + total + ' ms（不含阅读器渲染）', timings.join(' · '));
    }
    return { label, details };
  }
}
export type TransferProgress = ReturnType<Activity['begin']>;
