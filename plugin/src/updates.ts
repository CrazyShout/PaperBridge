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
