import { meets, noticeText, stableVersion, type UpdateNotice } from './client-version.ts';
import { assertSupportedBuild } from './compatibility.ts';
import type { Host } from './host.ts';

const ID = 'paperbridge@local.research';
const LABEL = '检查更新与兼容性…';
const topics = ['update-downloaded', 'update-staged'];

export function pendingWarning(os: string, update: any): string {
  if (!update) return '';
  const { appVersion: version, buildID } = update;
  try {
    assertSupportedBuild(version, os, buildID);
    return '';
  } catch {
    const target = typeof version === 'string' && /^[\w.-]{1,32}$/.test(version) ? ' ' + version : '';
    return 'Zotero' + target + ' 已准备更新。当前 PaperBridge 尚未验证该构建，重启后可能停用。' +
      '请先完成待办并核对兼容版本。插件停用时，群组文件会按 Zotero 原设置同步。';
  }
}

// Read only the updater's local ready state. Never request, pause or change a host update.
async function readyUpdate(h: Host) {
  try {
    const c = h.Components;
    const manager = c.classes['@mozilla.org/updates/update-manager;1'].getService(c.interfaces.nsIUpdateManager);
    return await manager.getReadyUpdate();
  } catch {
    return null;
  }
}

export function watchHostUpdates(h: Host): () => void {
  let active = true, warned = false;
  const inspect = (update: any) => {
    if (!active || warned || !update || !h.Zotero.ProgressWindow) return;
    const message = pendingWarning(h.Services.appinfo.OS, update);
    if (!message) return;
    warned = true;
    const notice = new h.Zotero.ProgressWindow({ closeOnClick: true });
    notice.changeHeadline('PaperBridge · 请核对 Zotero 更新');
    notice.addDescription(message);
    notice.show();
    notice.startCloseTimer(30000);
  };
  const observer = { observe: (update: any) => {
    try { inspect(update); } catch { /* A notification must not interrupt Zotero. */ }
  }};
  const subscribed: string[] = [];
  for (const topic of topics) {
    try {
      h.Services.obs.addObserver(observer, topic);
      subscribed.push(topic);
    } catch { /* Some distributions have no desktop updater. */ }
  }
  void Promise.resolve(h.Zotero.uiReadyPromise).then(() => active ? readyUpdate(h) : null)
    .then(inspect).catch(() => {});
  return () => {
    active = false;
    for (const topic of subscribed) {
      try { h.Services.obs.removeObserver(observer, topic); } catch { /* Shutting down. */ }
    }
  };
}

// Use the same compatibility resolver as Zotero. An explicit check is advisory.
// Installation, permissions and automatic update preferences belong to Zotero.
export async function checkVersion(h: Host): Promise<string> {
  const { OS, appBuildID } = h.Services.appinfo;
  assertSupportedBuild(h.Zotero.version, OS, appBuildID);
  const lines = [
    'PaperBridge ' + (h.pluginVersion ?? ''),
    'Zotero ' + h.Zotero.version + ' · ' + (OS === 'Darwin' ? 'macOS' : 'Windows') +
      ' · ' + appBuildID + ' · 当前构建兼容',
  ];
  const warning = pendingWarning(OS, await readyUpdate(h));
  if (warning) lines.push(warning);
  const failure = '未能确认更新。请检查 GitHub 连接，稍后在「工具 → 插件」里重试。';
  try {
    const { AddonManager: manager } = h.ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
    const addon = await manager.getAddonByID(ID);
    if (!addon?.isActive || addon.version !== h.pluginVersion) throw Error('inactive');
    const automatic = manager.updateEnabled && manager.shouldAutoUpdate(addon);
    lines.push('自动更新 · ' + (automatic ? '已启用' : '未启用') + '（由 Zotero 管理）');
    const result = await new Promise<string>((resolve, reject) => {
      let offered = '';
      let invalid = false;
      const timer = h.setTimeout(() => resolve(failure), 20000);
      try {
        addon.findUpdates({
          onUpdateAvailable(_addon: any, install: any) {
            offered = /^\d+\.\d+\.\d+$/.test(install?.version) ? install.version : '';
            invalid = !offered;
          },
          onUpdateFinished(_addon: any, status: number) {
            h.clearTimeout(timer);
            if (invalid || status !== manager.UPDATE_STATUS_NO_ERROR) return resolve(failure);
            resolve(offered
              ? '发现兼容版 ' + offered + '。可在「工具 → 插件」中检查并安装更新。'
              : '本次检查未发现更高的兼容版本。');
          },
        }, manager.UPDATE_WHEN_USER_REQUESTED);
      } catch (error) {
        h.clearTimeout(timer);
        reject(error);
      }
    });
    lines.push(result);
  } catch {
    lines.push(failure);
  }
  return lines.join('\n');
}

// A site may identify a minimum stable version, never a package location.
// The tagged feed is independent of "latest": a later optional release
// should not become a prerequisite just because it is now available.
const releases = 'https://github.com/CrazyShout/PaperBridge/releases/';
const channel = releases+'latest/download/updates.json';
const pending = new WeakSet<Host>();
const trustedReleaseHost = (url:string) => /^https:\/\/(?:github\.com|release-assets\.githubusercontent\.com|objects\.githubusercontent\.com)\//.test(url);

export async function releaseInfo(h:Host,version:string) {
  if (!stableVersion(version) || !meets(version,'0.19.0')) throw Error('target');
  const {OS,appBuildID} = h.Services.appinfo;
  assertSupportedBuild(h.Zotero.version,OS,appBuildID);
  const base = releases+'download/v'+version+'/';
  const link = base+'PaperBridge-'+version+'.xpi';
  const abort = new (h.Zotero.getMainWindow().AbortController)();
  const timer = h.setTimeout(()=>abort.abort(),20000);
  try {
    const res = await fetch(base+'updates.json',{
      redirect:'follow',cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer',signal:abort.signal,
    });
    if (!res.ok || !trustedReleaseHost(res.url)) {
      await res.body?.cancel().catch(()=>{});
      throw Error('unpublished');
    }
    const reader = res.body?.getReader();
    if (!reader) throw Error('release_empty');
    let text = '', size = 0;
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if ((size += chunk.value.byteLength)>16384) throw Error('release_size');
        text += decoder.decode(chunk.value,{stream:true});
      }
    } finally { await reader.cancel().catch(()=>{}); }
    const feed = JSON.parse(text+decoder.decode());
    const updates = feed?.addons?.[ID]?.updates;
    const info = updates?.[0], app = info?.applications?.zotero;
    if (!Array.isArray(updates) || updates.length!==1 || info?.version!==version ||
        info?.update_link!==link || typeof info?.update_hash!=='string' ||
        !/^sha256:[a-f0-9]{64}$/.test(info.update_hash) ||
        app?.strict_min_version!==h.Zotero.version || app?.strict_max_version!==h.Zotero.version)
      throw Error('unverified_release');
    return {version,link,hash:info.update_hash as string};
  } finally { h.clearTimeout(timer); }
}

// Before a rule can interrupt anyone, prove the pinned asset itself is
// downloadable. Do this on the owner's desktop only, never on the VPS.
export async function verifyPublishedPackage(h:Host,version:string) {
  const {link,hash}=await releaseInfo(h,version);
  const win=h.Zotero.getMainWindow();
  const controller=new win.AbortController();
  const timer=h.setTimeout(()=>controller.abort(),45000);
  try {
    const res=await fetch(link,{credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',
      redirect:'follow',signal:controller.signal});
    const limit=8*1024*1024;
    if (!res.ok || !trustedReleaseHost(res.url) || Number(res.headers.get('Content-Length'))>limit) {
      await res.body?.cancel().catch(()=>{});
      throw Error('missing_asset');
    }
    const reader=res.body?.getReader();
    if (!reader) throw Error('empty_asset');
    const chunks:Uint8Array[]=[];
    let length=0;
    try {
      for (;;) {
        const {value,done}=await reader.read();
        if (done) break;
        if ((length+=value.byteLength)>limit) throw Error('asset_size');
        chunks.push(value);
      }
    } finally {await reader.cancel().catch(()=>{});}
    if (!length) throw Error('empty_asset');
    const data=new win.Uint8Array(length);
    let offset=0;
    for (const part of chunks) {data.set(part,offset);offset+=part.byteLength;}
    const digest=await win.crypto.subtle.digest('SHA-256',data);
    const actual=Array.from(new win.Uint8Array(digest) as Uint8Array,n=>n.toString(16).padStart(2,'0')).join('');
    if ('sha256:'+actual!==hash) throw Error('asset_mismatch');
  } finally { h.clearTimeout(timer); }
}

// Invoked only by the member's upgrade button. Let Zotero download and
// verify the bytes. Validate the actual add-on before its installer runs,
// including after an account change, window close or superseding policy.
export async function updateForGroup(h: Host, win: any, notice: UpdateNotice, live: () => boolean) {
  const active = () => live() && !win.closed;
  if (!active() || pending.has(h)) return '已有更新正在进行。';
  pending.add(h);
  try {
    if (!stableVersion(h.pluginVersion) || !stableVersion(notice.minimum) ||
        meets(h.pluginVersion,notice.minimum)) return '请重新检查群组要求。';
    const {AddonManager: manager} = h.ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
    const addon = await manager.getAddonByID(ID);
    const allowed = () => active() && addon?.isActive && addon.id===ID && addon.version===h.pluginVersion &&
      addon.updateURL===channel && manager.checkUpdateSecurity && manager.updateEnabled;
    if (!allowed()) return '请在「工具 → 插件」中更新 PaperBridge，或向管理员索取新版安装包。';
    const {version,link,hash} = await releaseInfo(h,notice.minimum);
    if (!allowed()) return '';
    const install = await manager.getInstallForURL(link,{
      hash,version,name:'PaperBridge',type:'extension',isUserRequestedUpdate:true,
      promptHandler: async (info:any)=>{
        const replacement = info?.addon;
        if (!allowed() || info?.existingAddon?.id!==ID || info.existingAddon.version!==h.pluginVersion ||
            replacement?.id!==ID || replacement.version!==version || replacement.type!==addon.type ||
            replacement.updateURL!==channel || !replacement.isCompatible || replacement.appDisabled ||
            info.install?.sourceURI?.spec!==link || info.install?.error)
          throw Error('unverified_update');
      },
    });
    if (!allowed() || install?.sourceURI?.spec!==link || typeof install.install!=='function')
      throw Error('unexpected_install');
    await install.install();
    return '请等待 Zotero 启用新版插件。若仍显示旧版本，请在插件管理器查看状态。';
  } catch {
    return '未能完成更新。请确认能连接 GitHub，或向管理员索取兼容的安装包，在「工具 → 插件」中安装后重试。';
  } finally {
    pending.delete(h);
  }
}


export function notifyUpdate(h: Host, notice: UpdateNotice) {
  if (!h.Zotero.ProgressWindow) return;
  try {
    const tip = new h.Zotero.ProgressWindow({closeOnClick:true});
    tip.changeHeadline(notice.kind === 'required' ? 'PaperBridge · 需要更新' : 'PaperBridge · 更新提醒');
    tip.addDescription(noticeText(notice));
    tip.show();
    tip.startCloseTimer(20000);
  } catch { /* The toolbar remains available if notifications are disabled. */ }
}

export function addUpdateAction(h: Host, win: any, menu: any) {
  const action = win.document.createXULElement('menuitem');
  action.id = 'paperbridge-updates';
  action.setAttribute('label', LABEL);
  action.addEventListener('command', async () => {
    if (action.disabled) return;
    action.setAttribute('disabled', 'true');
    action.setAttribute('label', '正在检查 PaperBridge 更新…');
    try {
      const message = await checkVersion(h);
      if (action.isConnected && !win.closed) h.Services.prompt.alert(win, 'PaperBridge · 更新与兼容性', message);
    } finally {
      action.removeAttribute('disabled');
      action.setAttribute('label', LABEL);
    }
  });
  menu.appendChild(action);
}
