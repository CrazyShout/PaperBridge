import { GateError } from '../../shared/model.ts';
import { Patches } from './patches.ts';
import type { Controller } from './main.ts';

// Install the adapter after the runtime check. Shutdown unwinds only wrappers
// that still belong to this controller, preserving subsequently loaded add-ons.
export class ZoteroGuards {
  private patches = new Patches();
  private readerPatches = new WeakMap<object, Patches>();
  constructor(private controller: Controller) {}
  install() {
    const c = this.controller,
      z = c.h.Zotero;
    const remoteSaves = new WeakMap<object, Map<object, number>>();
    const guards = this;
    this.patches.wrap(
      z.Items,
      'merge',
      (original) =>
        function (this: any, master: any, others: any[], ...args: any[]) {
          return guards.mergePreservingAttachments(master, others, () =>
            original.call(this, master, others, ...args),
          );
        },
    );
    // A direct native module call must never silently coalesce managed keys or
    // move their annotations before our supported parent-merge adapter runs.
    this.patches.wrap(
      z.Items,
      'moveChildItems',
      (original) =>
        function (this: any, from: any, to: any, ...args: any[]) {
          if (c.isRunning && from?.key !== to?.key && (c.managed(from) || c.managed(to)))
            throw new GateError('attachment_merge_blocked');
          return original.call(this, from, to, ...args);
        },
    );
    // The current native sync path does not set skipSyncedUpdate. Identify its
    // exact object + notifier queue, which survives DataObject.save's shallow
    // option copy. A concurrent local save cannot borrow a global bypass flag.
    this.patches.wrap(
      z.Sync.Data.Local,
      '_saveObjectFromJSON',
      (original) =>
        async function (this: any, obj: any, json: any, options: any, ...rest: any[]) {
          const queue = options?.notifierQueue;
          if (
            !c.isRunning ||
            (c.config.daily && !c.scopedLibrary(obj?.libraryID)) ||
            !queue ||
            typeof queue !== 'object'
          )
            return original.call(this, obj, json, options, ...rest);
          const queues = remoteSaves.get(obj) || new Map<object, number>();
          queues.set(queue, (queues.get(queue) || 0) + 1);
          remoteSaves.set(obj, queues);
          try {
            return await original.call(this, obj, json, options, ...rest);
          } finally {
            const count = queues.get(queue) || 0;
            if (count <= 1) queues.delete(queue);
            else queues.set(queue, count - 1);
            if (!queues.size) remoteSaves.delete(obj);
          }
        },
    );
    this.patches.wrap(
      z.Sync.Storage.Local,
      'getEnabledForLibrary',
      (original) =>
        function (this: any, id: number, ...args: any[]) {
          if (
            c.isRunning &&
            (c.config.daily ? c.scopedLibrary(id) : z.Libraries.get(id)?.libraryType === 'group')
          )
            return false;
          return original.call(this, id, ...args);
        },
    );
    for (const name of ['uploadFile', 'downloadFile']) {
      this.patches.wrap(
        z.Sync.Storage.Mode.ZFS.prototype,
        name,
        (original) =>
          async function (this: any, req: any, ...args: any[]) {
            if (c.isRunning) {
              const libraryID = Number(req?.libraryID || req?.name?.split('/')?.[0]);
              const blocked = c.config.daily
                ? c.scopedLibrary(libraryID)
                : z.Sync.Storage.Utilities.getItemFromRequest(req)?.library.libraryType === 'group';
              if (blocked) throw new GateError('official_group_transfer_blocked');
            }
            return original.call(this, req, ...args);
          },
      );
    }
    if (c.config.daily) {
      // Embedded note images have a separate entry point which first checks
      // the native library flag. Resolve only the selected note's missing images.
      this.patches.wrap(
        z.Notes,
        'ensureEmbeddedImagesAreAvailable',
        (original) =>
          async function (this: any, note: any, ...args: any[]) {
            if (c.scopedLibrary(note?.libraryID)) {
              try {
                for (const image of z.Items.get(note.getAttachments())) {
                  if (c.managed(image) && !(await image.getFilePathAsync())) await c.ensure(image);
                }
              } catch {
                return false;
              }
            }
            return original.call(this, note, ...args);
          },
      );
      this.patches.wrap(
        z.Sync.Runner,
        'downloadFile',
        (original) =>
          async function (this: any, item: any, ...args: any[]) {
            if (!c.scopedLibrary(item?.libraryID)) return original.call(this, item, ...args);
            if (!c.managed(item)) throw new GateError('unsupported_attachment');
            await c.ensure(item);
            return { localChanges: true };
          },
      );
    }
    for (const name of ['deletePages', 'rotatePages']) {
      this.patches.wrap(
        z.PDFWorker,
        name,
        (original) =>
          async function (this: any, id: number, ...args: any[]) {
            if (c.isRunning && c.managed(await z.Items.getAsync(id))) throw new GateError('immutable_pdf');
            return original.call(this, id, ...args);
          },
      );
    }
    this.patches.wrap(
      z.PDFWorker,
      'import',
      (original) =>
        async function (this: any, id: number, priority: any, password: any, transfer: any, ...rest: any[]) {
          const item = await z.Items.getAsync(id);
          if (c.isRunning && c.managed(item)) {
            if (transfer) throw new GateError('immutable_pdf');
            await c.verify(item);
          }
          return original.call(this, id, priority, password, transfer, ...rest);
        },
    );
    this.patches.wrap(
      z.PDFWorker,
      'export',
      (original) =>
        async function (
          this: any,
          id: number,
          path: string,
          priority: any,
          password: any,
          transfer: any,
          ...rest: any[]
        ) {
          if (c.isRunning) {
            const item = await z.Items.getAsync(id);
            if (c.managed(item)) {
              if (transfer) throw new GateError('annotation_transfer_blocked');
              await c.verify(item);
            }
            // Canonicalize the destination *before* deciding that an export
            // is unrelated. A symlink outside storage can name a shared PDF.
            const external = c.config.daily && !c.managed(item);
            const target = z.File.pathToFile(await c.files.canonicalPath(path, external));
            if (external && !target.parent?.parent?.equals(z.getStorageDirectory()))
              return original.call(this, id, path, priority, password, transfer, ...rest);
            for (const groupId of c.config.groupIds) {
              const libraryId = z.Groups.getLibraryIDFromGroupID(Number(groupId));
              if (!libraryId) continue;
              for (const candidate of await z.Items.getAll(libraryId, false, false, false)) {
                if (c.managed(candidate)) {
                  const candidatePath = candidate.getFilePath();
                  if (!candidatePath) continue;
                  const protectedFile = z.File.pathToFile(await c.files.canonicalPath(candidatePath));
                  if (target.equals(protectedFile)) throw new GateError('immutable_pdf');
                }
              }
            }
          }
          return original.call(this, id, path, priority, password, transfer, ...rest);
        },
    );
    this.patches.wrap(
      z.Annotations,
      'saveFromJSON',
      (original) =>
        async function (this: any, item: any, ...args: any[]) {
          if (c.isRunning && c.managed(item)) await c.verify(item);
          return original.call(this, item, ...args);
        },
    );
    // Local content changes are guarded even with skipSyncedUpdate. Only native
    // remote data application and pure version/synced bookkeeping skip file I/O.
    this.patches.wrap(
      z.Item.prototype,
      '_saveData',
      (original) =>
        async function (this: any, env: any, ...rest: any[]) {
          if (!c.isRunning || (c.config.daily && !c.scopedLibrary(this.libraryID)))
            return original.call(this, env, ...rest);
          const remote = remoteSaves.get(this)?.has(env.options.notifierQueue);
          // Mark only a new local stored attachment, never an incoming sync object.
          // Zotero delivers the mark to its add observer after transaction commit.
          if (c.config.daily && env.isNew && !remote && !this.version && !this.synced &&
              this.isStoredFileAttachment?.() && env.notifierData && !env.options.skipNotifier)
            env.notifierData.paperBridgeLocalAdd = c.localAddMarker;
          const changed = this._changed || {},
            primary = Object.keys(changed.primaryData || {});
          const syncMetadataOnly =
            Object.keys(changed).length === 1 &&
            primary.length > 0 &&
            primary.every((k) => k === 'version' || k === 'synced');
          if (
            c.isRunning &&
            this.isAnnotation() &&
            !remote &&
            !syncMetadataOnly &&
            c.managed(this.parentItem)
          )
            await c.verify(this.parentItem);
          return original.call(this, env, ...rest);
        },
    );
    this.patches.wrap(
      z.Item.prototype,
      '_eraseData',
      (original) =>
        async function (this: any, env: any, ...rest: any[]) {
          if (
            c.isRunning &&
            this.isAnnotation() &&
            (!c.config.daily || c.scopedLibrary(this.libraryID)) &&
            !env.options.skipDeleteLog &&
            !this.parentItem?.deleted &&
            c.managed(this.parentItem)
          )
            await c.verify(this.parentItem);
          return original.call(this, env, ...rest);
        },
    );
    for (const method of ['open', 'openPreview']) {
      this.patches.wrap(
        z.Reader,
        method,
        (original) =>
          async function (this: any, id: number, ...args: any[]) {
            const item = await z.Items.getAsync(id);
            if (c.isRunning && c.managed(item)) await c.ensure(item);
            const result = await original.call(this, id, ...args);
            if (c.isRunning && result) guards.guardReader(result);
            return result;
          },
      );
    }
    for (const reader of z.Reader._readers) this.guardReader(reader);
  }
  guardReader(reader: any) {
    if (this.readerPatches.has(reader)) return;
    if (this.controller.config.daily) {
      try {
        const item = this.controller.h.Zotero.Items.get(reader.itemID);
        if (!this.controller.managed(item)) return;
      } catch {
        return;
      }
    }
    // Closed reader tabs can be collected without waiting for plugin shutdown.
    const patches = new Patches();
    const c = this.controller;
    try {
      for (const method of ['reload', '_getData']) {
        patches.wrap(
          reader,
          method,
          (original) =>
            async function (this: any, ...args: any[]) {
              const item = c.h.Zotero.Items.get(this.itemID);
              if (c.isRunning && c.managed(item)) await c.verify(item);
              return original.apply(this, args);
            },
        );
      }
      this.readerPatches.set(reader, patches);
    } catch (error) {
      patches.restore();
      throw error;
    }
  }
  async mergePreservingAttachments(master: any, others: any[], merge: () => any) {
    const c = this.controller;
    if (!c.isRunning || !master?.isRegularItem?.() || !Array.isArray(others)) return merge();
    if (c.config.daily && !c.scopedLibrary(master.libraryID)) return merge();
    const attachments: any[] = [];
    for (const parent of others) {
      if (parent.libraryID !== master.libraryID) throw new GateError('group_removed');
      for (const id of parent.getAttachments(true)) {
        const item = await c.h.Zotero.Items.getAsync(id);
        if (c.managed(item) && !item.deleted) attachments.push(item);
      }
    }
    if (!attachments.length) return merge();
    for (const item of attachments) c.writable(item);
    // Prepend native setters to the merge's own transaction. Zotero transactions
    // cannot be nested. The pinned native entry calls executeTransaction
    // synchronously, so this wrapper is removed before any async interleaving.
    const db = c.h.Zotero.DB,
      original = db.executeTransaction;
    let intercepted = false;
    const wrapped = function (this: any, callback: () => any, ...args: any[]) {
      if (db.executeTransaction === wrapped) db.executeTransaction = original;
      intercepted = true;
      return original.call(
        this,
        async () => {
          for (const item of attachments) {
            c.writable(item);
            item.parentItemID = master.id;
            await item.save();
          }
          return callback();
        },
        ...args,
      );
    };
    db.executeTransaction = wrapped;
    let result;
    try {
      result = merge();
    } finally {
      if (db.executeTransaction === wrapped) db.executeTransaction = original;
    }
    if (!intercepted) throw new GateError('unsupported_merge_entry');
    return result;
  }
  restore() {
    for (const reader of this.controller.h.Zotero.Reader._readers) this.readerPatches.get(reader)?.restore();
    this.patches.restore();
  }
}
