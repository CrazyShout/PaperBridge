import { activeFloor, meets, parseVersionList, releaseChoices, stableVersion, type UpdateNotice } from './client-version.ts';
import type { LoadGaps } from './gaps.ts';
import { healthLabel, reminderLabel, reminderText } from './update-health.ts';
import { verifyPublishedPackage, updateForGroup } from './updates.ts';
import { suggestedContact, verificationText, parseVerification, type GroupChoice } from './join.ts';
import { usageView, date, bytes } from './usage.ts';
import { parsePolicy, policyModes } from './policy.ts';
import { GateError } from '../../shared/model.ts';
import { names, roles, validForm, type Contact, type Role, type Application } from './applications.ts';
import type { Host } from './host.ts';
import type { ServerProfile } from './invitation.ts';
import { describeError } from './status.ts';
import type { Transport } from './transport.ts';

const NS = 'http://www.w3.org/1999/xhtml';
export const stateLabel: Record<string, string> = {
  sending: '提交待确认',
  pending: '等待审批',
  approved: '已通过，正在核验设备',
  expired: '申请已过期',
  rejected: '申请已拒绝',
  cancelled: '申请已取消',
  revoked: '授权已撤销',
};
const info: Record<Role, string> = {
  reader: '按需下载并阅读组内附件。',
  member: '下载附件，按群组策略自动上传新增附件，也可手动发布。',
  admin: '下载和发布附件，管理同步策略，审批普通成员和撤销普通设备。',
};
function layout(win: any, title: string, subtitle: string, size: number, onClose: () => void) {
  const doc = win.document;
  const el = (parent: any, tag: string, text = '', css = '') => {
    const element = doc.createElementNS(NS, tag);
    element.style.cssText = 'box-sizing:border-box;font-family:inherit;' + css;
    if (text) element.textContent = text;
    parent.appendChild(element);
    return element;
  };
  win.document.getElementById('paperbridge-panel')?.dispatchEvent(new win.Event('pb-close'));
  const previous = doc.activeElement;
  const shade = el(
    doc.documentElement,
    'div',
    '',
    'position:fixed;inset:0;display:flex;z-index:2147483645;align-items:center;justify-content:center;background:rgba(6,20,41,.4);text-align:left;color-scheme:light;font:14px/1.55 system-ui,sans-serif;color:#182e4c',
  );
  shade.id = 'paperbridge-panel';
  const panel = el(
    shade,
    'section',
    '',
    'width:' +
      size +
      'px;max-width:94vw;max-height:88vh;overflow:auto;display:block;padding:24px 26px;background:#fff;border-radius:15px;box-shadow:0 22px 60px #051b3538;user-select:text;',
  );
  // Zotero sets native form-control margins and fixed button heights.
  // Scope the reset to setup dialogs so labels stay centered on both platforms.
  const styles = el(shade,'style');
  styles.textContent = `
    #paperbridge-panel section:not(.pb-admin) :is(button,input,select) {
      box-sizing:border-box;min-width:0;margin:0;text-indent:0;text-transform:none;
      font-family:inherit;line-height:20px;font-size:14px;letter-spacing:normal
    }
    #paperbridge-panel section:not(.pb-admin) input {display:block;user-select:text}
    #paperbridge-panel section:not(.pb-admin) button {
      display:inline-flex;justify-content:center;align-items:center;min-height:38px;height:auto;
      text-align:center;white-space:normal;border-radius:6px
    }
    #paperbridge-panel section:not(.pb-admin) button:hover {filter:brightness(.95)}
    #paperbridge-panel section:not(.pb-admin) :is(button,input,select):focus-visible {
      outline:2px solid #3677ed;outline-offset:2px
    }
    #paperbridge-panel section:not(.pb-admin) label {min-width:0;max-width:100%;margin-inline:0}
  `;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-label', title);
  const row = (p: any) => el(p, 'div', '', 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;');
  const top = row(panel);
  el(top, 'strong', 'PaperBridge', 'color:#174aa6;font-size:14px;flex:1;letter-spacing:.2px;');
  const button = (p: any, t: string, fn: () => void, style = '') => {
    const b = el(
      p,
      'button',
      t,
      'appearance:none;cursor:pointer;font-weight:600;padding:8px 13px;font-size:13px;border-radius:7px;color:#16345a;border:1px solid #d1ddea;background:#f5f9fe;' +
        style,
    );
    b.type = 'button';
    b.addEventListener('click', fn);
    return b;
  };
  const close = () => {
    if (shade.isConnected) {
      shade.remove();
      onClose();
      if (previous?.isConnected) previous.focus?.();
    }
  };
  shade.addEventListener('pb-close', close);
  shade.addEventListener('keydown', (e: any) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
    if (e.key === 'Tab') {
      const controls = Array.from(
        panel.querySelectorAll('input:not([disabled]),select:not([disabled]),button:not([disabled])'),
      ) as any[];
      const visible = controls.filter(n=>n.getClientRects().length);
      const first = visible[0],
        last = visible.at(-1);
      if (e.shiftKey && doc.activeElement === first) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && doc.activeElement === last) {
        e.preventDefault();
        first?.focus();
      }
    }
  });
  const done = button(top, '关闭', close, 'border:none;background:#fff;color:#51657c;padding:0 4px;min-height:28px;');
  const heading = el(panel, 'h2', title, 'font-size:23px;letter-spacing:-.4px;margin:10px 0 5px;color:#102e55;');
  const muted = (p: any, t: string) =>
    el(p, 'div', t, 'font-size:13px;line-height:1.6;color:#536782;overflow-wrap:anywhere;');
  if (subtitle) muted(panel, subtitle);
  const body = el(panel, 'div', '', 'margin:16px 0 0;display:block;');
  const message = el(
    panel,
    'div',
    '',
    'white-space:pre-wrap;color:#993611;font-size:13px;overflow-wrap:anywhere;',
  );
  message.setAttribute('role', 'status');
  const warn = (s: string) => {
    message.style.marginTop = s && !panel.classList.contains('pb-admin') ? '12px' : '0';
    message.textContent = s;
  };
  const field = (parent: any, label: string, kind: string, max = 80) => {
    const box = el(
      parent,
      'label',
      '',
      'display:block;margin:12px 0;flex:1;min-width:135px;font-size:13px;font-weight:600;',
    );
    el(box, 'span', label, 'display:block;margin-bottom:5px;');
    const node = el(
      box,
      kind === 'select' ? 'select' : 'input',
      '',
      'box-sizing:border-box;width:100%;height:36px;font-size:14px;padding:6px 10px;border:1px solid #b7c8dd;border-radius:7px;background:#fff;color:#172f50;user-select:text;',
    );
    if (kind !== 'select') {
      node.type = kind;
      node.maxLength = max;
      node.autocomplete = 'off';
    }
    return node;
  };
  const choose = (parent: any, t: string, options: readonly Role[], selected: Role) => {
    const select = field(parent, t, 'select');
    for (const role of options) el(select, 'option', names[role]).value = role;
    select.value = selected;
    return select;
  };
  const primary = 'background:#174fae;color:white;border-color:#174fae;';
  done.focus();
  return { el, row, body, field, button, choose, close, warn, muted, primary, shade, top, heading, panel, done, message };
}

// Closing the dialog only returns to Zotero. It never releases the group
// transfer gate. Reopen it on the next cloud operation until a live check
// succeeds with a compliant build or the owner withdraws the rule.
export function upgradePanel(win:any, h:Host, notice:UpdateNotice, live:()=>boolean) {
  if (!live() || win.closed || !win.document?.createElementNS) return;
  const old = win.document.getElementById('paperbridge-panel');
  if (old?.getAttribute('data-upgrade') === notice.kind + '/' + notice.minimum) return;
  const mandatory = notice.kind === 'required';
  const title = mandatory ? '需要升级 PaperBridge' : '有新的群组版本';
  const ui = layout(win,title,'',452,()=>{});
  const {body,el,button,muted} = ui;
  ui.shade.setAttribute('data-upgrade',notice.kind + '/' + notice.minimum);
  ui.panel.style.cssText += 'box-sizing:border-box;padding:22px clamp(16px, 3vw, 26px);overflow-wrap:anywhere';
  ui.done.textContent = mandatory ? '返回 Zotero' : '关闭';
  if (mandatory) ui.done.title = '离开本窗口，群组云端传输仍保持暂停';
  const from = stableVersion(h.pluginVersion) ? h.pluginVersion : '旧版';
  const target = stableVersion(notice.minimum) ? notice.minimum : '';
  el(body,'div','当前 '+from+(target?'　→　'+target:''),
    'font-size:16px;font-weight:650;color:#1549aa;background:#eef4ff;padding:13px 16px;border-radius:7px');
  el(body,'div',mandatory ? '本组要求使用新版。升级并通过连接检查后，才能继续上传和下载。'
    : notice.kind==='scheduled' ? '请在 '+new Date(notice.deadline!).toLocaleString()+' 前升级，届时旧版将暂停本组的云端传输。'
    : '本次升级可选。你可以继续使用当前版本。',
    'font-size:15px;line-height:1.65;margin:15px 0 8px;color:#152741');
  muted(body,'已下载的附件和待办会保留，个人文库可继续使用。已授权设备无需重新申请。');
  const ok=()=>ui.shade.isConnected && !win.closed && live();
  const action = button(body, target ? '立即升级' : '打开插件管理器', async ()=>{
    if (!ok() || action.disabled) return;
    if (!target) {
      const manager = win.document.getElementById('menu_addons');
      if (manager) manager.dispatchEvent(new win.Event('command'));
      else ui.warn('请在「工具 → 插件」中更新 PaperBridge。');
      return;
    }
    action.disabled=true;
    action.textContent='正在核验并安装…';
    ui.warn('');
    try {
      const message=await updateForGroup(h,win,notice,ok);
      if (ok() && message) ui.warn(message);
    } finally {
      if (ok()) {
        action.disabled=false;
        action.textContent='重试升级';
      }
    }
  },ui.primary+'width:100%;margin:18px 0 8px;');
  action.id='paperbridge-upgrade-now';
  muted(body,target ? '由 Zotero 从 PaperBridge 的 GitHub 正式发布页安装。' : '请在插件管理器中检查更新。');
  action.focus();
}


export function chooseGroup(win: any, choices: GroupChoice[]): Promise<GroupChoice | undefined> {
  return new Promise((resolve) => {
    const ui = layout(win, '选择群组', '只列出已加入且支持 PaperBridge 的群组。本机一次连接一个群组。', 476, () => resolve(undefined));
    ui.body.id = 'paperbridge-choices';
    for (const choice of choices) {
      const pick = ui.button(ui.body, '', () => {
        if (!ui.shade.isConnected) return;
        resolve(choice);
        ui.close();
      }, 'display:grid;grid-template-columns:minmax(0,1fr);height:auto!important;min-height:72px;max-height:none!important;align-items:center;text-align:left;width:100%;padding:12px 14px;margin:8px 0;background:white;');
      pick.setAttribute('data-group', choice.groupId);
      ui.el(pick, 'span', choice.name, 'display:block;font-size:16px;line-height:23px;overflow-wrap:anywhere;');
      ui.el(pick, 'span', '群组 ' + choice.groupId + ' · ' + (choice.server?.origin ?? '需要管理员提供的设置'),
        'display:block;color:#536782;font-size:12px;font-weight:400;overflow-wrap:anywhere;');
    }
    ui.muted(ui.body, '没有看到目标群组？先在 Zotero 同步，或通过工具菜单导入管理员提供的设置。');
  });
}

export function requestForm(
  win: any,
  server: ServerProfile,
  lib: any,
  userId: string,
  users?: any,
): Promise<Contact | undefined> {
  return new Promise((resolve) => {
    const ui = layout(win, '加入 ' + lib.name, '确认你的资料，交给管理员审核。', 464, () =>
      resolve(undefined),
    );
    const { el, body, field, choose, muted, button } = ui;
    ui.heading.style.overflowWrap = 'anywhere';
    const site = el(
      body,
      'div',
      '',
      'border-radius:9px;background:#edf4fe;padding:11px 14px;overflow-wrap:anywhere;',
    );
    el(site, 'strong', 'Zotero ID ' + userId + '　·　群组 ' + server.groupId, 'display:block;color:#174a98;');
    muted(site, 'OpenList　' + server.origin);
    const name = field(body, '姓名', 'text'),
      email = field(body, '联系邮箱', 'email', 200);
    const defaults = suggestedContact(users);
    name.value = defaults.name;
    email.value = defaults.email;
    name.placeholder = '管理员认识的姓名';
    email.placeholder = '你的联系邮箱';
    const rolesRow = ui.row(body);
    rolesRow.style.marginTop = '14px';
    el(rolesRow,'span','组员 · 可上传和下载','flex:1;min-width:128px;font-weight:600;');
    const role = choose(body, '申请身份', roles, 'member');
    const explanation = muted(body, info.member);
    role.parentElement.style.display = explanation.style.display = 'none';
    button(rolesRow,'更改身份',()=>{
      rolesRow.style.display = 'none';
      role.parentElement.style.display = explanation.style.display = 'block';
      role.focus();
    },'padding:4px 8px;font-size:12px;min-height:30px;');
    role.addEventListener('change', () => {
      explanation.textContent = info[role.value as Role];
    });
    el(
      body,
      'p',
      '请核对群组与服务器地址。提交后管理员可见上方资料，授权后可查看设备连接、目录同步与传输汇总，不记录阅读明细。',
      'font-size:13px;color:#536782;margin:15px 0 16px;',
    );
    const buttons = ui.row(body);
    buttons.style.justifyContent = 'flex-end';
    button(buttons, '取消', ui.close);
    const submit = button(
      buttons,
      '提交申请',
      () => {
        const form = { name: name.value.trim(), email: email.value.trim(), requested: role.value };
        try {
          validForm(form);
        } catch {
          const badName = !form.name || /[\p{C}<>]/u.test(form.name);
          ui.warn(badName ? '请填写姓名，去掉特殊符号。' : '请检查联系邮箱，例如 name@example.org。');
          (badName ? name : email).focus();
          return;
        }
        resolve(form);
        ui.close();
      },
      ui.primary,
    );
    if (!name.value) name.focus();
    else if (!email.value) email.focus();
    else ui.done.focus();
    submit.id = 'paperbridge-submit';
  });
}
export function progressPanel(win: any, h: Host, app: Application, action: (cancel: boolean) => void) {
  const status = app.current;
  if (!status) return;
  const ui = layout(
    win,
    stateLabel[status.status] || '申请进度',
    '群组 ' + status.group + ' · ' + names[status.role],
    474,
    () => {},
  );
  const { body, el, muted, button } = ui;
  if (!app.pending) {
    muted(body, '本机未获得授权。需要重新申请时，请关闭窗口，点击顶部的群组按钮。');
    return;
  }
  if (status.status === 'approved') {
    muted(body, '管理员已通过。联网后会自动连接，完成前请先别添加附件。');
    button(body, '立即连接', () => {ui.close();action(false);}, ui.primary+'margin-top:16px;');
    return;
  }
  el(body, 'div', '把核对信息私发给管理员', 'font-weight:600;color:#375779;');
  const code = el(
    body,
    'input',
    '',
    'font:600 22px/28px monospace;color:#124589;border:0;height:52px;padding:10px 6px;background:#f0f6ff;letter-spacing:2px;text-align:center;width:100%;margin:8px 0 12px;border-radius:8px;',
  );
  code.readOnly = true;
  code.value = status.code;
  code.setAttribute('aria-label', '设备核对码');
  code.addEventListener('click', () => code.select());
  muted(body, 'Zotero ID ' + status.userId + ' · 设备 ' + status.device);
  const copy = button(body,'复制核对信息',()=>{
    if (!ui.shade.isConnected || app.current?.device !== status.device ||
        app.current?.code !== status.code || !app.pending) {
      ui.close();
      return;
    }
    try {
      h.Zotero.Utilities.Internal.copyTextToClipboard(verificationText(status));
      copy.textContent = '已复制，去私聊粘贴';
      ui.warn('');
    } catch {
      code.focus();code.select();
      ui.warn('复制失败。请手动复制核对码，并附上方 Zotero ID 私发给管理员。');
    }
  },ui.primary+'width:100%;margin:14px 0 10px;');
  copy.id='paperbridge-copy';
  muted(body, '请勿发到群里。可关闭此窗口，插件会自动检查审批结果。等待较久时可点「刷新进度」。申请保留 7 天。');
  const buttons = ui.row(body);
  buttons.style.marginTop = '18px';
  buttons.style.justifyContent = 'flex-end';
  button(buttons, '撤回申请', () => {
    if (!h.Services.prompt.confirm(win, 'PaperBridge', '撤回本机的入组申请？撤回后需要重新申请。')) return;
    ui.close();
    action(true);
  });
  button(
    buttons,
    status.submitted ? '刷新进度' : '重试提交',
    () => {
      ui.close();
      action(false);
    },
    status.submitted ? '' : ui.primary,
  );
}
export async function uploadsPanel(win:any, h:Host, transport:Transport, group:string, live:()=>boolean) {
  const ui = layout(win,'群组上传记录','最近发布的排在前面，时间按本机时区显示。',680,()=>{});
  ui.shade.setAttribute('data-uploads','1');
  ui.panel.style.boxSizing = 'border-box';
  ui.panel.style.overflowWrap = 'anywhere';
  ui.panel.style.padding = '20px clamp(14px, 3vw, 26px)';
  ui.body.setAttribute('aria-live', 'polite');
  const {el,body,button,muted} = ui;
  const z = h.Zotero, lib = z.Groups.getLibraryIDFromGroupID(Number(group));
  const ok = () => ui.shade.isConnected && live() && lib === z.Groups.getLibraryIDFromGroupID(Number(group));
  const previous:number[] = [];
  let busy = false;
  async function load(before:number) {
    if (!ok() || busy) return;
    busy = true;
    ui.warn('');
    body.replaceChildren();
    muted(body,'正在检查群组权限…');
    try {
      const page = await transport.uploads(group,before);
      if (!ok()) return;
      const list = win.document.createDocumentFragment();
      const top = ui.row(list);
      el(top,'strong',(z.Libraries.get(lib)?.name || '群组 ' + group) + ' · 第 ' +
        (previous.length + 1) + ' 页','flex:1;min-width:116px;color:#415472;font-size:13px;');
      if (previous.length) button(top,'上一页',()=>void load(previous.pop()!));
      button(top,'刷新',()=>{ previous.length=0; void load(0); });
      if (!page.uploads.length) muted(list,page.next ? '本页没有可见的附件。' : '没有更多可见的上传记录。');
      for (const row of page.uploads) {
        const item = await z.Items.getByLibraryAndKeyAsync(lib,row.attachmentKey);
        if (!ok()) return;
        const local = item && item.libraryID === lib && !item.deleted && !item.parentItem?.deleted ? item : null;
        const title = local?.parentItem?.getField?.('title') || local?.getField?.('title') ||
          local?.attachmentFilename || '附件 ' + row.attachmentKey;
        const type = row.mimeType.split('/')[1].toUpperCase();
        const card = el(list,'article','',
          'border-top:1px solid #dde4ee;padding:15px 0;display:grid;gap:6px;overflow-wrap:anywhere;');
        const rowTop = ui.row(card);
        let name = '';
        try {
          name = row.userId === String(z.Users.getCurrentUserID()) ? '我' :
            z.Users.getName?.(Number(row.userId)) || '';
        } catch { /* ID remains authoritative. */ }
        el(rowTop,'strong',(name ? name+' · ' : '')+'Zotero ID '+row.userId,
          'flex:1;min-width:125px;font-size:13px;color:#164aa0;');
        const stamp = muted(rowTop,row.at ? date(row.at,Date.now()) : '时间未记录');
        if (row.at) stamp.title = new Date(row.at).toLocaleString();
        el(card,'strong',title,'font-size:15px;line-height:1.45;color:#15253f;');
        const footer = ui.row(card);
        const label = local?.attachmentFilename || (local ? '附件 '+row.attachmentKey : '待同步到本机');
        muted(footer,type+' · '+bytes(row.sizeBytes)+' · '+label).style.flex='1';
        if (local && win.ZoteroPane?.selectItem) button(footer,'定位',()=>{
          if (!ok() || local.deleted || local.parentItem?.deleted || local.libraryID !== lib) return;
          ui.close();
          void Promise.resolve(win.ZoteroPane.selectItem(local.id)).catch(()=>{});
        });
      }
      if (page.next !== null) {
        const next = page.next;
        button(list,'下一页',()=>{ previous.push(before); void load(next); },ui.primary);
      }
      if (!ok()) return;
      body.replaceChildren(list);
      ui.panel.scrollTop = 0;
    } catch (e) {
      if (ok()) {
        body.replaceChildren();
        ui.warn(describeError(e instanceof GateError ? e.code : 'operation_failed'));
        button(body,'重试',()=>void load(before));
      }
    } finally { busy = false; }
  }
  await load(0);
}

export async function managePanel(
  win: any,
  h: Host,
  transport: Transport,
  live: () => boolean,
  refresh: () => void,
  loadGaps?:LoadGaps,
) {
  const ui = layout(win, '成员管理', '', 708, () => {});
  const { body, el, button } = ui;
  const { panel, heading, top } = ui;
  panel.className = 'pb-admin';
  panel.style.cssText = 'box-sizing:border-box;display:block;position:relative;overflow:auto;width:708px;max-width:94vw;max-height:90vh;container-type:inline-size;background:#fff;color:#121e33;box-shadow:0 24px 80px #03153138;border-radius:10px;user-select:text;line-height:1.5;';
  // A namespaced style element is removed together with the dialog on shutdown.
  const css = el(ui.shade, 'style');
  css.textContent = `
    #paperbridge-panel .pb-admin {--ink:#142037;--sub:#526175;--line:#dae1eb;--blue:#1456cd;--gutter:28px}
    #paperbridge-panel .pb-admin * {box-sizing:border-box;min-width:0;font-family:inherit}
    #paperbridge-panel .pb-admin :is(input,button,select) {
      font:inherit;font-size:14px;line-height:20px;text-indent:0;letter-spacing:normal;
      min-height:38px;height:38px;margin:0;border:1px solid #bec9d7;border-radius:5px;
      text-transform:none;background:#fff;color:var(--ink);padding:0 11px;box-shadow:none
    }
    #paperbridge-panel .pb-admin :is(input,select) {display:block;width:100%;min-width:0;max-width:100%;user-select:text}
    #paperbridge-panel .pb-admin select {appearance:none;padding-right:32px;text-overflow:ellipsis;
      background-image:linear-gradient(45deg,transparent 50%,#536173 50%),linear-gradient(135deg,#536173 50%,transparent 50%);
      background-position:calc(100% - 16px) 50%,calc(100% - 11px) 50%;background-size:5px 5px;background-repeat:no-repeat}
    #paperbridge-panel .pb-admin button {appearance:none;display:inline-flex;align-items:center;justify-content:center;
      font-weight:600;font-size:13px;white-space:nowrap;cursor:pointer;padding-inline:16px;user-select:none}
    #paperbridge-panel .pb-admin button:hover {background-color:#f1f5fa}
    #paperbridge-panel .pb-admin button:disabled {opacity:.5;cursor:wait}
    #paperbridge-panel .pb-admin :is(button,input,select):focus-visible {outline:2px solid #3677ed;outline-offset:2px}
    #paperbridge-panel .pb-admin .pb-primary {background:var(--blue);color:white;border-color:var(--blue)}
    #paperbridge-panel .pb-admin .pb-primary:hover {background:#0c409f}
    #paperbridge-panel .pb-admin .pb-danger {color:#a83131;border-color:transparent}
    #paperbridge-panel .pb-admin .pb-danger:hover {background:#fff2ef}
    #paperbridge-panel .pb-admin .pb-header {display:flex;align-items:center;gap:10px;padding:22px var(--gutter) 19px}
    #paperbridge-panel .pb-admin .pb-brand {display:flex;align-items:center;gap:8px;font-weight:700;font-size:14px;letter-spacing:-.3px}
    #paperbridge-panel .pb-admin .pb-heading {font-size:19px;line-height:26px;letter-spacing:0;margin:0;font-weight:680;color:var(--ink)}
    #paperbridge-panel .pb-admin .pb-meta {display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:0 0 0 auto;font-size:12px;color:var(--sub)}
    #paperbridge-panel .pb-admin .pb-id {font-variant-numeric:tabular-nums;letter-spacing:.3px}
    #paperbridge-panel .pb-admin .pb-quiet {border:0;background:transparent;padding:0 6px;color:var(--sub);font-size:13px;height:32px;min-height:32px}
    #paperbridge-panel .pb-admin .pb-close {width:30px;min-width:30px;color:var(--sub);font-size:22px;font-weight:400}
    #paperbridge-panel .pb-admin .pb-nav {display:flex;align-items:center;padding:0 var(--gutter);gap:24px;border-bottom:1px solid var(--line);flex-wrap:wrap}
    #paperbridge-panel .pb-admin .pb-tab {color:var(--sub);gap:7px;border:0;border-bottom:2px solid transparent;border-radius:0;
      height:46px;padding:0 0 2px;font-size:14px;background:none}
    #paperbridge-panel .pb-admin .pb-tab[aria-pressed=true] {color:var(--blue);border-color:var(--blue)}
    #paperbridge-panel .pb-admin .pb-count {font:600 12px/18px system-ui;min-width:18px;border-radius:4px;text-align:center;padding:0 5px;background:#edf1f6}
    #paperbridge-panel .pb-admin [aria-pressed=true] .pb-count {background:#eaf1ff}
    #paperbridge-panel .pb-admin .pb-reload {margin-left:4px}
    #paperbridge-panel .pb-admin .pb-content {padding:0 var(--gutter) 6px}
    #paperbridge-panel .pb-admin .pb-hint {font-size:13px;line-height:1.6;color:var(--sub);overflow-wrap:anywhere}
    #paperbridge-panel .pb-admin .pb-member {padding:21px 0}
    #paperbridge-panel .pb-admin .pb-version-head {display:flex;align-items:baseline;flex-wrap:wrap;gap:6px 12px;margin:21px 0 12px}
    #paperbridge-panel .pb-admin .pb-version-head strong {font-size:21px;font-weight:660;font-variant-numeric:tabular-nums}
    #paperbridge-panel .pb-admin .pb-version-head .pb-hint:last-child {margin-left:auto}
    #paperbridge-panel .pb-admin .pb-rules {border-top:1px solid var(--line);max-height:142px;overflow-y:auto;margin-bottom:13px}
    #paperbridge-panel .pb-admin .pb-rule {display:flex;align-items:baseline;gap:8px 24px;flex-wrap:wrap;font-variant-numeric:tabular-nums;
      font-size:14px;padding:9px 0;border-bottom:1px solid var(--line)}
    #paperbridge-panel .pb-admin .pb-impact {padding:12px 15px;margin-bottom:12px;background:#f1f5fc;border-radius:6px;
      color:#233e69;font-size:14px;line-height:1.6;overflow-wrap:anywhere}
    #paperbridge-panel .pb-admin .pb-version-low {color:#9e4214;font-weight:600}
    #paperbridge-panel .pb-admin select:disabled {opacity:.55}
    #paperbridge-panel .pb-admin .pb-primary:disabled {opacity:.6;cursor:default}
    #paperbridge-panel .pb-admin .pb-matched {box-shadow:inset 3px 0 #1456cd;padding-inline-start:12px}
    #paperbridge-panel .pb-admin .pb-member+.pb-member {border-top:1px solid var(--line)}
    #paperbridge-panel .pb-admin .pb-summary {display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:14px}
    #paperbridge-panel .pb-admin .pb-person {display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 12px}
    #paperbridge-panel .pb-admin .pb-person strong {font-size:16px;font-weight:680;line-height:24px;overflow-wrap:anywhere}
    #paperbridge-panel .pb-admin .pb-stamp {display:flex;gap:4px 17px;flex-wrap:wrap;margin-top:6px;font-size:12px;line-height:18px;color:var(--sub);font-variant-numeric:tabular-nums}
    #paperbridge-panel .pb-admin .pb-role {font-size:13px;font-weight:600;color:#164aa0;white-space:nowrap}
    #paperbridge-panel .pb-admin .pb-actions {display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.38fr) auto;align-items:end;gap:14px;margin-top:16px}
    #paperbridge-panel .pb-admin .pb-actions label,#paperbridge-panel .pb-admin .pb-options label {display:block;min-width:0;line-height:18px;font-size:13px;color:#33445c;font-weight:600;margin:0}
    #paperbridge-panel .pb-admin label>span {display:block;margin:0 0 7px;line-height:18px}
    #paperbridge-panel .pb-admin .pb-actions input {font-family:ui-monospace,monospace;letter-spacing:1px}
    #paperbridge-panel .pb-admin .pb-buttons {display:flex;gap:6px;align-items:center;justify-content:flex-end}
    #paperbridge-panel .pb-admin .pb-buttons button {min-width:72px}
    #paperbridge-panel .pb-admin .pb-options {display:grid;grid-template-columns:1fr 1fr;gap:18px 16px;align-items:end;margin:24px 0 17px}
    #paperbridge-panel .pb-admin .pb-options label:first-child {grid-column:1 / -1}
    #paperbridge-panel .pb-admin .pb-footer {display:flex;gap:14px;justify-content:space-between;align-items:center;margin-top:22px;border-top:1px solid var(--line);padding:18px 0 13px}
    #paperbridge-panel .pb-admin .pb-empty {display:grid;justify-items:center;text-align:center;gap:8px;padding:46px 0 52px}
    #paperbridge-panel .pb-admin .pb-empty strong {font-size:17px;line-height:24px}
    #paperbridge-panel .pb-admin .pb-warning:not(:empty) {position:sticky;bottom:0;background:#fff3eb;color:#923710;padding:12px var(--gutter);font-size:13px;line-height:20px}
    #paperbridge-panel .pb-admin .pb-device {padding:19px 0 18px}
    #paperbridge-panel .pb-admin .pb-device .pb-person {gap:2px 10px}
    #paperbridge-panel .pb-admin .pb-device .pb-role {font-size:12px;font-weight:600;color:#265285}
    #paperbridge-panel .pb-admin .pb-device-meta {display:flex;flex-wrap:wrap;align-items:baseline;gap:3px 16px;
      margin-top:5px;font-size:12px;line-height:18px;color:var(--sub);font-variant-numeric:tabular-nums}
    #paperbridge-panel .pb-admin .pb-presence {font-weight:600}
    #paperbridge-panel .pb-admin .pb-presence::before {content:"";display:inline-block;
      width:7px;height:7px;margin:0 6px 2px 0;border-radius:50%;background:#8996a8}
    #paperbridge-panel .pb-admin .pb-live {color:#006c54}
    #paperbridge-panel .pb-admin .pb-live::before {background:currentColor}
    #paperbridge-panel .pb-admin .pb-disclosure {padding:0 8px;gap:8px;border-color:transparent;
      height:32px;min-height:32px;background:transparent;color:var(--blue)}
    #paperbridge-panel .pb-admin .pb-disclosure::after {content:"";width:6px;height:6px;
      border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:translateY(-2px) rotate(45deg)}
    #paperbridge-panel .pb-admin .pb-disclosure[aria-expanded=true]::after {transform:translateY(2px) rotate(225deg)}
    #paperbridge-panel .pb-admin .pb-unreported {padding-top:12px;color:var(--sub);font-size:13px}
    #paperbridge-panel .pb-admin .pb-metrics {margin:13px 0 0;padding:13px 16px;display:grid;
      grid-template-columns:1.8fr 1fr .9fr .9fr;gap:12px;background:#f5f8fc;border-radius:7px;
      font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
    #paperbridge-panel .pb-admin .pb-metric {display:grid;align-content:start;gap:2px;color:var(--sub);font-size:12px;line-height:18px}
    #paperbridge-panel .pb-admin .pb-value {font-size:16px;line-height:23px;font-weight:650;color:var(--ink)}
    #paperbridge-panel .pb-admin .pb-current {color:#006c54}
    #paperbridge-panel .pb-admin .pb-current::after {content:"✓";margin-left:5px;font-size:14px}
    #paperbridge-panel .pb-admin .pb-coverage {display:flex;align-items:center;gap:13px}
    #paperbridge-panel .pb-admin .pb-coverage .pb-metric {align-self:start}
    #paperbridge-panel .pb-admin .pb-placeholder {display:grid;place-items:center;flex:none;border-radius:50%;
      width:51px;height:51px;background:#e9eef5;color:#68778a;font-size:19px;font-weight:500}
    #paperbridge-panel .pb-admin .pb-ring {flex:none;width:51px;height:51px;border-radius:50%;display:grid;
      place-items:center;font-size:12px;font-weight:700;color:#154eb4;background:
      radial-gradient(closest-side,#f5f8fc 78%,transparent 81%),conic-gradient(#2064d9 var(--pct),#dfe6f0 0)}
    #paperbridge-panel .pb-admin .pb-failed {color:#9a3412;font-size:13px;line-height:20px;margin-top:9px;overflow-wrap:anywhere}
    #paperbridge-panel .pb-admin .pb-device-details[hidden] {display:none}
    #paperbridge-panel .pb-admin .pb-breakdown {display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);
      margin:14px 0 0;gap:6px 20px;font-size:13px;line-height:20px;overflow-wrap:anywhere;color:var(--sub)}
    #paperbridge-panel .pb-admin .pb-pair {display:grid;align-items:baseline;grid-template-columns:66px minmax(0,1fr);column-gap:8px}
    #paperbridge-panel .pb-admin .pb-pair strong {font-weight:600;color:var(--ink);font-variant-numeric:tabular-nums}
    #paperbridge-panel .pb-admin .pb-explain {grid-column:1/-1;font-size:12px}
    #paperbridge-panel .pb-admin .pb-update-alert {color:#9a3412}
    #paperbridge-panel .pb-admin .pb-update-row {border-top:1px solid var(--line);padding-top:12px}
    #paperbridge-panel .pb-admin .pb-update-action {display:flex;align-items:center;gap:8px 14px;justify-content:space-between;
      flex-wrap:wrap;margin-top:9px}
    #paperbridge-panel .pb-admin .pb-update-action .pb-explain {font-size:12px;line-height:18px;color:var(--sub);
      flex:1 1 220px;min-width:0;overflow-wrap:anywhere}
    #paperbridge-panel .pb-admin .pb-remind {color:var(--blue);font-weight:600;min-height:32px;padding:3px 10px}
    #paperbridge-panel .pb-admin .pb-device-actions {display:flex;justify-content:flex-end;margin:5px 0 -6px}
    #paperbridge-panel .pb-admin .pb-device-actions button {padding-inline:8px;min-height:32px;height:32px}
    #paperbridge-panel .pb-admin .pb-note {color:var(--sub);font-size:12px;line-height:19px;
      border-top:1px solid var(--line);padding:12px 0 10px;overflow-wrap:anywhere}
    #paperbridge-panel .pb-admin .pb-gap-intro {display:flex;align-items:center;gap:18px;padding:21px 0 16px}
    #paperbridge-panel .pb-admin .pb-gap-total {font-size:19px;line-height:26px;font-weight:680;letter-spacing:-.2px;margin-bottom:4px}
    #paperbridge-panel .pb-admin .pb-gap {border-top:1px solid var(--line);padding:17px 0 19px;overflow-wrap:anywhere}
    #paperbridge-panel .pb-admin .pb-gap-meta {display:flex;flex-wrap:wrap;align-items:center;gap:5px 12px;
      color:var(--sub);font-size:12px;font-variant-numeric:tabular-nums}
    #paperbridge-panel .pb-admin .pb-gap-date {margin-left:auto}
    #paperbridge-panel .pb-admin .pb-gap-type {font-size:12px;color:#9a460d;font-weight:700;letter-spacing:.4px}
    #paperbridge-panel .pb-admin .pb-gap-title {margin-top:9px;font-size:16px;line-height:23px;font-weight:650}
    #paperbridge-panel .pb-admin .pb-gap-file {color:var(--sub);line-height:20px;font-size:13px;margin-top:3px;user-select:text}
    #paperbridge-panel .pb-admin .pb-gap-bottom {display:flex;align-items:center;flex-wrap:wrap;gap:9px 12px;
      background:#f5f8fc;border-radius:6px;padding:11px 14px;margin-top:12px}
    #paperbridge-panel .pb-admin .pb-gap-info {flex:1 1 215px;line-height:20px;font-size:13px;overflow-wrap:anywhere}
    #paperbridge-panel .pb-admin .pb-gap-by {color:var(--ink);font-weight:600;user-select:text}
    #paperbridge-panel .pb-admin .pb-gap-reason {color:var(--sub);margin-top:2px}
    #paperbridge-panel .pb-admin .pb-gap-locate {color:var(--blue);height:34px;min-height:34px;padding-inline:12px}
    #paperbridge-panel .pb-admin .pb-gap-pages {display:flex;justify-content:flex-end;gap:14px;margin-bottom:12px}
    @container (max-width: 525px) {
      #paperbridge-panel .pb-admin .pb-nav {row-gap:1px}
      #paperbridge-panel .pb-admin .pb-gap-date {margin-left:0}
      #paperbridge-panel .pb-admin .pb-gap-bottom {padding:10px 11px}
    }
    @container (max-width: 570px) {
      #paperbridge-panel .pb-admin .pb-metrics {grid-template-columns:minmax(0,1.4fr) minmax(0,1fr);padding:12px;gap:12px}
      #paperbridge-panel .pb-admin .pb-header {flex-wrap:wrap;gap:5px 9px;padding:15px 16px 8px}
      #paperbridge-panel .pb-admin .pb-meta {order:4;width:100%;margin:4px 0 0}
      #paperbridge-panel .pb-admin .pb-reload {margin-left:auto}
      #paperbridge-panel .pb-admin .pb-nav {gap:0 14px;padding:0 16px}
      #paperbridge-panel .pb-admin .pb-content {padding-inline:16px}
      #paperbridge-panel .pb-admin .pb-actions {grid-template-columns:1fr 1.2fr;gap:12px}
      #paperbridge-panel .pb-admin .pb-device-meta {gap:3px 10px}
      #paperbridge-panel .pb-admin .pb-coverage {gap:10px}
      #paperbridge-panel .pb-admin .pb-breakdown {grid-template-columns:minmax(0,1fr)}
      #paperbridge-panel .pb-admin .pb-buttons {grid-column:1/-1}
      #paperbridge-panel .pb-admin .pb-footer {flex-wrap:wrap}
    }
    @container (max-width: 410px) {
      #paperbridge-panel .pb-admin .pb-options,#paperbridge-panel .pb-admin .pb-actions {grid-template-columns:minmax(0,1fr)}
      #paperbridge-panel .pb-admin .pb-tab {font-size:13px;gap:4px;height:40px;min-height:40px}
      #paperbridge-panel .pb-admin .pb-brand {gap:5px;font-size:13px}
      #paperbridge-panel .pb-admin .pb-heading {font-size:16px}
      #paperbridge-panel .pb-admin .pb-header {column-gap:6px}
      #paperbridge-panel .pb-admin .pb-reload {padding-inline:3px}
      #paperbridge-panel .pb-admin .pb-count {font-size:11px;min-width:14px;padding:0 3px}
      #paperbridge-panel .pb-admin .pb-nav {gap:0 9px;justify-content:space-between}
      #paperbridge-panel .pb-admin .pb-summary {gap:8px;align-items:start}
      #paperbridge-panel .pb-admin .pb-metrics {grid-template-columns:minmax(0,1fr) minmax(0,1fr)}
      #paperbridge-panel .pb-admin .pb-disclosure {padding:0 5px;gap:6px}
      #paperbridge-panel .pb-admin .pb-coverage {grid-column:1/-1;padding-bottom:10px;border-bottom:1px solid #dce5ef}
      #paperbridge-panel .pb-admin .pb-coverage + .pb-metric {grid-column:1/-1;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
      #paperbridge-panel .pb-admin .pb-device .pb-person .pb-hint {flex-basis:100%}
      #paperbridge-panel .pb-admin .pb-footer .pb-primary {width:100%}
    }
  `;
  const decorate = (node: any, name: string) => {
    node.style.cssText = '';
    node.className = 'pb-' + name;
    return node;
  };
  const block = (parent: any, name: string, text = '') => decorate(el(parent, 'div', text), name);
  const action = (parent: any, title: string, fn: () => void, name: string) =>
    decorate(button(parent, title, fn), name);
  const field = (parent: any, label: string, tag: string, max?: number) => {
    const input = ui.field(parent, label, tag, max);
    for (const n of [input, input.parentNode, input.previousElementSibling]) n.style.cssText = '';
    return input;
  };
  decorate(top, 'header');
  const brand = decorate(top.firstElementChild, 'brand');
  const icon = el(brand, 'img');
  icon.src = h.rootURI + 'icon.png';
  icon.width = icon.height = 23;
  icon.alt = '';
  brand.prepend(icon);
  block(top, 'hint', '/').setAttribute('aria-hidden', 'true');
  top.appendChild(decorate(heading, 'heading'));
  const meta = block(top, 'meta');
  let gapBefore=0;
  const gapPrevious:number[]=[];
  const resetPage=()=>{gapBefore=0;gapPrevious.length=0;};
  const reloadButton = action(top, '刷新', () => {if (!busy) {resetPage();void reload();}}, 'quiet');
  reloadButton.classList.add('pb-reload');
  const close = decorate(ui.done, 'quiet');
  close.classList.add('pb-close');
  close.setAttribute('aria-label','关闭');
  close.title = '关闭';
  close.textContent = '×';
  top.appendChild(close);
  decorate(ui.message, 'warning');
  decorate(body, 'body');

  const ok = () => ui.shade.isConnected && live();
  const expanded = new Set<string>();
  let initial = true, noticeSaved = false, editVersion='';
  let tab = 'pending',
    busy = false,
    version = 0;
  const error = (e: any) => ui.warn(describeError(e instanceof GateError ? e.code : 'operation_failed'));
  async function reload() {
    if (!ok() || busy) return;
    busy = true;
    const current = ++version;
    reloadButton.disabled = true;
    ui.warn('');
    body.replaceChildren();
    block(block(body, 'empty'), 'hint', '正在核对权限…');
    try {
      const list = await transport.manage({ action: 'list' });
      if (!ok() || version !== current) return;
      if (
        !list ||
        !Array.isArray(list.items) ||
        list.groupId !== transport.session?.membership?.groupId ||
        !['owner', 'admin'].includes(list.role)
      )
        throw new GateError('invalid_metadata');
      const all = [...list.items];
      if (list.stats?.version === 1 && list.role === 'owner' && Array.isArray(list.legacy)) {
        for (const d of list.legacy.slice(0,128)) {
          if (!d || !['member','reader'].includes(d.role) || !/^[1-9][0-9]{0,14}$/.test(d.userId)) continue;
          all.push({id:d.id, userId:d.userId, name:'邀请设备', email:'早期邀请 · 由部署人员管理',
            legacy:true, requested:d.role, role:d.role, status:'approved', usage:d.usage, clientVersion:d.clientVersion, update:d.update,
            self:d.userId===String(h.Zotero.Users.getCurrentUserID())});
        }
      }
      const me = transport.session?.membership;
      // The pinned owner has no application row. Show its own report last
      // without creating an approval, granting a role or offering actions.
      if (list.stats?.version === 1 && list.role === 'owner' && me?.role === 'owner' &&
          Object.hasOwn(list, 'ownerUsage') && !all.some(d=>d.id === me.deviceId)) {
        all.push({id:me.deviceId, userId:String(h.Zotero.Users.getCurrentUserID()),
          name:'我的设备', email:'当前 Zotero', status:'approved', ownerDevice:true, self:true,
          requested:'admin', role:'admin', legacy:true, usage:list.ownerUsage, clientVersion:list.ownerVersion, update:list.ownerUpdate});
      }
      if (initial && !all.some(d=>d.status==='pending') && all.some(d=>d.status==='approved')) tab='approved';
      initial=false;
      body.replaceChildren();
      meta.replaceChildren();
      block(meta, 'id', '群组 ' + list.groupId);
      block(meta, 'id', '本机 · ' + names[list.role as 'admin' | 'owner']);
      const releases=list.clientPolicies!==undefined ? parseVersionList(list.clientPolicies) : undefined;
      if (!releases && tab==='clients') tab='approved';
      const tabs = block(body, 'nav');
      const addTab = (id: string, label: string, count?: number) => {
        const control = action(tabs, label, () => {
          if (busy || !ok()) return;
          resetPage();
          tab = id;
          void reload();
        }, 'tab');
        control.setAttribute('aria-pressed', String(tab === id));
        if (count !== undefined) decorate(el(control, 'span', String(count)), 'count');
      };
      addTab('pending', '待审批', all.filter((d: any) => d.status === 'pending').length);
      addTab('approved', '已授权', all.filter((d: any) => d.status === 'approved').length);
      if (loadGaps && transport.session?.gapCheck) addTab('gaps','未上传');
      else if (tab==='gaps') tab='approved';
      if (list.policy) addTab('policy', '群组同步设置');
      if (releases && stableVersion(h.pluginVersion)) addTab('clients','版本要求');
      const content = block(body, 'content');
      if (tab==='gaps' && loadGaps) {
        const intro=block(content,'gap-intro');
        const head=block(intro,'gap-info');
        const status=block(head,'gap-total','正在核对附件…');
        status.setAttribute('role','status');
        const note=block(head,'hint','正在比对已同步的群组附件和云端发布记录。');
        const livePage=()=>ok() && current===version && content.isConnected && tab==='gaps';
        let page;
        try {page=await loadGaps(gapBefore,livePage);}
        catch (e) {
          if (!livePage()) return;
          status.textContent='核对尚未完成';
          note.textContent='请在 Zotero 同步完成后点「刷新」。';
          ui.warn(describeError(e instanceof GateError ? e.code : 'gap_scan'));
          return;
        }
        if (!livePage()) return;
        const partial=page.next>0 || gapPrevious.length>0;
        status.textContent=page.items.length ?
          (partial?'本页 ':'')+page.items.length+' 份未上传' :
          page.unavailable ? '部分附件待核实' :
          partial ? '本页未发现缺件' : page.checked ? '全部已发布' : '暂无已同步的附件';
        note.textContent='已核对 '+page.checked+' 份'+(partial?'（本页）':'')+
          (page.unavailable?' · '+page.unavailable+' 份需同步后再核对':'')+' · 按附件编号区分同名文件';
        for (const gap of page.items) {
          const card=block(content,'gap');
          const type=gap.mimeType==='text/html'?'快照':gap.mimeType.split('/')[1].toUpperCase();
          const top=block(card,'gap-meta');
          block(top,'gap-type',type);
          block(top,'id','附件 '+gap.key);
          if (gap.added) {
            const stamp=block(top,'gap-date','添加于 '+date(gap.added,Date.now()));
            stamp.title=new Date(gap.added).toLocaleString();
          }
          block(card,'gap-title',gap.title);
          block(card,'gap-file',gap.filename);
          let person=gap.name || '';
          if (gap.creator && !person) {
            try {person=h.Zotero.Users.getName(Number(gap.creator)) || '';} catch { /* Use ID. */ }
          }
          const bottom=block(card,'gap-bottom');
          const info=block(bottom,'gap-info');
          block(info,'gap-by',gap.creator ? '添加者　'+(person?person+' · ':'')+'Zotero ID '+gap.creator : '添加者未记录');
          block(info,'gap-reason',gap.reason);
          if (win.ZoteroPane?.selectItem) {
            const locate=action(bottom,'定位附件',()=>{
              if (busy || !livePage()) return;
              const item=h.Zotero.Items.get(gap.id);
              if (!item || item.key!==gap.key || item.deleted || item.parentItem?.deleted ||
                  item.libraryID!==h.Zotero.Groups.getLibraryIDFromGroupID(Number(list.groupId))) {
                ui.warn('条目已变化，请刷新后重试。');return;
              }
              ui.close();
              void Promise.resolve(win.ZoteroPane.selectItem(item.id)).catch(()=>{});
            },'gap-locate');
            locate.setAttribute('aria-label','定位附件 '+gap.key);
          }
        }
        if (partial) {
          const pages=block(content,'gap-pages');
          if (gapPrevious.length) action(pages,'上一页',()=>{
            if (!busy && livePage()) {gapBefore=gapPrevious.pop()!;void reload();}
          },'quiet');
          if (page.next) action(pages,'下一页',()=>{
            if (!busy && livePage()) {gapPrevious.push(gapBefore);gapBefore=page.next;void reload();}
          },'gap-locate');
        }
        block(content,'note','范围为本机已同步、受支持且未删除的群组附件。'+
          '添加者在保存原件的电脑上用 0.20.0 或新版同步后，符合条件的附件会自动补传。'+
          '也可选中原件，点击「工具 → PaperBridge → 发布所选附件…」。');
        return;
      }
      if (tab==='clients') {
        if (!releases || !stableVersion(h.pluginVersion)) throw new GateError('invalid_client_policy');
        const meVersion=h.pluginVersion;
        const approved=all.filter(d=>d.status==='approved' && !d.ownerDevice);
        const versionOf=(d:any)=>d.clientVersion ?? d.usage?.clientVersion;
        const targets=releaseChoices(meVersion,releases.rules,approved.map(versionOf));
        const floor=activeFloor(releases.rules,releases.now);
        const liveLabel=(r:typeof releases.rules[number])=>r.mode==='warn' ? '仅提醒' :
          r.enforceAt>releases.now ? '将于 '+date(r.enforceAt,releases.now)+' 生效' : '必须升级';
        const current=block(content,'version-head');
        block(current,'hint','当前最低版本');
        el(current,'strong',floor||'未限制');
        block(current,'hint','我的版本　'+meVersion);
        if (releases.rules.length) {
          const rules=block(content,'rules');
          for (const r of releases.rules) {
            const row=block(rules,'rule');
            el(row,'strong',r.minimum);
            block(row,'hint',liveLabel(r));
          }
        }
        block(content,'hint','新版本默认可选。把某一版设为必须升级后，已达到该版本的设备可以跳过后续小版本。');
        if (list.role!=='owner' || me?.role!=='owner') {
          block(content,'note','仅主管理员可更改版本要求。');
          return;
        }
        const controls=block(content,'options');
        const target=field(controls,'选择版本','select');
        for (const v of targets) {
          const rule=releases.rules.find(r=>r.minimum===v);
          el(target,'option',v+(v===meVersion?' · 当前版本':'')+' · '+(rule?liveLabel(rule):'可选')).value=v;
        }
        el(target,'option','其他已发布版本…').value='other';
        const method=field(controls,'更新要求','select');
        for (const [key,label] of [['off','可选'],['warn','仅提醒'],['required','必须升级']])
          el(method,'option',label).value=key;
        const when=field(controls,'生效时间','select');
        for (const [key,label] of [['0','立即生效'],['24','24 小时后'],['72','3 天后'],['168','7 天后']])
          el(when,'option',label).value=key;
        let custom:any;
        const impact=block(content,'impact');
        impact.setAttribute('role','status');
        block(content,'hint','0.18.0 及更早版本不报告版本号，也无法弹出升级窗口。强制生效后，未上报的旧版同样会暂停云端传输，请先通知成员。');
        const footer=block(content,'footer');
        const hint=block(footer,'hint','不改变 Zotero 的自动更新偏好。');
        const save=action(footer,'保存版本要求',applyRequirement,'primary');
        const value=()=>target.value==='other' ? custom?.value?.trim() : target.value;
        const enabled=()=>stableVersion(value()) && meets(value(),'0.19.0') && meets(meVersion,value());
        const measure=()=>{
          ui.warn('');
          const min=value();
          const selected=releases.rules.find(r=>r.minimum===min);
          const must=method.value==='required';
          when.disabled=!must;
          if (!must) when.value='0';
          const other=activeFloor(releases.rules.filter(r=>r.minimum!==min),releases.now);
          const effective=must && meets(min,other || '0.19.0') ? min : other;
          const below=approved.filter(d=>stableVersion(versionOf(d)) && !meets(versionOf(d),min)).length;
          const unknown=approved.filter(d=>!stableVersion(versionOf(d))).length;
          const impacted='已上报且低于此版本 '+below+' 台，未上报 '+unknown+' 台。'+(list.legacyMore?'另有早期设备未列出。':'');
          const same=!!selected && selected.mode===method.value && (!must || (selected.enforceAt<=releases.now && when.value==='0'));
          save.disabled=!enabled() || (!selected && method.value==='off') || same;
          const consequence=must ? '低于 '+min+' 的设备需升级后才能继续使用本组云端功能。' :
            method.value==='warn' ? '只向支持提醒的旧设备显示通知。' : selected ? '取消本版本的要求。' : '此版本可选，不会新增升级要求。';
          impact.textContent=enabled()?consequence+(effective && effective!==min ? '其他规则仍要求至少 '+effective+'。' : '')+
            ' '+impacted : '请输入 0.19.0 至 '+meVersion+' 之间的三段式正式版本号。';
          if (must && selected?.mode==='required' && selected.enforceAt>releases.now && when.value==='0')
            impact.textContent='当前尚在宽限期，保存将提前至立即生效。'+impact.textContent;
          hint.textContent=enabled() && selected && selected.mode==='required' && method.value!=='required' ?
            '保存后将解除此版本的强制要求。' : '不改变 Zotero 的自动更新偏好。';
        };
        const select=()=>{
          const rule=releases.rules.find(r=>r.minimum===value());
          method.value=rule?.mode??'off';
          when.value='0';
          measure();
        };
        target.addEventListener('change',()=>{
          custom?.parentElement?.remove();
          custom=undefined;
          if (target.value==='other') {
            custom=field(controls,'正式版本号','text',17);
            controls.insertBefore(custom.parentElement,method.parentElement);
            custom.parentElement.style.gridColumn='1 / -1';
            custom.placeholder='例如 0.19.1';
            custom.addEventListener('input',select);
            custom.focus();
          }
          select();
        });
        method.addEventListener('change',measure);
        when.addEventListener('change',measure);
        target.value=targets.includes(editVersion) ? editVersion : meVersion;
        select();
        if (noticeSaved) {
          hint.textContent='已保存版本要求。';
          noticeSaved=false;
        }
        async function applyRequirement() {
          if (!ok() || busy || save.disabled || !enabled() || !releases) return;
          const minimum=value(), mode=method.value, graceHours=mode==='required'?Number(when.value):0;
          const before=releases.rules.find(r=>r.minimum===minimum);
          const confirmText='群组 '+list.groupId+' · PaperBridge '+minimum+' · '+
            method.selectedOptions[0].textContent+(mode==='required'?' · '+when.selectedOptions[0].textContent:'')+
            '\n\n'+impact.textContent+(mode==='required'?'\n\n未上报版本的旧设备也将受限，需手动通知。':'')+
            '\n\n确认保存？';
          if (!h.Services.prompt.confirm(win,'PaperBridge · 版本要求',confirmText) || !ok() || busy) return;
          busy=true;
          const guards=[target,method,when,save,custom,reloadButton,...Array.from(tabs.querySelectorAll('button'))].filter(Boolean);
          for (const control of guards) control.disabled=true;
          let changed=false;
          try {
            if (mode!=='off' && !(before?.mode==='required' && mode==='warn')) {
              save.textContent='核验正式版…';
              try { await verifyPublishedPackage(h,minimum); }
              catch { ui.warn('无法核验此版本的 GitHub 正式安装包。请确认已发布且兼容后再试。原有要求未改动。');return; }
            }
            if (!ok() || !content.isConnected || transport.session?.membership?.role!=='owner')return;
            save.textContent='正在保存…';
            const result=parseVersionList(await transport.manage({
              action:'clients',revision:releases.revision,minimum,mode,graceHours,
            }));
            if (result.revision===releases.revision ||
                (result.rules.find(r=>r.minimum===minimum)?.mode??'off')!==mode)
              throw new GateError('invalid_client_policy');
            editVersion=minimum;
            noticeSaved=true;
            changed=true;
          } catch (e) { if (ok())error(e); }
          finally {
            busy=false;
            if (ok() && content.isConnected) {
              for (const control of guards) control.disabled=false;
              when.disabled=method.value!=='required';
              save.textContent='保存版本要求';
            }
          }
          if (changed && ok()) await reload();
        }
        return;
      }

      if (tab === 'policy') {
        const cap = transport.session?.maxBytes ?? 0;
        const current = parsePolicy(list.policy, cap);
        const options = block(content, 'options');
        const mode = field(options, '新增附件的上传方式', 'select');
        for (const [id, label] of Object.entries(policyModes)) el(mode, 'option', label).value = id;
        mode.value = current.mode;
        const limit = field(options, '单份上传上限（MiB）', 'number');
        limit.min = '1';
        limit.step = '1';
        limit.max = String(Math.floor(cap / 1048576));
        limit.value = String(current.maxBytes / 1048576);
        const retry = field(options, '自动上传失败后', 'select');
        el(retry, 'option', '自动重试').value = 'yes';
        el(retry, 'option', '等待手动重试').value = 'no';
        retry.value = current.retry ? 'yes' : 'no';
        block(content, 'hint', '自动上传只处理本机新增的群组附件。切换模式后，旧任务需手动确认。');
        if (transport.session?.smallPacks)
          block(content, 'hint', '小文件可自动合并上传，每包最多 8 份、合计 2 MiB。下载仍按单份进行。');
        const footer = block(content, 'footer');
        block(footer, 'hint', '服务上限 ' + cap / 1048576 + ' MiB · 设置对全组生效');
        const save = action(
          footer,
          '保存群组设置',
          async () => {
            if (!ok() || busy) return;
            const bytes = Number(limit.value) * 1048576;
            if (!Number.isInteger(Number(limit.value)) || bytes < 1048576 || bytes > cap) {
              ui.warn('请输入 1 至 ' + Math.floor(cap / 1048576) + ' 之间的整数。');
              return;
            }
            const chosen = mode.value as keyof typeof policyModes;
            const again = retry.value === 'yes';
            if (
              !h.Services.prompt.confirm(
                win,
                'PaperBridge · 应用到全组',
                '群组 ' +
                  list.groupId +
                  ' · ' +
                  policyModes[chosen] +
                  ' · ' +
                  limit.value +
                  ' MiB · ' +
                  (again ? '自动重试' : '手动重试') +
                  '。已授权的可写设备将按此执行。确认保存？',
              )
            )
              return;
            if (!ok()) return;
            busy = true;
            save.disabled = true;
            try {
              const result = parsePolicy(
                await transport.manage({
                  action: 'policy',
                  revision: current.revision,
                  mode: chosen,
                  retry: again,
                  maxBytes: bytes,
                }),
                cap,
              );
              if (!ok()) return;
              await transport.validateConnection(true);
              if (transport.session?.membership?.policy?.revision !== result.revision)
                throw new GateError('policy_changed');
              refresh();
              busy = false;
              if (ok()) await reload();
              if (ok() && tab === 'policy' && body.querySelector('select'))
                el(
                  body.querySelector('.pb-content'),
                  'div',
                  '已保存到服务器。其他设备下次检查策略时生效。',
                  'margin:4px 0 12px;color:#09624d;font-weight:600;',
                );
            } catch (e) {
              if (ok()) error(e);
            } finally {
              busy = false;
              save.disabled = false;
            }
          },
          'primary',
        );
        return;
      }
      const items = all.filter((d: any) => d.status === tab);
      const repeated = new Set<string>();
      const people = new Set<string>();
      if (tab === 'approved') {
        const active = new Set(items.map(d => d.id));
        for (const id of expanded) if (!active.has(id)) expanded.delete(id);
        for (const d of items) {
          if (people.has(d.userId)) repeated.add(d.userId);
          people.add(d.userId);
        }
      }
      if (!items.length) {
        const empty = block(content, 'empty');
        decorate(el(empty, 'strong', tab === 'pending' ? '暂无待审批申请' : '暂无已批准的成员设备'), 'empty-title');
        block(empty, 'hint', tab === 'pending'
          ? '收到申请后，你可以在这里核对身份并审批。'
          : '成员的申请通过后，已授权的设备会显示在这里。');
      } else if (tab === 'pending') {
        block(content,'hint','核实私信来自本人，再粘贴整条核对信息。也可以在对应成员下输入 10 位核对码。').style.marginTop = '16px';
      }
      const fieldsByDevice = new Map<string,any>();
      const matchMessage = (text: string) => {
        if (!ok() || busy) return;
        const msg = parseVerification(text);
        const matches = msg && msg.group === String(list.groupId) ? items.filter(d=>
          String(d.userId)===msg.userId && fieldsByDevice.has(d.id) && d.id.slice(0,8)===msg.device) : [];
        if (!msg || matches.length!==1) {
          ui.warn('未找到唯一匹配的申请。请核对群组、账号和设备，或让对方重新复制。');
          return;
        }
        for (const other of fieldsByDevice.values()) other.closest('.pb-member')?.classList.remove('pb-matched');
        const field = fieldsByDevice.get(matches[0].id);
        ui.warn('');
        field.value = msg.code;
        field.focus();
        field.scrollIntoView?.({block:'nearest'});
        field.closest('.pb-member')?.classList.add('pb-matched');
      };
      if (tab==='pending' && items.length>1) {
        const paste = el(content,'input','','margin:10px 0 12px;');
        paste.placeholder = '在这里粘贴私信，自动定位申请';
        paste.setAttribute('aria-label','粘贴核对信息');
        paste.maxLength = 241;
        paste.autocomplete = 'off';
        paste.addEventListener('paste',(e:any)=>{
          e.preventDefault();
          matchMessage(e.clipboardData?.getData('text/plain') || '');
        });
      }
      for (const d of items) {
        if (!roles.includes(d.requested) || !/^([a-f0-9-]{36})$/.test(d.id)) continue;
        const pending = d.status === 'pending';
        const role = (pending ? d.requested : d.role) as Role;
        if (!roles.includes(role)) continue;
        async function decide(action: 'approve' | 'reject' | 'revoke', code?: any, select?: any) {
          if (!ok() || busy || !card.isConnected || d.legacy || d.self ||
              (d.ownerOnly && list.role !== 'owner') || (action === 'revoke' ? pending : !pending)) return;
          const payload: Record<string, string> = { id: d.id, action };
          const approve = action === 'approve';
          if (approve) {
            if (!code || !select) return;
            payload.code = code.value.replace(/\s/g, '').toUpperCase();
            payload.role = select.value;
            if (!/^[A-F0-9]{10}$/.test(payload.code)) {
              ui.warn('请输入申请人私下发来的 10 位设备核对码。');
              code.focus();
              return;
            }
          }
          const verb = approve
            ? '授予「' + names[payload.role as Role] + '」'
            : pending
              ? '拒绝本次申请'
              : '撤销该设备权限';
          if (
            !h.Services.prompt.confirm(
              win,
              'PaperBridge · 确认操作',
              d.name + ' · Zotero ID ' + d.userId + ' · 设备 ' + d.id.slice(0,8) + '\n' + verb + '？',
            )
          )
            return;
          if (!ok() || !card.isConnected) return;
          busy = true;
          try {
            await transport.manage(payload);
            busy = false;
            if (ok()) await reload();
            await transport.validateConnection(true);
            refresh();
          } catch (e) {
            if (ok()) error(e);
          } finally {
            busy = false;
          }
        }
        const card = block(content, 'member');
        const head = block(card, 'summary');
        const identity = block(head, 'identity');
        const person = block(identity, 'person');
        el(person, 'strong', d.name);
        const mail = block(person, 'hint', d.email);
        if (!pending) {
          card.classList.add('pb-device');
          head.classList.add('pb-approved');
          const roleLabel = d.ownerDevice ? names.owner : names[role];
          person.insertBefore(block(person, 'role', roleLabel), mail);
          if (repeated.has(d.userId) || (d.legacy && !d.ownerDevice))
            block(person,'hint','设备 ' + d.id.slice(0,8));
          const view = list.stats?.version === 1 ? usageView(list.stats, d.usage) : undefined;
          const usage = view && !view.empty ? view : undefined;
          const installed = d.clientVersion ?? d.usage?.clientVersion;
          const minimum = releases && activeFloor(releases.rules, releases.now);
          const below = minimum && !meets(installed, minimum);
          const versionText = stableVersion(installed) ? 'PaperBridge ' + installed : '版本未上报';
          const updateSupport = list.updateSupport===1 && list.stats?.version===1;
          const health = updateSupport && meets(installed,'0.19.2') ? healthLabel(d.update?.health,list.stats.now) : undefined;
          const reminder = updateSupport ? reminderLabel(d.update?.reminder,list.stats.now) : undefined;
          const summary = block(identity, 'device-meta');
          if (usage) {
            const activity = block(summary, 'presence', usage.online ? '在线' : '离线');
            if (usage.online) activity.classList.add('pb-live');
            block(summary, 'seen', '最近连接 ' + usage.seen);
          }
          if (releases) {
            const tag = block(summary, 'version', versionText + (below ? ' · 需升级' : ''));
            if (below) tag.classList.add('pb-version-low');
          }
          if (updateSupport) {
            const status = block(summary,'update-status',health?.failed ? '更新检查异常' :
              '自动更新 · '+(health?.automatic ?? '未上报'));
            if (health?.failed) status.classList.add('pb-update-alert');
          }
          const allowed = !d.legacy && !d.self && (!d.ownerOnly || list.role === 'owner');
          const toggle = action(head, '详情', () => {
            if (!ok() || busy) return;
            if (expanded.has(d.id)) expanded.delete(d.id);
            else expanded.add(d.id);
            showDetails();
          }, 'disclosure');
          if (!usage) {
            block(card,'unreported', list.stats?.version !== 1 ? '服务暂不支持设备统计。' :
              view ? '尚未收到设备活动，等待下次连接。' : '设备统计暂不可用。');
          } else {
            const metrics = block(card, 'metrics');
            const metric = (parent:any, label:string, value:string, note?:string) => {
              const cell = block(parent, 'metric');
              block(cell, 'label', label);
              const main = block(cell, 'value', value);
              if (note) block(cell, 'detail', note);
              return main;
            };
            const c = usage.coverage;
            const local = block(metrics, 'coverage');
            if (c && c.percent !== null) {
              const ring = block(local, 'ring', c.percent + '%');
              ring.style.setProperty('--pct', c.percent + '%');
              ring.setAttribute('role', 'progressbar');
              ring.setAttribute('aria-label', '本地已有 PDF 的文献');
              ring.setAttribute('aria-valuemin', '0');
              ring.setAttribute('aria-valuemax', String(c.total));
              ring.setAttribute('aria-valuenow', String(c.present));
              ring.setAttribute('aria-valuetext', c.present + ' / ' + c.total + ' 篇');
            } else {
              const placeholder = block(local,'placeholder','–');
              placeholder.setAttribute('aria-hidden','true');
            }
            metric(local, '本地文献', c ? c.present + ' / ' + c.total + ' 篇' : '待上报',
              c?.received != null ? '其中插件下载 ' + c.received + ' 篇' : undefined);
            const state = metric(metrics, '目录同步', usage.directory.label);
            if (usage.directory.current) state.classList.add('pb-current');
            metric(metrics, '累计上传', usage.uploaded.count, usage.uploaded.size);
            metric(metrics, '累计下载', usage.downloaded.count, usage.downloaded.size);
            if (usage.failed) block(card,'failed','最近传输　' + usage.result);
          }

          const details = block(card,'device-details');
          details.id = 'paperbridge-device-' + d.id;
          toggle.setAttribute('aria-controls', details.id);
          function showDetails() {
            const open = expanded.has(d.id);
            toggle.textContent = open ? '收起' : '详情';
            toggle.setAttribute('aria-label', toggle.textContent + ' · ' + d.name + ' · 设备 ' + d.id.slice(0,8));
            toggle.setAttribute('aria-expanded', String(open));
            details.hidden = !open;
            details.replaceChildren();
            if (!open) return;
            const target=h.pluginVersion;
            let info = block(details,'breakdown');
            const pair = (label:string, value:string) => {
              const row = block(info, 'pair');
              el(row, 'span', label);
              el(row, 'strong', value);
            };
            if (updateSupport) {
              info.classList.add('pb-update-row');
              pair('自动更新',health?.automatic ?? '未上报');
              pair('上次检查',health ? health.checkedAt ? date(health.checkedAt,list.stats.now) : '尚未检查' : '未上报');
              if (health) pair(health.failed?'失败原因':'检查结果',health.result);
              if (reminder) pair('更新提醒',reminder.label+' · '+reminder.target+' · '+date(reminder.time,list.stats.now));
              if (!health) block(info,'explain',meets(installed,'0.19.2') ?
                '等待设备上报更新状态。' : '0.19.2 起可上报自动更新设置和检查结果。');
              else if (health.failed) block(info,'explain','请在「工具 → PaperBridge → 更多操作 → 检查更新与兼容性」中重试。');
            }
            if (releases && stableVersion(target) && !d.ownerDevice && !d.self && d.id!==me?.deviceId &&
                String(d.userId)!==String(h.Zotero.Users.getCurrentUserID()) &&
                (list.role==='owner' || (!d.legacy && role!=='admin')) && !meets(installed,target)) {
              const direct = updateSupport && meets(installed,'0.19.0');
              const row=block(details,'update-action');
              const hint=block(row,'explain',direct ?
                (reminder?.cooling ? '每台设备 24 小时内只提醒一次。' : '仅提醒这台设备更新到 '+target+'，不限制传输。') :
                '暂不支持设备内提醒。复制后可私发给组员。');
              hint.setAttribute('role','status');
              const label=direct ? '发送更新提醒' : '复制提醒';
              const send=action(row,label,()=>void remind(target),'remind');
              send.disabled=direct && !!reminder?.cooling;
              async function remind(target:string) {
                const ready=()=>ok() && current===version && send.isConnected && !send.disabled && !busy;
                if (!ready()) return;
                if (!direct) {
                  try {
                    await h.Zotero.Utilities.Internal.copyTextToClipboard(reminderText(target));
                    hint.textContent='已复制，尚未发送。';
                  } catch {hint.textContent='无法访问剪贴板，请手动通知组员。';}
                  return;
                }
                if (!h.Services.prompt.confirm(win,'PaperBridge · 发送更新提醒',
                    d.name+' · 设备 '+d.id.slice(0,8)+'\n\n建议更新到 '+target+'。下次连接时下发，不改变群组的版本要求。') ||
                    !ready()) return;
                busy=true;
                send.disabled=true;
                let saved=false;
                try {
                  hint.textContent='正在核验 GitHub 正式安装包…';
                  try { await verifyPublishedPackage(h,target); }
                  catch {hint.textContent='未能核验正式安装包，提醒未发送。';return;}
                  if (!ok() || current!==version || !send.isConnected ||
                      transport.session?.membership?.role!==list.role || transport.session?.membership?.deviceId!==me?.deviceId)
                    return;
                  const ack=await transport.manage({action:'remind',id:d.id,target});
                  if (ack?.target!==target || !Number.isSafeInteger(ack.sentAt) || ack.sentAt<=0)
                    throw new GateError('invalid_metadata');
                  saved=true;
                  hint.textContent='已提交，下次连接时下发。';
                } catch (e) { if (ok()) {hint.textContent='请刷新后核对提醒状态。';error(e);} }
                finally {
                  busy=false;
                  send.disabled=saved;
                }
                if (saved && ok() && send.isConnected) await reload();
              }
            }
            if (updateSupport || details.querySelector('.pb-update-action')) info=block(details,'breakdown');
            if (usage) {
              pair('目录确认', usage.directory.progress);
              pair('目录检查', usage.directory.checked);
              block(info, 'explain', '目录统计的是附件发布记录，含图片、快照及后来移入回收站的记录。PDF 在打开时按需下载。');
              if (usage.coverage) pair('文献上报', usage.coverage.updated);
              else block(info, 'explain', '等待设备上报本地文献数。请使用 0.18.0 或更高版本并完成目录检查。');
              if (!usage.failed) pair('最近传输', usage.result);
            }
            pair('Zotero ID', String(d.userId));
            pair('设备编号', d.id.slice(0,8));
            if (!d.legacy && Number.isSafeInteger(d.created) && d.created > 0 && d.created <= 8640000000000000)
              pair('申请时间', date(d.created, list.stats?.now || Date.now()));
            if (allowed) {
              const group = block(details, 'device-actions');
              action(group, '撤销权限', () => void decide('revoke'), 'danger');
            } else if (!d.legacy) {
              block(details, 'hint', d.self ? '本人设备，不能自行撤销。' : '需要主管理员处理。');
            }
          }
          showDetails();
          continue;
        }
        const stamp = block(identity, 'stamp');
        block(stamp, 'id', 'Zotero ID ' + d.userId);
        block(stamp, 'id', '设备 ' + d.id.slice(0, 8));
        block(stamp, 'id', new Date(d.created).toLocaleString('zh-CN', {
          year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
        }));
        block(head, 'role', '申请 · ' + names[role]);
        if (d.self || (d.ownerOnly && list.role !== 'owner')) {
          block(card, 'hint', d.self ? '本人设备，不能自行审批或撤销。' : '需要主管理员处理。').style.marginTop = '12px';
          continue;
        }
        const fields = block(card, 'actions');
        const select = field(fields, '授予身份', 'select');
        for (const id of roles.slice(0, roles.indexOf(role) + 1)) el(select, 'option', names[id]).value = id;
        select.value = role;
        const code = field(fields, '设备核对码', 'text', 11);
        fieldsByDevice.set(d.id,code);
        code.placeholder = '粘贴核对信息';
        code.addEventListener('input',()=>code.closest('.pb-member')?.classList.remove('pb-matched'));
        code.addEventListener('paste',(e:any)=>{
          const text = e.clipboardData?.getData('text/plain') ?? '';
          e.preventDefault();
          code.closest('.pb-member')?.classList.remove('pb-matched');
          code.value='';
          const simple = text.replace(/\s/g,'').toUpperCase();
          if (/^[0-9A-F]{10}$/.test(simple)) {code.value=simple;ui.warn('');return;}
          matchMessage(text);
        });
        code.spellcheck = false;
        code.setAttribute('aria-label', d.name + ' 的设备核对码');
        const actions = block(fields, 'buttons');
        action(actions, '拒绝', () => void decide('reject'), 'danger');
        action(actions, '通过', () => void decide('approve', code, select), 'primary');
      }
      if (tab === 'approved' && items.length) {
        const note = list.stats?.version === 1
          ? '在线表示近 5 分钟有活动。目录同步只反映附件清单，点「详情」查看确认数。本地文献按篇去重，累计下载含重复传输。只上报汇总，不记录阅读明细。'
          : '升级到 0.16.0 或更高版本的服务后可查看设备统计。';
        block(content,'note',note + (list.updateSupport===1 ? ' 更新检查时间来自设备，已下发不代表已读。' : '') + (list.legacyMore ? ' 早期邀请仅展示前 128 台设备。' : ''));
      }
    } catch (e) {
      if (ok()) {
        body.replaceChildren();
        error(e);
        button(body, '重新加载', () => void reload());
      }
    } finally {
      busy = false;
      reloadButton.disabled = false;
    }
  }
  await reload();
}
export function closePanel(win: any) {
  const el = win.document.getElementById('paperbridge-panel');
  if (el) el.dispatchEvent(new win.Event('pb-close'));
}
