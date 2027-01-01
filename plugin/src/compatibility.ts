import { GateError } from '../../shared/model.ts';
import type { Host } from './host.ts';

// This list describes the native test matrix shown by the compatibility check.
const BUILDS = [
  ['10.0.11', 'Darwin', '20261216160235'],
  ['10.0.11', 'WINNT', '20261216210303'],
  ['11.0', 'Darwin', '20261221135807'],
  ['11.0', 'WINNT', '20261221185920'],
  ['11.0.1', 'Darwin', '20261230132535'],
  ['11.0.1', 'WINNT', '20261230184442'],
] as const;

export function nativeTested(version: string, os: string, buildID: string): boolean {
  return BUILDS.some(([v, platform, build]) => version === v && os === platform && buildID === build);
}

function release(value: unknown): number[] | undefined {
  if (typeof value !== 'string' || value.length > 23 ||
      !/^[1-9]\d{0,4}(?:\.(?:0|[1-9]\d{0,4})){1,3}$/.test(value)) return;
  return value.split('.').map(Number);
}

function compare(a: number[], b: number[]) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    if (delta) return delta;
  }
  return 0;
}

function inRange(v: number[]) {
  return compare(v, [10, 0, 11]) >= 0 && v[0] <= 11;
}

export function assertSupportedBuild(version: string, os: string, buildID: string): void {
  const v = release(version);
  if (!v || !inRange(v) || (os !== 'Darwin' && os !== 'WINNT') ||
      typeof buildID !== 'string' || !/^\d{14}$/.test(buildID) ||
      (BUILDS.some(row => row[2] === buildID) && !nativeTested(version, os, buildID))) {
    throw new GateError('unsupported_build');
  }
}

// A host may be covered by a legacy single-release feed or a bounded range.
// Only an explicit final major wildcard is allowed, never an unbounded "*".
export function supportsRelease(version: string, lower: unknown, upper: unknown): boolean {
  const host = release(version), min = release(lower);
  if (!host || !inRange(host) || !min || !inRange(min) || compare(min, host) > 0) return false;
  if (typeof upper === 'string' && /^[1-9]\d{0,4}\.\*$/.test(upper))
    return host[0] <= Number(upper.split('.')[0]);
  const max = release(upper);
  return !!max && compare(host, max) <= 0;
}

// Probe the actual API surface, without opening a library, writing preferences,
// dispatching a file transfer, or converting any attachment into a test item.
// Only fixed public labels can escape this check. Never log the host object.
export type Capability = 'library' | 'storage' | 'reader' | 'files' | 'account' | 'window';

export function missingCapability(h: Host): Capability | undefined {
  let section: Capability = 'storage';
  const has = (object: any, ...names: string[]) =>
    names.every(name => typeof object?.[name] === 'function');
  try {
    const z = h.Zotero, storage = z.Sync?.Storage;
    if (!has(storage?.Local,'getEnabledForLibrary') ||
        !has(storage?.Mode?.ZFS?.prototype,'uploadFile','downloadFile') ||
        !has(storage?.Utilities,'getItemFromRequest') ||
        !has(z.Sync?.Runner,'downloadFile') || !has(z.Sync?.Data?.Local,'_saveObjectFromJSON') ||
        !has(z.Notes,'ensureEmbeddedImagesAreAvailable')) return section;
    section = 'library';
    if (!has(z.Groups,'get','getLibraryIDFromGroupID','getGroupIDFromLibraryID') ||
        !has(z.Libraries,'get') || !has(z.Items,'get','getAsync','getAll','getByLibraryAndKeyAsync',
          'exists','merge','moveChildItems') ||
        !has(z.Item?.prototype,'_saveData','_eraseData','isStoredFileAttachment','getFilePath',
          'getFilePathAsync','getAttachments','_updateAttachmentStates') ||
        !has(z.DB,'queryAsync','executeTransaction') ||
        !has(z.Notifier,'registerObserver','unregisterObserver','trigger')) return section;
    section = 'reader';
    if (!has(z.Reader,'open','openPreview') || !Array.isArray(z.Reader._readers) ||
        !has(z.Annotations,'saveFromJSON') ||
        !has(z.PDFWorker,'rotatePages','deletePages','import','export')) return section;
    section = 'files';
    if (!has(z,'getStorageDirectory') || !has(z.Attachments,'getStorageDirectory') ||
        !has(z.File,'pathToFile') || !has(h.PathUtils,'join','parent','filename','split') ||
        !has(h.IOUtils,'exists','makeDirectory','read','readJSON','readUTF8','writeUTF8','write',
          'getChildren','stat','move','copy','remove')) return section;
    section = 'account';
    if (!has(z.Users,'getCurrentUserID') || !has(z.Prefs,'get') ||
        !has(h.Services?.uuid,'generateUUID') || typeof z.Profile?.dir !== 'string' ||
        typeof z.DataDirectory?.dir !== 'string') return section;
    section = 'window';
    if (!has(z,'getMainWindow','getMainWindows')) return section;
    // Startup may precede creation of a main window. No library tab is required.
    for (const win of z.getMainWindows()) {
      if (win.ZoteroPane && !has(win.ZoteroPane,'viewAttachment','getSelectedItems')) return section;
    }
  } catch { return section; }
}

export class HostIssue extends GateError {
  readonly section: Capability;
  constructor(section: Capability) {
    super('host_hook_unavailable');
    this.section = section;
  }
}

export function checkRuntime(h: Host) {
  assertSupportedBuild(h.Zotero.version, h.Services.appinfo.OS, h.Services.appinfo.appBuildID);
  const missing = missingCapability(h);
  if (missing) throw new HostIssue(missing);
}
