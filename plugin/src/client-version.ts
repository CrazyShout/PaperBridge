import { GateError } from '../../shared/model.ts';
import { validGeneration } from './policy.ts';

export type ClientPolicy = {
  revision: string;
  mode: 'off' | 'warn' | 'required';
  minimum: string;
  enforceAt: number;
  changedAt: number;
  now: number;
};
export type UpdateNotice = {
  minimum: string;
  kind: 'warn' | 'scheduled' | 'required';
  deadline?: number;
};

export function stableVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 17 &&
    /^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/.test(value);
}
export function meets(version: unknown, minimum: unknown) {
  if (!stableVersion(version) || !stableVersion(minimum)) return false;
  const a = version.split('.'), b = minimum.split('.');
  for (let n = 0; n < 3; ++n) if (a[n] !== b[n]) return Number(a[n]) > Number(b[n]);
  return true;
}
export function versionHeader(version?: string): Record<string,string> {
  return stableVersion(version) ? { 'X-PaperBridge-Version': version } : {};
}

export function parseClientPolicy(raw: any): ClientPolicy {
  const timestamp = (v: number) => Number.isSafeInteger(v) && v >= 0 && v <= 8640000000000000;
  if (!raw || !['off','warn','required'].includes(raw.mode) ||
      !timestamp(raw.enforceAt) || !timestamp(raw.changedAt) || !timestamp(raw.now) || !raw.now ||
      (raw.revision === 'initial' ? raw.mode !== 'off' || raw.changedAt !== 0 :
        !validGeneration(raw.revision) || (raw.mode !== 'off' && !raw.changedAt)) ||
      (raw.mode === 'off' ? raw.minimum !== '' : !meets(raw.minimum,'0.19.0')) ||
      (raw.mode === 'required' ? raw.enforceAt < raw.changedAt ||
        raw.enforceAt - raw.changedAt > 7*86400000 : raw.enforceAt !== 0))
    throw new GateError('invalid_client_policy');
  const {revision,mode,minimum,enforceAt,changedAt,now} = raw;
  return {revision,mode,minimum,enforceAt,changedAt,now};
}

export type VersionList = {
  revision: string;
  now: number;
  rules: ClientPolicy[];
};
export function parseVersionList(value: any): VersionList {
  if (!value || !Array.isArray(value.rules) || value.rules.length > 64 ||
      !Number.isSafeInteger(value.now) || value.now <= 0 || value.now > 8640000000000000 ||
      (value.revision==='initial' ? value.rules.length : !validGeneration(value.revision)))
    throw new GateError('invalid_client_policy');
  const {revision,now} = value;
  const rules = value.rules.map((r: any) => parseClientPolicy({...r,revision,now}));
  if (rules.some((r: ClientPolicy)=>r.mode==='off') ||
      new Set(rules.map((r:ClientPolicy)=>r.minimum)).size !== rules.length)
    throw new GateError('invalid_client_policy');
  return {revision,now,rules};
}

// The current installed release, prior rules, and versions reported by
// devices form a bounded picker. An arbitrary future target is never offered.
export function releaseChoices(current: string, rules: ClientPolicy[], versions: unknown[]) {
  return [...new Set([current,...rules.map(r=>r.minimum),...versions,'0.19.0']
    .filter((v):v is string=>stableVersion(v) && meets(v,'0.19.0') && meets(current,v)))]
    .sort((a,b)=>a===b?0:meets(a,b)?-1:1);
}
export function activeFloor(rules: ClientPolicy[], now: number) {
  return rules.filter(r=>r.mode==='required' && r.enforceAt<=now)
    .reduce((v,r)=>meets(v,r.minimum)?v:r.minimum,'');
}

export function updateNotice(policy: ClientPolicy, version?: string): UpdateNotice | undefined {
  if (policy.mode === 'off' || meets(version, policy.minimum)) return;
  if (policy.mode === 'warn') return {kind:'warn',minimum:policy.minimum};
  return policy.enforceAt <= policy.now
    ? {kind:'required',minimum:policy.minimum}
    : {kind:'scheduled',minimum:policy.minimum,deadline:policy.enforceAt};
}
export function noticeText(notice: UpdateNotice) {
  const target = notice.minimum ? '到 ' + notice.minimum + ' 或更高版本' : '到兼容的新版';
  const hint = '点击顶部 PaperBridge 检查更新，或在「工具 → 插件」中更新。';
  if (notice.kind === 'warn') return '管理员建议将 PaperBridge 更新' + target + '。当前传输正常开放。' + hint;
  if (notice.kind === 'scheduled') return '请在 ' + new Date(notice.deadline!).toLocaleString() +
    ' 前将 PaperBridge 更新' + target + '，届时旧版本将暂停本组的云端传输。' + hint;
  return '请将 PaperBridge 更新' + target + '。本组云端传输已暂停，本地文件和待办已保留。' + hint;
}
