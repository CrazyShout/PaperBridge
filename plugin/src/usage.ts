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
  const coverage = c && count(c.present) && count(c.total) && c.present <= c.total &&
      c.total <= 9999999 && time(c.reported) && c.reported <= stats.now
    ? { present:c.present, total:c.total, updated:stamp(c.reported),
        received:count(c.received) && c.received<=c.present ? c.received : null,
        percent:c.total ? Math.floor(100*c.present/c.total) : null } : null;
  return {
    empty: false as const, online, result, failed, coverage,
    cells: [
      ['最近连接', online ? '在线' : '离线', stamp(u.seen)],
      ['索引进度', u.indexed === null ? '待同步' : u.indexed + ' / ' + stats.total,
        u.checked ? stamp(u.checked) : '尚未检查'],
      ['累计上传', u.uploads + ' 份', bytes(u.upBytes)],
      ['累计下载', u.downloads + ' 份', bytes(u.downBytes)],
    ],
  };
}
