import { GateError, validateLeaf } from "../../shared/model.ts";
import type { Host } from "./host.ts";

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
  async canonicalPath(path: string): Promise<string> {
    const { Zotero: z, PathUtils: p, IOUtils: io } = this.h;
    const tail: string[] = [];
    let current = path;
    // normalize() may require an existing path. Resolve its existing ancestor,
    // then append validated absent components so new export paths remain usable.
    while (!(await io.exists(current))) {
      if (this.isSymlink(current)) throw new GateError("symlink_rejected");
      tail.unshift(validateLeaf(p.filename(current)));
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
    if (!item.isStoredFileAttachment() || !item.isPDFAttachment()) throw new GateError("unsupported_attachment");
    const path = item.getFilePath();
    const dir = z.Attachments.getStorageDirectory(item).path;
    if (!path || p.parent(path) !== dir) throw new GateError("path_escape");
    validateLeaf(p.filename(path));
    await this.noLinks(path, z.getStorageDirectory().path);
    return path;
  }
  async digest(path: string) {
    const { IOUtils: io, Components: c } = this.h;
    const before = await io.stat(path);
    if (before.type === "regular" && this.maxBytes === 104857600 && before.size > this.maxBytes)
      throw new GateError("pdf_over_limit");
    if (before.type !== "regular" || before.size < 8 || before.size > this.maxBytes) throw new GateError("invalid_size");
    const hasher = c.classes["@mozilla.org/security/hash;1"].createInstance(c.interfaces.nsICryptoHash);
    hasher.init(hasher.SHA256);
    const chunkSize = 1024 * 1024;
    for (let offset = 0; offset < before.size; offset += chunkSize) {
      const chunk = await io.read(path, { offset, maxBytes: Math.min(chunkSize, before.size - offset) });
      if (!offset && String.fromCharCode(...chunk.slice(0, 5)) !== "%PDF-") throw new GateError("not_pdf");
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
