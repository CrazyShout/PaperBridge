import { panelStyles } from './panel-styles.ts';
import { activeFloor, meets, parseVersionList, releaseChoices, stableVersion, type UpdateNotice } from './client-version.ts';
import type { LoadGaps } from './gaps.ts';
import { healthLabel, reminderLabel, reminderText } from './update-health.ts';
import { verifyPublishedPackage, updateForGroup } from './updates.ts';
import { suggestedContact, verificationText, parseVerification, type GroupChoice } from './join.ts';
import { usageView, groupPapers, date, bytes } from './usage.ts';
import { parsePolicy, policyModes } from './policy.ts';
import { GateError } from '../../shared/model.ts';
import { names, roles, validForm, type Contact, type Role, type Application } from './applications.ts';
import type { Host } from './host.ts';
import type { ServerProfile } from './invitation.ts';
import { describeError } from './status.ts';
import type { Transport } from './transport.ts';

const NS = 'http://www.w3.org/1999/xhtml';
export const stateLabel: Record<string, string> = {
  identity: '验证 Zotero 账号',
  resolving: '正在确认账号授权',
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
  const el = (parent: any, tag: string, text = '', cls = '') => {
    const element = doc.createElementNS(NS, tag);
    if (cls) element.className = 'pb-' + cls;
    if (text) element.textContent = text;
    parent.appendChild(element);
    return element;
  };
  doc.getElementById('paperbridge-panel')?.dispatchEvent(new win.Event('pb-close'));
  const previous = doc.activeElement;
  const shade = el(doc.documentElement, 'div');
  shade.id = 'paperbridge-panel';
  const panel = el(shade, 'section', '', 'dialog');
  panel.style.width = size + 'px';
  // A scoped sheet belongs to this window only and disappears on close.
  el(shade, 'style').textContent = panelStyles;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-label', title);
  const row = (p: any) => el(p, 'div', '', 'row');
  const top = el(panel,'div','','header');
  const brand = el(top, 'strong', 'PaperBridge','brand');
  const button = (p: any, t: string, fn: () => void, cls = '') => {
    const b = el(p, 'button', t, cls);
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
        panel.querySelectorAll('input:not([disabled]),select:not([disabled]),button:not([disabled]),summary'),
      ) as any[];
      const visible = controls.filter(n=>n.getClientRects().length);
      const first = visible[0], last = visible.at(-1);
      if (e.shiftKey && (doc.activeElement === first || !panel.contains(doc.activeElement))) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && (doc.activeElement === last || !panel.contains(doc.activeElement))) {
        e.preventDefault();
        first?.focus();
      }
    }
  });
  const done = button(top, '', close, 'close');
  done.setAttribute('aria-label','关闭');
  done.title = '关闭';
  const heading = el(panel, 'h2', title, 'heading');
  const muted = (p:any,t:string) => el(p,'div',t,'hint');
  if (subtitle) muted(panel, subtitle);
  const body = el(panel, 'div', '', 'body');
  const message = el(panel, 'div', '', 'warning');
  message.setAttribute('role', 'status');
  const warn = (s: string) => { message.textContent = s; };
  const field = (parent: any, label: string, kind: string, max = 80) => {
    const box = el(parent,'label');
    el(box, 'span', label);
    const node = el(box, kind === 'select' ? 'select' : 'input');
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
  const block = (parent:any, name:string, text='') => el(parent,'div',text,name);
  const toolbar = (h:Host) => {
    shade.classList.add('pb-list-modal');
    panel.classList.add('pb-workspace');
    brand.textContent = '';
    const icon = el(brand,'img');
    icon.src = h.rootURI + 'icon.png';
    icon.width = icon.height = 22;
    icon.alt = 'PaperBridge';
    brand.after(heading);
    const meta = block(top,'meta');
    top.appendChild(done);
    return meta;
  };
  const refreshButton = (fn:()=>void) => {
    const b=button(top,'刷新',fn,'reload');
    const svgNS='http://www.w3.org/2000/svg';
    const icon=doc.createElementNS(svgNS,'svg');
    icon.setAttribute('viewBox','0 0 16 16');
    icon.setAttribute('width','15');
    icon.setAttribute('height','15');
    icon.setAttribute('aria-hidden','true');
    const path=doc.createElementNS(svgNS,'path');
    path.setAttribute('d','M13.7 6A6 6 0 1 0 13.6 10M13.7 2v4h-4');
    path.setAttribute('fill','none');
    path.setAttribute('stroke','currentColor');
    path.setAttribute('stroke-width','1.4');
    path.setAttribute('stroke-linecap','round');
    path.setAttribute('stroke-linejoin','round');
    icon.appendChild(path);
    b.prepend(icon);
    top.insertBefore(b,done);
    return b;
  };
  const help = (parent:any, label:string, text:string) => {
    const details=el(parent,'details','','note');
    el(details,'summary',label);
    el(details,'div',text);
    return details;
  };
  done.focus();
  return {el,row,body,field,button,choose,close,warn,muted,primary:'primary',shade,panel,done,block,toolbar,refreshButton,help};
}

// Use the same file column in publication history and the missing-attachment list.
function fileRow(ui:ReturnType<typeof layout>, parent:any, data:{
  title:string; filename:string; type:string; key:string; name:string; user:string|null;
  when:string; time:number|null; size?:string; reason?:string;
}) {
  const {block,el}=ui;
  const row=el(parent,'article','','file-row');
  row.setAttribute('aria-label',data.title);
  const name=block(row,'file-main');
  const mark=block(name,'file-mark',data.type);
  mark.dataset.type=data.type;
  const text=block(name,'file-copy');
  block(text,'gap-title',data.title);
  const caption=block(text,'gap-file',data.filename);
  caption.title=data.filename;
  const meta=block(text,'file-meta');
  el(meta,'span',data.key,'key');
  if (data.size) el(meta,'span',data.size);
  if (data.reason) el(meta,'span',data.reason,'gap-reason');
  const author=block(row,'gap-by');
  el(author,'span',data.size?'发布者':'添加者','person-label');
  if (data.name) el(author,'strong',data.name);
  if (data.user) block(author,'id','Zotero ID '+data.user);
  else block(author,'hint','添加者未记录');
  const stamp=block(row,'gap-date',data.when);
  if (data.time) stamp.title=new Date(data.time).toLocaleString();
  return row;
}
function fileColumns(ui:ReturnType<typeof layout>, parent:any, history=false) {
  const head=ui.block(parent,'file-cols');
  head.setAttribute('aria-hidden','true');
  ui.block(head,'col','文献与附件');
  ui.block(head,'col',history?'发布者':'添加者');
  ui.block(head,'col',history?'发布时间':'添加时间');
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
  if (mandatory) {
    ui.done.textContent='返回 Zotero';
    ui.done.className='pb-quiet';
    ui.done.setAttribute('aria-label','返回 Zotero');
    ui.done.title = '离开本窗口，群组云端传输仍保持暂停';
  }
  const from = stableVersion(h.pluginVersion) ? h.pluginVersion : '旧版';
  const target = stableVersion(notice.minimum) ? notice.minimum : '';
  el(body,'div','当前 '+from+(target?'　→　'+target:''),
    'upgrade-version');
  el(body,'div',mandatory ? '本组要求使用新版。升级并通过连接检查后，才能继续上传和下载。'
    : notice.kind==='scheduled' ? '请在 '+new Date(notice.deadline!).toLocaleString()+' 前升级，届时旧版将暂停本组的云端传输。'
    : '本次升级可选。你可以继续使用当前版本。',
    'upgrade-explain');
  muted(body,'保留已下载的附件、待办和设备授权。个人文库可继续使用。');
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
  },ui.primary);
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
      }, 'group-choice');
      pick.setAttribute('data-group', choice.groupId);
      ui.el(pick, 'span', choice.name, 'group-title');
      ui.el(pick, 'span', '群组 ' + choice.groupId + ' · ' + (choice.server?.origin ?? '需要管理员提供的设置'),
        'hint');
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
): Promise<Contact | 'recover' | undefined> {
  return new Promise((resolve) => {
    const ui = layout(win, '加入 ' + lib.name, '', 464, () => resolve(undefined));
    const { el, body, field, choose, muted, button } = ui;
    const site = el(body, 'div', '', 'site');
    el(site, 'strong', 'Zotero ID ' + userId + '　·　群组 ' + server.groupId, 'site-user');
    muted(site, 'OpenList　' + server.origin);
    const resume = ui.block(body, 'resume-intro');
    el(resume, 'strong', '已有授权');
    muted(resume, '群组已开通账号恢复时，在 Zotero 官网确认原账号即可。无需再填资料或等待审批。');
    const recover = button(
      resume,
      '用 Zotero 账号恢复',
      () => {
        resolve('recover');
        ui.close();
      },
      ui.primary,
    );
    recover.id = 'paperbridge-recover';
    const first = button(
      resume,
      '首次加入，填写申请',
      () => {
        resume.hidden = true;
        formBody.hidden = false;
        if (!name.value) name.focus();
        else if (!email.value) email.focus();
        else submit.focus();
      },
      'quiet',
    );
    first.id = 'paperbridge-first';
    const formBody = ui.block(body, 'new-account');
    formBody.hidden = true;
    const name = field(formBody, '姓名', 'text'),
      email = field(formBody, '联系邮箱', 'email', 200);
    const defaults = suggestedContact(users);
    name.value = defaults.name;
    email.value = defaults.email;
    name.placeholder = '管理员认识的姓名';
    email.placeholder = '你的联系邮箱';
    const rolesRow = ui.row(formBody);
    rolesRow.style.marginTop = '14px';
    el(rolesRow, 'span', '组员 · 可上传和下载', 'requested');
    const role = choose(formBody, '申请身份', roles, 'member');
    const explanation = muted(formBody, info.member);
    role.parentElement.style.display = explanation.style.display = 'none';
    button(
      rolesRow,
      '更改身份',
      () => {
        rolesRow.style.display = 'none';
        role.parentElement.style.display = explanation.style.display = 'block';
        role.focus();
      },
      'quiet',
    );
    role.addEventListener('change', () => {
      explanation.textContent = info[role.value as Role];
    });
    el(
      formBody,
      'p',
      '请核对群组与服务器地址。管理员可见申请资料和授权后的设备、同步及传输汇总。插件不记录阅读明细。',
      'privacy',
    );
    const buttons = ui.row(formBody);
    buttons.style.justifyContent = 'flex-end';
    button(buttons, '返回', () => {
      formBody.hidden = true;
      resume.hidden = false;
      ui.warn('');
      recover.focus();
    });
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
    recover.focus();
    submit.id = 'paperbridge-submit';
  });
}
export function identityPanel(win: any, user: string, cancel: () => void) {
  const ui = layout(win, '在浏览器中确认身份', 'Zotero ID ' + user, 430, cancel);
  ui.muted(ui.body, '请在 www.zotero.org 确认与桌面相同的账号。只验证身份，不需要授予文库读写权限。');
  ui.muted(ui.body, '完成后请切回 Zotero。不要分享验证链接。');
  ui.button(ui.body, '取消验证', ui.close).classList.add('pb-connect');
  return ui.close;
}
export function progressPanel(
  win: any,
  h: Host,
  app: Application,
  action: (cancel: boolean) => void,
  recover: () => void,
) {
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
    muted(body, '授权已确认。联网后会自动连接，完成前请先别添加附件。');
    button(
      body,
      '立即连接',
      () => {
        ui.close();
        action(false);
      },
      ui.primary,
    ).classList.add('pb-connect');
    return;
  }
  if (status.restoreOnly) {
    if (status.status === 'resolving') {
      muted(body, '验证结果尚未返回。插件会继续查询，不会重复申请。');
      button(
        body,
        '检查连接',
        () => {
          ui.close();
          action(false);
        },
        ui.primary,
      ).classList.add('pb-connect');
    } else {
      muted(body, '用当前 Zotero 账号恢复原有权限。首次入组请返回填写申请。');
      button(
        body,
        '继续验证',
        () => {
          ui.close();
          recover();
        },
        ui.primary,
      ).classList.add('pb-connect');
      button(
        body,
        '退出恢复',
        () => {
          ui.close();
          action(true);
        },
        'quiet',
      );
    }
    return;
  }
  if (status.status === 'pending' && status.role !== 'admin' && status.accountRecovery !== false) {
    const row = ui.row(body);
    row.classList.add('pb-resume');
    muted(row, '之前已获批？');
    button(
      row,
      '用 Zotero 账号恢复',
      () => {
        ui.close();
        recover();
      },
      'quiet',
    ).id = 'paperbridge-recover';
  }
  el(body, 'div', '把核对信息私发给管理员', 'verify-label');
  const code = el(body, 'input', '', 'verification');
  code.readOnly = true;
  code.value = status.code;
  code.setAttribute('aria-label', '设备核对码');
  code.addEventListener('click', () => code.select());
  muted(body, 'Zotero ID ' + status.userId + ' · 设备 ' + status.device);
  const copy = button(
    body,
    '复制核对信息',
    () => {
      if (
        !ui.shade.isConnected ||
        app.current?.device !== status.device ||
        app.current?.code !== status.code ||
        !app.pending
      ) {
        ui.close();
        return;
      }
      try {
        h.Zotero.Utilities.Internal.copyTextToClipboard(verificationText(status));
        copy.textContent = '已复制，去私聊粘贴';
        ui.warn('');
      } catch {
        code.focus();
        code.select();
        ui.warn('复制失败。请手动复制核对码，并附上方 Zotero ID 私发给管理员。');
      }
    },
    ui.primary,
  );
  copy.id = 'paperbridge-copy';
  muted(body, '请勿发到群里。关闭窗口后仍会自动检查审批结果。申请保留 7 天。');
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
export type TransferView = {
  group:string; library:number; role:string; mode:string; repair:string; text:string;
  status:string; notice:string; progress:string; attention:number; hasMissing:boolean; remaining:number;
  issues:{key:string; task:string; message:string}[];
  admin:boolean; gaps:boolean; history:boolean;
};
type Destination = 'approved' | 'gaps' | 'history';

// The status view reads the existing queue. Never request a new comparison or
// open a paper until the user explicitly navigates to another view.
export function transferPanel(win:any, h:Host, read:()=>TransferView | undefined,
  open:(target:Destination)=>void, detailed:boolean, currentLibrary:()=>number) {
  const initial=read();
  if (!initial) return;
  const ui=layout(win,'传输状态','',554,()=>{});
  const {el,block,button}=ui;
  const meta=ui.toolbar(h);
  ui.shade.setAttribute('data-transfers','1');
  const content=block(ui.body,'content');
  const status=block(content,'transfer-status');
  status.setAttribute('role','status');
  const note=block(content,'transfer-note');
  const settings=block(content,'sync-mode');
  const list=block(content,'issues');
  const overflow=block(content,'more-issues');
  const diagnostics=ui.help(content,'查看诊断信息','');
  diagnostics.open=detailed;
  const links=block(ui.body,'pager');
  const member=block(meta,'group-name');
  const role=block(meta,'id');
  const go=(label:string,target:Destination)=>{
    const b=button(links,label,()=>{
      const now=read();
      if (!ui.shade.isConnected || !now ||
          (target==='history' ? !now.history : !now.admin || (target==='gaps' && (!now.gaps || !now.hasMissing)))) return;
      ui.close();
      open(target);
    },'quiet');
    return b;
  };
  const history=go('群组上传记录','history');
  const manage=go('成员管理','approved');
  const missing=go('查看未上传','gaps');
  let prior='';
  const set=(node:any,text:string)=>{if(node.textContent!==text)node.textContent=text;};
  const render=(v:TransferView)=>{
    set(member,v.group);
    member.title=v.group;
    set(role,v.role);
    role.hidden=!v.role;
    const message=v.progress && v.attention ? v.progress+' · '+v.status : v.progress || v.status;
    set(status,message);
    status.classList.toggle('pb-attention',!!v.attention);
    set(note,v.notice);
    note.hidden=!v.notice;
    set(settings,v.mode+(v.repair?' · '+v.repair:''));
    const key=JSON.stringify([v.library,...v.issues.map(i=>[i.task,i.key])]);
    if (key!==prior) {
      prior=key;
      list.replaceChildren();
      const z=h.Zotero;
      for (const issue of v.issues) {
        const item=block(list,'issue');
        const meta=block(item,'issue-meta');
        el(meta,'span',issue.task);
        if (issue.key) el(meta,'span',issue.key,'key');
        const title=block(item,'issue-title');
        block(item,'hint');
        if (issue.key && v.library) {
          // Resolve at most the displayed rows from the local group. Ignore
          // delayed lookups once a task, window, account or group changes.
          void Promise.resolve().then(()=>z.Items.getByLibraryAndKeyAsync(v.library,issue.key))
            .then((local:any)=>{
              if (!local || !title.isConnected || local.key!==issue.key || local.libraryID!==v.library ||
                  local.deleted || local.parentItem?.deleted || !local.isStoredFileAttachment?.() ||
                  currentLibrary()!==v.library) return;
              const name=local.attachmentFilename || local.getField?.('title');
              if (name) set(title,name);
            }).catch(()=>{ /* An attachment key is enough if metadata is unavailable. */ });
        }
      }
    }
    v.issues.forEach((issue,i)=>set(list.children[i].querySelector('.pb-hint'),issue.message));
    overflow.hidden=!v.remaining;
    set(overflow,v.remaining?'另有 '+v.remaining+' 项待办未展开':'');
    set(diagnostics.lastElementChild,v.text);
    history.hidden=!v.history;
    manage.hidden=!v.admin;
    missing.hidden=!v.admin || !v.gaps || !v.hasMissing;
    links.hidden=!v.history && !v.admin;
  };
  ui.shade.addEventListener('pb-view-changed',()=>{
    const next=read();
    if (next) render(next);
    else ui.close();
  });
  render(initial);
}


export async function uploadsPanel(win:any, h:Host, transport:Transport, group:string, live:()=>boolean) {
  const ui = layout(win,'群组上传记录','',828,()=>{});
  ui.shade.setAttribute('data-uploads','1');
  const {body,button,block}=ui;
  const z = h.Zotero, lib = z.Groups.getLibraryIDFromGroupID(Number(group));
  const ok = () => ui.shade.isConnected && live() && lib === z.Groups.getLibraryIDFromGroupID(Number(group));
  const previous:number[] = [];
  const meta=ui.toolbar(h);
  block(meta,'group-name',z.Libraries.get(lib)?.name || '群组 '+group);
  const reload=ui.refreshButton(()=>{if(!busy){previous.length=0;void load(0);}});
  const content=block(body,'content');
  content.setAttribute('aria-live','polite');
  const pages=block(body,'pager');
  let busy=false;
  async function load(before:number) {
    if (!ok() || busy) return;
    busy=true;
    reload.disabled=true;
    ui.warn('');
    pages.replaceChildren();
    content.replaceChildren();
    block(content,'empty','正在检查群组权限…');
    try {
      const page=await transport.uploads(group,before);
      if (!ok()) return;
      const list=win.document.createDocumentFragment();
      if (page.uploads.length) fileColumns(ui,list,true);
      else block(list,'empty',page.next ? '本页没有可见的附件。' : '没有更多可见的上传记录。');
      for (const row of page.uploads) {
        const item=await z.Items.getByLibraryAndKeyAsync(lib,row.attachmentKey);
        if (!ok()) return;
        const local=item && item.libraryID===lib && !item.deleted && !item.parentItem?.deleted ? item : null;
        const title=local?.parentItem?.getField?.('title') || local?.getField?.('title') ||
          local?.attachmentFilename || '附件 '+row.attachmentKey;
        let name='';
        try {
          name=row.userId===String(z.Users.getCurrentUserID()) ? '我' : z.Users.getName?.(Number(row.userId)) || '';
        } catch { /* ID remains authoritative. */ }
        const entry=fileRow(ui,list,{title,name,user:row.userId,key:row.attachmentKey,size:bytes(row.sizeBytes),
          type:row.mimeType==='text/html'?'快照':row.mimeType.split('/')[1].toUpperCase(),
          filename:local?.attachmentFilename || (local?'':'待同步到本机'),
          time:row.at,when:row.at ? date(row.at,Date.now()) : '时间未记录'});
        if (local && win.ZoteroPane?.selectItem) {
          const locate=button(entry,'定位',()=>{
            if (!ok() || local.deleted || local.parentItem?.deleted || local.libraryID!==lib) return;
            ui.close();
            void Promise.resolve(win.ZoteroPane.selectItem(local.id)).catch(()=>{});
          },'locate');
          locate.setAttribute('aria-label','定位附件 '+row.attachmentKey);
        }
      }
      if (!ok()) return;
      content.replaceChildren(list);
      content.scrollTop=0;
      block(pages,'hint','第 '+(previous.length+1)+' 页 · 按发布时间倒序');
      if (previous.length) button(pages,'上一页',()=>{if(!busy)void load(previous.pop()!);},'quiet');
      if (page.next!==null) {
        const next=page.next;
        button(pages,'下一页',()=>{if(!busy){previous.push(before);void load(next);}},'quiet');
      }
    } catch(e) {
      if(ok()){
        content.replaceChildren();
        ui.warn(describeError(e instanceof GateError ? e.code : 'operation_failed'));
        button(block(content,'empty'),'重试',()=>void load(before));
      }
    } finally {busy=false;reload.disabled=false;}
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
  start?:'approved'|'gaps',
) {
  const ui = layout(win, '成员管理', '', 868, () => {});
  const {body,el,button:action,block,field,panel}=ui;
  panel.classList.add('pb-admin');
  const meta=ui.toolbar(h);
  let gapBefore=0;
  const gapPrevious:number[]=[];
  const resetPage=()=>{gapBefore=0;gapPrevious.length=0;};
  const reloadButton=ui.refreshButton(()=>{if(!busy){resetPage();void reload();}});

  const ok = () => ui.shade.isConnected && live();
  const expanded = new Set<string>();
  let initial = !start, noticeSaved = false, editVersion='';
  let tab:string = start ?? 'pending',
    busy = false,
    version = 0;
  const error = (e: any) => ui.warn(describeError(e instanceof GateError ? e.code : 'operation_failed'));
  async function reload(focusTab=false) {
    if (!ok() || busy) return;
    busy = true;
    const current = ++version;
    reloadButton.disabled = true;
    ui.warn('');
    // Keep the navigation stable during a round trip, but never leave a
    // stale member list visible while a fresh authorization is pending.
    const loading=body.querySelector('.pb-content') ?? body;
    if (loading!==body) loading.style.height=loading.clientHeight+'px';
    loading.replaceChildren();
    loading.setAttribute('aria-busy','true');
    block(loading,'empty','正在核对权限…');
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
      const recovery=list.accountRecovery===1;
      const dormant=recovery && Array.isArray(list.inactiveAccounts) ? list.inactiveAccounts.slice(0,128) : [];
      if (initial && !all.some(d=>d.status==='pending') && (all.some(d=>d.status==='approved') || dormant.length)) tab='approved';
      initial=false;
      body.replaceChildren();
      meta.replaceChildren();
      const z=h.Zotero;
      const libraryId=z.Groups?.getLibraryIDFromGroupID?.(Number(list.groupId));
      const groupName=libraryId && z.Libraries?.get?.(libraryId)?.name;
      const caption=block(meta,'group-name',groupName || '群组 '+list.groupId);
      caption.title=(groupName?groupName+' · ':'')+'群组 '+list.groupId;
      block(meta, 'id', '本机 · ' + names[list.role as 'admin' | 'owner']);
      const releases=list.clientPolicies!==undefined ? parseVersionList(list.clientPolicies) : undefined;
      if ((!releases || !stableVersion(h.pluginVersion)) && tab==='clients' ||
          (!loadGaps || !transport.session?.gapCheck) && tab==='gaps' ||
          !list.policy && tab==='policy') tab='approved';
      const tabs = block(body, 'nav');
      tabs.setAttribute('role','group');
      tabs.setAttribute('aria-label','成员管理');
      const addTab = (id: string, label: string, count?: number) => {
        const control = action(tabs, label, () => {
          if (busy || !ok()) return;
          if (tab===id) return;
          resetPage();
          tab = id;
          void reload(true);
        }, 'tab');
        control.setAttribute('aria-pressed', String(tab === id));
        control.dataset.page=id;
        if (count !== undefined) {
          control.setAttribute('aria-label',label+' '+count+(id==='approved'?' 台设备':' 份申请'));
          if (count>0) el(control,'span',String(count),'count');
        }
      };
      addTab('pending', '待审批', all.filter((d: any) => d.status === 'pending').length);
      addTab('approved', '已授权', all.filter((d: any) => d.status === 'approved').length);
      if (loadGaps && transport.session?.gapCheck) addTab('gaps','未上传');
      if (list.policy) addTab('policy', '群组同步设置');
      if (releases && stableVersion(h.pluginVersion)) addTab('clients','版本要求');
      const content = block(body, 'content');
      content.dataset.page=tab;
      if (focusTab) tabs.querySelector('[aria-pressed="true"]')?.focus({preventScroll:true});
      if (tab==='gaps' && loadGaps) {
        const intro=block(content,'gap-intro');
        const status=block(intro,'gap-total','正在核对附件…');
        status.setAttribute('role','status');
        const note=block(intro,'hint');
        const livePage=()=>ok() && current===version && content.isConnected && tab==='gaps';
        let page;
        try {page=await loadGaps(gapBefore,livePage);}
        catch (e) {
          if (!livePage()) return;
          status.textContent='核对尚未完成';
          note.textContent='完成 Zotero 同步后刷新';
          ui.warn(describeError(e instanceof GateError ? e.code : 'gap_scan'));
          return;
        }
        if (!livePage()) return;
        const partial=page.next>0 || gapPrevious.length>0;
        status.textContent=page.items.length ?
          (partial?'本页 ':'')+page.items.length+' 份未上传' :
          page.unavailable ? '部分附件待核实' :
          partial ? '本页未发现缺件' : page.checked ? '全部已发布' : '暂无已同步的附件';
        note.textContent=(partial?'本页核对 ':'已核对 ')+page.checked+' 份附件'+
          (page.unavailable?' · '+page.unavailable+' 份待核实':'');
        if (page.items.length) fileColumns(ui,content);
        for (const gap of page.items) {
          let person=gap.name || '';
          if (gap.creator && !person) {
            try {person=h.Zotero.Users.getName(Number(gap.creator)) || '';} catch { /* Use ID. */ }
          }
          const entry=fileRow(ui,content,{
            title:gap.title,filename:gap.filename,key:gap.key,name:person,user:gap.creator,
            type:gap.mimeType==='text/html'?'快照':gap.mimeType.split('/')[1].toUpperCase(),
            when:gap.added ? date(gap.added,Date.now()) : '时间未记录',time:gap.added,reason:gap.reason,
          });
          entry.classList.add('pb-gap');
          if (win.ZoteroPane?.selectItem) {
            const locate=action(entry,'定位附件',()=>{
              if (busy || !livePage()) return;
              const item=h.Zotero.Items.get(gap.id);
              if (!item || item.key!==gap.key || item.deleted || item.parentItem?.deleted ||
                  item.libraryID!==h.Zotero.Groups.getLibraryIDFromGroupID(Number(list.groupId))) {
                ui.warn('条目已变化，请刷新后重试。');return;
              }
              ui.close();
              void Promise.resolve(win.ZoteroPane.selectItem(item.id)).catch(()=>{});
            },'locate');
            locate.setAttribute('aria-label','定位附件 '+gap.key);
          }
        }
        const pages=block(content,'pager');
        ui.help(pages,'如何补传',
          '这里只核对本机已同步、未删除且受支持的附件。同名文件请核对编号。请添加者在保留原件的电脑上使用 0.20.0 或更高版本同步，符合条件的文件会自动补传。也可选中原件，点「工具 → PaperBridge → 发布所选附件…」。');
        if (partial) {
          block(pages,'page','第 '+(gapPrevious.length+1)+' 页');
          if (gapPrevious.length) action(pages,'上一页',()=>{
            if (!busy && livePage()) {gapBefore=gapPrevious.pop()!;void reload();}
          },'quiet');
          if (page.next) action(pages,'下一页',()=>{
            if (!busy && livePage()) {gapPrevious.push(gapBefore);void reload();}
          },'quiet');
        }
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
        block(content,'hint','新版本默认可选。已达到最低版本的设备可以跳过后续小版本。');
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
        block(content,'hint','0.18.0 及更早版本无法弹窗或上报版本。强制升级也会暂停这些设备的传输，请提前通知成员。');
        const footer=block(content,'footer');
        const hint=block(footer,'hint','保留设备的自动更新偏好。');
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
          const impacted='低于此版本 '+below+' 台，版本未知 '+unknown+' 台。'+(list.legacyMore?'另有早期设备未列出。':'');
          const same=!!selected && selected.mode===method.value && (!must || (selected.enforceAt<=releases.now && when.value==='0'));
          save.disabled=!enabled() || (!selected && method.value==='off') || same;
          const consequence=must ? '低于 '+min+' 的设备需升级后才能继续使用本组云端功能。' :
            method.value==='warn' ? '只向支持提醒的旧设备显示通知。' : selected ? '取消本版本的要求。' : '此版本可选。';
          impact.classList.toggle('pb-caution',must);
          impact.textContent=enabled()?consequence+(effective && effective!==min ? '其他规则仍要求至少 '+effective+'。' : '')+
            ' '+impacted : '请输入 0.19.0 至 '+meVersion+' 之间的三段式正式版本号。';
          if (must && selected?.mode==='required' && selected.enforceAt>releases.now && when.value==='0')
            impact.textContent='当前尚在宽限期，保存将提前至立即生效。'+impact.textContent;
          hint.textContent=enabled() && selected && selected.mode==='required' && method.value!=='required' ?
            '保存后将解除此版本的强制要求。' : '保留设备的自动更新偏好。';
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
        block(content, 'hint', '自动上传仅限本组。切换模式后，旧任务需手动确认。');
        if (transport.session?.smallPacks)
          block(content, 'hint', '小附件每包最多 8 份，共 2 MiB，仍可单独下载。');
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
                  'success',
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
      function roleEditor(d:any,details:any) {
        const own=()=>list.role==='owner' && transport.session?.membership?.role==='owner' &&
          list.roleManagement===1 && !d.self && !d.ownerDevice && !d.legacy &&
          d.id!==transport.session.membership.deviceId && d.userId!==String(z.Users.getCurrentUserID()) &&
          d.status==='approved' && /^[1-9][0-9]{0,14}$/.test(d.userId) &&
          typeof d.roleRevision==='string' && /^[0-9a-f]{64}$/.test(d.roleRevision);
        if (!own()) return;
        const current=d.role as Role;
        const box=block(details,'role-editor');
        const input=field(box,'成员角色','select');
        input.setAttribute('aria-label',d.name+' · 设备 '+d.id.slice(0,8)+' · 成员角色');
        const allowed=(choice:Role)=>roles.includes(choice) &&
          (choice===current || choice==='reader' || (current==='admin' && choice==='member') ||
          (d.canPromote===true && !(choice==='admin' && d.requiresCode)));
        for(const choice of roles) {
          const option=el(input,'option',names[choice]);
          option.value=choice;
          option.disabled=!allowed(choice);
        }
        input.value=current;
        const hint=block(box,'role-help');
        const explain=(choice:Role)=>{
          if(choice==='admin') return '仅授予这台设备管理权限，可审批普通成员、调整同步策略。';
          const scope=d.roleDevices>1?'该账号的 '+d.roleDevices+' 台已授权设备':'该账号';
          const revoke=d.roleAdmins>0?'，同时撤回该账号的全部管理权限':'';
          return scope+(choice==='reader'?'只可下载':'可以上传和下载')+revoke+'。';
        };
        const save=action(box,'保存角色',()=>void submit(),'primary');
        const sync=()=>{
          const choice=input.value as Role;
          const changed=choice!==current && allowed(choice);
          save.disabled=!changed;
          hint.textContent=changed?explain(choice):d.requiresCode?
            '恢复管理权限需在新设备上获取管理核对码。':d.canPromote!==true && current!=='admin'?
            '设备首次连接后可提升角色。':current==='admin'?
            '管理权限仅限已确认的设备。':'更改后无需重新申请。';
        };
        input.addEventListener('change',sync);
        sync();
        async function submit() {
          const choice=input.value as Role;
          const live=()=>ok() && !busy && own() && box.isConnected && choice!==current &&
            allowed(choice) && input.value===choice;
          if (!live()) return;
          const who=d.name+' · Zotero ID '+d.userId+' · 设备 '+d.id.slice(0,8);
          if (!h.Services.prompt.confirm(win,'PaperBridge · 修改成员角色',
            who+'\n\n'+names[current]+' → '+names[choice]+'\n'+explain(choice)+
            '\n仅修改本组的 PaperBridge 权限。确认保存？') || !live()) return;
          busy=true;
          save.disabled=input.disabled=true;
          try {
            const result=await transport.manage({action:'set-role',id:d.id,role:choice,revision:d.roleRevision});
            if (result?.ok!==true || result.id!==d.id || result.role!==choice)
              throw new GateError('invalid_metadata');
            busy=false;
            if (ok()) {
              await reload();
              const card=win.document.getElementById('paperbridge-device-'+d.id);
              const next=card?.querySelector('.pb-role-editor select');
              if (ok() && next?.value===choice) {
                next.focus({preventScroll:true});
                card.scrollIntoView({block:'nearest'});
                const info=card.querySelector('.pb-role-help');
                info.textContent='已保存。对方点「检查服务连接」即可刷新。';
                info.setAttribute('role','status');
              }
            }
          } catch(e) {
            if (ok()) error(e);
          } finally {
            busy=false;
            if (box.isConnected) {input.disabled=false;sync();}
          }
        }
      }
      async function confirmAdmin(d:any,parent:any) {
        const allowed=()=>ok() && !busy && parent.isConnected && recovery && list.role==='owner' &&
          transport.session?.membership?.role==='owner' && d.status==='approved' &&
          d.id!==transport.session.membership.deviceId && d.role==='member' && d.viaAccount===true &&
          d.adminChallenge===true && !d.legacy;
        if (!allowed()) return;
        const input={value:''};
        const who=d.name+' · Zotero ID '+d.userId+' · 设备 '+d.id.slice(0,8);
        if (!h.Services.prompt.prompt(win,'PaperBridge · 核对管理员设备',
          who+'\n请输入本人从这台设备发来的 10 位管理核对码。',input,null,{value:false}) || !allowed())return;
        const code=input.value.trim().toUpperCase();
        if (!/^[A-F0-9]{10}$/.test(code)) {
          ui.warn('请输入新设备上的 10 位管理核对码。');
          return;
        }
        if (!h.Services.prompt.confirm(win,'PaperBridge · 确认管理权限',
          who+'\n\n仅授予这台设备管理员权限，可审批普通成员、撤销普通成员权限和修改同步策略。主管理员权限仍留在原设备。确认授予？') ||
          !allowed()) return;
        busy=true;
        try {
          await transport.manage({action:'confirm-admin',id:d.id,code});
          busy=false;
          if (ok()) await reload();
          await transport.validateConnection(true);
          refresh();
        } catch(e) { if(ok())error(e); }
        finally {busy=false;}
      }
      async function revokeAccount(target:any, id:string, parent:any) {
        if (!recovery || !ok() || busy || !parent.isConnected || target.self ||
            String(target.userId)===String(z.Users.getCurrentUserID()) ||
            !/^[0-9a-f-]{36}$/.test(id)) return;
        if (!h.Services.prompt.confirm(win,'PaperBridge · 撤销账号权限',
          target.name+' · Zotero ID '+target.userId+'\n\n该账号在本组的所有设备将失去访问权限，未完成的申请也会取消。再次加入需要重新审批。已下载的文件会保留。确认撤销？')) return;
        if (!ok() || busy || !parent.isConnected) return;
        busy=true;
        try {
          await transport.manage({action:'revoke-account',id});
          busy=false;
          if (ok()) await reload();
          await transport.validateConnection(true);
          refresh();
        } catch (e) { if (ok()) error(e); }
        finally {busy=false;}
      }
      const papers = groupPapers(list.stats);
      if (tab === 'approved' && list.stats?.version === 1) {
        const info = block(content,'paper-scope');
        if (papers === undefined) {
          block(info,'scope-note','旧版服务 · 分母为各设备识别的文献数');
        } else if (papers.total === null) {
          block(info,'scope-note','全组文献总数待核对，稍后请点刷新。');
        } else {
          const primary = block(info,'scope-total');
          el(primary,'span',papers.stale ? '上次核对' : '全组文献');
          el(primary,'strong',papers.total + ' 篇');
          const context = block(info,'scope-note',papers.stale ?
            papers.checked + ' · 总数待更新' : '已发布 PDF · ' + papers.checked + ' 核对');
          if (papers.stale) context.classList.add('pb-attention');
        }
      }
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
        el(empty,'strong',tab === 'pending' ? '暂无待审批的申请' : '暂无已批准的设备','empty-title');
      } else if (tab === 'pending') {
        block(content,'instructions','核实申请人后，粘贴对方的私信或输入 10 位核对码。');
      } else {
        const columns=block(content,'columns');
        columns.setAttribute('aria-hidden','true');
        if (papers) content.classList.add('pb-group-count');
        for (const label of ['成员与设备','插件版本',papers?'本地 PDF':'本地文献',papers?'条目同步':'目录同步','累计上传','累计下载'])
          block(columns,'col',label);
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
        const paste = el(content,'input','','paste');
        paste.placeholder = '粘贴核对信息，定位申请';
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
        const ownBackup=recovery && !pending && list.role==='owner' && d.self && d.mayRemoveSelfDevice &&
          d.id!==me?.deviceId && !d.ownerDevice;
        async function decide(action: 'approve' | 'reject' | 'revoke', code?: any, select?: any) {
          if (!ok() || busy || !card.isConnected || d.legacy || (d.self && !ownBackup) ||
              (d.ownerOnly && list.role !== 'owner') || (action === 'revoke' ? pending : !pending)) return;
          const payload: Record<string, string> = { id: d.id, action: recovery && action==='revoke' ? 'remove-device' : action };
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
            ? '授予「' + names[payload.role as Role] + '」'+(recovery ?
              '。本人以后验证 Zotero 账号即可在其他设备恢复'+(payload.role==='admin'?'组员权限，管理权限仅限此次设备':'相应的文献权限') : '')
            : pending
              ? '拒绝本次申请'
              : recovery ? '只移除这台设备，保留账号授权。本人以后仍可重新验证并接入' : '撤销该设备权限';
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

        if (!pending) {
          card.classList.add('pb-device');
          head.classList.add('pb-approved');
          const roleLabel = d.ownerDevice ? names.owner : names[role];
          block(person, 'role', roleLabel);
          if (recovery && list.role==='owner' && d.adminChallenge===true && role==='member' && d.viaAccount===true)
            block(identity,'device-id','待确认管理权限');
          if (repeated.has(d.userId) || (d.legacy && !d.ownerDevice))
            block(identity,'device-id','设备 ' + d.id.slice(0,8));
          const view = list.stats?.version === 1 ? usageView(list.stats, d.usage) : undefined;
          const usage = view && !view.empty ? view : undefined;
          const installed = d.clientVersion ?? d.usage?.clientVersion;
          const minimum = releases && activeFloor(releases.rules, releases.now);
          const below = minimum && !meets(installed, minimum);
          const versionText = stableVersion(installed) ? 'PaperBridge ' + installed : '版本未上报';
          const updateSupport = list.updateSupport===1 && list.stats?.version===1;
          const health = updateSupport && meets(installed,'0.19.2') ? healthLabel(d.update?.health,list.stats.now) : undefined;
          const reminder = updateSupport ? reminderLabel(d.update?.reminder,list.stats.now) : undefined;
          const summary = block(identity,'device-meta');
          if (usage) {
            const presence=block(summary,'presence',usage.online?'在线':'离线');
            if (usage.online) presence.classList.add('pb-live');
            const seen=block(summary,'seen');
            el(seen,'span','最近连接 ','sr');
            el(seen,'span',usage.seen);
            seen.title='最近连接 '+usage.seen;
          }
          const build=block(head,'build');
          if (releases) {
            const tag=block(build,'version');
            if (stableVersion(installed)) {
              el(tag,'span','PaperBridge ','sr');
              el(tag,'span',installed);
            } else tag.textContent=versionText;
            if (below) el(tag,'span',' · 需升级','version-low');
          }
          if (updateSupport) {
            const status=block(build,'update-status');
            if (health?.failed) {
              status.textContent='更新检查异常';
              status.classList.add('pb-update-alert');
            } else {
              status.textContent=!health?'更新状态未知':health.enabled?'自动更新':health.automatic;
            }
            status.title=health?.failed ? health.result : '自动更新 · '+(health?.automatic ?? '未上报');
          }
          if (!build.childNodes.length) build.textContent='—';
          const allowed = !d.legacy && (!d.self || ownBackup) && (!d.ownerOnly || list.role === 'owner');
          const toggle = action(head, '详情', () => {
            if (!ok() || busy) return;
            if (expanded.has(d.id)) expanded.delete(d.id);
            else expanded.add(d.id);
            showDetails();
            if (!details.hidden) {
              // Keep the user's row and its actions visible on short screens.
              const bottom=content.getBoundingClientRect().bottom;
              const overlap=details.getBoundingClientRect().bottom-bottom;
              const limit=card.getBoundingClientRect().top-content.getBoundingClientRect().top;
              if (overlap>0 && limit>0) content.scrollTop+=Math.min(overlap+14,limit);
            }
          }, 'disclosure');
          if (!usage) {
            block(card,'unreported',list.stats?.version!==1 ? '服务暂不支持设备统计。' :
              view ? '尚未收到设备活动' : '设备统计暂不可用');
          } else {
            const metrics=block(card,'metrics');
            const metric=(parent:any,label:string,value:string,cls:string,note?:string) => {
              const cell=block(parent,'metric');
              cell.classList.add('pb-'+cls);
              block(cell,'label',label);
              const main=block(cell,'value',value);
              if (note) block(cell,'detail',note);
              return main;
            };
            const c=usage.coverage;
            const local=block(metrics,'coverage');
            if (c && c.percent!==null) {
              const ring=block(local,'ring',c.percent+'%');
              ring.style.setProperty('--pct',c.percent+'%');
              ring.setAttribute('role','progressbar');
              ring.setAttribute('aria-label','本地已有 PDF 的文献');
              ring.setAttribute('aria-valuemin','0');
              ring.setAttribute('aria-valuemax',String(c.total));
              ring.setAttribute('aria-valuenow',String(c.present));
              ring.setAttribute('aria-valuetext',c.present+' / '+c.total+' 篇');
            }
            const report=usage.report;
            const pending=!report ? '待上报' : usage.conflict ? '待重新核对' : '总数待核对';
            metric(local,papers?'本地 PDF':'本地文献',c ? c.present+' / '+c.total+' 篇' : pending,'local',
              c?.received!=null ? '其中插件下载 '+c.received+' 篇' : undefined);
            if (papers) {
              const note=c && !papers.stale ?
                c.missingEntries ? '待同步 '+c.missingEntries+' 篇' : c.total ? '数量一致' : '暂无文献' : undefined;
              metric(metrics,'条目同步',c ? c.entries+' / '+c.total+' 篇' : pending,'entries',note);
            } else {
              const state=metric(metrics,'目录同步',usage.directory.label,'directory');
              if (!usage.directory.current && usage.directory.label==='待更新') state.classList.add('pb-attention');
            }
            metric(metrics,'累计上传',usage.uploaded.count,'sent',usage.uploaded.size);
            metric(metrics,'累计下载',usage.downloaded.count,'downloaded',usage.downloaded.size);
            if (usage.failed) block(card,'failed','最近传输　'+usage.result);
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
            let info:any;
            const section=(label:string) => {
              info=block(details,'breakdown');
              info.setAttribute('role','group');
              info.setAttribute('aria-label',label);
            };
            const pair = (label:string, value:string) => {
              const row = block(info, 'pair');
              el(row, 'span', label);
              el(row, 'strong', value);
            };
            if (updateSupport) {
              section('插件更新');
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
            if (usage) {
              section('同步与传输');
              if (papers) {
                const c=usage.coverage, r=usage.report;
                if (c && !papers.stale) {
                  pair('条目待同步',c.missingEntries+' 篇');
                  pair('待取 PDF',c.missingPDFs+' 篇');
                } else if (r) {
                  pair('上次条目',r.entries+' 篇');
                  pair('上次 PDF',r.present+' 篇');
                }
                pair('附件目录',usage.directory.label);
              }
              pair('目录确认', usage.directory.progress);
              pair('目录检查', usage.directory.checked);
              if (usage.report) pair('文献上报', usage.report.updated);
              else pair('文献上报','等待上报');
              if (!usage.failed) pair('最近传输', usage.result);
              if (papers && !papers.stale && (usage.conflict || usage.coverage?.missingEntries)) {
                block(info,'explain', usage.directory.current ?
                  '请在该设备同步 Zotero，再点「更多操作 → 检查附件索引更新」。' :
                  '请在该设备同步 Zotero 并检查附件索引，等待重新上报。');
              }
            }
            section('设备与账号');
            if (d.email && !d.ownerDevice) pair(d.legacy?'设备来源':'联系邮箱',d.email);
            pair('Zotero ID', String(d.userId));
            pair('设备编号', d.id.slice(0,8));
            if (Number.isSafeInteger(d.roleChangedAt) && d.roleChangedAt>0 && d.roleChangedAt<=8640000000000000)
              pair('角色修改',date(d.roleChangedAt,list.stats?.now || Date.now()));
            if (recovery && !d.legacy) pair('接入方式',d.viaAccount ? 'Zotero 账号恢复' : '管理员审批');
            if (recovery && d.role==='admin' && Number.isSafeInteger(d.adminConfirmedAt) &&
                d.adminConfirmedAt>0 && d.adminConfirmedAt<=8640000000000000)
              pair('管理确认',date(d.adminConfirmedAt,list.stats?.now || Date.now()));
            if (!d.legacy && Number.isSafeInteger(d.created) && d.created > 0 && d.created <= 8640000000000000)
              pair('申请时间', date(d.created, list.stats?.now || Date.now()));
            const actions=details.querySelector('.pb-update-action');
            if (actions) details.appendChild(actions);
            if (allowed) {
              roleEditor(d,details);
              const group = block(details, 'device-actions');
              if (recovery && list.role==='owner' && d.adminChallenge===true && role==='member' && d.viaAccount===true)
                action(group,'确认管理权限',()=>void confirmAdmin(d,group),'quiet');
              action(group, recovery?'移除这台设备':'撤销权限', () => void decide('revoke'), 'danger');
              if (recovery && d.accountId)
                action(group,'撤销账号权限',()=>void revokeAccount(d,d.accountId,group),'danger');
            } else if (!d.legacy) {
              block(details, 'hint', d.self ? '本人设备，不能自行撤销。' : '需要主管理员处理。');
            }
          }
          showDetails();
          continue;
        }
        block(person,'hint',d.email);
        const stamp = block(identity, 'stamp');
        block(stamp, 'id', 'Zotero ID ' + d.userId);
        block(stamp, 'id', '设备 ' + d.id.slice(0, 8));
        block(stamp, 'id', new Date(d.created).toLocaleString('zh-CN', {
          year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
        }));
        block(head, 'role', '申请身份　'+names[role]);
        if (d.previouslyApproved===true)
          block(card,'hint','该账号已有授权。请让本人在申请进度里点「用 Zotero 账号恢复」，无需再次审批。');
        if (d.self || (d.ownerOnly && list.role !== 'owner')) {
          block(card, 'hint', d.self ? '本人设备，不能自行审批或撤销。' : '需要主管理员处理。').style.marginTop = '12px';
          continue;
        }
        const fields = block(card, 'actions');
        const select = field(fields, '授予身份', 'select');
        const ceiling=d.readerOnly===true?'reader':role;
        for (const id of roles.slice(0, roles.indexOf(ceiling) + 1)) el(select, 'option', names[id]).value = id;
        select.value = ceiling;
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
      if (tab==='approved' && dormant.length) {
        block(content,'instructions','以下账号已获批，当前没有已连接的设备。本人可通过 Zotero 恢复接入。');
        for (const d of dormant) {
          if (!d || !['reader','member'].includes(d.role) || !/^[1-9]\d{0,14}$/.test(d.userId)) continue;
          const row=ui.row(content);
          row.classList.add('pb-resume');
          block(row,'hint',d.name+' · '+names[d.role as Role]+' · Zotero ID '+d.userId);
          if (!d.self) action(row,'撤销账号权限',()=>void revokeAccount(d,d.id,row),'danger');
        }
      }
      if (tab === 'approved' && items.length) {
        const note = list.stats?.version === 1
          ? (papers ? '全组按有已发布 PDF 的文献去重，排除回收站。条目同步统计设备已识别的文献，本地 PDF 统计其中已有至少一份匹配文件的文献。待取 PDF 只计算已识别条目。离线设备显示上次上报值，数量一致也可能包含不同条目。详情中的附件目录包含历史发布记录。' :
            '旧版服务的本地文献按设备去重。目录同步包含历史发布记录。') +
            ' 在线指近 5 分钟有连接。累计下载含重复传输。只上报汇总，不记录阅读明细。'
          : '升级到 0.16.0 或更高版本的服务后可查看设备统计。';
        ui.help(content,'统计口径与隐私',note + (list.updateSupport===1 ? ' 更新检查时间来自设备，已下发不代表已读。' : '') + (list.legacyMore ? ' 早期邀请仅展示前 128 台设备。' : ''));
      }
    } catch (e) {
      if (ok()) {
        body.replaceChildren();
        error(e);
        action(block(body,'empty'), '重新加载', () => void reload());
      }
    } finally {
      busy = false;
      loading.removeAttribute('aria-busy');
      reloadButton.disabled = false;
    }
  }
  await reload();
}
export function closePanel(win: any) {
  const el = win.document.getElementById('paperbridge-panel');
  if (el) el.dispatchEvent(new win.Event('pb-close'));
}
