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
      'appearance:none;cursor:pointer;font-weight:550;padding:8px 13px;font-size:13px;border-radius:7px;color:#16345a;border:1px solid #d1ddea;background:#f5f9fe;' +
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
      const first = controls[0],
        last = controls.at(-1);
      if (e.shiftKey && doc.activeElement === first) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && doc.activeElement === last) {
        e.preventDefault();
        first?.focus();
      }
    }
  });
  const done = button(top, '关闭', close, 'border:none;background:#fff;color:#51657c;padding:5px;');
  el(panel, 'h2', title, 'font-size:23px;letter-spacing:-.4px;margin:10px 0 5px;color:#102e55;');
  const muted = (p: any, t: string) =>
    el(p, 'div', t, 'font-size:13px;line-height:1.6;color:#536782;overflow-wrap:anywhere;');
  muted(panel, subtitle);
  const body = el(panel, 'div', '', 'margin:16px 0 0;display:block;');
  const message = el(
    panel,
    'div',
    '',
    'white-space:pre-wrap;color:#993611;font-size:13px;overflow-wrap:anywhere;',
  );
  message.setAttribute('role', 'status');
  const warn = (s: string) => {
    message.style.marginTop = s ? '12px' : '0';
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
  return { el, row, body, field, button, choose, close, warn, muted, primary, shade };
}

export function requestForm(
  win: any,
  server: ServerProfile,
  lib: any,
  userId: string,
): Promise<Contact | undefined> {
  return new Promise((resolve) => {
    const ui = layout(win, '申请加入 PaperBridge', lib.name + ' · Zotero 账号 ' + userId, 480, () =>
      resolve(undefined),
    );
    const { el, body, field, choose, muted, button } = ui;
    const site = el(
      body,
      'div',
      '',
      'border-radius:9px;background:#edf4fe;padding:11px 14px;overflow-wrap:anywhere;',
    );
    el(site, 'strong', '百度网盘 · OpenList', 'display:block;color:#174a98;');
    muted(site, server.origin + '  ·  群组 ' + server.groupId);
    const name = field(body, '姓名', 'text'),
      email = field(body, '联系邮箱', 'email', 200);
    const role = choose(body, '申请身份', roles, 'member');
    const explanation = muted(body, info.member);
    role.addEventListener('change', () => {
      explanation.textContent = info[role.value as Role];
    });
    el(
      body,
      'p',
      '请确认上方服务来自群组管理员。提交后，管理员会看到你的姓名、邮箱、Zotero 账号编号和申请身份。审批前请私下发送设备核对码。',
      'font-size:13px;color:#536782;margin:15px 0 16px;',
    );
    const buttons = ui.row(body);
    buttons.style.justifyContent = 'flex-end';
    button(buttons, '取消', ui.close);
    button(
      buttons,
      '提交申请',
      () => {
        const form = { name: name.value.trim(), email: email.value.trim(), requested: role.value };
        try {
          validForm(form);
        } catch {
          ui.warn(describeError('invalid_application'));
          return;
        }
        resolve(form);
        ui.close();
      },
      ui.primary,
    );
    name.focus();
  });
}
export function progressPanel(win: any, app: Application, action: (cancel: boolean) => void) {
  const status = app.current;
  if (!status) return;
  const ui = layout(
    win,
    stateLabel[status.status] || '申请进度',
    '群组 ' + status.group + ' · 申请身份 ' + names[status.role],
    474,
    () => {},
  );
  const { body, el, muted, button } = ui;
  if (!app.pending) {
    muted(body, '本机未获得本次授权。如需重新申请，请从工具菜单重新导入通用设置。');
    return;
  }
  el(body, 'div', '设备核对码', 'font-weight:600;color:#375779;');
  const code = el(
    body,
    'input',
    '',
    'font:600 23px monospace;color:#124589;border:0;padding:12px;background:#f0f6ff;letter-spacing:3px;text-align:center;width:100%;margin:8px 0 12px;border-radius:8px;',
  );
  code.readOnly = true;
  code.value = status.code;
  code.setAttribute('aria-label', '设备核对码');
  code.addEventListener('click', () => code.select());
  muted(
    body,
    '请用管理员熟悉的私聊账号，把 Zotero ID ' +
      status.userId +
      ' 和核对码一起发给管理员。申请保留 7 天。等待期间不会接管群组附件，Zotero 打开时会自动查询回执。',
  );
  const buttons = ui.row(body);
  buttons.style.marginTop = '18px';
  if (status.status !== 'approved')
    button(buttons, '撤回申请', () => {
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
    ui.primary,
  );
}
export async function managePanel(
  win: any,
  h: Host,
  transport: Transport,
  live: () => boolean,
  refresh: () => void,
) {
  const ui = layout(
    win,
    '成员管理',
    '仅管理 PaperBridge 设备。姓名和邮箱由申请人填写，请通过已知联系方式核对本人、Zotero ID 和设备码。',
    700,
    () => {},
  );
  const { body, el, muted, button } = ui;
  const ok = () => ui.shade.isConnected && live();
  let tab = 'pending',
    busy = false,
    version = 0;
  const error = (e: any) => ui.warn(describeError(e instanceof GateError ? e.code : 'operation_failed'));
  async function reload() {
    if (!ok() || busy) return;
    busy = true;
    const current = ++version;
    ui.warn('');
    body.replaceChildren();
    muted(body, '正在核对权限…');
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
      const all = list.items;
      body.replaceChildren();
      const tabs = ui.row(body);
      for (const [id, label] of [
        ['pending', '待审批'],
        ['approved', '已授权'],
      ]) {
        const count = all.filter((d: any) => d.status === id).length;
        button(
          tabs,
          label + '  ' + count,
          () => {
            tab = id;
            void reload();
          },
          tab === id ? ui.primary : '',
        );
      }
      if (list.policy)
        button(
          tabs,
          '群组同步设置',
          () => {
            tab = 'policy';
            void reload();
          },
          tab === 'policy' ? ui.primary : '',
        );
      button(tabs, '刷新', () => void reload());
      muted(tabs, '本机 · ' + names[list.role as 'admin' | 'owner']);
      if (tab === 'policy') {
        const cap = transport.session?.maxBytes ?? 0;
        const current = parsePolicy(list.policy, cap);
        el(body, 'h3', '群组 ' + list.groupId + ' · 上传策略', 'font-size:17px;margin:23px 0 8px;');
        const mode = ui.field(body, '新增存储型附件', 'select');
        for (const [id, label] of Object.entries(policyModes)) el(mode, 'option', label).value = id;
        mode.value = current.mode;
        muted(
          body,
          '仅自动处理本机新加入本组的附件，等待 Zotero 同步题录。切换模式后，旧自动任务需手动确认，不会回扫历史文件。',
        );
        const line = ui.row(body);
        const limit = ui.field(line, '单份上传上限（MiB）', 'number');
        limit.min = '1';
        limit.step = '1';
        limit.max = String(Math.floor(cap / 1048576));
        limit.value = String(current.maxBytes / 1048576);
        const retry = ui.field(line, '自动上传失败后', 'select');
        el(retry, 'option', '自动重试').value = 'yes';
        el(retry, 'option', '等待手动重试').value = 'no';
        retry.value = current.retry ? 'yes' : 'no';
        muted(
          body,
          '服务上限 ' +
            cap / 1048576 +
            ' MiB。下载按需进行，不受上传上限调整影响。已发布的原件不自动覆盖或删除。服务器串行写入。',
        );
        const save = button(
          body,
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
                  body,
                  'div',
                  '已保存到服务器。其他设备下次检查策略时生效。',
                  'margin:12px 0;color:#09624d;font-weight:600;',
                );
            } catch (e) {
              if (ok()) error(e);
            } finally {
              busy = false;
              save.disabled = false;
            }
          },
          ui.primary + 'margin-top:18px;',
        );
        return;
      }
      const items = all.filter((d: any) => d.status === tab);
      if (!items.length)
        el(
          body,
          'div',
          tab === 'pending' ? '暂无待审批申请' : '暂无已批准的成员设备',
          'padding:42px 12px;text-align:center;color:#526b87;',
        );
      for (const d of items) {
        if (!roles.includes(d.requested) || !/^([a-f0-9-]{36})$/.test(d.id)) continue;
        const card = el(body, 'div', '', 'border-top:1px solid #dee6f0;padding:15px 0;margin-top:13px;');
        const head = ui.row(card);
        el(head, 'strong', d.name, 'font-size:16px;overflow-wrap:anywhere;');
        muted(head, d.email);
        muted(
          card,
          'Zotero ID  ' +
            d.userId +
            '  ·  ' +
            new Date(d.created).toLocaleString() +
            '  ·  设备 ' +
            d.id.slice(0, 8),
        );
        const pending = d.status === 'pending';
        const role = (pending ? d.requested : d.role) as Role;
        el(
          card,
          'span',
          (pending ? '申请' : '已授予') + ' · ' + names[role],
          'display:inline-block;margin:8px 0;color:#135d53;background:#e8f6ef;padding:3px 8px;border-radius:5px;',
        );
        if (d.self || (d.ownerOnly && list.role !== 'owner')) {
          muted(card, d.self ? '本人设备，不能自行审批或撤销。' : '需要主管理员处理。');
          continue;
        }
        const actions = ui.row(card);
        const select = pending
          ? ui.choose(actions, '授予身份', roles.slice(0, roles.indexOf(role) + 1), role)
          : null;
        const code = pending ? ui.field(actions, '本人发来的核对码', 'text', 11) : null;
        async function decide(action: string) {
          if (!ok() || busy) return;
          const payload: Record<string, string> = { id: d.id, action };
          const approve = action === 'approve';
          if (approve) {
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
              d.name + ' · Zotero ID ' + d.userId + '\n' + verb + '？',
            )
          )
            return;
          if (!ok()) return;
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
        if (pending) button(actions, '通过', () => void decide('approve'), ui.primary);
        button(
          actions,
          pending ? '拒绝' : '撤销权限',
          () => void decide(pending ? 'reject' : 'revoke'),
          'color:#9d3524;',
        );
      }
    } catch (e) {
      if (ok()) {
        body.replaceChildren();
        error(e);
        button(body, '重新加载', () => void reload());
      }
    } finally {
      busy = false;
    }
  }
  await reload();
}
export function closePanel(win: any) {
  const el = win.document.getElementById('paperbridge-panel');
  if (el) el.dispatchEvent(new win.Event('pb-close'));
}
