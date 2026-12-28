import { meets, stableVersion } from './client-version.ts';
import type { Host } from './host.ts';

export const addonID = 'paperbridge@local.research';
const pref='extensions.paperbridge.updateCheck.v1';
const automaticLabels = {
  on:'已开启', global_off:'Zotero 已关闭', plugin_off:'本插件未开启', unknown:'无法确认',
};
const results = {
  never:'尚未检查', current:'已是最新兼容版', available:'发现兼容版',
  timeout:'连接 GitHub 超时', network:'无法连接 GitHub', offline:'设备处于离线模式',
  http:'更新服务暂不可用', invalid:'更新清单格式或来源异常', incompatible:'新版与当前 Zotero 不兼容',
  manager:'无法读取插件管理器', security:'更新安全检查未通过', download:'安装包下载失败',
  hash:'安装包校验失败', package:'安装包格式或身份异常', install:'Zotero 未能安装更新',
  interrupted:'上次检查未完成',
};
type Mode = keyof typeof automaticLabels;
export type Outcome = keyof typeof results;
type Check = { checkedAt:number; result:Outcome; offer:string };
type Health = Check & { automatic:Mode };
const blank:Check={checkedAt:0,result:'never',offer:''};
const states=new WeakMap<Host,{manager?:any;addon?:any;check:Check;stopped:boolean}>();
function validCheck(v:any,now:number):v is Check {
  return !!v && typeof v.result==='string' && Object.hasOwn(results,v.result) &&
    Number.isSafeInteger(v.checkedAt) && (v.result==='never' ? v.checkedAt===0 :
      v.checkedAt>=1e12 && v.checkedAt<=now+300000) &&
    (v.result==='available' ? stableVersion(v.offer) : v.offer==='');
}
export function healthLabel(v:any,now:number) {
  if (!validCheck(v,now) || typeof (v as Health).automatic!=='string' ||
      !Object.hasOwn(automaticLabels,(v as Health).automatic)) return;
  const {automatic,checkedAt,result,offer}=v as Health;
  return {automatic:automaticLabels[automatic],enabled:automatic==='on',checkedAt,
    failed:!['current','never','available'].includes(result),
    result:results[result]+(offer?' '+offer:'')};
}

function state(h:Host) {
  let value=states.get(h);
  if (value) return value;
  let check=blank;
  try {
    const raw=h.Services.prefs.getStringPref(pref,'');
    const local=raw && raw.length<=160 && JSON.parse(raw);
    if (validCheck(local,Date.now()) && local.checkedAt<=Date.now())
      check={checkedAt:local.checkedAt,result:local.result,offer:local.offer};
  } catch { /* A damaged local preference must not block checks. */ }
  value={check,stopped:false};
  states.set(h,value);
  if (check.offer && meets(h.pluginVersion,check.offer)) recordCheck(h,check.checkedAt,'current');
  return value;
}
export function bindManager(h:Host,manager:any,addon:any) {
  const s=state(h);
  s.manager=manager;
  s.addon=addon;
}
export function lastCheck(h:Host) {return state(h).check;}
export function stopReports(h:Host) { state(h).stopped=true; }
export function recordCheck(h:Host,checkedAt:number,result:Outcome,offer='',pendingAttempt=false) {
  const s=state(h);
  const check={checkedAt,result,offer};
  if (s.stopped || (s.check.checkedAt>checkedAt && s.check.checkedAt<=Date.now()) ||
      !validCheck(check,Date.now())) return;
  // Persist a crash marker without reporting a failure while a check is in flight.
  if (result!=='interrupted' || !pendingAttempt) s.check=check;
  try { h.Services.prefs.setStringPref(pref,JSON.stringify(check)); } catch { /* Session-only fallback. */ }
}
export function automaticMode(h:Host):Mode {
  const {manager,addon}=state(h);
  try {
    if (!addon?.isActive || addon.version!==h.pluginVersion || typeof manager?.updateEnabled!=='boolean')
      return 'unknown';
    if (!manager.updateEnabled) return 'global_off';
    return manager.shouldAutoUpdate(addon) ? 'on' : 'plugin_off';
  } catch { return 'unknown'; }
}
export function updateHeader(h:Host):Record<string,string> {
  const s=states.get(h);
  if (!s || s.stopped || !meets(h.pluginVersion,'0.19.2')) return {};
  const {checkedAt,result,offer}=s.check;
  return {'X-PaperBridge-Update':[automaticMode(h),checkedAt,result,offer].join('|')};
}

export function managerFailure(status:number):Outcome {
  switch (status) {
    case -1: return 'timeout';
    case -2: return 'network';
    case -3: case -4: return 'invalid';
    case -5: return 'security';
    case -6: return 'interrupted';
    default: return 'manager';
  }
}
export function installFailure(code:number,downloading=false):Outcome {
  switch (code) {
    case -1: return 'download';
    case -2: return 'hash';
    case -3: return 'package';
    case -11: return 'incompatible';
    default: return downloading ? 'download' : 'install';
  }
}

export function reminderLabel(r:any,now:number) {
  const labels={pending:'待设备连接',sent:'已下发',expired:'已过期',updated:'已更新'};
  if (!r || !meets(r.target,'0.19.2') || !Number.isSafeInteger(r.sentAt) || r.sentAt<=0 ||
      r.sentAt>now || !Number.isSafeInteger(r.fetchedAt) || r.fetchedAt<0 || r.fetchedAt>now ||
      typeof r.state!=='string' || !Object.hasOwn(labels,r.state)) return;
  return {label:labels[r.state as keyof typeof labels],time:r.fetchedAt || r.sentAt,target:r.target,
    cooling:now-r.sentAt<86400000};
}
export function reminderText(version:string) {
  if (!stableVersion(version)) return '';
  return '请在 Zotero 的「工具 → 插件」中检查更新，将 PaperBridge 更新到 '+version+
    ' 或更高兼容版本。也可在 https://github.com/CrazyShout/PaperBridge/releases/latest 下载通用版 XPI，'+
    '直接覆盖安装，保留原来的群组授权。此次提醒不会限制传输。';
}
