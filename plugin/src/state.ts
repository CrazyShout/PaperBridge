import { GateError, identityKey, validateManifest, type Manifest } from '../../shared/model.ts';
import type { Config, Host } from './host.ts';
import { validateRelay } from './member-relay.ts';
import { parsePolicy, validGeneration, type UploadPolicy } from './policy.ts';
import type { Task } from './queue.ts';

export type State = {
  schemaVersion: 1;
  profileId: string;
  userId: string;
  manifests: Record<string, Manifest>;
  // Local provenance only. Never send the identity map to the relay.
  received?: Record<string,true>;
  tasks: Record<string, Task>;
  conflicts: Record<string, string>;
  isolationFault?: boolean;
  paused?: boolean;
  lastPolicy?:UploadPolicy;
  lastWrite?:boolean;
  retiredTasks?: Record<string, Task>;
  publicationCursors?: Record<string, string>;
  hints?: Record<string, Manifest>;
};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const keyPattern =
  /^https:\/\/api\.zotero\.org\/([A-Za-z0-9_-]{8,64})\/groups\/([1-9][0-9]{0,14})\/([A-Z0-9]{8})$/;
const taskStates = new Set([
  'waiting_metadata',
  'staged',
  'uploading',
  'verifying',
  'ready',
  'retry_wait',
  'needs_auth',
  'conflict',
  'cancelled',
  'blocked',
]);
const isRecord = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value);
const isGroup = (v: unknown) => typeof v === 'string' && /^[1-9][0-9]{0,14}$/.test(v);
const optionalBoolean = (v: unknown) => v === undefined || typeof v === 'boolean';
const guid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
function validOneDrive(config: Config) {
  const d = config.oneDrive;
  if (!d || !isRecord(d) || config.webDAV !== undefined ||
      config.groupIds.length !== 1 || !/^od-[a-zA-Z0-9_-]{5,59}$/.test(config.storageNamespace) ||
      typeof d.clientId !== 'string' || (d.clientId !== '' && !guid.test(d.clientId)) ||
      typeof d.tenant !== 'string' || (!guid.test(d.tenant) && !['common', 'organizations', 'consumers'].includes(d.tenant)) ||
      !validPins(d,config)) return false;
  if (d.cliFolder !== undefined && (
    d.tenant !== 'consumers' || d.clientId !== '' || typeof d.cliFolder !== 'string' ||
    !/^[a-zA-Z0-9!._-]{1,256}#[a-zA-Z0-9!._-]{1,256}$/.test(d.cliFolder) ||
    !d.cliFolder.split('#').every(id => id !== '.' && id !== '..')
  )) return false;
  return true;
}
function validWebDAV(config: Config) {
  const d = config.webDAV;
  return !!d && isRecord(d) && Object.keys(d).every(k => ['owner','folder','papers'].includes(k)) &&
    config.oneDrive === undefined && config.groupIds.length === 1 && /^dav-[a-f0-9]{32}$/.test(config.storageNamespace) &&
    typeof d.owner === 'boolean' && typeof d.folder === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(d.folder) &&
    config.maxBytes <= 64 * 1024 * 1024 && validPins(d, config);
}
function validPins(d: NonNullable<Config['webDAV'] | Config['oneDrive']>, config: Config) {
  if (!isRecord(d.papers) || !Object.keys(d.papers).length || Object.keys(d.papers).length > 1000) return false;
  return Object.entries(d.papers).every(([key, p]) =>
    /^[A-Z0-9]{8}$/.test(key) && isRecord(p) &&
    typeof p.sha256 === 'string' && /^[a-f0-9]{64}$/.test(p.sha256) &&
    Number.isSafeInteger(p.sizeBytes) && p.sizeBytes >= 8 && p.sizeBytes <= config.maxBytes &&
    (p.parentItemKey === null || (typeof p.parentItemKey === 'string' && /^[A-Z0-9]{8}$/.test(p.parentItemKey))));
}
export function validateConfig(config: Config, dataDir: string) {
  if (
    !isRecord(config) ||
    config.schemaVersion !== 1 ||
    typeof config.profileId !== 'string' ||
    !uuid.test(config.profileId) ||
    config.dataDir !== dataDir ||
    typeof config.storageNamespace !== 'string' ||
    !/^[a-zA-Z0-9_-]{8,64}$/.test(config.storageNamespace) ||
    !Array.isArray(config.groupIds) ||
    config.groupIds.length < 1 ||
    config.groupIds.length > 100 ||
    new Set(config.groupIds).size !== config.groupIds.length ||
    !config.groupIds.every(isGroup) ||
    !Number.isSafeInteger(config.maxBytes) ||
    config.maxBytes < 8 ||
    config.maxBytes > 512 * 1024 * 1024 ||
    !isGroup(config.expectedUserId) ||
    !optionalBoolean(config.autoUpload) ||
    ((config.oneDrive !== undefined || config.webDAV !== undefined) &&
      (config.endpoint !== undefined || config.sessionToken !== undefined)) ||
    (config.oneDrive !== undefined && !validOneDrive(config)) ||
    (config.webDAV !== undefined && !validWebDAV(config)) ||
    !isRecord(config.standardHashes) ||
    Object.entries(config.standardHashes).some(
      ([k, v]) =>
        !/^(?:[1-9][0-9]{0,14}\/)?[A-Z0-9]{8}$/.test(k) || typeof v !== 'string' || !/^[a-f0-9]{64}$/.test(v),
    )
  )
    throw new GateError('invalid_config');
  if (config.relay !== undefined) validateRelay(config);
}
export function validateState(state: State, config: Config, p: Host['PathUtils']): State {
  if (
    !isRecord(state) ||
    state.schemaVersion !== 1 ||
    state.profileId !== config.profileId ||
    !isRecord(state.tasks) ||
    !isRecord(state.manifests) ||
    !isRecord(state.conflicts) ||
    (state.retiredTasks !== undefined && !isRecord(state.retiredTasks)) ||
    !optionalBoolean(state.paused) ||
    !optionalBoolean(state.isolationFault)
  )
    throw new GateError('invalid_state');
  if (state.userId !== config.expectedUserId) throw new GateError('account_changed');
  if (state.received !== undefined && (!isRecord(state.received) ||
      Object.entries(state.received).some(([k,v])=>v!==true || !Object.hasOwn(state.manifests,k))))
    throw new GateError('invalid_state');
  if (!optionalBoolean(state.lastWrite)) throw new GateError('invalid_state');
  if (state.lastPolicy !== undefined) {
    if(!config.daily)throw new GateError('invalid_state');
    state.lastPolicy=parsePolicy(state.lastPolicy,config.maxBytes);
  }
  if (state.publicationCursors !== undefined &&
      (!isRecord(state.publicationCursors) || Object.entries(state.publicationCursors).some(([key, value]) =>
        !/^[a-zA-Z0-9_-]{8,64}\/[1-9][0-9]{0,14}$/.test(key) ||
        typeof value !== 'string' || !/^[a-f0-9]{24}\.(?:0|[1-9][0-9]{0,15})$/.test(value))))
    throw new GateError('invalid_state');
  if (state.hints !== undefined) {
    if (!isRecord(state.hints) || Object.keys(state.hints).length > (config.daily ? 2048 : 512)) throw new GateError('invalid_state');
    for (const [key, m] of Object.entries(state.hints)) {
      validateManifest(m,m,config.maxBytes);
      if (key !== identityKey(m) || m.storageNamespace !== config.storageNamespace)
        throw new GateError('invalid_state');
    }
  }
  const seen = new Set<string>();
  function taskCheck(task: Task) {
    if (
      !isRecord(task) ||
      typeof task.operationId !== 'string' ||
      !uuid.test(task.operationId) ||
      seen.has(task.operationId) ||
      task.profileId !== config.profileId ||
      task.userId !== state.userId ||
      !taskStates.has(task.state) ||
      (task.auto!==undefined && (!config.daily || task.kind!=='upload' || !isRecord(task.auto) ||
        (task.auto.generation!=='pending' && !validGeneration(task.auto.generation)) ||
        !Number.isSafeInteger(task.auto.observedAt) || task.auto.observedAt<=0 || typeof task.auto.retry!=='boolean')) ||
      (task.repairVersion!==undefined && (!task.auto || !task.singleOnly || task.pack!==undefined ||
        !Number.isSafeInteger(task.repairVersion) || task.repairVersion<1)) ||
      !optionalBoolean(task.singleOnly) ||
      (task.pack !== undefined && (!task.auto || task.singleOnly || typeof task.pack !== 'string' ||
        task.pack.length > 295 || task.pack.split(',').length < 2 || task.pack.split(',').length > 8 ||
        !task.pack.split(',').includes(task.operationId) || task.pack.split(',').some((v:string) => !uuid.test(v)))) ||
      !task.kind ||
      !['upload', 'download'].includes(task.kind) ||
      !isGroup(task.groupId) ||
      typeof task.attachmentKey !== 'string' ||
      !/^[A-Z0-9]{8}$/.test(task.attachmentKey) ||
      (task.parentItemKey != null &&
        (typeof task.parentItemKey !== 'string' || !/^[A-Z0-9]{8}$/.test(task.parentItemKey))) ||
      [task.attempts, task.nextAttemptAt].some(
        (v) => v !== undefined && (!Number.isSafeInteger(v) || v < 0),
      ) ||
      (task.error !== undefined && (typeof task.error !== 'string' || !/^[a-z_]{1,64}$/.test(task.error))) ||
      (task.snapshot !== undefined &&
        ![...(config.daily ? ['.bin'] : []), '.pdf'].some((ext) =>
          task.snapshot === p.join(config.dataDir, config.daily ? 'paperbridge-' + config.profileId : 'group-cloud-sync', 'staging', task.operationId + ext)))
    )
      throw new GateError('invalid_state');
    seen.add(task.operationId);
  }
  for (const [key, task] of Object.entries(state.tasks)) {
    taskCheck(task);
    const i = keyPattern.exec(key);
    if (!i || task.groupId !== i[2] || task.attachmentKey !== i[3]) throw new GateError('invalid_state');
  }
  for (const [id, task] of Object.entries(state.retiredTasks || {})) {
    taskCheck(task);
    if (task.operationId !== id) throw new GateError('invalid_state');
  }
  for (const [key, m] of Object.entries(state.manifests)) {
    validateManifest(m, m, config.maxBytes);
    if (key !== identityKey(m)) throw new GateError('invalid_state');
    const provider = config.webDAV ?? config.oneDrive;
    if (provider) {
      const pin = provider.papers[m.attachmentKey];
      if (!pin || pin.sha256 !== m.sha256 || pin.sizeBytes !== m.sizeBytes ||
          pin.parentItemKey !== m.parentItemKey || m.storageNamespace !== config.storageNamespace ||
          m.groupId !== config.groupIds[0]) throw new GateError('invalid_state');
    }
  }
  for (const [key, file] of Object.entries(state.conflicts)) {
    const id = keyPattern.exec(key);
    if (
      !id ||
      typeof file !== 'string' ||
      !state.manifests[key] ||
      p.parent(file) !== p.join(config.dataDir, config.daily ? 'paperbridge-' + config.profileId : 'group-cloud-sync', 'conflicts') ||
      !p.filename(file).startsWith(id[3] + '-') ||
      !uuid.test(p.filename(file).slice(9, -4)) ||
      !file.endsWith(config.daily && state.manifests[key].mimeType !== 'application/pdf' ? '.bin' : '.pdf')
    )
      throw new GateError('invalid_state');
  }
  return state;
}
export function currentTask(key: string, task: Task, config: Config, userId: string) {
  return (
    !!task.groupId &&
    !!task.attachmentKey &&
    task.userId === userId &&
    task.profileId === config.profileId &&
    config.groupIds.includes(task.groupId) &&
    key ===
      identityKey({
        storageNamespace: config.storageNamespace,
        groupId: task.groupId,
        attachmentKey: task.attachmentKey,
      })
  );
}
export function tokenDigest(h: Host, token: string) {
  const c = h.Components;
  const hasher = c.classes['@mozilla.org/security/hash;1'].createInstance(c.interfaces.nsICryptoHash);
  const bytes = new TextEncoder().encode(token);
  hasher.init(hasher.SHA256);
  hasher.update(bytes, bytes.length);
  return Array.from(hasher.finish(false) as string, (c) =>
    c.charCodeAt(0).toString(16).padStart(2, '0'),
  ).join('');
}
