import { GateError } from '../../shared/model.ts';
import type { Host } from './host.ts';
import { HostIssue } from './compatibility.ts';
import { addUpdateAction } from './updates.ts';

const areas = {
  storage: '群组文件同步', reader: '阅读器和批注', files: '本地文件',
  account: '账号和配置', library: '文库条目', window: '主窗口',
};

// A missing host hook must not silently leave part of a controller running.
// This UI has no access to the binding, device keys, relay or transfer queue.
export function recovery(h: Host, error: unknown) {
  if (!(error instanceof GateError) ||
      !['host_hook_unavailable', 'unsupported_build'].includes(error.code)) return;
  const cause = error instanceof HostIssue ? areas[error.section] + '接口不可用' :
    error.code === 'unsupported_build' ? '当前 Zotero 版本或系统不受支持' : '无法连接到 Zotero 接口';
  const issue = '兼容性受限 · ' + cause +
    '。PaperBridge 未接管群组文件。请暂停修改共享附件，保留文库和原有配置，在「工具 → 插件」检查更新。';
  const windows = new Map<any, any[]>();
  let live = true;
  const detachWindow = (win: any) => {
    for (const node of windows.get(win) ?? []) node.remove();
    windows.delete(win);
  };
  return {
    updateIdle: () => live,
    attachWindow(win: any) {
      if (!live || win.closed || windows.has(win)) return;
      const doc = win.document;
      const hosts = doc?.getElementById?.('menu_ToolsPopup');
      const bar = doc?.getElementById?.('zotero-tabs-toolbar');
      const nodes: any[] = [];
      const manage = () => {
        if (!live || win.closed) return;
        if (typeof win.ZoteroStandalone?.openAddonsWindow === 'function')
          win.ZoteroStandalone.openAddonsWindow();
        else h.Services.prompt.alert(win, 'PaperBridge', issue);
      };
      if (hosts && doc.createXULElement) {
        const menu = doc.createXULElement('menu');
        menu.id = 'paperbridge-menu';
        menu.setAttribute('label', 'PaperBridge · 兼容性受限');
        const popup = doc.createXULElement('menupopup');
        addUpdateAction(h, win, popup, issue);
        const plugins = doc.createXULElement('menuitem');
        plugins.id = 'paperbridge-plugins';
        plugins.setAttribute('label', '打开插件管理器…');
        plugins.addEventListener('command', manage);
        popup.appendChild(plugins);
        menu.appendChild(popup);
        hosts.appendChild(menu);
        nodes.push(menu);
      }
      if (bar && doc.createElementNS) {
        const action = doc.createElementNS('http://www.w3.org/1999/xhtml', 'button');
        action.id = 'paperbridge-recovery';
        action.type = 'button';
        action.textContent = 'PaperBridge · 检查兼容更新';
        action.title = issue;
        action.style.cssText = 'font:inherit;cursor:pointer;margin-inline:6px;-moz-window-dragging:no-drag';
        action.addEventListener('click', manage);
        bar.appendChild(action);
        nodes.push(action);
      }
      if (nodes.length) windows.set(win,nodes);
    },
    detachWindow,
    async stop() {
      live = false;
      for (const win of windows.keys()) detachWindow(win);
    },
  };
}
