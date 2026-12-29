export const ORIGIN = 'https://api.zotero.org';
export type Identity = { storageNamespace: string; groupId: string; attachmentKey: string };
export const formats = ['application/pdf','text/html','image/png','image/jpeg','image/gif','image/webp'] as const;
export type AttachmentType = typeof formats[number];
export function supportedType(m: unknown): m is AttachmentType {
  return typeof m === 'string' && (formats as readonly string[]).includes(m);
}
export type Manifest = Identity & {
  schemaVersion: 1;
  zoteroAPIOrigin: typeof ORIGIN;
  libraryType: 'group';
  parentItemKey: string | null;
  manifestRevision: number;
  contentRevision: 1;
  status: 'ready';
  sha256: string;
  sizeBytes: number;
  mimeType: AttachmentType;
};
export type TaskState =
  | 'waiting_metadata'
  | 'staged'
  | 'uploading'
  | 'verifying'
  | 'ready'
  | 'retry_wait'
  | 'needs_auth'
  | 'conflict'
  | 'cancelled'
  | 'blocked';
export class GateError extends Error {
  code: string;
  retryAfterMs?: number;
  minimum?: string;
  constructor(code: string, retryAfterMs?: number) {
    super(`PaperBridge: ${code}`);
    this.name = 'GateError';
    this.code = code;
    if (retryAfterMs && Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0)
      this.retryAfterMs = retryAfterMs;
  }
}
export function identityKey(i: Identity): string {
  if (
    !i ||
    typeof i.storageNamespace !== 'string' ||
    typeof i.groupId !== 'string' ||
    typeof i.attachmentKey !== 'string' ||
    !/^[a-zA-Z0-9_-]{8,64}$/.test(i.storageNamespace) ||
    !/^[1-9][0-9]{0,14}$/.test(i.groupId) ||
    !/^[A-Z0-9]{8}$/.test(i.attachmentKey)
  )
    throw new GateError('invalid_identity');
  return `${ORIGIN}/${i.storageNamespace}/groups/${i.groupId}/${i.attachmentKey}`;
}
export function validateManifest(m: Manifest, expected: Identity, maxBytes: number): Manifest {
  if (
    identityKey(m) !== identityKey(expected) ||
    m.zoteroAPIOrigin !== ORIGIN ||
    m.schemaVersion !== 1 ||
    m.libraryType !== 'group' ||
    m.contentRevision !== 1 ||
    m.manifestRevision !== 1 ||
    m.status !== 'ready' ||
    !supportedType(m.mimeType) ||
    typeof m.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(m.sha256) ||
    !Number.isSafeInteger(m.sizeBytes) ||
    m.sizeBytes < 8 ||
    m.sizeBytes > maxBytes ||
    (m.parentItemKey !== null &&
      (typeof m.parentItemKey !== 'string' || !/^[A-Z0-9]{8}$/.test(m.parentItemKey)))
  ) {
    throw new GateError('invalid_manifest');
  }
  return m;
}
export function validateLeaf(leaf: string): string {
  if (
    typeof leaf !== 'string' ||
    !leaf ||
    leaf === '.' ||
    leaf === '..' ||
    /[\\/\x00-\x1f<>:"|?*]/.test(leaf) ||
    /[. ]$/.test(leaf) ||
    /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(leaf)
  ) {
    throw new GateError('unsafe_filename');
  }
  return leaf;
}
export function sameContent(
  a: Pick<Manifest, 'sha256' | 'sizeBytes'>,
  b: Pick<Manifest, 'sha256' | 'sizeBytes'>,
): boolean {
  return a.sha256 === b.sha256 && a.sizeBytes === b.sizeBytes;
}
export function assertBinding(
  task: { userId: string; profileId: string },
  userId: string,
  profileId: string,
) {
  if (!userId || task.userId !== userId || task.profileId !== profileId)
    throw new GateError('account_changed');
}
export function classify(code: string): TaskState {
  if (['account_changed', 'needs_auth', 'permission_denied'].includes(code)) return 'needs_auth';
  if (
    [
      'content_conflict',
      'operation_conflict',
      'parent_changed',
      'local_content_changed',
      'legacy_requires_consensus',
    ].includes(code)
  )
    return 'conflict';
  if (
    [
      'repair_changed', 'policy_changed', 'policy_size', 'invalid_policy', 'auto_missing', 'auto_no_permission',
      'pdf_over_limit',
      'invalid_size',
      'unsafe_filename',
      'invalid_manifest',
      'invalid_metadata',
      'invalid_identity',
      'not_pdf',
      'disk_full',
      'dav_unsafe',
      'dav_protocol',
      'dav_listing',
      'drive_url',
      'drive_full',
      'drive_vault',
      'drive_folder',
      'drive_missing',
      'staging_full',
      'object_missing',
      'object_corrupt',
      'staging_corrupt',
      'unsafe_staging_entry',
      'path_escape',
      'symlink_rejected',
      'path_alias_rejected',
      'conflict_copy_too_large',
      'snapshot_missing',
      'unsupported_attachment',
      'snapshot_multiple',
      'attachment_unavailable',
    ].includes(code)
  )
    return 'blocked';
  if (['attachment_deleted', 'group_removed'].includes(code)) return 'cancelled';
  if (['waiting_metadata', 'not_published'].includes(code)) return 'waiting_metadata';
  return 'retry_wait';
}
