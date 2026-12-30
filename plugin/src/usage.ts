// Render only validated numbers and fixed labels. Never display raw error text.
const reasons = new Map(Object.entries({
  permission: '权限不足或已失效', busy: '服务繁忙，请稍后重试', cloud: '网盘暂不可用',
  integrity: '文件校验未通过', conflict: '内容或版本冲突', missing: '附件尚未发布',
  policy: '超出上限或策略已变化', interrupted: '传输中断', invalid: '请求格式不正确',
  capacity: '暂存空间不足', service: '服务异常',
}));

const count = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const time = (v: unknown) => count(v) && v > 0 && v <= 8640000000000000;
export function date(ms: number, now: number) {
  const d = new Date(ms);
  const pad = (x: number) => String(x).padStart(2,'0');
  const year = d.getFullYear() !== new Date(now).getFullYear() ? d.getFullYear() + '/' : '';
  return year + pad(d.getMonth()+1) + '/' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}
export function bytes(n: number) {
  const units = ['B','KiB','MiB','GiB','TiB','PiB'];
  let unit = 0;
  while (n >= 1024 && unit < units.length-1) { unit++; n /= 1024; }
  return Number(n.toFixed(1)) + ' ' + units[unit];
}

// The server counts acknowledged publication records, including filtered entries.
// The count says nothing about locally available papers or current network activity.
function directoryView(indexed: number | null, total: number, checked: number | null, now: number) {
  if (indexed === null || checked === null)
    return { label: '待同步', progress: '尚未确认', checked: '尚未检查', current: false };
  const current = indexed === total;
  return {
    label: !total ? '暂无记录' : current ? '已是最新' : '待更新',
    progress: indexed + ' / ' + total + ' 条',
    checked: date(checked, now),
    current: current && total > 0,
  };
}

// Old services only know the device's own denominator. A failed or stale
// group count must never silently fall back to that number.
export function groupPapers(stats: any) {
  if (stats?.version !== 1 || !time(stats.now) || !count(stats.total) ||
      !Object.hasOwn(stats, 'papers')) return;
  const p = stats.papers;
  if (!p || !count(p.total) || p.total > stats.total || p.total > 9999999 ||
      !time(p.checked) || p.checked > stats.now || typeof p.stale !== 'boolean')
    return {total:null, stale:true, checked:''} as const;
  return {total:p.total as number, stale:p.stale as boolean, checked:date(p.checked,stats.now)};
}
export function usageView(stats: any, u: any) {
  if (stats?.version !== 1 || !count(stats.total) || !time(stats.now)) return;
  if (u === null) return { empty: true as const };
  if (!u || !time(u.seen) || ![u.uploads,u.downloads,u.upBytes,u.downBytes].every(count) ||
      !(u.checked === null && u.indexed === null ||
        time(u.checked) && count(u.indexed) && u.indexed <= stats.total)) return;
  let result = '暂无传输记录', failed = false;
  const stamp = (v: number) => date(v, stats.now);
  if (u.lastAt !== null) {
    if (!time(u.lastAt) || !['up','down'].includes(u.direction)) return;
    const what = u.direction === 'up' ? '上传' : '下载';
    const reason = reasons.get(u.result);
    if (reason) {
      failed = true;
      result = what + '失败 · ' + reason;
    } else if (u.result === 'ok') result = what + '成功';
    else if (u.direction === 'up' && u.result === 'unchanged') result = '已发布，跳过重复上传';
    else return;
    result += ' · ' + stamp(u.lastAt);
  }
  const online = stats.now >= u.seen && stats.now - u.seen <= 300000;
  const c = u.coverage;
  const papers = groupPapers(stats);
  const report = c && count(c.present) && count(c.total) && c.present <= c.total &&
      c.total <= 9999999 && time(c.reported) && c.reported <= stats.now
    ? { present:c.present as number, entries:c.total as number, updated:stamp(c.reported),
        received:count(c.received) && c.received<=c.present ? c.received : null } : null;
  const total = papers === undefined ? report?.entries : papers.total;
  const conflict = !!report && total != null && report.entries > total;
  const coverage = report && total != null && !conflict ? {
    ...report, total, missingEntries:total - report.entries,
    missingPDFs:report.entries - report.present,
    percent:total && !papers?.stale ? Math.floor(100*report.present/total) : null,
  } : null;
  return {
    empty: false as const, online, result, failed, coverage, report, conflict,
    seen: stamp(u.seen),
    directory: directoryView(u.indexed, stats.total, u.checked, stats.now),
    uploaded: { count: u.uploads + ' 份', size: bytes(u.upBytes) },
    downloaded: { count: u.downloads + ' 份', size: bytes(u.downBytes) },
  };
}
