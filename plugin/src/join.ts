import { GateError } from '../../shared/model.ts';
import type { Host } from './host.ts';
import { boundGroup, checkDirectory, checkServerProfile, type Directory, type ServerProfile } from './invitation.ts';

const id = /^[1-9]\d{0,14}$/;
const device = /^[a-f0-9]{8}$/;
const code = /^[A-F0-9]{10}$/;
type Check = { group: string; userId: string; device: string; code: string };

// Deliberately omit the applicant's name, contact, URL, tokens and private key.
export function verificationText(c: Check) {
  if (![c.group,c.userId,c.device,c.code].every(v => typeof v === 'string') ||
      !id.test(c.group) || !id.test(c.userId) || !device.test(c.device) || !code.test(c.code))
    throw new GateError('invalid_application');
  return 'PaperBridge 入组核对 · 群组 ' + c.group + ' · Zotero ID ' + c.userId +
    ' · 设备 ' + c.device + ' · 核对码 ' + c.code;
}

export function parseVerification(text: string): Check | undefined {
  if (text.length > 240) return;
  const match = /^PaperBridge 入组核对 · 群组 ([1-9]\d{0,14}) · Zotero ID ([1-9]\d{0,14}) · 设备 ([a-f0-9]{8}) · 核对码 ([A-F0-9]{10})$/.exec(text.trim().replace(/\s+/g, ' '));
  if (match) return {group:match[1],userId:match[2],device:match[3],code:match[4]};
}

export function suggestedContact(users: any) {
  // These calls use Zotero's local profile, never its sync credentials.
  let name = '', email = '';
  try {
    const n = users.getCurrentName?.();
    if (typeof n === 'string' && n.trim().length <= 80 && !/[\p{C}<>]/u.test(n)) name = n.trim();
  } catch { /* manual entry */ }
  try {
    const e = users.getCurrentEmails?.();
    if (Array.isArray(e) && e.length === 1 && typeof e[0] === 'string' &&
        e[0].length <= 200 && /^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(e[0]))
      email = e[0];
  } catch { /* manual entry */ }
  return {name,email};
}

// A team XPI differs from the regular one only by a data-only server profile.
// Read just that fixed entry from this installed extension, never the web.
const entry = 'group.paperbridge';
function openPackage(h: Host) {
  const {classes: cc, interfaces: ci} = h.Components;
  const jar = h.Services.io.newURI(h.rootURI).QueryInterface(ci.nsIJARURI);
  if (jar.JAREntry || !jar.JARFile.schemeIs('file')) throw new GateError('bad_server');
  const reader = cc['@mozilla.org/libjar/zip-reader;1'].createInstance(ci.nsIZipReader);
  reader.open(jar.JARFile.QueryInterface(ci.nsIFileURL).file);
  return reader;
}

export type GroupSource = ServerProfile | Directory;
export type GroupChoice = { groupId: string; name: string; server?: ServerProfile };

export function groupChoices(h: Host, user: string, source?: GroupSource): GroupChoice[] {
  const z = h.Zotero;
  if (!user || String(z.Users.getCurrentUserID() || '') !== user) throw new GateError('account_changed');
  const profiles = !source ? [] : source.kind === 'paperbridge-groups-v1'
    ? checkDirectory(source).groups : [checkServerProfile(source)];
  const known = new Map(profiles.map(s => [s.groupId, s]));
  const choices = new Map<string, GroupChoice>();
  for (const group of z.Groups.getAll()) {
    const groupId = String(group.groupID);
    if (!id.test(groupId) || group.archived || group.libraryType !== 'group') continue;
    const server = known.get(groupId);
    // Group descriptions can be public. They may signal availability, never supply an endpoint.
    if (!server && (source || !/\[PaperBridge\]/i.test(String(group.description || '')))) continue;
    if (String(z.Groups.getGroupIDFromLibraryID(group.libraryID)) !== groupId ||
        z.Groups.getLibraryIDFromGroupID(Number(groupId)) !== group.libraryID) continue;
    const lib = boundGroup(h, user, groupId);
    const name = String(lib.name).replace(/[\p{C}]/gu,' ').trim() || groupId;
    choices.set(groupId, { groupId, name, server });
  }
  return [...choices.values()];
}

// Jitter short polling across devices. The interval grows with each pending response.
// Never leave a long-lived HTTP connection or a server-side waiter per member.
export function receiptDelay(round: number, failures: number, jitter = Math.random()) {
  const base = failures ? Math.min(120, 15 * 2 ** Math.min(3, failures - 1))
    : round < 3 ? 4 : round < 7 ? 10 : round < 15 ? 20 : 60;
  return base * 1000 + Math.floor(jitter * 1500);
}

export function packagedProfile(h: Host): GroupSource | undefined {
  if (!h.rootURI?.startsWith('jar:file:')) return;
  let reader, stream;
  try {
    reader = openPackage(h);
    if (!reader.hasEntry(entry)) return;
    const size = reader.getEntry(entry).realSize;
    if (!Number.isSafeInteger(size) || size < 2 || size > 16384) throw new GateError('bad_server');
    stream = h.Components.classes['@mozilla.org/scriptableinputstream;1']
      .createInstance(h.Components.interfaces.nsIScriptableInputStream);
    stream.init(reader.getInputStream(entry));
    const text = stream.read(size);
    if (text.length !== size || /[^\x09\x0a\x0d\x20-\x7e]/.test(text)) throw new GateError('bad_server');
    const source = JSON.parse(text);
    return source?.kind === 'paperbridge-groups-v1' ? checkDirectory(source) : checkServerProfile(source);
  } catch {
    throw new GateError('bad_server');
  } finally {
    stream?.close();
    reader?.close();
  }
}

// Rebuild from a fixed list so an old profile, receipt or unrelated file can
// never ride along. Never modify the installed XPI or overwrite a destination.
export async function saveTeamPackage(h: Host, file: string, profile: GroupSource, active: () => boolean) {
  const json = JSON.stringify(profile.kind === 'paperbridge-groups-v1' ? checkDirectory(profile) : checkServerProfile(profile));
  if (json.length > 16384) throw new GateError('bad_server');
  const {IOUtils: io, Components: {classes: cc, interfaces: ci}} = h;
  if (!/\.xpi$/i.test(file) || await io.exists(file)) throw new GateError('new_package');
  if (!active()) throw new GateError('permission_denied');
  const tmp = file + '.' + h.Services.uuid.generateUUID().toString().slice(1,-1) + '.tmp';
  let created = false;
  try {
    const reader = openPackage(h);
    try {
      const writer = cc['@mozilla.org/zipwriter;1'].createInstance(ci.nsIZipWriter);
      const stamp = Date.now()*1000;
      const path = h.Zotero.File.pathToFile(tmp);
      path.create(ci.nsIFile.NORMAL_FILE_TYPE, 0o600);
      created = true;
      writer.open(path, 0x04 | 0x20);
      try {
        for (const name of ['LICENSE','bootstrap.js','icon.png','manifest.json','plugin.js']) {
          const part = reader.getEntry(name);
          if (!part || part.realSize > 8*1024*1024) throw new GateError('invalid_config');
          const input = reader.getInputStream(name);
          try { writer.addEntryStream(name, stamp, ci.nsIZipWriter.COMPRESSION_DEFAULT, input, false); }
          finally { input.close(); }
        }
        const settings = cc['@mozilla.org/io/string-input-stream;1'].createInstance(ci.nsIStringInputStream);
        settings.setByteStringData(json);
        writer.addEntryStream(entry, stamp, 0, settings, false);
      } finally { writer.close(); }
    } finally { reader.close(); }
    if (!active()) throw new GateError('permission_denied');
    await io.move(tmp, file, {noOverwrite:true});
    created = false;
  } finally {
    if (created) await io.remove(tmp, {ignoreAbsent:true}).catch(()=>{});
  }
}
