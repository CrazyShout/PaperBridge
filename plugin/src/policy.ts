import { GateError } from '../../shared/model.ts';

export type UploadPolicy = {
  revision: string;
  generation: string;
  mode: 'manual' | 'pdf' | 'all';
  retry: boolean;
  maxBytes: number;
  enabledAt: number;
};

export const policyModes = {
  manual: '仅手动发布',
  pdf: '自动上传新增 PDF',
  all: '自动上传所有支持的新增附件',
} as const;
export const validGeneration = (v: unknown) =>
  typeof v === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);

export function parsePolicy(p: any, cap: number): UploadPolicy {
  if (
    !p ||
    !['manual', 'pdf', 'all'].includes(p.mode) ||
    typeof p.retry !== 'boolean' ||
    !Number.isSafeInteger(p.maxBytes) ||
    p.maxBytes < 8 ||
    p.maxBytes > cap ||
    !Number.isSafeInteger(p.enabledAt) ||
    p.enabledAt < 0 ||
    !(
      (p.mode === 'manual' && p.revision === 'initial' && p.generation === 'initial') ||
      (validGeneration(p.revision) && validGeneration(p.generation))
    )
  )
    throw new GateError('invalid_policy');
  return {
    revision: p.revision,
    generation: p.generation,
    mode: p.mode,
    retry: p.retry,
    maxBytes: p.maxBytes,
    enabledAt: p.enabledAt,
  };
}

export function includesType(p: UploadPolicy, mime: string) {
  return p.mode === 'all' || (p.mode === 'pdf' && mime === 'application/pdf');
}
