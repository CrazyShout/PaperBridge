import { GateError, validateLeaf, type AttachmentType, supportedType } from "../../shared/model.ts";
import type { Host } from "./host.ts";

export function attachmentType(item: any): AttachmentType {
  const type = item?.isPDFAttachment?.() ? 'application/pdf' : item?.attachmentContentType;
  if (!supportedType(type)) throw new GateError('unsupported_attachment');
  return type;
}
export function validHeader(bytes: Uint8Array, mime: AttachmentType) {
  const prefix = String.fromCharCode(...bytes.subarray(0, 256));
  switch (mime) {
    case 'application/pdf': return prefix.startsWith('%PDF-');
    case 'image/png': return prefix.startsWith('\x89PNG\r\n\x1a\n');
    case 'image/jpeg': return prefix.startsWith('\xff\xd8\xff');
    case 'image/gif': return /^GIF8[79]a/.test(prefix);
    case 'image/webp': return prefix.startsWith('RIFF') && prefix.slice(8,12) === 'WEBP';
    case 'text/html': return /^\s*<(?:!doctype\s+html|html|meta|head|!--)/i.test(new TextDecoder().decode(bytes.subarray(0,256)));
    default: return false;
  }
}
export class Files {
  constructor(private h: Host, readonly maxBytes: number) {}
  private isSymlink(path: string): boolean {
    try { return this.h.Zotero.File.pathToFile(path).isSymlink(); }
    catch (error: any) {
      // nsIFile on macOS throws for a missing leaf; lstat-style dangling links
      // are still rejected. Permission and other I/O failures must propagate.
      const missing = this.h.Components.results?.NS_ERROR_FILE_NOT_FOUND ?? 0x80520012;
      if (error.result !== missing) throw error;
      return false;
    }
  }
  async canonicalPath(path: string, nativeExport = false): Promise<string> {
    const { Zotero: z, PathUtils: p, IOUtils: io } = this.h;
    const tail: string[] = [];
    let current = path;
    // normalize() may require an existing path. Resolve its existing ancestor,
    // then append validated absent components so new export paths remain usable.
    while (!(await io.exists(current))) {
      if (this.isSymlink(current)) throw new GateError("symlink_rejected");
      // A personal export can use platform-native filenames. Its path is
      // inspected only to rule out aliasing a shared destination.
      const leaf = p.filename(current);
      tail.unshift(nativeExport && leaf && leaf !== '.' && leaf !== '..' ? leaf : validateLeaf(leaf));
      current = p.parent(current);
      if (!current) throw new GateError("path_escape");
    }
    const existing = z.File.pathToFile(current); existing.normalize();
    return p.join(existing.path, ...tail);
  }
  async noLinks(path: string, root: string) {
    const { Zotero: z, PathUtils: p, IOUtils: io } = this.h;
    const rootParts = p.split(root), pathParts = p.split(path);
    if (rootParts.length > pathParts.length || rootParts.some((part: string, n: number) => part !== pathParts[n])) throw new GateError("path_escape");
    let current = path;
    for (;;) {
      // nsIFile detects symlinks including dangling links; no remote path is used here.
      const file = z.File.pathToFile(current);
      if (this.isSymlink(current)) throw new GateError("symlink_rejected");
      if (await io.exists(current)) {
        const normalized = file.clone(); normalized.normalize();
        if (normalized.path !== current) throw new GateError("path_alias_rejected");
      }
      if (current === root) break;
      const parent = p.parent(current);
      if (!parent || parent === current) throw new GateError("path_escape");
      current = parent;
    }
  }
  async attachmentPath(item: any): Promise<string> {
    const { Zotero: z, PathUtils: p } = this.h;
    attachmentType(item);
    if (!item.isStoredFileAttachment()) throw new GateError("unsupported_attachment");
    const path = item.getFilePath();
    const dir = z.Attachments.getStorageDirectory(item).path;
    if (!path || p.parent(path) !== dir) throw new GateError("path_escape");
    const name = validateLeaf(p.filename(path));
    const mime = attachmentType(item);
    if (mime !== 'application/pdf' && !({
      'text/html': /\.html?$/i, 'image/png': /\.png$/i, 'image/jpeg': /\.jpe?g$/i,
      'image/gif': /\.gif$/i, 'image/webp': /\.webp$/i,
    })[mime].test(name)) throw new GateError('unsafe_filename');
    await this.noLinks(path, z.getStorageDirectory().path);
    return path;
  }
  async digest(path: string, mime: AttachmentType = 'application/pdf') {
    const { IOUtils: io, Components: c } = this.h;
    const before = await io.stat(path);
    if (before.type === "regular" && this.maxBytes === 104857600 && before.size > this.maxBytes)
      throw new GateError("pdf_over_limit");
    if (before.type !== "regular" || before.size < 8 || before.size > this.maxBytes) throw new GateError("invalid_size");
    // Zotero's native digest streams off the JS thread. Check the file type
    // separately, and retain the same size and mutation guards as the fallback.
    if (typeof io.computeHexDigest === 'function') {
      const n = Math.min(before.size, 256);
      const prefix = await io.read(path, { offset: 0, maxBytes: n });
      if (prefix.length !== n) throw new GateError('source_changing');
      if (!validHeader(prefix, mime))
        throw new GateError(mime === 'application/pdf' ? 'not_pdf' : 'unsupported_attachment');
      const sha256 = await io.computeHexDigest(path, 'sha256');
      const after = await io.stat(path);
      if (after.type !== 'regular' || before.size !== after.size || before.lastModified !== after.lastModified ||
          typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256))
        throw new GateError('source_changing');
      return { sha256, sizeBytes: before.size };
    }
    const hasher = c.classes["@mozilla.org/security/hash;1"].createInstance(c.interfaces.nsICryptoHash);
    hasher.init(hasher.SHA256);
    const chunkSize = 1024 * 1024;
    for (let offset = 0; offset < before.size; offset += chunkSize) {
      const chunk = await io.read(path, { offset, maxBytes: Math.min(chunkSize, before.size - offset) });
      if (!offset && !validHeader(chunk, mime))
        throw new GateError(mime === 'application/pdf' ? 'not_pdf' : 'unsupported_attachment');
      if (chunk.length !== Math.min(chunkSize, before.size - offset)) throw new GateError("source_changing");
      hasher.update(chunk, chunk.length);
    }
    const after = await io.stat(path);
    if (before.size !== after.size || before.lastModified !== after.lastModified) throw new GateError("source_changing");
    const digest: string = hasher.finish(false);
    return { sha256: Array.from(digest, c => c.charCodeAt(0).toString(16).padStart(2, "0")).join(""), sizeBytes: before.size };
  }
  async space(dir: string, required: number) {
    const file = this.h.Zotero.File.pathToFile(dir);
    if (file.diskSpaceAvailable < required + 16 * 1024 * 1024) throw new GateError("disk_full");
  }
}
