import { canRepair, eligibleLocal, gapLimit, localPage, matchesGap, type GapList, type LocalAttachment } from './gaps.ts';
import { groupChoices, packagedProfile, receiptDelay, type GroupSource } from './join.ts';
import { includesType, policyModes } from './policy.ts';
import { Application, names, storeReceipt, exportServer } from './applications.ts';
import { stateLabel, chooseGroup, requestForm, identityPanel, progressPanel, managePanel, uploadsPanel, upgradePanel, transferPanel, type TransferView, closePanel } from './member-ui.ts';
export { runKeygen } from './invitation.ts';
export { startUpdateChecks } from './updates.ts';
import { addUpdateAction, watchHostUpdates, notifyUpdate } from './updates.ts';
import { noticeText, type UpdateNotice } from './client-version.ts';
import { checkRuntime } from './compatibility.ts';
export { recovery } from './recovery.ts';
import {
  GateError,
  ORIGIN,
  assertBinding,
  identityKey,
  sameContent,
  supportedType,
  type Identity,
  type Manifest,
} from '../../shared/model.ts';
import { describeError, queueSummary } from './status.ts';
import { Activity, type TransferProgress } from './activity.ts';
import { Transfers } from './transfers.ts';
import { Files, attachmentType } from './files.ts';
import { MemberLink, chooseInvite, enrollDevice, checkBinding, privateDir, boundGroup } from './invitation.ts';
import { Patches } from './patches.ts';
import { ZoteroGuards } from './guards.ts';
import { Transport, type PackUpload } from './transport.ts';
import { CLIDrive } from './cli-drive.ts';
import { DirectStorage } from './direct-storage.ts';
import { Nutstore } from './nutstore.ts';
import { OneDrive } from './onedrive.ts';
import type { Config, Host } from './host.ts';
import { automatic, failed, due, ready, type Task } from './queue.ts';

import { currentTask, tokenDigest, validateConfig, validateState, type State } from './state.ts';

export class Controller {
  private guards = new ZoteroGuards(this);
  get isRunning() {
    return this.running;
  }
  updateIdle() {
    return this.running && this.sameAccount() && !this.queueBusy && !this.queueClosing &&
      !this.transfers.busy && !this.opening.size && !this.restartRequired && !this.state.isolationFault &&
      !this.needsUpdate() && ![...this.windows.keys()].some(w=>w.document.getElementById('paperbridge-panel'));
  }
  guardReader(reader: any) {
    this.guards.guardReader(reader);
  }
  readonly files: Files;
  private link?: MemberLink;
  readonly transport: Transport | DirectStorage;
  private get direct() {return this.config.webDAV ?? this.config.oneDrive;}
  private get modeName() {return this.config.webDAV ? 'webdav' as const : this.config.oneDrive?.cliFolder ? 'rclone' as const : !!this.config.oneDrive;}
  private windows = new Map<any, Patches>();
  private statePath: string;
  private stateDir: string;
  private saveChain: Promise<unknown> = Promise.resolve();
  private transfers = new Transfers();
  private opening = new Map<string, { item: any; path?: string; operation: Promise<string> }>();
  private activity: Activity;
  private observer: any;
  private notifierId: any;
  private queueTimer?: ReturnType<typeof setTimeout>;
  private queueBusy = false;
  private nextWakeAt = Infinity;
  private queueError?: string;
  private indexAt = 0;
  private indexMessage = '';
  private indexError = '';
  private indexGroup = 0;
  private indexAdded = 0;
  private countAfter = 0;
  private coverageGeneration = 0;
  private coverageWakeAt = 0;
  // Coalesce repeated notifications. A sync may finish while a page is in
  // flight. Do not let that page put the old counts back to sleep for 5 min.
  private scheduleCoverage(delay: number) {
    if (!this.config.daily || !(this.transport instanceof Transport) ||
        !this.transport.session?.activityFeed || this.needsUpdate()) return;
    const now = Date.now();
    const due = Math.max(now + delay, this.coverageWakeAt);
    this.coverageGeneration++;
    this.countAfter = 0;
    if (!this.indexError) this.indexAt = Math.min(this.indexAt, due);
    this.wakeQueue(Math.max(0,due - now));
  }
  private restartRequired = false;
  private activeTasks() {
    return Object.entries(this.state.tasks)
      .filter(([key, task]) => currentTask(key, task, this.config, this.state.userId))
      .map(([, t]) => t);
  }
  private sameAccount() {
    return this.userId() === this.state.userId && this.userId() === this.config.expectedUserId;
  }
  private lastReconcile = 0;
  private dirtyGeneration = 0;
  private stopUpdateWatch?: () => void;
  private lastNotice=0;
  private lastUpdateNotice='';
  private receiptChain:Promise<void>=Promise.resolve();
  private lastRole='';
  private queueClosing = false;
  private queueRun: Promise<void> = Promise.resolve();
  private running = true;
  state: State;
  constructor(
    readonly h: Host,
    readonly config: Config,
    state: State,
  ) {
    this.activity = new Activity(h, () => this.refreshStatus());
    this.files = new Files(h, config.maxBytes);
    if(config.daily)this.link = new MemberLink(h, config);
    this.transport = config.webDAV ? new Nutstore(h,config) : config.oneDrive?.cliFolder ? new CLIDrive(h, config)
      : config.oneDrive ? new OneDrive(h, config) : new Transport(h, config,
        this.link ? ()=>this.link!.ensure() : undefined, this.link ? c=>new MemberLink(h,c) : undefined);
    this.stateDir = h.PathUtils.join(config.dataDir, config.daily ? 'paperbridge-' + config.profileId : 'group-cloud-sync');
    this.statePath = h.PathUtils.join(this.stateDir, 'state.json');
    this.state = state;
    if(config.daily&&this.transport instanceof Transport){
      this.transport.onUpdateNotice = notice => {
        if (!this.running || !this.sameAccount()) return;
        if (notice?.kind === 'required') {
          this.indexAt = Date.now() + 300000;
          this.indexMessage = this.indexError = '';
        } else if (this.lastUpdateNotice.startsWith('required/')) {
          this.indexAt = 0;
          this.indexMessage = this.indexError = '';
          this.wakeQueue(0);
        }
        this.refreshStatus();
      };
      this.transport.onMembership=(member,write)=>{
        if(!this.running||!this.sameAccount())return;
        if(member && (this.state.lastPolicy?.revision!==member.policy?.revision || this.state.lastWrite!==write)){
          this.state.lastPolicy=member.policy;
          this.scheduleRepair();
          this.state.lastWrite=write;
          void this.save().catch(()=>{this.queueError='queue_failed'});
          this.wakeQueue(250);
        }
        if (member) {
          let resumed = false;
          for (const task of this.activeTasks()) {
            if (task.error !== 'update_required' || task.state !== 'retry_wait') continue;
            delete task.error;
            task.nextAttemptAt = 0;
            resumed = true;
          }
          if (resumed) {
            void this.save().catch(()=>{this.queueError='queue_failed'});
            this.wakeQueue(250);
          }
        }
        const role=member?.deviceId+'-'+member?.role+'-'+write;
        if(role!==this.lastRole){
          this.lastRole=role;
          this.receiptChain=this.receiptChain.then(async()=>{
            if(this.running&&this.sameAccount())await storeReceipt(h,config,member,write);
          }).catch(()=>{this.lastRole=''});
        }
        this.refreshStatus();
      };
    }
  }
  userId() {
    return String(this.h.Zotero.Users.getCurrentUserID() || '');
  }
  identity(item: any): Identity {
    return {
      storageNamespace: this.config.storageNamespace,
      groupId: String(this.h.Zotero.Groups.getGroupIDFromLibraryID(item.libraryID)),
      attachmentKey: item.key,
    };
  }
  scopedLibrary(id: number) {
    if (!this.running || !this.sameAccount() || !id) return false;
    const z = this.h.Zotero;
    try {
      const library = z.Libraries.get(Number(id));
      if (library?.libraryType !== 'group' || library.archived) return false;
      return this.config.groupIds.includes(String(z.Groups.getGroupIDFromLibraryID(Number(id))));
    } catch { return false; }
  }
  managed(item: any): boolean {
    return (
      (!this.config.daily || this.scopedLibrary(item?.libraryID)) &&
      (!!item?.isPDFAttachment?.() || (this.config.daily === true && supportedType(item?.attachmentContentType))) &&
      item.isStoredFileAttachment() &&
      item.library?.libraryType === 'group' &&
      (!this.direct || Object.hasOwn(this.direct.papers, item.key)) &&
      this.config.groupIds.includes(String(this.h.Zotero.Groups.getGroupIDFromLibraryID(item.libraryID)))
    );
  }
  private live(item: any) {
    const z = this.h.Zotero;
    if (!this.running) throw new GateError('plugin_stopped');
    if (!item || item.deleted || item.parentItem?.deleted || !z.Items.exists(item.id))
      throw new GateError('attachment_deleted');
    if (!this.managed(item)) throw new GateError('group_removed');
    if (this.userId() !== this.state.userId || this.userId() !== this.config.expectedUserId)
      throw new GateError('account_changed');
    if (this.config.daily ? z.Sync.Storage.Local.getEnabledForLibrary(item.libraryID) !== false
      : z.Prefs.get('sync.storage.groups.enabled') !== false) throw new GateError('isolation_broken');
  }
  writable(item: any) {
    this.live(item);
    if (this.restartRequired) throw new GateError('restart_required');
    if (this.state.isolationFault) throw new GateError('isolation_broken');
    if (this.needsUpdate()) throw new GateError('update_required',300000);
    if (this.config.daily && this.membership()?.role==='reader') throw new GateError('permission_denied');
    if (!item.library.editable || !item.library.filesEditable) throw new GateError('permission_denied');
  }
  save() {
    const payload = JSON.stringify(this.state);
    this.saveChain = this.saveChain
      .catch(() => {})
      .then(() =>
        this.h.IOUtils.writeUTF8(this.statePath, payload, {
          tmpPath: this.statePath + '.tmp',
          backupFile: this.statePath + '.bak',
        }),
      );
    this.refreshStatus();
    return this.saveChain;
  }
  async initialize() {
    const { Zotero: z, Services: s, IOUtils: io } = this.h;
    if (this.config.daily) this.guards.install();
    // Close a detected native-transfer gap synchronously before any asynchronous setup.
    if (!this.config.daily && z.Prefs.get('sync.storage.groups.enabled') !== false) {
      this.state.isolationFault = true;
      z.Prefs.set('sync.storage.groups.enabled', false);
      s.prefs.savePrefFile(null);
    }
    await io.makeDirectory(this.stateDir, { ignoreExisting: true, permissions: 0o700 });
    await this.files.noLinks(this.stateDir, this.config.dataDir);
    await this.save();
    // Only legacy launchers owned the entire profile's attachment preferences.
    if (!this.config.daily) {
      this.observer = {
        observe: () => {
          if (z.Prefs.get('sync.storage.groups.enabled') !== false) {
            this.state.isolationFault = true;
            this.transport.abortActive();
            z.Prefs.set('sync.storage.groups.enabled', false);
            s.prefs.savePrefFile(null);
            this.state.tasks &&
              this.activeTasks().forEach((t) => {
                if (automatic(t)) {
                  t.state = 'retry_wait';
                  t.error = 'isolation_broken';
                }
              });
            this.save().catch((e) => z.logError(e));
            this.notifyIsolationFault();
          }
        },
      };
      s.prefs.addObserver('extensions.zotero.sync.storage.groups.enabled', this.observer);
      this.guards.install();
    }
    if (this.state.isolationFault) this.notifyIsolationFault();
    this.notifierId = z.Notifier.registerObserver(
      {
        notify: (event: string, type: string, ids: number[], data?: any) => {
          if (!this.running || this.restartRequired) return;
          // Zotero's finish event can have an empty library list, even on success.
          // Wake only local metadata polls. The queue still checks the actual
          // item's synced flag, version, account and current server policy.
          if (type === 'sync') {
            if (event !== 'finish' || !this.config.daily || !this.sameAccount() ||
                this.state.paused || this.state.isolationFault) return;
            this.scheduleRepair();
            if (!ids?.length || ids.some(id => this.scopedLibrary(id))) this.scheduleCoverage(3000);
            let waiting = false;
            for (const t of this.activeTasks()) {
              if (t.auto && t.kind === 'upload' && t.state === 'waiting_metadata' &&
                  t.error === 'waiting_metadata' && !t.snapshot && !t.pack) {
                t.nextAttemptAt = 0;
                waiting = true;
              }
            }
            if (waiting) this.wakeQueue(100);
            return;
          }
          if(this.config.daily && type==='item' && event==='add' && Array.isArray(ids))
            return this.localAdds(ids,data);
          // A refresh or a changed annotation never needs a full group scan.
          if (type === 'item' && (event === 'refresh' || event === 'redraw')) return;
          if (
            type === 'item' &&
            (event === 'add' || event === 'modify') &&
            Array.isArray(ids) &&
            ids.length
          ) {
            try {
              if (
                ids.every((id) => {
                  const item = z.Items.get(id);
                  return (
                    item &&
                    (item.isAnnotation?.() || item.isNote?.() || item.library?.libraryType !== 'group' || (this.config.daily && !this.scopedLibrary(item.libraryID)))
                  );
                })
              )
                return;
            } catch {
              /* An unloaded item still requires reconciliation. */
            }
          }
          if (['item', 'group'].includes(type)) {
            this.markDirty();
            this.wakeQueue(250);
          }
        },
      },
      this.config.daily ? ['item', 'group', 'sync'] : ['item', 'group'],
      'paperbridge',
    );
    if (this.config.daily) this.stopUpdateWatch = watchHostUpdates(this.h);
    // Reuse one pinned session and the existing background index timer.
    if (this.link && this.config.daily && !this.state.paused && !this.state.isolationFault &&
        this.sameAccount() && this.scopedLibrary(z.Groups.getLibraryIDFromGroupID(Number(this.config.groupIds[0])))) {
      // The queue or the first foreground request performs the actual handshake.
      void Promise.resolve().then(() => this.running && this.sameAccount() ? this.link?.ensure() : undefined).catch(() => {});
    }
    this.wakeQueue(1000);
  }
  // The observer only accepts marks placed on a local save in this controller.
  // It never scans existing rows, downloads or arbitrary modification events.
  readonly localAddMarker = {};
  private localAdds(ids: number[], data: any) {
    if (!this.config.daily || !this.sameAccount() || this.state.isolationFault ||
        !(this.transport instanceof Transport)) return;
    let changed=false;
    for(const id of ids) {
      if(data?.[id]?.paperBridgeLocalAdd!==this.localAddMarker)continue;
      try {
        const item=this.h.Zotero.Items.get(id);
        if (!item || !this.managed(item) || item.deleted || item.parentItem?.deleted ||
            !item.library.editable || !item.library.filesEditable || item.attachmentSyncedHash) continue;
        const key=identityKey(this.identity(item));
        if(this.state.manifests[key] || this.state.hints?.[key] || this.state.tasks[key])continue;
        const member=this.membership();
        const policy=member?.policy ?? this.state.lastPolicy;
        if(member?.role==='reader' || (this.transport.session?.groups[0]?.write ?? this.state.lastWrite)===false)continue;
        if(policy && !includesType(policy,attachmentType(item))) continue;
        const task=this.taskFor(item,'upload');
        task.auto={generation:policy?.generation ?? 'pending',observedAt:Date.now(),retry:policy?.retry ?? true};
        task.error='waiting_metadata';
        changed=true;
      }catch { /* Unavailable or out-of-scope rows must never initiate a transfer. */ }
    }
    if(changed) {
      this.wakeQueue(500);
      return this.save().catch(()=>{ this.queueError='queue_failed'; this.refreshStatus(); });
    }
  }
  private policyStatus() {
    const m=this.membership();
    if(m?.role==='reader' || (this.transport instanceof Transport && this.transport.session?.groups[0]?.write===false))return '只读 · 按需下载';
    if(!m?.policy)return this.state.lastPolicy?'等待核验群组策略':'手动发布';
    return policyModes[m.policy.mode];
  }
  private async admitAutomatic(task:Task,item:any) {
    const auto=task.auto;
    if (!auto || !this.config.daily || !(this.transport instanceof Transport))throw new GateError('invalid_policy');
    await this.transport.validateConnection();
    this.live(item);
    const member=this.membership(),policy=member?.policy;
    if(!member || !policy || !includesType(policy,attachmentType(item)) ||
       (auto.generation==='pending' ? auto.observedAt<policy.enabledAt : auto.generation!==policy.generation))
      throw new GateError('policy_changed');
    if(member.role==='reader'||!this.transport.session?.groups[0]?.write)throw new GateError('auto_no_permission');
    auto.generation=policy.generation;
    auto.retry=policy.retry;
    if(!item.synced || !item.version)throw new GateError('waiting_metadata');
    if (task.repairVersion!==undefined && (!this.transport.session?.gapCheck ||
        task.repairVersion!==item.version || task.parentItemKey!==(item.parentItem?.key || null) ||
        item.attachmentSyncedHash || (item.createdByUserID && String(item.createdByUserID)!==this.userId())))
      throw new GateError('repair_changed');
    if(!item.getFilePath() || !(await this.h.IOUtils.exists(item.getFilePath())))throw new GateError('auto_missing');
  }
  private notifyIsolationFault() {
    for (const win of this.windows.keys()) {
      win.document.getElementById('zgcs-isolation')?.setAttribute('label', '发布已暂停，请核验文件同步隔离');
    }
    const ProgressWindow = this.h.Zotero.ProgressWindow;
    if (ProgressWindow) {
      const notice = new ProgressWindow({ closeOnClick: true });
      notice.changeHeadline('PaperBridge 已暂停发布');
      notice.addDescription('已关闭意外开启的官方群组文件同步。请在“工具 → PaperBridge”中核验文件同步隔离。');
      notice.show();
      notice.startCloseTimer(10000);
    }
  }
  async confirmIsolation() {
    if(this.config.daily)return;
    return this.exclusive(async () => {
      if (!this.running) throw new GateError('plugin_stopped');
      if (this.userId() !== this.state.userId || this.userId() !== this.config.expectedUserId)
        throw new GateError('account_changed');
      if (this.h.Zotero.Prefs.get('sync.storage.groups.enabled') !== false)
        throw new GateError('isolation_broken');
      this.h.Services.prefs.savePrefFile(null);
      this.state.isolationFault = false;
      await this.save();
      this.wakeQueue(0);
      for (const win of this.windows.keys()) {
        win.document.getElementById('zgcs-isolation')?.setAttribute('label', '核验文件同步隔离');
      }
    });
  }
  private async quarantine(item: any, path: string) {
    const key = identityKey(this.identity(item));
    for (const reader of this.h.Zotero.Reader._readers) {
      if (reader.itemID === item.id) {
        reader._internalReader?.setReadOnly(true);
        reader.displayError(new GateError('local_content_changed'));
      }
    }
    if (!this.state.conflicts[key]) {
      const dir = this.h.PathUtils.join(this.stateDir, 'conflicts');
      await this.h.IOUtils.makeDirectory(dir, { ignoreExisting: true, permissions: 0o700 });
      await this.files.noLinks(dir, this.config.dataDir);
      const copy = this.h.PathUtils.join(
        dir,
        item.key + '-' + this.h.Services.uuid.generateUUID().toString().slice(1, -1) + (attachmentType(item) === 'application/pdf' ? '.pdf' : '.bin'),
      );
      const size = (await this.h.IOUtils.stat(path)).size;
      if (size > this.config.maxBytes) throw new GateError('conflict_copy_too_large');
      await this.files.space(dir, size);
      this.live(item);
      await this.h.IOUtils.copy(path, copy, { noOverwrite: true });
      this.live(item);
      this.state.conflicts[key] = copy;
      await this.save();
    }
  }
  async verify(item: any) {
    this.live(item);
    const key = identityKey(this.identity(item)),
      manifest = this.state.manifests[key];
    if (!manifest) {
      // A local annotation or a reader opened before installation must not
      // require a network request inside a Zotero database transaction.
      if (this.config.daily) {
        const local = await this.files.attachmentPath(item);
        const hint = this.state.hints?.[key];
        if (hint && (hint.mimeType !== attachmentType(item) ||
            !sameContent(hint,await this.files.digest(local,attachmentType(item))))) throw new GateError('local_content_changed');
        this.live(item);
        return local;
      }
      throw new GateError('not_published');
    }
    if (manifest.mimeType !== attachmentType(item)) throw new GateError('content_conflict');
    if (this.state.conflicts[key]) throw new GateError('local_content_changed');
    const path = await this.files.attachmentPath(item);
    let actual;
    try {
      actual = await this.files.digest(path, attachmentType(item));
    } catch (error) {
      this.live(item);
      if (error instanceof GateError && error.code === 'pdf_over_limit') throw error;
      if (await this.h.IOUtils.exists(path)) await this.quarantine(item, path);
      throw error;
    }
    this.live(item);
    if (!sameContent(actual, manifest)) {
      await this.quarantine(item, path);
      throw new GateError('local_content_changed');
    }
    this.live(item);
    return path;
  }
  async confirmRestored(item: any) {
    return this.exclusive(async () => {
      this.live(item);
      const key = identityKey(this.identity(item)),
        manifest = this.state.manifests[key];
      const reference = manifest ?? (this.config.daily ? this.state.hints?.[key] : undefined);
      if (!reference || reference.mimeType !== attachmentType(item) ||
          !sameContent(await this.files.digest(await this.files.attachmentPath(item), attachmentType(item)), reference))
        throw new GateError('local_content_changed');
      this.live(item);
      const task = this.state.tasks[key];
      if (task?.state === 'conflict' && task.error === 'local_content_changed') ready(task);
      // Preserve the conflict file. Clear only the flag after exact content restoration.
      delete this.state.conflicts[key];
      await this.save();
      for (const reader of this.h.Zotero.Reader._readers) {
        if (reader.itemID === item.id) {
          await reader.reload();
          reader._internalReader.setReadOnly(reader._isReadOnly());
        }
      }
    });
  }
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.transfers.exclusive(fn);
  }
  async ensure(item: any): Promise<string> {
    this.live(item);
    const key = identityKey(this.identity(item));
    const path = item.getFilePath?.();
    const other = this.opening.get(key);
    if (other && other.item === item && other.path === path) {
      const result = await other.operation;
      this.live(item);
      if (key !== identityKey(this.identity(item)) || (path && result !== item.getFilePath()))
        throw new GateError('path_changed');
      return result;
    }
    const progress = this.activity.begin(item.key, true);
    const operation = this.transfers.run('read', key, () => {
      if (key !== identityKey(this.identity(item))) throw new GateError('invalid_identity');
      return this.ensureAndRecord(item, progress);
    });
    this.opening.set(key, {item, path, operation});
    try {
      return await operation;
    } finally {
      if (this.opening.get(key)?.operation === operation) this.opening.delete(key);
      progress.finish();
    }
  }
  private async ensureAndRecord(item: any, progress: TransferProgress) {
    let downloaded = false;
    const operation = async () => {
      this.live(item);
      const i = this.identity(item),
        key = identityKey(i);
      progress.stage('检查本地');
      const path = await this.files.attachmentPath(item);
      // Verified cached data works offline. A conflict is sticky and needs explicit recovery.
      const resident = await this.h.IOUtils.exists(path);
      if (this.state.manifests[key] && resident) return this.verify(item);
      if (this.restartRequired) throw new GateError('restart_required');
      if (this.state.conflicts[key]) throw new GateError('local_content_changed');
      progress.stage('获取清单');
      // An index hint is never an offline grant to fetch missing bytes.
      // A real download verifies a fresh grant and the pinned bytes on both ends.
      // In a daily library, an existing local file can be checked directly
      // against a previously authorized index row without an extra round trip.
      if (this.config.daily && this.state.hints?.[key] && resident)
        return this.verify(item);
      const indexed = this.transport instanceof Transport && !resident
        ? this.state.manifests[key] ?? this.state.hints?.[key] : undefined;
      let manifest: Manifest;
      try {
        manifest = indexed ?? (await this.transport.manifest(i));
      } catch (e: any) {
        if (this.config.daily && ['not_published','update_required','transport_failed','member_connection','service_busy','authorization_unavailable','member_timeout','member_interrupted','member_forward','authorization_backoff'].includes(e.code)
            && !this.state.manifests[key] && await this.h.IOUtils.exists(path)) return this.verify(item);
        throw e;
      }
      if (manifest.mimeType !== attachmentType(item)) throw new GateError('content_conflict');
      this.live(item);
      if (this.state.manifests[key] && !sameContent(manifest, this.state.manifests[key]))
        throw new GateError('content_conflict');
      if (!indexed) {
        this.state.manifests[key] = manifest;
        if (this.state.hints) delete this.state.hints[key];
        await this.save();
      }
      if (await this.h.IOUtils.exists(path)) {
        if (indexed && !this.state.manifests[key]) throw new GateError('path_changed');
        return this.verify(item);
      }
      if (this.h.Zotero.Reader._readers.some((r: any) => r.itemID === item.id && !r._isUninitialized))
        throw new GateError('reader_in_use');
      const dir = this.h.PathUtils.parent(path);
      await this.h.IOUtils.makeDirectory(dir, { ignoreExisting: true, permissions: 0o700 });
      await this.files.noLinks(path, this.h.Zotero.getStorageDirectory().path);
      await this.files.space(dir, manifest.sizeBytes);
      const temp = this.h.PathUtils.join(
        dir,
        '.zgcs-' + this.h.Services.uuid.generateUUID().toString().slice(1, -1) + '.part',
      );
      try {
        progress.stage('等待云端');
        await this.transport.download(i, manifest, temp, (percent) => progress.stage('接收文件', percent));
        progress.stage('校验文件');
        if (!sameContent(await this.files.digest(temp, attachmentType(item)), manifest)) throw new GateError('content_conflict');
        this.live(item);
        if (path !== (await this.files.attachmentPath(item))) throw new GateError('path_changed');
        this.live(item);
        await this.h.IOUtils.move(temp, path, { noOverwrite: true });
        if (indexed) {
          this.state.manifests[key] = manifest;
          if (this.state.hints) delete this.state.hints[key];
        }
        if (this.config.daily && manifest.mimeType === 'application/pdf')
          (this.state.received ??= {})[key] = true;
        if (indexed || this.state.received?.[key]) await this.save();
        downloaded = true;
        item._updateAttachmentStates(true);
        await this.h.Zotero.Notifier.trigger('refresh', 'item', [item.id]);
        return await this.verify(item);
      } finally {
        // Only this operation's incomplete download; no existing PDF or cloud object is removed.
        await this.h.IOUtils.remove(temp, { ignoreAbsent: true });
      }
    };
    try {
      const path = await operation();
      this.live(item);
      const key = identityKey(this.identity(item));
      const task = this.state.tasks[key];
      // A local read of an unpublished file must never acknowledge a queued upload.
      if (task && this.state.manifests[key] && task.state !== 'ready' && task.state !== 'cancelled' && task.state !== 'conflict') {
        ready(task);
        await this.save();
      }
      if (downloaded) {
        progress.finish(true);
        this.scheduleCoverage(3000);
      }
      return path;
    } catch (error: any) {
      if (this.running && !this.restartRequired && this.sameAccount() && this.managed(item)) {
        const key = identityKey(this.identity(item)),
          existing = this.state.tasks[key];
        if (existing && ['conflict', 'cancelled', 'blocked', 'needs_auth'].includes(existing.state))
          throw error;
        if (
          !existing &&
          !this.state.manifests[key] &&
          [
            'not_published',
            'authorization_backoff',
            'authorization_unavailable',
            'transport_failed',
            'service_busy',
          ].includes(error?.code) &&
          this.config.autoUpload
        ) {
          const local = await this.files.attachmentPath(item);
          if (await this.h.IOUtils.exists(local)) {
            this.markDirty();
            this.wakeQueue(250);
            throw error;
          }
        }
        if (!this.sameAccount() || !this.running) throw error;
        // A failed read never creates an upload. Preserve an existing local
        // upload's intent until it is committed, including its immutable snapshot.
        const kind = existing?.kind === 'upload' && !this.state.manifests[key] ? 'upload' : 'download';
        const task = this.taskFor(item, kind);
        failed(
          task,
          error instanceof GateError ? error.code : 'transport_failed',
          Date.now(),
          error?.retryAfterMs,
        );
        await this.save();
        this.wakeQueue();
      }
      throw error;
    }
  }
  private async stageSnapshot(task: Task, item: any, source: string, mimeType: string,
      digest: { sizeBytes: number; sha256: string }) {
    const dir = this.h.PathUtils.join(this.stateDir, 'staging');
    await this.h.IOUtils.makeDirectory(dir, { ignoreExisting: true, permissions: 0o700 });
    await this.files.noLinks(dir, this.config.dataDir);
    const snapshot = this.h.PathUtils.join(dir, task.operationId + (mimeType === 'application/pdf' ? '.pdf' : '.bin'));
    await this.files.noLinks(snapshot, this.config.dataDir);
    const existingSnapshot = await this.h.IOUtils.exists(snapshot);
    if (!existingSnapshot) {
      if (task.snapshot) throw new GateError('snapshot_missing');
      await this.files.space(dir, digest.sizeBytes);
      this.writable(item);
      await this.h.IOUtils.copy(source, snapshot, { noOverwrite: true });
    }
    if (!sameContent(await this.files.digest(snapshot, attachmentType(item)), digest))
      throw new GateError(existingSnapshot ? 'content_conflict' : 'source_changing');
    if (!sameContent(await this.files.digest(source, attachmentType(item)), digest)) throw new GateError('source_changing');
    this.writable(item);
    return snapshot;
  }
  async publish(item: any, queued?:Task) {
    this.writable(item);
    const target = identityKey(this.identity(item));
    const progress = this.activity.begin(item.key, false);
    return this.transfers.run('write', target, async () => {
      this.writable(item);
      if (target !== identityKey(this.identity(item))) throw new GateError('invalid_identity');
      progress.stage('准备上传');
      const i = this.identity(item),
        key = identityKey(i);
      let task = this.state.tasks[key];
      if(queued && (task!==queued || !automatic(queued)))throw new GateError('task_cancelled');
      if(!queued && task) { delete task.auto; delete task.pack; delete task.repairVersion; }
      if (task?.state === 'cancelled') throw new GateError('task_cancelled');
      if (this.state.conflicts[key]) throw new GateError('local_content_changed');
      if (!task)
        task = this.state.tasks[key] = {
          operationId: this.h.Services.uuid.generateUUID().toString().slice(1, -1),
          userId: this.userId(),
          profileId: this.config.profileId,
          state: 'waiting_metadata',
          kind: 'upload',
          groupId: i.groupId,
          attachmentKey: i.attachmentKey,
        };
      // Explicit publication can follow a failed manual read. The retry
      // must remain an upload even when the first PUT is interrupted.
      task.kind = 'upload';
      task.groupId = i.groupId;
      task.attachmentKey = i.attachmentKey;
      await this.save();
      try {
        assertBinding(task, this.userId(), this.config.profileId);
        if(task.auto)await this.admitAutomatic(task,item);
        if (!item.synced || !item.version) throw new GateError('waiting_metadata');
        this.writable(item);
        const source = await this.files.attachmentPath(item);
        const mimeType = attachmentType(item);
        if (mimeType === 'text/html') {
          const files = await this.h.IOUtils.getChildren(this.h.PathUtils.parent(source));
          if (files.some((p:string)=>p!==source && !this.h.PathUtils.filename(p).startsWith('.zotero')))
            throw new GateError('snapshot_multiple');
        }
        const parentAtStart = item.parentItem?.key || null;
        if (this.state.manifests[key]) {
          const cached = this.state.manifests[key];
          await this.verify(item);
          this.writable(item);
          ready(task);
          await this.save();
          return cached;
        }
        const cap=this.membership()?.policy?.maxBytes;
        if(cap && (await this.h.IOUtils.stat(source)).size>cap)
          throw new GateError(cap===104857600?'pdf_over_limit':'policy_size');
        const digest = await this.files.digest(source, attachmentType(item));
        if (this.direct && !sameContent(digest, this.direct.papers[item.key]))
          throw new GateError('content_conflict');
        this.writable(item);
        let remote: Manifest | undefined;
        try {
          remote = await this.transport.manifest(i);
        } catch (error: any) {
          if (error.code !== 'not_published') throw error;
        }
        this.writable(item);
        if (remote) {
          if (remote.mimeType!==mimeType || !sameContent(digest, remote)) throw new GateError('content_conflict');
          if (this.transport instanceof DirectStorage) {
            await this.transport.verifyRemote(i, remote);
            this.writable(item);
          }
          this.state.manifests[key] = remote;
          if (this.state.hints) delete this.state.hints[key];
          ready(task);
          await this.save();
          await this.verify(item);
          return remote;
        }
        // Parent keys bind an unpublished operation. A later metadata-only
        // reparent of a published attachment does not change its identity.
        if (task.snapshot && task.parentItemKey !== undefined && task.parentItemKey !== parentAtStart)
          throw new GateError('parent_changed');
        // Direct mode is restricted to approved PDFs and checks the synced local record.
        // The service adapter additionally checks the upstream record.
        const metadata = await this.transport.metadata(i);
        this.writable(item);
        if (metadata.version > item.version || metadata.parentItemKey !== (item.parentItem?.key || null))
          throw new GateError('waiting_metadata');
        // The v1 service omits the default PDF type. Other formats always
        // need an explicit match before a single byte is transmitted.
        const upstreamType = 'mimeType' in metadata ? metadata.mimeType : undefined;
        if (this.config.daily && (upstreamType ?? 'application/pdf') !== mimeType)
          throw new GateError('invalid_metadata');
        const hasLegacyFile = item.attachmentSyncedHash || metadata.hasOfficialFile;
        if (task.repairVersion!==undefined && (hasLegacyFile || task.repairVersion!==metadata.version ||
            item.version!==task.repairVersion)) throw new GateError('repair_changed');
        const baseline =
          this.config.standardHashes[i.groupId + '/' + item.key] ??
          (this.config.groupIds.length === 1 ? this.config.standardHashes[item.key] : undefined);
        // Daily invitations contain no file inventory. The service requires
        // the operator's digest for legacy items and checks it again at commit.
        if (hasLegacyFile && !this.config.daily && baseline !== digest.sha256) throw new GateError('legacy_requires_consensus');
        const snapshot = await this.stageSnapshot(task, item, source, mimeType, digest);
        if (parentAtStart !== (item.parentItem?.key || null)) throw new GateError('parent_changed');
        task.snapshot = snapshot;
        task.parentItemKey = item.parentItem?.key || null;
        task.state = 'staged';
        await this.save();
        const manifest: Manifest = {
          ...i,
          ...digest,
          schemaVersion: 1,
          zoteroAPIOrigin: ORIGIN,
          libraryType: 'group',
          parentItemKey: item.parentItem?.key || null,
          manifestRevision: 1,
          contentRevision: 1,
          status: 'ready',
          mimeType,
        };
        this.writable(item);
        assertBinding(task, this.userId(), this.config.profileId);
        task.state = 'uploading';
        delete task.error;
        delete task.nextAttemptAt;
        progress.stage('上传并核验');
        await this.save();
        const beforeSend = () => {
          this.writable(item);
          if (task.auto && (this.state.paused || this.membership()?.policy?.generation!==task.auto.generation))
            throw new GateError(this.state.paused?'sync_busy':'policy_changed');
          assertBinding(task, this.userId(), this.config.profileId);
          if (parentAtStart !== (item.parentItem?.key || null)) throw new GateError('parent_changed');
          if (!item.synced || !item.version) throw new GateError('waiting_metadata');
          if (task.repairVersion!==undefined && (item.attachmentSyncedHash ||
              task.repairVersion!==item.version || task.parentItemKey!==parentAtStart))
            throw new GateError('repair_changed');
        };
        beforeSend();
        const published = await this.transport.publish(i, snapshot, manifest, task.operationId, beforeSend, task.auto?.generation, task.repairVersion);
        if (published.mimeType!==mimeType || !sameContent(manifest, published) || published.parentItemKey !== parentAtStart)
          throw new GateError('content_conflict');
        this.writable(item);
        assertBinding(task, this.userId(), this.config.profileId);
        this.state.manifests[key] = published;
        if (this.state.hints) delete this.state.hints[key];
        ready(task);
        await this.save();
        // Retain staging snapshots for recovery; no automatic cache eviction.
        this.scheduleCoverage(3000);
        await this.verify(item);
        return published;
      } catch (error: any) {
        failed(
          task,
          error instanceof GateError ? error.code : 'transport_failed',
          Date.now(),
          error?.retryAfterMs,
        );
        await this.save();
        if ((task.error === 'pdf_over_limit'||task.error==='policy_size') && this.queueBusy && this.h.Zotero.ProgressWindow) {
          const notice = new this.h.Zotero.ProgressWindow({ closeOnClick: true });
          notice.changeHeadline('PaperBridge · 附件超过上限');
          notice.addDescription(describeError(task.error));
          notice.show();
          notice.startCloseTimer(15000);
        }
        if (automatic(task)) this.wakeQueue(Math.max(1000, (task.nextAttemptAt || 0) - Date.now()));
        throw error;
      }
    }).finally(() => progress.finish());
  }
  private taskFor(item: any, kind: 'upload' | 'download'): Task {
    const identity = this.identity(item),
      key = identityKey(identity);
    let task = this.state.tasks[key];
    if (!task)
      task = this.state.tasks[key] = {
        operationId: this.h.Services.uuid.generateUUID().toString().slice(1, -1),
        userId: this.state.userId,
        profileId: this.config.profileId,
        state: 'waiting_metadata',
      };
    task.groupId = identity.groupId;
    task.attachmentKey = identity.attachmentKey;
    task.kind = kind;
    // A later failed read can reuse the row of an already published upload.
    // Keep the retry a download across restarts and policy changes.
    if (kind==='download') { delete task.auto; delete task.pack; delete task.repairVersion; }
    return task;
  }
  private wakeQueue(delay = 1000) {
    if (!this.running || this.queueClosing || this.restartRequired) return;
    const requested = Date.now() + delay;
    if (this.queueTimer && this.nextWakeAt <= requested) return;
    this.nextWakeAt = requested;
    if (this.queueTimer) this.h.clearTimeout(this.queueTimer);
    this.queueTimer = this.h.setTimeout(() => {
      this.queueTimer = undefined;
      this.nextWakeAt = Infinity;
      if (this.queueBusy || !this.running || this.restartRequired) return;
      this.queueRun = this.runQueue()
        .then(() => {
          if (this.queueError) {
            this.queueError = undefined;
            this.refreshStatus();
          }
        })
        .catch((error) => {
          this.queueError = error instanceof GateError ? error.code : 'queue_failed';
          this.refreshStatus();
        })
        .finally(() => this.wakeQueue(this.nextQueueDelay()));
    }, delay);
  }
  private markDirty() {
    this.dirtyGeneration++;
    this.lastReconcile = 0;
  }
  private nextQueueDelay(now = Date.now()) {
    // Item events wake a settled queue immediately. Avoid a full sweep
    // every few seconds while all files are ready or all tasks need repair.
    if (this.queueError || !this.sameAccount()) return 15000;
    if (this.transport instanceof DirectStorage && !this.transport.connected) return 60000;
    let delay = Math.max(1000, Math.min(120000, this.lastReconcile + 120000 - now));
    if (this.state.paused || this.state.isolationFault) return this.needsUpdate() ? 120000 : delay;
    if (this.needsUpdate()) return Math.max(1000,Math.min(300000,this.indexAt - now));
    if (this.config.daily && this.transport instanceof Transport && this.transport.session?.gapCheck && this.repairAt)
      delay=Math.min(delay,Math.max(1000,this.repairAt-now));
    if (this.indexAt) delay = Math.min(delay, Math.max(1000, this.indexAt - now));
    for (const [key, task] of Object.entries(this.state.tasks)) {
      if (!automatic(task) || !currentTask(key, task, this.config, this.state.userId)) continue;
      delay = Math.min(delay, Math.max(1000, (task.nextAttemptAt || 0) - now));
    }
    return delay;
  }
  private async taskItem(task: Task) {
    const z = this.h.Zotero;
    const library = z.Groups.getLibraryIDFromGroupID(Number(task.groupId));
    if (!library) return false;
    // A registered attachment may not be in the object cache after startup.
    // Load just the requested item and parent. The parentItem getter is sync.
    const item = await z.Items.getByLibraryAndKeyAsync(library, task.attachmentKey);
    if (item && item.parentItemID) {
      const parent = await z.Items.getAsync(item.parentItemID);
      if (!parent) return false;
    }
    if (!this.running || !this.sameAccount() || this.restartRequired) throw new GateError('account_changed');
    if (library !== z.Groups.getLibraryIDFromGroupID(Number(task.groupId))) return false;
    if (item && (item.key !== task.attachmentKey || item.libraryID !== library))
      throw new GateError('invalid_identity');
    return item;
  }
  async reconcile() {
    if (!this.running || this.userId() !== this.state.userId || this.userId() !== this.config.expectedUserId)
      throw new GateError('account_changed');
    const z = this.h.Zotero;
    const generation = this.dirtyGeneration;
    let changed = false;
    for (const [key, task] of Object.entries(this.state.tasks)) {
      if (
        !task.groupId ||
        !task.attachmentKey ||
        !currentTask(key, task, this.config, this.state.userId) ||
        !automatic(task)
      )
        continue;
      const item = await this.taskItem(task);
      if (this.state.tasks[key] !== task || !automatic(task)) continue;
      if (!item || item.deleted || item.parentItem?.deleted || !this.managed(item)) {
        task.state = 'cancelled';
        task.error = 'attachment_deleted';
        changed = true;
      }
    }
    if (!this.config.daily && this.config.autoUpload)
      for (const groupId of this.config.groupIds) {
        const library = z.Groups.getLibraryIDFromGroupID(Number(groupId));
        if (!library) continue;
        for (const item of await z.Items.getAll(library, false, false, false)) {
          if (!this.running || !this.sameAccount() || this.restartRequired)
            throw new GateError('account_changed');
          if (!this.managed(item) || item.deleted || item.parentItem?.deleted) continue;
          const key = identityKey(this.identity(item));
          if (this.state.manifests[key] || this.state.tasks[key]) continue;
          const file = item.getFilePath();
          if (file && (await this.h.IOUtils.exists(file))) {
            if (!this.running || !this.sameAccount() || this.restartRequired)
              throw new GateError('account_changed');
            if (!this.state.tasks[key] && !this.state.manifests[key]) {
              this.taskFor(item, 'upload');
              changed = true;
            }
          }
        }
      }
    if (changed) await this.save();
    if (generation === this.dirtyGeneration) this.lastReconcile = Date.now();
  }
  // Deduplicate by Zotero parent on this device only. Yield to foreground
  // opens. Never send item IDs, file paths, titles or per-file flags.
  private async localCoverage(group: string) {
    const z = this.h.Zotero, lib = z.Groups.getLibraryIDFromGroupID(Number(group));
    const live = () => this.running && this.sameAccount() && !this.state.isolationFault &&
      !this.state.paused && !this.restartRequired && this.scopedLibrary(lib) && !this.opening.size;
    if (!lib || !live()) return;
    const total = new Set<string>(), present = new Set<string>(), received = new Set<string>();
    const inspect = async (m:Manifest) => {
      const item = await z.Items.getByLibraryAndKeyAsync(lib,m.attachmentKey);
      if (!item || item.deleted || item.libraryID !== lib || item.key !== m.attachmentKey ||
          !this.managed(item) || !item.isPDFAttachment?.()) return;
      const parent = item.parentItemID ? await z.Items.getAsync(item.parentItemID) : item.parentItem;
      if ((item.parentItemID && (!parent || parent.libraryID !== lib)) || parent?.deleted) return;
      const id = parent?.key || (item.parentItemID === undefined ? m.parentItemKey : null) || m.attachmentKey;
      total.add(id);
      const key = identityKey(m);
      if (received.has(id) || this.state.conflicts[key]) return;
      const path = await this.files.attachmentPath(item);
      if (!await this.h.IOUtils.exists(path)) return;
      const file = await this.h.IOUtils.stat(path);
      if (file.type === 'regular' && file.size === m.sizeBytes) {
        present.add(id);
        if (this.state.received?.[key]) received.add(id);
      }
    };
    let seen = 0;
    for (const items of [this.state.manifests,this.state.hints ?? {}]) {
      for (const m of Object.values(items)) {
        if (m.mimeType !== 'application/pdf' || m.groupId !== group ||
            m.storageNamespace !== this.config.storageNamespace) continue;
        if (!live()) return;
        if (++seen % 24 === 0) await new Promise<void>(resolve => this.h.setTimeout(resolve, 10));
        try { await inspect(m); } catch { /* Inaccessible files do not count as present. */ }
      }
    }
    if (live()) return present.size + '/' + total.size + '/' + received.size;
  }
  private async refreshIndex() {
    if (!(this.transport instanceof Transport) || Date.now() < this.indexAt ||
        this.state.paused || this.state.isolationFault || this.restartRequired || !this.sameAccount()) return;
    const groups = this.config.groupIds;
    const group = groups[this.indexGroup % groups.length];
    if (!this.h.Zotero.Groups.getLibraryIDFromGroupID(Number(group))) {
      this.indexGroup = (this.indexGroup + 1) % groups.length;
      this.indexAt = Date.now() + (this.indexGroup ? 2500 : 30000);
      return;
    }
    const scope = this.config.storageNamespace + '/' + group;
    const since = this.state.publicationCursors?.[scope] ?? '0';
    this.indexAt = Date.now() + 120000;
    try {
      if (this.needsUpdate()) await this.transport.validateConnection(true);
      const count = this.config.daily && this.transport.session?.activityFeed &&
        since !== '0' && !this.indexAdded && Date.now() >= this.countAfter;
      const generation = this.coverageGeneration;
      const coverage = count ? await this.localCoverage(group) : undefined;
      if (count && (!coverage || generation !== this.coverageGeneration || !this.running || !this.sameAccount() || this.opening.size)) {
        this.indexAt = Date.now() + 15000;
        return;
      }
      const page = await this.transport.changes(group, since, coverage);
      if (!page || !this.running || !this.sameAccount() || this.restartRequired ||
          this.state.paused || this.state.isolationFault || !this.h.Zotero.Groups.getLibraryIDFromGroupID(Number(group))) return;
      if (page.cursor !== since) {
        const hints = {...this.state.hints};
        if (page.cursor.split('.')[0] !== since.split('.')[0]) {
          for (const [key,m] of Object.entries(hints)) if (m.groupId === group) delete hints[key];
        }
        for (const entry of page.entries) {
          const key = identityKey(entry);
          const pin = this.state.manifests[key] ?? hints[key];
          if (pin && !sameContent(pin,entry)) throw new GateError('content_conflict');
          if (!this.state.manifests[key]) hints[key] = entry;
        }
        const keys = Object.keys(hints);
        for(const key of keys.slice(0, Math.max(0, keys.length - (this.config.daily ? 2048 : 512)))) delete hints[key];
        const previous = this.state.publicationCursors;
        this.state.hints = hints;
        this.state.publicationCursors = {...previous, [scope]: page.cursor};
        try {
          await this.save();
        } catch (e) {
          // Never acknowledge a watermark after local persistence failed.
          this.state.publicationCursors = previous;
          throw e;
        }
      }
      this.indexError = '';
      if (page.cursor !== since || generation !== this.coverageGeneration) this.countAfter = 0;
      else if (coverage) {
        this.countAfter = Date.now() + 300000;
        this.coverageWakeAt = Date.now() + 15000;
      }
      this.indexAdded += page.entries.length;
      this.indexMessage = '附件索引 · 本次收到 ' + this.indexAdded + ' 条 · ' + (page.more ? '正在更新' : '已检查') + ' · 打开时下载';
      if (!page.more) {
        this.indexGroup = (this.indexGroup + 1) % groups.length;
        this.indexAdded = 0;
      }
      // Acknowledge the final saved page on the next normal feed request.
      // Empty, unchanged pages keep the two-minute idle interval.
      // A returning device may already have the last cursor before the
      // handshake advertises coverage. Report on the next short tick.
      const firstReport = this.config.daily && !coverage && !count && !this.countAfter &&
        !!this.transport.session?.activityFeed && page.cursor !== '0';
      if (page.more || this.indexGroup || firstReport ||
          (page.cursor !== since && this.config.daily && this.transport.session?.deviceStats))
        this.indexAt = Date.now() + 2500;
    } catch (e: any) {
      // A failed background check must not stop existing transfers or cached opens.
      this.indexError = describeError(e instanceof GateError ? e.code : 'transport_failed');
      this.indexMessage = '附件索引 · ' + this.indexError;
      this.indexAt = Date.now() + Math.max(this.needsUpdate() ? 300000 : 30000, e?.retryAfterMs || 0);
    }
  }
  // Repair is deliberately separate from the event path. A skipped local
  // notification or a restart must not make an incoming sync an upload.
  private repairBefore=0;
  private repairAt=0;
  private repairEpoch=0;
  private repairInfo='';
  private scheduleRepair() {
    this.repairEpoch++;
    this.repairBefore=0;
    this.repairAt=0;
    this.wakeQueue(1200);
  }
  private known(groupId:string,attachmentKey:string) {
    const id=identityKey({storageNamespace:this.config.storageNamespace,groupId,attachmentKey});
    return !!(this.state.manifests[id] || this.state.hints?.[id]);
  }
  private repairAllowed(row:LocalAttachment,group:string) {
    const id=identityKey({storageNamespace:this.config.storageNamespace,groupId:group,attachmentKey:row.key});
    return !this.known(group,row.key) && !this.state.tasks[id] &&
      !this.state.received?.[id] && !this.state.conflicts[id];
  }
  private async repairMissing() {
    const transport=this.transport;
    if (!this.config.daily || !(transport instanceof Transport) || !transport.session?.gapCheck ||
        !this.h.Zotero.DB?.queryAsync || Date.now()<this.repairAt) return;
    const m=this.membership(),policy=m?.policy,group=this.config.groupIds[0];
    const user=this.userId(),epoch=this.repairEpoch;
    const library=this.h.Zotero.Groups.getLibraryIDFromGroupID(Number(group));
    const now=Date.now();
    this.repairAt=now+60000;
    if (!policy || policy.mode==='manual' || !policy.enabledAt || m?.role==='reader' ||
        !transport.session.groups[0]?.write || m?.groupId!==group || !this.scopedLibrary(library)) return;
    const {deviceId,role}=m, {revision}=policy;
    const live=()=>this.running && !this.queueClosing && !this.state.paused && !this.state.isolationFault &&
      !this.restartRequired && !this.needsUpdate() && this.sameAccount() && this.scopedLibrary(library) &&
      epoch===this.repairEpoch && this.membership()?.deviceId===deviceId && this.membership()?.role===role &&
      this.membership()?.policy?.revision===revision && !!transport.session?.groups[0]?.write;
    const busy=()=>this.opening.size>0 || this.transfers.busy || this.h.Zotero.Sync.Runner?.syncInProgress;
    if (!live() || busy()) {this.repairAt=now+8000;return;}
    try {
      const rows=await localPage(this.h,library,this.repairBefore,{userId:user,since:policy.enabledAt});
      if (!live()) return;
      const candidates=rows.filter(r=>eligibleLocal(r,policy,user) && this.repairAllowed(r,group));
      let next=rows.length===gapLimit ? rows.at(-1)!.id : 0;
      let queued=0;
      if (candidates.length) {
        const answer=await transport.gaps(group,candidates.map(r=>r.key),'repair');
        if (!live() || policy.generation!==answer.generation) return;
        if (answer.examined<candidates.length) next=candidates[answer.examined-1].id;
        for (const gap of answer.items) {
          const row=candidates.find(r=>r.key===gap.key);
          if (!row || !canRepair(row,gap,policy,user) || !this.repairAllowed(row,group)) continue;
          if (!live()) break;
          if (busy()) { next=row.id+1; break; }
          const item=await this.h.Zotero.Items.getByLibraryAndKeyAsync(library,row.key);
          if (!item || item.id!==row.id || item.libraryID!==library || item.key!==row.key) continue;
          if (item.parentItemID) await this.h.Zotero.Items.getAsync(item.parentItemID);
          const valid=()=>this.managed(item) && item.synced && item.version===gap.version &&
            (item.parentItem?.key || null)===gap.parent && !item.deleted && !item.parentItem?.deleted &&
            (!item.createdByUserID || String(item.createdByUserID)===user) &&
            !item.attachmentSyncedHash && item.library.editable && item.library.filesEditable &&
            attachmentType(item)===row.mimeType && this.repairAllowed(row,group);
          if (!valid()) continue;
          // Check the exact Zotero storage leaf. Never search by name or use
          // a sibling download, translation cache or a deleted file.
          try {
            const path=await this.files.attachmentPath(item);
            if (!await this.h.IOUtils.exists(path)) continue;
            const stat=await this.h.IOUtils.stat(path);
            if (stat.type!=='regular' || stat.size<8 || item.getFilePath()!==path) continue;
          } catch { continue; }
          if (!live() || !valid()) continue;
          const task=this.taskFor(item,'upload');
          task.repairVersion=gap.version;
          task.singleOnly=true;
          task.auto={generation:policy.generation,observedAt:Date.now(),retry:policy.retry};
          task.parentItemKey=gap.parent;
          task.error='waiting_metadata';
          // Persist before any publication and keep normal upload backpressure.
          await this.save();
          if (++queued===2) {next=row.id;break;}
        }
      }
      if (!live()) return;
      this.repairBefore=next;
      this.repairAt=Date.now()+(next ? 3500 : 15*60000);
      this.repairInfo=queued ? '已为 '+queued+' 份缺失附件建立补传任务' :
        next ? '正在分批核对附件' : '本机查漏完成';
    } catch (e:any) {
      if (live()) {
        this.repairInfo='本机查漏稍后重试';
        this.repairAt=Date.now()+Math.max(30000,e?.retryAfterMs || 0);
      }
    }
  }

  // Read-only manager view. The device must complete a successful live
  // management check even when every local key already has a known manifest.
  async unpublished(before:number,open:()=>boolean):Promise<GapList> {
    const transport=this.transport, z=this.h.Zotero, group=this.config.groupIds[0];
    if (!(transport instanceof Transport) || !this.config.daily || !transport.session?.gapCheck)
      throw new GateError('gap_unsupported');
    const library=z.Groups.getLibraryIDFromGroupID(Number(group)),member=this.membership();
    const device=member?.deviceId,role=member?.role;
    const check=()=>{
      const current=this.membership();
      if (!open() || !this.running || this.restartRequired || this.state.isolationFault ||
          !this.scopedLibrary(library) || !this.sameAccount() || !member || !current ||
          current.groupId!==group || current.deviceId!==device || current.role!==role ||
          !['admin','owner'].includes(current.role) || !transport.session?.groups[0]?.write)
        throw new GateError('permission_denied');
    };
    check();
    const result:GapList={items:[],checked:0,unavailable:0,next:before};
    for(let page=0;page<16;page++) {
      const rows=await localPage(this.h,library,result.next);
      check();
      if (!rows.length) {result.next=0;break;}
      const candidates=rows.filter(row=>!this.known(group,row.key));
      result.next=rows.length===gapLimit ? rows.at(-1)!.id : 0;
      let checked=rows.length;
      if (candidates.length) {
        const answer=await transport.gaps(group,candidates.map(r=>r.key),'admin');
        check();
        result.unavailable+=answer.unavailable;
        if (answer.examined<candidates.length) {
          result.next=candidates[answer.examined-1].id;
          checked=rows.findIndex(r=>r.id===result.next)+1;
        }
        for (const gap of answer.items) {
          const row=candidates.find(r=>r.key===gap.key);
          if (!row || !matchesGap(row,gap)) {result.unavailable++;continue;}
          const item=await z.Items.getByLibraryAndKeyAsync(library,row.key);
          check();
          if (!item || item.libraryID!==library || item.id!==row.id || item.key!==row.key) {
            result.unavailable++;continue;
          }
          if (item.parentItemID) await z.Items.getAsync(item.parentItemID);
          check();
          if (item.deleted || item.parentItem?.deleted || !this.managed(item) || this.known(group,row.key)) continue;
          if (!item.synced || item.version!==gap.version || (item.parentItem?.key || null)!==gap.parent) {
            result.unavailable++;continue;
          }
          const title=item.parentItem?.getField?.('title') || item.getField?.('title') || '未命名文献';
          const filename=item.attachmentFilename || item.getField?.('title') || gap.key;
          const policy=this.membership()?.policy;
          const reason=gap.official || row.official ? '已有 Zotero 文件记录，请先核验原件' :
            !gap.creator || !gap.added ? '资料不完整，请核对原件' :
            !policy || !includesType(policy,gap.mimeType) || gap.added<policy.enabledAt ?
              '不在自动补传范围，可由原件持有人手动发布' :
            '等待添加者在原设备上同步';
          result.items.push({...gap,id:item.id,title,filename,reason});
        }
      }
      result.checked+=checked;
      if (!result.next || result.items.length) break;
    }
    check();
    return result;
  }


  private async packReady(tasks: Task[]) {
    const transport = this.transport;
    if (!this.config.daily || !(transport instanceof Transport) || !transport.session?.smallPacks) return;
    const policy = this.membership()?.policy;
    if (!policy || policy.mode === 'manual') return;
    const now = Date.now();
    // Metadata waits are a local poll. Once a sibling is due, a freshly
    // synced item can join it. Never shorten transport or server backoff.
    const readyForPack = (t: Task) => t.auto && t.kind === 'upload' && t.attachmentKey && t.groupId &&
      !t.singleOnly && (due(t, this.userId(), this.config.profileId, now) ||
        (t.state === 'waiting_metadata' && t.error === 'waiting_metadata' && !t.snapshot)) &&
      (t.auto.generation === policy.generation || t.auto.generation === 'pending');
    const groups = new Map<string, Task[]>();
    // Bound each pass. No history scan or debounce delay for a single pending item.
    for (const t of tasks) {
      if (!readyForPack(t)) continue;
      const bucket = t.groupId + '/' + (t.pack ?? 'new');
      if (!groups.has(bucket)) groups.set(bucket, []);
      groups.get(bucket)!.push(t);
    }
    for (const bucket of groups.values()) {
      if (!bucket.some(t => due(t, this.userId(), this.config.profileId, now))) continue;
      // Partition the entire due queue, including subsequent packs beyond the first eight.
      let work = bucket;
      while (work.length > 1 && !this.needsUpdate()) {
        const remaining = await this.tryPack(work, policy, transport, readyForPack);
        if (!remaining || remaining.length >= work.length) break;
        work = remaining;
      }
    }
  }

  private async tryPack(work: Task[], policy: import('./policy.ts').UploadPolicy, transport: Transport,
      readyForPack: (t: Task) => unknown) {
      const candidates: { task: Task; item: any; key: string }[] = [];
      let bytes = 8;
      for (const task of work) {
        if (candidates.length >= 8) break;
        if (!this.running || this.state.paused || !this.sameAccount() || this.restartRequired) return;
        try {
          const item = await this.taskItem(task);
          if (!item || !item.synced || !item.version || item.attachmentSyncedHash || !this.managed(item)) continue;
          this.writable(item);
          const key = identityKey(this.identity(item));
          if (this.state.tasks[key] !== task || this.state.manifests[key] || this.state.hints?.[key] ||
              this.state.conflicts[key] || !includesType(policy, attachmentType(item))) continue;
          const { size } = await this.h.IOUtils.stat(item.getFilePath());
          if (!Number.isSafeInteger(size) || size < 8 || size > Math.min(1048576, policy.maxBytes) ||
              bytes + size > Math.min(2097160, this.config.maxBytes)) continue;
          candidates.push({ task, item, key });
          bytes += size;
        } catch { /* The normal queue diagnoses individual files. */ }
      }
      if (candidates.length < 2) return;
      const batchId = candidates.map(x => x.task.operationId).join(',');
      if (work[0].pack && batchId !== work[0].pack) return;
      await this.transfers.runMany(candidates.map(x => x.key), async () => {
        const progress = this.activity.begin(candidates.length + ' 份附件', false);
        const entries: PackUpload[] = [];
        const check = () => {
          if (!this.running || this.restartRequired || this.state.paused || this.state.isolationFault)
            throw new GateError('sync_busy');
          if (this.needsUpdate()) throw new GateError('update_required',300000);
          if (this.membership()?.policy?.generation !== policy.generation) throw new GateError('policy_changed');
          for (const { task, item, key } of candidates) {
            this.writable(item);
            assertBinding(task, this.userId(), this.config.profileId);
            if (this.state.tasks[key] !== task || !task.auto || task.auto.generation !== policy.generation ||
                task.kind !== 'upload' || !automatic(task) || identityKey(this.identity(item)) !== key ||
                this.state.conflicts[key]) throw new GateError('pack_split');
            const e = entries.find(e => e.operationId === task.operationId);
            if (e && (!item.synced || item.version !== e.version || item.attachmentSyncedHash ||
                item.getFilePath() !== e.source || attachmentType(item) !== e.manifest.mimeType ||
                (item.parentItem?.key || null) !== e.manifest.parentItemKey)) throw new GateError('pack_split');
          }
        };
        let sent = false;
        try {
          progress.stage('准备上传');
          for (const { task, item, key } of candidates) {
            if (this.state.tasks[key] !== task || !readyForPack(task) || this.state.manifests[key] ||
                this.state.hints?.[key] || this.state.conflicts[key]) return;
            await this.admitAutomatic(task, item);
            this.writable(item);
            const source = await this.files.attachmentPath(item);
            const mimeType = attachmentType(item);
            const parent = item.parentItem?.key || null;
            const version = item.version;
            if (mimeType === 'text/html') {
              const paths = await this.h.IOUtils.getChildren(this.h.PathUtils.parent(source));
              if (paths.some((p: string) => p !== source && !this.h.PathUtils.filename(p).startsWith('.zotero'))) return;
            }
            if (task.snapshot && task.parentItemKey !== parent) return;
            const digest = await this.files.digest(source, mimeType);
            if (digest.sizeBytes > 1048576 || digest.sizeBytes > policy.maxBytes) return;
            const path = await this.stageSnapshot(task, item, source, mimeType, digest);
            entries.push({ source, path, version, operationId: task.operationId, manifest: {
              ...this.identity(item), ...digest, schemaVersion: 1, zoteroAPIOrigin: ORIGIN, libraryType: 'group',
              parentItemKey: parent, manifestRevision: 1, contentRevision: 1, status: 'ready', mimeType,
            } });
          }
          if (entries.reduce((n, e) => n + e.manifest.sizeBytes, 8) !== bytes) return;
          check();
          candidates.forEach(({ task }, i) => {
            task.pack = batchId;
            task.snapshot = entries[i].path;
            task.parentItemKey = entries[i].manifest.parentItemKey;
            task.state = 'uploading';
            delete task.error;
            delete task.nextAttemptAt;
          });
          await this.save();
          check();
          progress.stage('上传并核验');
          sent = true;
          const reply = await transport.publishPack(entries, policy.generation, check);
          check();
          candidates.forEach(({ task, key }, i) => {
            this.state.manifests[key] = reply[i];
            if (this.state.hints) delete this.state.hints[key];
            ready(task);
          });
          await this.save();
          this.scheduleCoverage(3000);
          for (const { item } of candidates) await this.verify(item);
        } catch (e: any) {
          // Local preparation errors and per-item conflicts are isolated by
          // the existing single-file path. Never downgrade a failed grant.
          if (!sent || candidates.every(x => x.task.state === 'ready')) return;
          const code = e instanceof GateError ? e.code : 'transport_failed';
          const failedAt = Date.now();
          for (const { task } of candidates) {
            if (!automatic(task)) continue;
            if (code === 'pack_split' || code === 'invalid_pack' || code === 'policy_size') {
              task.singleOnly = true;
              delete task.pack;
              task.state = 'waiting_metadata';
              continue;
            }
            failed(task, code, failedAt, e?.retryAfterMs);
          }
          await this.save();
        } finally { progress.finish(); }
      });
      const selected = new Set(candidates.map(c => c.task));
      return work.filter(t => !selected.has(t));
  }

  private async runQueue() {
    if (!this.running || this.restartRequired) return;
    this.queueBusy = true;
    try {
      if (this.userId() !== this.state.userId || this.userId() !== this.config.expectedUserId) {
        this.transport.abortActive();
        let changed = false;
        for (const task of this.activeTasks())
          if (automatic(task) || (task.state === 'needs_auth' && task.error !== 'account_changed')) {
            changed = true;
            task.state = 'needs_auth';
            task.error = 'account_changed';
          }
        if (changed) await this.save();
        return;
      }
      if (this.transport instanceof DirectStorage && !this.transport.connected) {
        try { await this.transport.validateConnection(); }
        catch (error: any) {
          if (['drive_unbound', 'needs_auth'].includes(error?.code)) return;
          throw error;
        }
      }
      // Foreground opens keep the single read slot. Yield only the next page,
      // not uploads, retry jobs or an already issued authorization request.
      if (this.opening.size && this.config.daily && Date.now() >= this.indexAt)
        this.indexAt = Date.now() + 2500;
      else await this.refreshIndex();
      if (!this.running || this.restartRequired || !this.sameAccount()) return;
      if (this.needsUpdate()) return;
      if (Date.now() - this.lastReconcile >= 120000) await this.reconcile();
      if (this.state.paused || this.state.isolationFault || this.restartRequired) return;
      // Only dispatch tasks due at the beginning of this pass. New arrivals
      // and elapsed deadlines join the next batch instead of leaking into
      // the slower single-file loop while an earlier pack is in flight.
      if (!this.activeTasks().some(t=>t.kind==='upload' && due(t,this.userId(),this.config.profileId))) {
        await this.repairMissing();
        if (!this.running || this.restartRequired || !this.sameAccount() || this.state.paused ||
            this.state.isolationFault || this.needsUpdate()) return;
      }
      const passStart = Date.now();
      const work = this.activeTasks();
      await this.packReady(work);
      for (const task of work) {
        if (this.needsUpdate()) break;
        if (task.auto && !due(task, this.userId(), this.config.profileId, passStart)) continue;
        if (
          !this.running ||
          this.state.paused ||
          this.state.isolationFault ||
          this.restartRequired ||
          !this.sameAccount()
        )
          break;
        if (
          !task.groupId ||
          !task.attachmentKey ||
          !this.config.groupIds.includes(task.groupId) ||
          !due(task, this.userId(), this.config.profileId)
        )
          continue;
        const key = identityKey({
          storageNamespace: this.config.storageNamespace,
          groupId: task.groupId,
          attachmentKey: task.attachmentKey,
        });
        const item = await this.taskItem(task);
        if (
          !this.running ||
          !this.sameAccount() ||
          this.state.paused ||
          this.state.isolationFault ||
          this.restartRequired
        )
          break;
        if (this.state.tasks[key] !== task || !due(task, this.userId(), this.config.profileId)) continue;
        if (!item || !this.managed(item) || item.deleted || item.parentItem?.deleted) {
          task.state = 'cancelled';
          task.error = 'attachment_deleted';
          await this.save();
          continue;
        }
        const attempts = task.attempts || 0;
        try {
          if (task.kind === 'download') await this.ensure(item);
          else await this.publish(item, task);
        } catch (error: any) {
          if (automatic(task) && (task.attempts || 0) === attempts) {
            failed(
              task,
              error instanceof GateError ? error.code : 'transport_failed',
              Date.now(),
              error?.retryAfterMs,
            );
            await this.save();
          }
        }
      }
    } finally {
      this.queueBusy = false;
      this.refreshStatus();
    }
  }
  async retryPending() {
    if (this.userId() !== this.state.userId || this.userId() !== this.config.expectedUserId)
      throw new GateError('account_changed');
    if (this.restartRequired) throw new GateError('restart_required');
    await this.exclusive(async () => {
      if (!this.running || this.restartRequired) throw new GateError('restart_required');
      if (!this.sameAccount()) throw new GateError('account_changed');
      for (const task of this.activeTasks())
        if (!['ready', 'conflict', 'cancelled'].includes(task.state)) {
          task.state = 'waiting_metadata';
          task.nextAttemptAt = 0;
          task.attempts = 0;
          delete task.error;
        }
      this.markDirty();
      if (this.config.daily) this.scheduleRepair();
      await this.save();
    });
    this.wakeQueue(0);
  }
  async togglePaused() {
    this.state.paused = !this.state.paused;
    await this.save();
    if (!this.state.paused) {if (this.config.daily) this.scheduleRepair();this.wakeQueue(0);}
  }
  async cancelTask(item: any) {
    await this.exclusive(async () => {
      this.live(item);
      const task = this.state.tasks[identityKey(this.identity(item))];
      if (task && task.state !== 'ready') {
        task.state = 'cancelled';
        task.error = 'cancelled_by_user';
        await this.save();
      }
    });
  }
  async restartTask(item: any) {
    await this.exclusive(async () => {
      this.writable(item);
      const key = identityKey(this.identity(item)),
        old = this.state.tasks[key];
      if (old?.snapshot) {
        await this.files.noLinks(old.snapshot, this.config.dataDir);
        const actual = await this.files.digest(await this.files.attachmentPath(item), attachmentType(item));
        if (!sameContent(actual, await this.files.digest(old.snapshot, attachmentType(item))))
          throw new GateError('local_content_changed');
      }
      this.writable(item);
      if (old) {
        (this.state.retiredTasks ||= {})[old.operationId] = { ...old };
        delete this.state.tasks[key];
      }
      this.taskFor(item, 'upload');
      await this.save();
    });
    this.wakeQueue(0);
  }
  private updateNotice(): UpdateNotice | undefined {
    if (this.config.daily && this.sameAccount() && this.transport instanceof Transport)
      return this.transport.update;
  }
  private needsUpdate() { return this.updateNotice()?.kind === 'required'; }
  private membership() {
    if(!this.config.daily || !this.sameAccount() || !(this.transport instanceof Transport))return;
    const session=this.transport.session;
    if(!session || (session.expiresAt??Infinity)<=Date.now())return;
    return session.membership;
  }
  private statusView() {
    const expiry = this.transport.session?.expiresAt;
    const accountOk = this.sameAccount();
    const notice = this.updateNotice();
    const mode = !accountOk
      ? '账号已变更'
      : this.restartRequired
        ? '待重启'
        : this.state.isolationFault
          ? '文件保护待核验'
          : this.needsUpdate() ? '需要更新'
          : this.state.paused
            ? '自动传输已暂停'
            : this.queueError
              ? '队列异常'
              : this.transport instanceof DirectStorage && !this.transport.connected
                ? this.config.webDAV ? '待连接坚果云' : '待连接 OneDrive'
              : expiry && expiry <= Date.now()
                ? '会话已到期'
                : this.config.daily ? this.policyStatus() : this.config.autoUpload ? '自动传输运行中' : '手动发布';
    const activity = this.activity.describe();
    const { summary, details, issues, attention, pending, hasMissing, remaining } = queueSummary(this.activeTasks(), mode, Date.now(), activity.label, this.modeName);
    const policy=this.membership()?.policy;
    const lines = [
      summary,
      this.config.daily ? 'PaperBridge ' + (this.h.pluginVersion ?? '') + ' · 日常 Zotero · 仅接管邀请群组的附件' : this.transport instanceof DirectStorage
        ? (this.config.webDAV ? '坚果云 WebDAV · ' : 'OneDrive 直连 · ') + this.transport.folderName + ' · 限定 ' + Object.keys(this.direct!.papers).length + ' 份 PDF'
        : '服务地址  ' + this.config.endpoint,
      '启用群组  ' + this.config.groupIds.join(', '),
      (this.config.relay ? '邀请设备 · 自动连接 · ' : '') + '上传上限 ' + (policy?.maxBytes ?? this.config.maxBytes) / 1048576 + ' MiB',
      policy ? '群组策略 · '+policyModes[policy.mode]+' · 自动任务失败'+(policy.retry?'自动重试':'等待手动重试') :
      this.config.autoUpload ? '本地新增 PDF 自动排队发布' : '仅手动发布附件，已提交的待办仍会重试',
    ];
    if (accountOk && this.config.daily) {
      const ids = new Set([...Object.keys(this.state.hints ?? {}), ...Object.keys(this.state.manifests)]);
      lines.push('已记住 '+ids.size+' 份附件的校验信息 · 双击按需取回');
    }
    const member=this.membership();
    if(member)lines.push('设备身份 · '+names[member.role]+(member.pending!==undefined?' · 待审批 '+member.pending:''));
    if (notice) lines.push(noticeText(notice));
    if (accountOk && this.indexMessage) lines.push(this.indexMessage);
    if (accountOk && this.repairInfo) lines.push('查漏补传 · '+this.repairInfo);
    if (accountOk && this.transport instanceof Transport && this.transport.lastServerTiming)
      lines.push('中转耗时 ' + this.transport.lastServerTiming.replace('admit;dur=', '准入 ').replace(', storage;dur=', ' ms · 云端 ').replace(', recheck;dur=', ' ms · 复核 ') + ' ms');
    if (accountOk && this.transport instanceof Transport && this.transport.lastCache)
      lines.push(this.transport.lastCache === 'hit' ? '最近下载 · 中转缓存命中' :
        this.transport.lastCache === 'shared' ? '最近下载 · 复用已核验的排队文件' : '最近下载 · 从网盘取回');
    if (accountOk && activity.details.length) lines.push('', ...activity.details, '');
    if (this.transport instanceof Nutstore) {
      const {requests,uploaded,readbacks,downloaded} = this.transport.counters;
      lines.push(this.transport.connected ? '已连接坚果云 WebDAV' : '请通过工具菜单连接坚果云。');
      if (this.transport.connected) lines.push('账号标识 ' + this.transport.accountTag + ' · 防覆盖 ' + this.transport.strategy);
      if (this.transport.probes.length) lines.push('请求记录 ' + this.transport.probes.join(' '));
      if (this.transport.lastMethod) lines.push('最近请求 ' + this.transport.lastMethod + ' ' + this.transport.lastStatus);
      lines.push('WebDAV 请求 ' + requests + ' · 已发布 ' + uploaded + ' · 回读 ' + readbacks + ' · 已下载 ' + downloaded);
    } else if (this.transport instanceof CLIDrive) {
      const counts = this.transport.counters;
      lines.push(this.transport.connected ? '已连接 OneDrive（rclone 按需）' : '请检查专用 rclone 授权和 OneDrive 目录。');
      lines.push('按需命令 ' + this.transport.operations + ' · 已发布 ' + counts.uploaded + ' · 回读 ' + counts.readbacks + ' · 已下载 ' + counts.downloaded);
    } else if (this.transport instanceof OneDrive) {
      const counts = this.transport.counters;
      lines.push(!this.config.oneDrive!.clientId ? '请先设置 Microsoft 应用 ID。' :
        this.transport.connected ? '已连接 Microsoft Graph' : '请先登录 Microsoft，再创建或连接共享目录。');
      lines.push('Graph 请求 ' + counts.graph + ' · 上传分片 ' + counts.uploadParts +
        ' · 已发布 ' + counts.uploaded + ' · 回读 ' + counts.readbacks + ' · 已下载 ' + counts.downloaded);
    } else if (!this.transport.session) lines.push('本次尚未核验连接，请选择“检查服务连接”。');
    if (expiry) lines.push('会话到期  ' + new Date(expiry).toLocaleString());
    if (!accountOk) lines.push(describeError('account_changed'));
    if (this.restartRequired) lines.push(describeError('restart_required'));
    if (this.state.isolationFault) lines.push(describeError('isolation_broken'));
    if (this.queueError) lines.push(describeError(this.queueError, this.modeName));
    if (expiry && expiry <= Date.now() + 7 * 86400000)
      lines.push(
        expiry <= Date.now() ? describeError('needs_auth') : '会话将在一周内到期，请联系管理员续期。',
      );
    if (this.transport.session?.groups.some((g) => this.config.groupIds.includes(g.groupId) && !g.write))
      lines.push('部分群组仅可读取，发布需要编辑权限。');
    if (details.length) lines.push('', ...details);
    const warning = (this.transport instanceof DirectStorage && !this.transport.connected) || !accountOk || this.restartRequired || this.state.isolationFault || !!this.queueError ||
      (!!expiry && expiry <= Date.now());
    const idle = this.state.paused ? '已暂停' : attention ? '需处理 ' + attention : pending ? '待办 ' + pending : '';
    const issue = this.config.daily && accountOk && !!this.indexError;
    const action = notice && accountOk && !this.state.isolationFault && !this.restartRequired ?
      notice.kind === 'required' ? '需要更新' : notice.kind === 'scheduled' ? '限期更新' : '建议更新' : '';
    const compact = action || (warning ? mode : activity.label || idle || (issue ? '索引重试中' : '') ||
      (member?.pending ? '待审批 '+member.pending : ''));
    const reason = warning ? (!accountOk ? describeError('account_changed') : this.restartRequired ? describeError('restart_required') :
      this.state.isolationFault ? describeError('isolation_broken') : this.queueError ? describeError(this.queueError) :
      describeError('needs_auth')) : issue ? this.indexError : !member ? '尚未核验连接，稍后会自动重试。' : '';
    const brief = [
      (member ? names[member.role] + ' · ' : '') + mode,
      notice ? noticeText(notice) : '',
      activity.label || (attention || pending ? '待办 ' + pending + ' · 需处理 ' + attention :
        (member && !warning && !issue && !this.state.paused ? '当前没有待办，双击附件即可打开。' : '')),
      reason,
      details[0],
    ].filter(Boolean).join('\n');
    return { text: lines.join('\n'), brief, summary, compact, mode, reason, issues, attention, pending, hasMissing, remaining, progress:activity.label, warning: warning || !!attention || issue || !!action,
      retry: !!pending || !!attention, busy: !!activity.label };
  }
  statusText() {
    return this.statusView().text;
  }
  private refreshStatus() {
    if (!this.windows.size) return;
    const view=this.statusView();
    const { text, summary, compact, warning, busy, retry: hasWork } = view;
    const notice = this.updateNotice();
    const signature = notice ? [notice.kind,notice.minimum,notice.deadline].join('/') : '';
    const showRequired = signature !== this.lastUpdateNotice && notice?.kind === 'required';
    if (signature !== this.lastUpdateNotice) {
      this.lastUpdateNotice = signature;
      if (notice && !showRequired) notifyUpdate(this.h,notice);
    }
    const member=this.membership();
    const admin=member?.role==='admin'||member?.role==='owner';
    const historyAvailable = !!member && member.groupId === this.config.groupIds[0] &&
      !this.restartRequired && this.transport instanceof Transport && !!this.transport.session?.activityFeed &&
      this.scopedLibrary(this.h.Zotero.Groups.getLibraryIDFromGroupID(Number(member.groupId)));
    if(admin&&member?.pending&&member.notice&&member.notice!==this.lastNotice&&this.h.Zotero.ProgressWindow){
      this.lastNotice=member.notice;
      const alert=new this.h.Zotero.ProgressWindow({closeOnClick:true});
      alert.changeHeadline('PaperBridge · 新的入组申请');
      alert.addDescription('有 '+member.pending+' 份申请，点击顶部「PaperBridge · 待审批」即可处理。');
      alert.show();alert.startCloseTimer(12000);
    }
    for (const win of this.windows.keys()) {
      const doc = win.document;
      const exportMenu=doc.getElementById('paperbridge-export');
      if(exportMenu)exportMenu.hidden=member?.role!=='owner';
      const packageMenu=doc.getElementById('paperbridge-package');
      if(packageMenu)packageMenu.hidden=member?.role!=='owner';
      const manage=doc.getElementById('paperbridge-manage');
      const confirmAdmin=doc.getElementById('paperbridge-admin-code');
      if(confirmAdmin)confirmAdmin.hidden=!(member?.adminEligible && member.role==='member' &&
        this.transport.session?.groups[0]?.write && !this.restartRequired && !this.needsUpdate());
      if(manage){
       manage.hidden=!admin;
       manage.setAttribute('label','成员管理…'+(member?.pending?'（待审批 '+member.pending+'）':''));
      }
      const publish=doc.getElementById('zgcs-publish');
      if(this.config.daily && publish)publish.disabled=this.needsUpdate() || member?.role==='reader' || this.transport.session?.groups[0]?.write===false;
      const history = doc.getElementById('paperbridge-uploads');
      if (history) history.hidden = !historyAvailable;
      const panel = doc.getElementById('paperbridge-panel');
      if (panel?.hasAttribute('data-upgrade')) {
        if (!notice || panel.getAttribute('data-upgrade') !== notice.kind+'/'+notice.minimum) closePanel(win);
      } else if (panel?.hasAttribute('data-transfers')) {
        if (!this.sameAccount() || this.needsUpdate() || this.restartRequired) closePanel(win);
        else panel.dispatchEvent(new win.Event('pb-view-changed'));
      } else if (panel && (panel.hasAttribute('data-uploads') ? !historyAvailable : !admin)) closePanel(win);
      if (showRequired && notice && win === (this.h.Zotero.getMainWindow?.() ?? this.windows.keys().next().value))
        this.requestUpdate(win,notice);
      const button = doc.getElementById('paperbridge-activity');
      if (button) {
        button.textContent = compact ? (this.config.daily ? 'PaperBridge · ' : 'PDF · ') + compact : 'PaperBridge';
        button.title = this.config.daily
          ? (this.sameAccount() ? view.brief : describeError('account_changed'))
          : text;
        button.setAttribute('aria-label', 'PaperBridge · ' + (notice ? compact : summary));
        button.style.color = warning ? 'var(--accent-orange, #bb6100)' :
          busy ? 'var(--accent-blue, #3274ba)' : 'inherit';
      }
      doc.getElementById('zgcs-status')?.setAttribute('label',this.config.daily ? '查看传输状态…' : summary);
      const retry=doc.getElementById('zgcs-retry');
      if (this.config.daily && retry) retry.hidden = !hasWork || this.needsUpdate();
      doc.getElementById('zgcs-pause')?.setAttribute('label', this.state.paused ? '恢复自动传输' : '暂停自动传输');
    }
  }
  private async showManagement(win:any, start?:'approved'|'gaps') {
    const live=()=>this.running && this.windows.has(win) && this.sameAccount() &&
      ['admin','owner'].includes(this.membership()?.role ?? '');
    if (!(this.transport instanceof Transport) || !live()) throw new GateError('permission_denied');
    await managePanel(win,this.h,this.transport,live,()=>this.refreshStatus(),
      (before,open)=>this.unpublished(before,open),start);
  }
  private showTransfers(win:any, detailed=false) {
    const notice=this.updateNotice();
    if (notice?.kind==='required' && !this.state.isolationFault && !this.restartRequired) {
      this.requestUpdate(win,notice);
      return;
    }
    const t=this.transport;
    const group=this.config.groupIds[0];
    if (!this.config.daily || !(t instanceof Transport) || !this.sameAccount() || this.restartRequired) {
      this.h.Services.prompt.alert(win,'PaperBridge',this.sameAccount() ? this.statusText() : describeError('account_changed'));
      return;
    }
    const z=this.h.Zotero;
    const currentLibrary=()=>{
      const library=z.Groups.getLibraryIDFromGroupID(Number(group));
      return this.scopedLibrary(library) ? library : 0;
    };
    const read=():TransferView|undefined=>{
      if (!this.running || !this.windows.has(win) || !this.sameAccount() || this.needsUpdate() || this.restartRequired)
        return;
      const library=currentLibrary();
      const member=this.membership();
      const permitted=!!library && member?.groupId===group;
      const admin=permitted && (member.role==='owner' || member.role==='admin');
      const v=this.statusView();
      const status=[v.attention && v.attention+' 项需处理',v.pending && v.pending+' 项待办']
        .filter(Boolean).join(' · ') || '当前没有待办';
      const update=this.updateNotice();
      return {
        group:library && z.Libraries.get(library)?.name || '群组 '+group,
        library,role:permitted ? names[member.role] : '',
        mode:v.mode,repair:this.state.paused || !permitted ? '' : this.repairInfo,text:v.text,
        status,progress:v.progress,notice:v.reason || (update ? noticeText(update) : ''),
        attention:v.attention,issues:v.issues,hasMissing:v.hasMissing,remaining:v.remaining,
        admin,gaps:admin && !this.state.isolationFault && !!t.session?.gapCheck && !!t.session?.groups[0]?.write,
        history:permitted && !!t.session?.activityFeed,
      };
    };
    transferPanel(win,this.h,read,target=>{
      if (target==='history') {
        const history=win.document.getElementById('paperbridge-uploads');
        if (history && !history.hidden) history.dispatchEvent(new win.Event('command'));
      } else void this.showManagement(win,target).catch(error=>this.showError(win,error));
    },detailed,currentLibrary);
  }

  private requestUpdate(win:any, notice:UpdateNotice) {
    if (!this.running || !this.windows.has(win) || this.state.isolationFault || this.restartRequired) return;
    try {
      upgradePanel(win,this.h,notice,()=>this.running && this.windows.has(win) &&
        !this.state.isolationFault && !this.restartRequired && this.updateNotice()===notice);
    } catch { notifyUpdate(this.h,notice); }
  }
  private showError(window: any, error: any) {
    const code = error instanceof GateError ? error.code : 'operation_failed';
    const request = this.transport instanceof Nutstore && this.transport.lastMethod
      ? ' [' + this.transport.lastMethod + ' ' + this.transport.lastStatus + ']' : '';
    const notice = this.updateNotice();
    if (code==='update_required' && notice && !this.state.isolationFault && !this.restartRequired) {
      this.requestUpdate(window,notice);
      return;
    }
    const message = describeError(code, this.modeName) + request;
    // A network outage must not leave a modal dialog blocking shutdown or sync.
    if (
      [
        'not_published',
        'waiting_metadata',
        'transport_failed',
        'service_busy',
        'drive_unavailable',
        'authorization_backoff',
        'authorization_unavailable',
      ].includes(code) &&
      this.h.Zotero.ProgressWindow
    ) {
      const notice = new this.h.Zotero.ProgressWindow({ closeOnClick: true });
      notice.changeHeadline('PaperBridge');
      notice.addDescription(message);
      notice.show();
      notice.startCloseTimer(8000);
      return;
    }
    this.h.Services.prompt.alert(window, 'PaperBridge', message + '\n' + code);
  }
  private askToken(window: any) {
    const box = { value: '' };
    if (
      !this.h.Services.prompt.promptPassword(
        window,
        'PaperBridge',
        '粘贴管理员签发的服务会话 JSON 或其中的 token。请勿输入 Zotero 密码或 API key。',
        box,
        null,
        { value: false },
      )
    )
      return null;
    const value = box.value.trim();
    box.value = '';
    if (!value.startsWith('{')) return value;
    try {
      const session = JSON.parse(value);
      if (String(session.userId) !== this.config.expectedUserId || typeof session.token !== 'string')
        throw new Error();
      return session.token;
    } catch {
      throw new GateError('invalid_config');
    }
  }
  private async registerDrive(window: any) {
    const drive = this.config.oneDrive;
    if (!drive || drive.clientId || this.restartRequired) throw new GateError('drive_bound');
    const ask = this.h.Services.prompt;
    const box = { value: '' };
    if (!ask.prompt(window, 'PaperBridge · Microsoft', '输入已注册的 PaperBridge 公共客户端 ID（不是密码）。',
      box, null, { value: false })) return;
    const clientId = box.value.trim().toLowerCase();
    const next = { ...this.config, oneDrive: { ...drive, clientId } };
    if (!clientId) return;
    validateConfig(next, this.config.dataDir);
    if (!ask.confirm(window, 'PaperBridge', '确认应用 ID 属于本项目且来自可信的注册目录？' +
      String.fromCharCode(10) + clientId)) return;
    await this.exclusive(async () => {
      if (!this.running || this.restartRequired || !this.sameAccount()) throw new GateError('account_changed');
      const { IOUtils: io, PathUtils: p, Zotero: z } = this.h;
      const path = p.join(z.Profile.dir, 'group-cloud-sync.json');
      await this.files.noLinks(path, z.Profile.dir);
      if (JSON.stringify(await io.readJSON(path)) !== JSON.stringify(this.config))
        throw new GateError('configuration_changed');
      const temp = p.join(z.Profile.dir, '.paperbridge-config-' + this.h.Services.uuid.generateUUID().toString().slice(1, -1) + '.tmp');
      await io.writeUTF8(temp, JSON.stringify(next), { mode: 'create' });
      try {
        await io.setPermissions(temp, 0o600);
        await io.move(temp, path, { noOverwrite: false });
      } finally { await io.remove(temp, { ignoreAbsent: true }); }
      this.restartRequired = true;
      this.transport.close();
      this.refreshStatus();
    });
    ask.alert(window, 'PaperBridge', '应用 ID 已保存。请重开这个测试实例，再选择“登录 Microsoft”。');
  }
  private async updateSession(window: any) {
    const token = this.askToken(window);
    if (token === null) return;
    await this.saveConnection({ ...this.config, sessionToken: token }, true);
    this.h.Services.prompt.alert(
      window,
      'PaperBridge',
      '会话已更新，原任务和快照已保留。请重启此 Zotero 实例，再选择“立即重试待办”。',
    );
  }
  async saveConnection(next: Config, renewalOnly = false) {
    if (this.direct || next.oneDrive || next.webDAV) throw new GateError('invalid_config');
    if (!this.running || this.restartRequired) throw new GateError('restart_required');
    if (
      !this.sameAccount() ||
      next.expectedUserId !== this.config.expectedUserId ||
      next.profileId !== this.config.profileId
    )
      throw new GateError('account_changed');
    validateConfig(next, this.config.dataDir);
    const sameScope =
      next.storageNamespace === this.config.storageNamespace &&
      next.endpoint === this.config.endpoint &&
      next.groupIds.length === this.config.groupIds.length &&
      next.groupIds.every((id) => this.config.groupIds.includes(id));
    if (renewalOnly && !sameScope) throw new GateError('invalid_config');
    // A new namespace must have its own data directory. Existing cached
    // objects must never be auto-published into a different deployment.
    if (next.storageNamespace !== this.config.storageNamespace)
      throw new GateError('namespace_change_requires_profile');
    const connection = new Transport(this.h, next);
    try {
      await connection.validateConnection(true);
    } finally {
      connection.close();
    }
    const sameToken = next.sessionToken === this.config.sessionToken;
    const continuation =
      sameScope &&
      (sameToken ||
        (!!connection.session?.previousTokenSha256 &&
          tokenDigest(this.h, this.config.sessionToken!) === connection.session.previousTokenSha256));
    if (renewalOnly && !continuation) throw new GateError('renewal_not_verified');
    await this.exclusive(async () => {
      if (!this.running || this.restartRequired) throw new GateError('restart_required');
      if (!this.sameAccount()) throw new GateError('account_changed');
      if (!continuation && this.activeTasks().some((task) => !['ready', 'cancelled'].includes(task.state)))
        throw new GateError('pending_tasks_require_resolution');
      const { IOUtils: io, PathUtils: p, Zotero: z } = this.h;
      const profile = z.Profile.dir,
        file = p.join(profile, 'group-cloud-sync.json');
      await this.files.noLinks(file, profile);
      const onDisk = await io.readJSON(file);
      if (
        onDisk.profileId !== this.config.profileId ||
        onDisk.sessionToken !== this.config.sessionToken ||
        onDisk.expectedUserId !== this.config.expectedUserId ||
        onDisk.storageNamespace !== this.config.storageNamespace ||
        onDisk.endpoint !== this.config.endpoint ||
        JSON.stringify(onDisk.groupIds) !== JSON.stringify(this.config.groupIds)
      )
        throw new GateError('configuration_changed');
      const temp = p.join(
        profile,
        '.paperbridge-config-' + this.h.Services.uuid.generateUUID().toString().slice(1, -1) + '.tmp',
      );
      if (typeof io.setPermissions !== 'function') throw new GateError('unsupported_build');
      let created = false;
      try {
        await io.writeUTF8(temp, JSON.stringify(next, null, 2), { mode: 'create', flush: true });
        created = true;
        await io.setPermissions(temp, 0o600);
        if (!this.running || !this.sameAccount()) throw new GateError('account_changed');
        if (!continuation && this.activeTasks().some((task) => !['ready', 'cancelled'].includes(task.state)))
          throw new GateError('pending_tasks_require_resolution');
        await io.move(temp, file, { noOverwrite: false });
        created = false;
      } finally {
        if (created) await io.remove(temp, { ignoreAbsent: true });
      }
      this.restartRequired = true;
      this.activity.stop();
      this.transport.close();
      this.refreshStatus();
      // Leave PDF guards installed until shutdown, even after a config change.
    });
  }
  private async configure(window: any) {
    const prompt = this.h.Services.prompt;
    const ask = (label: string, value: string) => {
      const box = { value };
      return prompt.prompt(window, 'PaperBridge', label, box, null, { value: false })
        ? box.value.trim()
        : null;
    };
    const endpoint = ask(
      '清单服务地址（本机 http://127.0.0.1:端口）。修改后需重启当前 Zotero 实例。',
      this.config.endpoint!,
    );
    if (endpoint === null) return;
    const groups = ask('启用的群组 ID，多个用逗号分隔', this.config.groupIds.join(','));
    if (groups === null) return;
    const token = this.askToken(window);
    if (token === null) return;
    const groupIds = groups
      .split(/[,，]/)
      .map((id) => id.trim())
      .filter(Boolean);
    if (groupIds.some((id) => !this.h.Zotero.Groups.getLibraryIDFromGroupID(Number(id))))
      throw new GateError('invalid_config');
    const next = { ...this.config, endpoint, groupIds, sessionToken: token };
    if (
      this.config.groupIds.length !== groupIds.length ||
      groupIds.some((id) => !this.config.groupIds.includes(id))
    ) {
      next.standardHashes = Object.fromEntries(
        Object.entries(this.config.standardHashes).filter(
          ([key]) => key.includes('/') && groupIds.includes(key.split('/')[0]),
        ),
      );
    }
    await this.saveConnection(next);
    prompt.alert(window, 'PaperBridge', '连接身份已核验并保存。请重启当前 Zotero 实例使配置生效。');
  }

  attachWindow(window: any) {
    if (!this.running || this.windows.has(window) || !window.ZoteroPane) return;
    const p = new Patches(),
      c = this;
    this.windows.set(window, p);
    const attachMergePane = () => {
      if (!c.running || !c.windows.has(window)) return;
      const proto = window.customElements?.get('duplicates-merge-pane')?.prototype;
      if (proto)
        p.wrap(
          proto,
          'merge',
          (original) =>
            function (this: any, ...args: any[]) {
              return c.guards.mergePreservingAttachments(this._masterItem, this._otherItems, () =>
                original.apply(this, args),
              );
            },
        );
    };
    if (window.customElements?.get('duplicates-merge-pane')) attachMergePane();
    else window.customElements?.whenDefined('duplicates-merge-pane').then(attachMergePane);
    p.wrap(
      window.ZoteroPane,
      'viewAttachment',
      (original) =>
        async function (this: any, ids: any, ...args: any[]) {
          let library: number | undefined;
          for (const id of Array.isArray(ids) ? ids : [ids]) {
            const item = await c.h.Zotero.Items.getAsync(id);
            if (c.running && c.managed(item)) {
              try {
                await c.ensure(item);
                library ??= item.libraryID;
              } catch (error) {
                c.showError(window, error);
                return;
              }
            }
          }
          if (library && !window.closed && c.running) {
            // Zotero 11's native viewer consults collectionsView even when the
            // window contains only a reader. Resolve a view in this window.
            const pane = window.ZoteroPane;
            if (!pane.collectionsView && typeof pane.openLibraryViewForLibrary === 'function') {
              const view = await pane.openLibraryViewForLibrary(library);
              if (!view?.loaded || !pane.collectionsView) return;
            }
            if (c.config.daily && !c.scopedLibrary(library)) return;
          }
          if (library && (window.closed || !c.running)) return;
          return original.call(this, ids, ...args);
        },
    );
    const toolbar = window.document.getElementById('zotero-tabs-toolbar');
    if (toolbar) {
      const button = window.document.createElementNS('http://www.w3.org/1999/xhtml', 'button');
      button.id = 'paperbridge-activity';
      button.type = 'button';
      button.style.cssText = 'font:inherit;font-size:12px;font-weight:500;white-space:nowrap;' +
        'background:transparent;border:1px solid color-mix(in srgb,currentColor 22%,transparent);' +
        'padding:2px 7px;border-radius:6px;margin-inline:5px;cursor:pointer;-moz-window-dragging:no-drag';
      button.addEventListener('click', () => {
        const admin = window.document.getElementById('paperbridge-manage');
        const view = c.statusView();
        const notice = c.updateNotice();
        if (notice && !c.state.isolationFault && !c.restartRequired) {
          c.requestUpdate(window,notice);
          return;
        }
        if (c.membership()?.pending && view.compact.startsWith('待审批') && admin && !admin.hidden) {
          admin.dispatchEvent(new window.Event('command'));
          return;
        }
        c.showTransfers(window);
      });
      toolbar.insertBefore(button, toolbar.querySelector('#zotero-tb-sync-error'));
      c.refreshStatus();
    }
    const toolsMenu = window.document.getElementById('menu_ToolsPopup');
    let menu = toolsMenu;
    if (toolsMenu) {
      const root = window.document.createXULElement('menu');
      root.id = 'paperbridge-menu';
      root.setAttribute('label', 'PaperBridge');
      menu = window.document.createXULElement('menupopup');
      root.appendChild(menu);
      toolsMenu.appendChild(root);
    }
    if (menu) {
      const extra = c.config.daily ? window.document.createXULElement('menupopup') : menu;
      const add = (id: string, label: string, action: () => any, target = menu) => {
        const e = window.document.createXULElement('menuitem');
        e.id = id;
        e.setAttribute('label', label);
        e.addEventListener('command', async () => {
          try {
            await action();
          } catch (error) {
            c.showError(window, error);
          }
        });
        target.appendChild(e);
      };
      add('zgcs-status', '查看传输状态', () => c.showTransfers(window,true));
      if(c.config.daily && c.transport instanceof Transport){
        const transport=c.transport;
        const exportForGroup = async (team: boolean) => {
          const allowed = () => c.running && c.sameAccount() && c.membership()?.role === 'owner';
          if(!allowed()) throw new GateError('permission_denied');
          await exportServer(c.h,window,c.config,transport,allowed,team);
        };
        add('paperbridge-package','导出组内安装包…',()=>exportForGroup(true));
        add('paperbridge-export','导出通用服务器设置…',()=>exportForGroup(false),extra);
        add('paperbridge-uploads','群组上传记录…',async()=>{
          const group = c.config.groupIds[0];
          const live = () => c.running && c.sameAccount() && !c.restartRequired &&
            c.membership()?.groupId === group && !!transport.session?.activityFeed &&
            c.scopedLibrary(c.h.Zotero.Groups.getLibraryIDFromGroupID(Number(group)));
          if (!live()) throw new GateError('permission_denied');
          await uploadsPanel(window,c.h,transport,group,live);
        });
        add('paperbridge-manage','成员管理…',()=>c.showManagement(window));
        add('paperbridge-admin-code','获取管理核对码…',async()=>{
          const live=()=>{
            const member=c.membership();
            return c.running && c.windows.has(window) && !c.restartRequired && !c.needsUpdate() &&
              member?.role==='member' && member.adminEligible && member.deviceId===c.config.profileId &&
              !!transport.session?.groups[0]?.write;
          };
          if (!live()) throw new GateError('permission_denied');
          const code=await transport.adminCode();
          if (!live()) return;
          c.h.Services.prompt.alert(window,'PaperBridge · 管理核对码',
            'Zotero ID '+c.config.expectedUserId+' · 设备 '+c.config.profileId.slice(0,8)+
            '\n\n'+code+'　有效期 5 分钟\n\n仅在你需要管理权限时，把设备编号和核对码私下交给主管理员。'+
            '确认后请点「检查服务连接」。');
        },extra);
      }
      addUpdateAction(c.h, window, extra);
      add('paperbridge-check', '检查服务连接', async () => {
        if (!c.sameAccount()) throw new GateError('account_changed');
        if (c.restartRequired) throw new GateError('restart_required');
        try {
          await c.transport.validateConnection(true);
        } finally {
          c.refreshStatus();
        }
        if (c.config.daily) {
          c.h.Services.prompt.alert(window,'PaperBridge','连接正常。\n' + c.statusView().brief);
          return;
        }
        c.h.Services.prompt.alert(window, 'PaperBridge', (c.config.webDAV ? '已核验坚果云共享目录。\n' : c.config.oneDrive ? '已核验 OneDrive 目录读取权限。\n' : '服务身份与群组权限核验通过。\n') + c.statusText());
      });
      if (c.transport instanceof Nutstore) {
        const drive=c.transport;
        add('paperbridge-webdav', '连接坚果云 WebDAV…', async () => {
          if (!c.sameAccount()) throw new GateError('account_changed');
          if (c.restartRequired) throw new GateError('restart_required');
          const user = { value: '' }, pass = { value: '' };
          try {
            if (!c.h.Services.prompt.promptUsernameAndPassword(window, 'PaperBridge · 坚果云 WebDAV',
              '目录 ' + drive.folderName + '。请输入坚果云账号邮箱和专用应用密码，勿用登录密码。' +
              '验证后存入本机登录管理器，应用授权可能覆盖其他目录。' +
              (c.config.webDAV!.owner ? '首次连接将在目录内创建标记并检查防覆盖能力。' : '请等待创建者完成连接。'),
              user, pass, null, {value:false})) return;
            await c.exclusive(() => drive.connect(user.value.trim(),pass.value.trim()));
          } finally {
            user.value=pass.value='';
            c.refreshStatus();
          }
          await c.retryPending();
          c.h.Services.prompt.alert(window,'PaperBridge','已连接坚果云 WebDAV。'+String.fromCharCode(10)+c.statusText());
        });
      } else if (c.transport instanceof CLIDrive) {
        add('paperbridge-ondemand', '关于 OneDrive 按需传输', () =>
          c.h.Services.prompt.alert(window, 'PaperBridge',
            '当前使用 rclone 的微软授权。传输时才启动本机工具，结束后自动退出。' +
            '授权范围可能覆盖其他文件。不要分享配置文件。请在此专用实例中核对目录。' +
            String.fromCharCode(10) + c.statusText()));
      } else if (c.transport instanceof OneDrive) {
        const drive = c.transport;
        const prompt = c.h.Services.prompt;
        if (!c.config.oneDrive!.clientId)
          add('paperbridge-client-id', '设置 Microsoft 应用 ID…', () => c.registerDrive(window));
        const ready = async () => {
          c.markDirty();
          c.wakeQueue(0);
          c.refreshStatus();
          prompt.alert(window, 'PaperBridge', '已连接 OneDrive 专用目录。' + String.fromCharCode(10) + c.statusText());
        };
        add('paperbridge-login', '登录 Microsoft…', async () => {
          await c.exclusive(() => drive.login((code) => {
            const uri = 'https://microsoft.com/devicelogin';
            c.h.Zotero.launchURL(uri);
            prompt.alert(window, 'PaperBridge · Microsoft', [
              '请在微软页面输入此设备代码，勿发送给他人。',
              code, uri, '确认授权对象是你登记的应用，文件读写授权可能不限于测试目录。完成后点确定。',
            ].join(String.fromCharCode(10)));
          }));
          try {
            await drive.validateConnection(true);
            await c.retryPending();
            await ready();
          } catch (error) {
            if (!(error instanceof GateError) || error.code !== 'drive_unbound') throw error;
            prompt.alert(window, 'PaperBridge', '已登录。组长选择“创建专用目录”，成员选择“连接共享目录”。');
          }
        });
        add('paperbridge-drive-create', '创建专用目录…', async () => {
          if (!prompt.confirm(window, 'PaperBridge', '在当前 OneDrive 根目录创建或连接 ' + drive.folderName +
              '？请只向参与试用的指定账号共享此目录。')) return;
          await c.exclusive(() => drive.bind());
          await ready();
        });
        add('paperbridge-drive-join', '连接共享目录…', async () => {
          const box = { value: '' };
          if (!prompt.promptPassword(window, 'PaperBridge', '粘贴已邀请你的 OneDrive 文件夹链接。目录名 ' +
            drive.folderName, box, null, { value: false })) return;
          const link = box.value.trim();
          box.value = '';
          await c.exclusive(() => drive.bind(link));
          await ready();
        });
      } else {
        add('paperbridge-index', '检查附件索引更新', async () => {
          if (c.config.daily) c.scheduleRepair();
          c.countAfter = 0;
          c.indexAt = 0;
          c.wakeQueue(0);
        },extra);
        if (!this.config.relay) add('paperbridge-session', '更新服务会话…', () => c.updateSession(window));
        if (!this.config.relay) add('zgcs-configure', '配置服务与群组…', () => c.configure(window));
      }
      add('zgcs-retry', '立即重试待办', () => c.retryPending());
      add('zgcs-pause', '暂停自动传输', () => c.togglePaused(),extra);
      const selected = () => {
        const items = window.ZoteroPane.getSelectedItems();
        if (items.length !== 1 || !c.managed(items[0])) throw new GateError('select_managed_pdf');
        return items[0];
      };
      add('paperbridge-cancel', '取消所选待办（保留文件）', () => c.cancelTask(selected()),extra);
      add('paperbridge-requeue', '重新建立所选上传任务', async () => {
        const item = selected();
        if (
          c.h.Services.prompt.confirm(
            window,
            'PaperBridge',
            '将保留旧操作与快照，并用相同附件内容建立新任务。继续？',
          )
        )
          await c.restartTask(item);
      },extra);
      c.refreshStatus();
      const entry = window.document.createXULElement('menuitem');
      entry.id = 'zgcs-publish';
      entry.setAttribute('label', c.config.daily ? '发布所选附件…' : '发布所选 PDF');
      entry.addEventListener('command', async () => {
        try {
          const items = window.ZoteroPane.getSelectedItems();
          const picked=items[0];
          if (items.length !== 1) throw new GateError('select_managed_pdf');
          if (c.config.daily && picked?.isNote?.() && c.scopedLibrary(picked.libraryID)) {
            const images=c.h.Zotero.Items.get(picked.getAttachments()).filter((a:any)=>c.managed(a)&&!a.deleted);
            if (!images.length) throw new GateError('select_managed_pdf');
            if (!c.h.Services.prompt.confirm(window,'PaperBridge','发布这条笔记的 '+images.length+' 张内嵌图片？')) return;
            for (const image of images) await c.publish(image);
          } else {
            if (!c.managed(picked)) throw new GateError('select_managed_pdf');
            await c.publish(picked);
          }
          c.h.Services.prompt.alert(window, 'PaperBridge', c.config.daily ? '附件已发布并校验。' : 'PDF 已发布并校验。');
        } catch (e: any) {
          c.showError(window, e);
        }
      });
      menu.appendChild(entry);
      if(c.config.daily)c.refreshStatus();
      const restore = window.document.createXULElement('menuitem');
      restore.id = 'zgcs-restored';
      restore.setAttribute('label', c.config.daily ? '核验已恢复的附件' : '核验已恢复的 PDF');
      restore.addEventListener('command', async () => {
        try {
          const items = window.ZoteroPane.getSelectedItems();
          if (items.length !== 1 || !c.managed(items[0])) throw new GateError('select_managed_pdf');
          await c.confirmRestored(items[0]);
          c.h.Services.prompt.alert(window, 'PaperBridge', '已核验原件，保留已有的冲突副本。');
        } catch (e: any) {
          c.showError(window, e);
        }
      });
      extra.appendChild(restore);
      if (c.config.daily) {
        const advanced = window.document.createXULElement('menu');
        advanced.id = 'paperbridge-more';
        advanced.setAttribute('label','更多操作');
        advanced.appendChild(extra);
        menu.appendChild(advanced);
        c.refreshStatus();
        return;
      }
      const isolation = window.document.createXULElement('menuitem');
      isolation.id = 'zgcs-isolation';
      isolation.setAttribute(
        'label',
        this.state.isolationFault ? '发布已暂停，请核验文件同步隔离' : '核验文件同步隔离',
      );
      isolation.addEventListener('command', async () => {
        try {
          await c.confirmIsolation();
          c.h.Services.prompt.alert(window, 'PaperBridge', '已确认官方群组文件同步关闭，可以重新发布。');
        } catch (e: any) {
          c.showError(window, e);
        }
      });
      menu.appendChild(isolation);
    }
  }
  detachWindow(window: any) {
    if (!this.windows.has(window)) return;
    closePanel(window);
    this.windows.get(window)?.restore();
    this.windows.delete(window);
    for (const id of ['zgcs-status', 'zgcs-configure', 'zgcs-retry', 'zgcs-pause'])
      window.document.getElementById(id)?.remove();
    window.document.getElementById('zgcs-publish')?.remove();
    window.document.getElementById('zgcs-restored')?.remove();
    window.document.getElementById('zgcs-isolation')?.remove();
    window.document.getElementById('paperbridge-activity')?.remove();
    window.document.getElementById('paperbridge-menu')?.remove();
  }
  async stop() {
    if (!this.running) return;
    this.running = false;
    this.queueClosing = true;
    this.stopUpdateWatch?.();
    this.activity.stop();
    if (this.queueTimer) this.h.clearTimeout(this.queueTimer);
    if (this.notifierId !== undefined) this.h.Zotero.Notifier.unregisterObserver(this.notifierId);
    this.transport.close();
    const closing = this.link?.close();
    if (this.observer)
      this.h.Services.prefs.removeObserver('extensions.zotero.sync.storage.groups.enabled', this.observer);
    for (const win of this.windows.keys()) this.detachWindow(win);
    this.guards.restore();
    await this.queueRun.catch(() => {});
    await this.transfers.idle();
    await this.saveChain;
    await this.receiptChain;
    await closing;
    // Do not enable official file sync, remove cached files, or erase task state.
  }
}

export function startupMessage(error: unknown): string {
  if (error instanceof GateError) return describeError(error.code);
  return '请检查邀请文件、当前账号、网络与 Zotero 版本。';
}

// An inactive profile exposes setup and receipt checks only. No attachment
// hook is installed until a live per-device grant is verified over SSH.
export class Onboarding {
  private windows = new Map<any, any>();
  private current?: Controller;
  private connecting = false;
  private stopped = false;
  private app: Application;
  private packaged?: ReturnType<typeof packagedProfile>;
  private packageError = false;
  private offered = false;
  private rounds = 0;
  private failures = 0;
  private retryAt = 0;
  private upgradeNeeded?: UpdateNotice;
  private watch?: any;
  updateIdle():boolean {
    if (this.current) return this.current.updateIdle();
    return !this.stopped && !this.connecting && !this.app.pending && !this.packaged && !this.packageError &&
      ![...this.windows.keys()].some(w=>w.document.getElementById('paperbridge-panel'));
  }
  private discover() {
    const z = this.h.Zotero;
    const user = String(z.Users.getCurrentUserID() || '');
    if (!user || this.packageError) return [];
    try { return groupChoices(this.h, user, this.packaged); }
    catch { return []; } // Zotero may be rebuilding its groups cache after login.
  }
  private offer(win: any) {
    if (this.offered || this.stopped || this.current || this.connecting || this.app.pending ||
        this.app.current || !this.windows.has(win) || !this.h.Zotero.Users.getCurrentUserID() ||
        win.document.getElementById('paperbridge-panel')) return;
    // After a sync, surface the matching group without sending anything.
    if (!this.discover().length && !(this.h.justInstalled && this.packaged)) return;
    this.offered = true;
    void this.connect(win, 'quick');
  }
  private unwatch() {
    if (this.watch !== undefined) this.h.Zotero.Notifier.unregisterObserver(this.watch);
    this.watch = undefined;
  }
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private h: Host) {
    this.app = new Application(h, () => !this.stopped && !this.current);
  }
  async restore() {
    await this.app.restore();
    try { this.packaged = packagedProfile(this.h); }
    catch { this.packageError = true; }
    return this;
  }
  private tick() {
    if (this.timer) this.h.clearTimeout(this.timer);
    this.timer = undefined;
    if (this.stopped || this.current || !this.app.pending || this.app.needsIdentity || !this.windows.size) return;
    const delay = this.app.current ? receiptDelay(this.rounds, this.failures) : 60000;
    this.timer = this.h.setTimeout(() => {
      const win = this.windows.keys().next().value;
      if (win && !this.connecting && this.app.current) void this.connect(win, 'auto');
      else this.tick();
    }, Math.max(this.retryAt - Date.now(), delay));
  }
  private labels() {
    const choices = this.app.pending ? [] : this.discover();
    for (const w of this.windows.keys()) {
      const entry = w.document.getElementById('paperbridge-import');
      const status = w.document.getElementById('paperbridge-progress');
      const primary = w.document.getElementById('paperbridge-join');
      if (primary) {
        primary.disabled = this.connecting;
        primary.textContent = this.connecting ? '正在处理…' :
          this.upgradeNeeded && this.app.current ? '需要更新' :
          this.app.pending ? (this.app.current ? stateLabel[this.app.current.status] : '切换回申请账号') :
          (choices.length > 1 ? '选择群组' : this.packaged || choices.length ? '加入群组' : '连接群组');
        primary.title = 'PaperBridge · ' + primary.textContent;
      }
      const quick = w.document.getElementById('paperbridge-quick');
      if (quick) {
        quick.hidden = this.app.pending;
        quick.disabled = this.connecting;
      }
      if (entry) {
        entry.setAttribute('label', this.connecting ? '正在连接…' : '导入服务器设置或邀请…');
        entry.disabled = this.connecting || this.app.pending;
      }
      if (status) {
        const r = this.app.current;
        status.hidden = !r;
        status.disabled = this.connecting;
        status.setAttribute('label', '申请进度 · ' + (r ? stateLabel[r.status] : ''));
      }
    }
  }
  attachWindow(win: any) {
    if (this.stopped || this.windows.has(win) || !win.ZoteroPane) return;
    if (this.current) {
      this.current.attachWindow(win);
      return;
    }
    const doc = win.document,
      parent = doc.getElementById('menu_ToolsPopup');
    if (!parent) return;
    const menu = doc.createXULElement('menu'),
      popup = doc.createXULElement('menupopup');
    menu.id = 'paperbridge-menu';
    menu.setAttribute('label', 'PaperBridge');
    const quickStart = () => {
      if (this.stopped || this.connecting || !this.windows.has(win)) return;
      if (this.upgradeNeeded && this.app.current) {
        const required = this.upgradeNeeded;
        upgradePanel(win,this.h,required,
          ()=>!this.stopped && this.windows.has(win) && this.upgradeNeeded===required && !!this.app.current);
        return;
      }
      if (this.app.pending && this.app.current) return this.show(win);
      if (this.app.pending) {
        this.h.Services.prompt.alert(win,'PaperBridge','本机有其他账号的申请。请先切换回提交申请时的 Zotero 账号。');
        return;
      }
      if (this.packageError) {
        this.h.Services.prompt.alert(win,'PaperBridge','组内安装包的设置无效，请向管理员索取新包，或从工具菜单导入设置文件。');
        return;
      }
      void this.connect(win, 'quick');
    };
    const toolbar = doc.getElementById('zotero-tabs-toolbar');
    if (toolbar) {
      const primary = doc.createElementNS('http://www.w3.org/1999/xhtml','button');
      primary.type = 'button';
      primary.id = 'paperbridge-join';
      primary.style.cssText = 'display:inline-flex;align-items:center;gap:5px;white-space:nowrap;cursor:pointer;' +
        'font:600 12px system-ui;color:white;background:#1456cd;border:0;border-radius:6px;margin-inline:6px;' +
        'padding:4px 10px;-moz-window-dragging:no-drag';
      primary.addEventListener('click',quickStart);
      toolbar.insertBefore(primary,toolbar.querySelector('#zotero-tb-sync-error'));
    }
    if (this.packaged) {
      const quick = doc.createXULElement('menuitem');
      quick.id = 'paperbridge-quick';
      quick.setAttribute('label','加入群组…');
      quick.addEventListener('command',quickStart);
      popup.appendChild(quick);
    }
    const join = doc.createXULElement('menuitem');
    join.id = 'paperbridge-import';
    join.addEventListener('command', () => this.connect(win));
    const status = doc.createXULElement('menuitem');
    status.id = 'paperbridge-progress';
    status.addEventListener('command', () => this.show(win));
    popup.appendChild(join);
    popup.appendChild(status);
    addUpdateAction(this.h, win, popup);
    menu.appendChild(popup);
    parent.appendChild(menu);
    this.windows.set(win, menu);
    this.labels();
    this.tick();
    if (!this.current && this.watch === undefined) {
      this.watch = this.h.Zotero.Notifier.registerObserver({
        notify: (event: string, type: string) => {
          if (this.current || this.stopped || (type === 'sync' && event !== 'finish')) return;
          this.labels();
          const first = this.windows.keys().next().value;
          if (first && this.h.justInstalled && type === 'sync' && this.discover().length) this.offer(first);
        },
      }, ['group','sync'], 'paperbridge-discovery');
    }
    if (this.h.justInstalled) void Promise.resolve(this.h.Zotero.uiReadyPromise).then(() => this.offer(win));
  }
  private show(win: any) {
    if (this.current || this.stopped || !this.app.current) return;
    progressPanel(win, this.h, this.app, (cancel) => {
      void this.connect(win, cancel ? 'cancel' : 'refresh');
    },()=>void this.connect(win,'recover'));
  }
  private notify(text: string) {
    const Notice = this.h.Zotero.ProgressWindow;
    if (!Notice) return;
    const n = new Notice({ closeOnClick: true });
    n.changeHeadline('PaperBridge · 入组申请');
    n.addDescription(text);
    n.show();
    n.startCloseTimer(15000);
  }
  async connect(win: any, action: 'start' | 'quick' | 'auto' | 'refresh' | 'cancel' | 'recover' = 'start') {
    if (this.stopped || this.current || this.connecting) return;
    this.connecting = true;
    this.labels();
    const { Zotero: z, Services: s } = this.h;
    try {
      if (!z.Users.getCurrentUserID()) {
        if (action !== 'auto' && s.prompt.confirm(win,'PaperBridge · 先登录 Zotero',
          '请在 Zotero 中登录，同步到左侧出现群组后，点击顶部按钮继续。现在打开账号设置？'))
          z.Utilities.Internal.openPreferences('zotero-prefpane-account');
        return;
      }
      let config: Config | undefined;
      const wait=(cancel:()=>void)=>{
        if (this.stopped || !this.windows.has(win) || !this.app.current) throw new GateError('plugin_stopped');
        return identityPanel(win,this.app.current.userId,cancel);
      };
      if (action === 'start' || action === 'quick') {
        const user = String(z.Users.getCurrentUserID() || '');
        const active = () => !this.stopped && this.windows.has(win) && String(z.Users.getCurrentUserID() || '') === user;
        let source: GroupSource | undefined;
        let chosenId: string | undefined;
        if (action === 'quick') {
          source = this.packaged;
          if (!source) {
            const choices = groupChoices(this.h, user);
            if (choices.length) {
              const choice = await chooseGroup(win, choices);
              if (!choice || !active()) return;
              chosenId = choice.groupId;
            }
          }
        }
        const input = source ?? await chooseInvite(this.h, win);
        if (!input || !active()) return;
        if (input.kind === 'paperbridge-invite-v1') {
          if (chosenId && input.groupId !== chosenId) throw new GateError('group_mismatch');
          if (this.app.pending) throw new GateError('pending_application');
          config = await enrollDevice(this.h, win, input, active);
        } else {
          const choices = groupChoices(this.h, user, input);
          if (chosenId && !choices.some(c => c.groupId === chosenId)) throw new GateError('group_mismatch');
          if (!choices.length) {
            s.prompt.alert(win,'PaperBridge · 还没找到群组','请先接受 Zotero 群组邀请，再点右上角同步。看到群组后点顶部「'+
              (this.packaged?'加入群组':'连接群组')+'」继续。' +
              (input.kind === 'paperbridge-server-v2' ? '群组编号 '+input.groupId+'。' : '没有匹配的群组。'));
            // A later sync may populate the group cache for the first time.
            if (this.packaged === input) this.offered = false;
            return;
          }
          const selected = chosenId ? choices.find(c => c.groupId === chosenId)
            : choices.length === 1 ? choices[0] : await chooseGroup(win, choices);
          if (!selected?.server || !active()) return;
          const server = selected.server;
          const group = boundGroup(this.h, user, server.groupId);
          const form = await requestForm(win, server, group, user, z.Users);
          if (!form || !active()) return;
          boundGroup(this.h, user, server.groupId);
          this.retryAt = this.rounds = this.failures = 0;
          config = form==='recover' ? await this.app.recover(server,wait) : await this.app.submit(server,form);
        }
      } else if (action==='recover') {
        config=await this.app.recover(undefined,wait);
      } else {
        config = await this.app.poll(action === 'cancel');
        this.retryAt = this.failures = 0;
        this.rounds = action === 'auto' ? this.rounds + 1 : 0;
      }
      if (this.stopped) return;
      if (this.upgradeNeeded && win.document.getElementById('paperbridge-panel')?.hasAttribute('data-upgrade'))
        closePanel(win);
      this.upgradeNeeded = undefined;
      if (!config) {
        if (action !== 'auto') this.show(win);
        else if (!this.app.pending && this.app.current) {
          for (const w of this.windows.keys()) closePanel(w);
          this.notify(stateLabel[this.app.current.status] + '。请从工具菜单查看申请进度。');
        }
        return;
      }
      const controller = await loadController(this.h, config);
      if (this.stopped) {
        await controller.stop();
        return;
      }
      this.current = controller;
      this.unwatch();
      const windows = [...this.windows.keys()];
      for (const w of windows) {
        closePanel(w);
        w.document.getElementById('paperbridge-join')?.remove();
        this.windows.get(w)?.remove();
      }
      this.windows.clear();
      try {
        for (const w of windows) controller.attachWindow(w);
      } catch (e) {
        await controller.stop();
        this.current = undefined;
        throw e;
      }
      const lib = boundGroup(this.h, config.expectedUserId, config.groupIds[0]);
      const role = this.app.grantedRole;
      const text = '已加入 ' + lib.name + (role ? ' · '+names[role] : '') +
        '。双击附件即可阅读。' + (role === 'reader' ? '本机只有阅读权限。' : '新增附件按本组设置上传。');
      if (action === 'auto') this.notify('申请已通过。' + text);
      else s.prompt.alert(win, 'PaperBridge', text);
    } catch (e) {
      if (this.app.pending) {
        this.failures++;
        if (e instanceof GateError && e.retryAfterMs) this.retryAt = Date.now() + e.retryAfterMs;
      }
      if (!this.stopped && e instanceof GateError && e.code==='update_required') {
        const previous = this.upgradeNeeded;
        const required:UpdateNotice=previous && previous.minimum===(e.minimum||'') ?
          previous : {kind:'required',minimum:e.minimum||''};
        this.upgradeNeeded = required;
        if (required!==previous || action!=='auto')
          upgradePanel(win,this.h,required,()=>!this.stopped && this.windows.has(win) &&
            this.upgradeNeeded===required && (!this.app.pending || !!this.app.current));
      } else if (!this.stopped && action !== 'auto' && this.windows.has(win) &&
          e instanceof GateError && e.code==='identity_cancelled') {
        this.show(win);
      } else if (!this.stopped && action !== 'auto' && this.windows.has(win)) {
        s.prompt.alert(
          win,
          'PaperBridge',
          startupMessage(e) + (e instanceof GateError ? ' [' + e.code + ']' : ''),
        );
        if (this.app.pending) this.show(win);
      }
    } finally {
      this.connecting = false;
      this.labels();
      this.tick();
    }
  }
  detachWindow(win: any) {
    closePanel(win);
    this.current?.detachWindow(win);
    win.document.getElementById('paperbridge-join')?.remove();
    this.windows.get(win)?.remove();
    this.windows.delete(win);
    if (!this.windows.size && this.timer) {
      this.h.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
  async stop() {
    this.stopped = true;
    this.unwatch();
    if (this.timer) this.h.clearTimeout(this.timer);
    for (const win of this.windows.keys()) this.detachWindow(win);
    await this.current?.stop();
  }
}

export async function start(h: Host): Promise<Controller | Onboarding> {
  checkRuntime(h);
  const { Zotero: z, IOUtils: io, PathUtils: p } = h;
  const legacy = p.join(z.Profile.dir, 'group-cloud-sync.json');
  const daily = p.join(privateDir(h), 'binding.json');
  const old = await io.exists(legacy);
  if (!old && !(await io.exists(daily))) return new Onboarding(h).restore();
  if (old && (await io.exists(daily))) throw new GateError('invalid_config');
  const configPath = old ? legacy : daily;
  if (!old) await new Files(h, 104857600).noLinks(configPath, z.Profile.dir);
  const config: Config = await io.readJSON(configPath).catch(() => {
    throw new GateError('invalid_config');
  });
  if (!old) checkBinding(h, config);
  else if (config.daily !== undefined) throw new GateError('invalid_config');
  return loadController(h, config);
}

async function loadController(h: Host, config: Config) {
  const { Zotero: z, IOUtils: io, PathUtils: p } = h;
  validateConfig(config, z.DataDirectory.dir);
  if (config.expectedUserId !== String(z.Users.getCurrentUserID() || ''))
    throw new GateError('account_changed');
  if (!config.daily) {
    const marker = await io.readJSON(p.join(config.dataDir, '.zgcs-isolated.json')).catch(() => {
      throw new GateError('not_isolated_profile');
    });
    if (!marker || marker.profileId !== config.profileId || marker.profileDir !== z.Profile.dir)
      throw new GateError('not_isolated_profile');
  }
  const path = p.join(
    config.dataDir,
    config.daily ? 'paperbridge-' + config.profileId : 'group-cloud-sync',
    'state.json',
  );
  if (config.daily) await new Files(h, config.maxBytes).noLinks(path, config.dataDir);
  let state: State;
  if (await io.exists(path)) {
    try {
      state = validateState(await io.readJSON(path), config, p);
      // Early daily builds evicted hints after 512 entries. Replay only the
      // publication index for an affected cache, keeping verified pins and tasks.
      if (config.daily && Object.keys(state.hints ?? {}).length === 512) {
        const scope = config.storageNamespace + '/' + config.groupIds[0];
        const seq = Number(state.publicationCursors?.[scope]?.split('.')[1]);
        if (seq > 512 + Object.keys(state.manifests).length) delete state.publicationCursors![scope];
      }
    } catch (error) {
      if (error instanceof GateError && error.code === 'account_changed') throw error;
      throw new GateError('invalid_state');
    }
  } else
    state = {
      schemaVersion: 1,
      profileId: config.profileId,
      userId: String(z.Users.getCurrentUserID() || ''),
      manifests: {},
      tasks: {},
      conflicts: {},
    };
  const c = new Controller(h, config, state);
  try {
    await c.initialize();
  } catch (e) {
    await c.stop().catch(() => {});
    throw e;
  }
  return c;
}
