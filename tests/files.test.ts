import test from 'node:test';
import assert from 'node:assert/strict';
import { describeError } from '../plugin/src/status.ts';
import { classify } from '../shared/model.ts';
import { rm, mkdtemp, writeFile, symlink, stat, open, mkdir } from 'node:fs/promises';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { Files } from '../plugin/src/files.ts';
function host() {
  const file = (name: string): any => ({ path: name, isSymlink: () => { try { return lstatSync(name).isSymbolicLink(); } catch (e: any) {
    if (e.code === 'ENOENT') throw Object.assign(new Error('NS_ERROR_FILE_NOT_FOUND'), { result: 0x80520012 }); throw e;
  } },
    clone: () => file(name), normalize() { this.path = realpathSync(name); } });
  return { PathUtils: { split: (s: string) => path.resolve(s).split(path.sep), parent: path.dirname, filename: path.basename, join: path.join },
    Zotero: { File: { pathToFile: file }, getStorageDirectory: () => ({ path: '/tmp' }) },
    IOUtils: { exists: async (p: string) => !!(await stat(p).catch(() => null)),
      stat: async (p: string) => { const s = await stat(p); return { type: s.isFile() ? 'regular' : 'directory', size: s.size, lastModified: s.mtimeMs }; },
      read: async (p: string, opts: any) => { const f = await open(p, 'r'); try {
        const b = Buffer.alloc(opts.maxBytes); const { bytesRead } = await f.read(b, 0, b.length, opts.offset); return b.subarray(0, bytesRead);
      } finally { await f.close(); } } },
    Components: { classes: { '@mozilla.org/security/hash;1': { createInstance: () => {
      let hash: any; return { SHA256: 1, init() { hash = createHash('sha256'); }, update(b: Uint8Array) { hash.update(b); }, finish() { return hash.digest('latin1'); } };
    } } }, interfaces: { nsICryptoHash: {} } } } as any;
}
test('export path canonicalization handles a new file and resolves existing directory aliases', async () => {
  const root = realpathSync(await mkdtemp(path.join(tmpdir(), 'zgcs-export-'))), folder = path.join(root, 'real');
  await mkdir(folder); await symlink(folder, path.join(root, 'alias'));
  const files = new Files(host(), 1024);
  assert.equal(await files.canonicalPath(path.join(root, 'alias', 'new.pdf')), path.join(folder, 'new.pdf'));
  assert.equal(await files.canonicalPath(path.join(root, 'alias', 'my:export.pdf'), true), path.join(folder, 'my:export.pdf'));
  await assert.rejects(files.canonicalPath(path.join(root, 'alias', 'my:export.pdf')), /unsafe_filename/);
  await writeFile(path.join(folder, 'protected.pdf'), '%PDF-1.7');
  assert.equal(await files.canonicalPath(path.join(root, 'alias', 'protected.pdf')), path.join(folder, 'protected.pdf'));
});
test('controlled path accepts missing filename but rejects siblings and symlinks', async () => {
  const root = realpathSync(await mkdtemp(path.join(tmpdir(), 'zgcs-path-')));
  const child = path.join(root, 'storage'); await mkdir(child);
  const files = new Files(host(), 1024);
  await files.noLinks(path.join(child, 'missing.pdf'), root);
  await assert.rejects(files.noLinks(root+'-sibling/file.pdf', root), /path_escape/);
  await symlink(child, path.join(root, 'link'));
  await assert.rejects(files.noLinks(path.join(root, 'link', 'missing.pdf'), root), /symlink_rejected/);
  await symlink(path.join(root, 'absent'), path.join(root, 'dangling'));
  await assert.rejects(files.noLinks(path.join(root, 'dangling'), root), /symlink_rejected/);
});
test('streamed PDF hash agrees with independent SHA-256 across chunk boundaries', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'zgcs-hash-'));
  const file = path.join(root, 'large.pdf'); const bytes = Buffer.alloc(2*1024*1024+17, 65); bytes.write('%PDF-1.7\n');
  await writeFile(file, bytes);
  assert.deepEqual(await new Files(host(), bytes.length).digest(file), { sha256: createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length });
  await assert.rejects(new Files(host(), 1024).digest(file), /invalid_size/);
});
test('content signatures and concurrent file mutation fail closed', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'zgcs-mutate-')), file = path.join(root, 'fixture.pdf');
  await writeFile(file, 'not-a-PDF'); await assert.rejects(new Files(host(), 1024).digest(file), /not_pdf/);
  await writeFile(file, '%PDF-1.7\ntest');
  const h = host(), original = h.IOUtils.stat; let calls = 0;
  h.IOUtils.stat = async (p: string) => { const s = await original(p); if (++calls > 1) s.lastModified++; return s; };
  await assert.rejects(new Files(h, 1024).digest(file), /source_changing/);
});

test('100 MiB inclusive, oversize prompts the author before reading or retrying', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pb-size-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'limit.pdf'), limit = 100 * 1024 * 1024;
  const api = host(), files = new Files(api, limit), fd = await open(file, 'wx');
  try {
    await fd.write('%PDF-1.7');
    await fd.truncate(limit);
    assert.equal((await files.digest(file)).sizeBytes, limit);
    await fd.truncate(limit + 1);
    api.IOUtils.read = () => assert.fail('must reject before IO');
    await assert.rejects(files.digest(file), /pdf_over_limit/);
    assert.equal(classify('pdf_over_limit'), 'blocked');
    assert.match(describeError('pdf_over_limit'), /100 MiB.*联系作者 Yunjiang XU.*说明/);
  } finally { await fd.close(); }
});
test('native digest reads just a prefix through JS and still rejects mutation, bad headers and invalid output', async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'pb-hash-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const file=path.join(root,'test.pdf'), bytes=Buffer.alloc(1024*1024,43);
  bytes.write('%PDF-1.7');
  await writeFile(file,bytes);
  const h=host(), io=h.IOUtils, read=io.read, sha256=createHash('sha256').update(bytes).digest('hex');
  let seen=0;
  io.read=async(path:string,opts:any)=>{seen+=opts.maxBytes;return read(path,opts)};
  io.computeHexDigest=async(path:string,kind:string)=>{assert.equal(path,file);assert.equal(kind,'sha256');return sha256};
  const files=new Files(h,bytes.length);
  assert.deepEqual(await files.digest(file),{sha256,sizeBytes:bytes.length});
  assert.equal(seen,256);
  io.computeHexDigest=async()=>null;
  await assert.rejects(files.digest(file),/source_changing/);
  io.computeHexDigest=async()=>{await writeFile(file,'%PDF-smaller');return sha256};
  await assert.rejects(files.digest(file),/source_changing/);
  await writeFile(file,'not-a-pdf');
  await assert.rejects(files.digest(file),/not_pdf/);
});
