import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, copyFile, stat, link, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { validateState } from '../plugin/src/state.ts';
import { Controller, start } from '../plugin/src/main.ts';
import { identityKey, GateError } from '../shared/model.ts';

async function harness() {
  const root = await mkdtemp(path.join(tmpdir(), 'zgcs-controller-'));
  await mkdir(path.join(root, 'group-cloud-sync'));
  let user = '10',
    pref = false,
    prefObserver: any,
    transportCalls = 0,
    moves = 0;
  const item: any = {
    id: 1,
    key: 'ATTACH01',
    libraryID: 2,
    deleted: false,
    library: { libraryType: 'group', editable: true, filesEditable: true },
    isPDFAttachment: () => true,
    isStoredFileAttachment: () => true,
    attachmentSyncedHash: null,
    synced: true,
    version: 1,
    _updateAttachmentStates() {},
  };
  const noop = () => {};
  const z: any = {
    Users: { getCurrentUserID: () => user },
    getMainWindow: noop, getMainWindows: () => [],
    DB: { queryAsync: noop, executeTransaction: noop },
    Libraries: { get: noop }, File: { pathToFile: noop },
    Attachments: { getStorageDirectory: noop },
    Notes: { ensureEmbeddedImagesAreAvailable: noop },
    Groups: { getGroupIDFromLibraryID: () => 123, getLibraryIDFromGroupID: noop, get: noop },
    Items: { get: noop, getAll: async () => [], getByLibraryAndKeyAsync: noop, exists: () => true, getAsync: async () => item, merge: noop, moveChildItems: noop },
    Prefs: {
      get: () => pref,
      set: (_: string, v: boolean) => {
        pref = v;
        prefObserver?.observe();
      },
    },
    Reader: { _readers: [], open: noop, openPreview: noop },
    Sync: {
      Runner: { getAPIClient: () => ({}), downloadFile: noop },
      Data: {
        Local: {
          getCacheObject: async () => ({ key: item.key, version: item.version, data: {} }),
          _saveObjectFromJSON: async (obj: any, json: any, options: any) =>
            obj.save({ notifierQueue: options.notifierQueue, skipEditCheck: true }),
        },
      },
      Storage: {
        Utilities: { getItemFromRequest: noop },
        Local: { getEnabledForLibrary: noop },
        Mode: { ZFS: { prototype: { uploadFile: noop, downloadFile: noop } } },
      },
    },
    PDFWorker: { import: noop, export: noop, deletePages: noop, rotatePages: noop },
    Annotations: { saveFromJSON: noop },
    Item: { prototype: { _saveData: noop, _eraseData: noop, isStoredFileAttachment: noop, getFilePath: noop,
      getFilePathAsync: noop, getAttachments: noop, _updateAttachmentStates: noop } },
    Notifier: { registerObserver: () => 1, unregisterObserver: noop, trigger: async () => {} },
    logError: noop,
    getStorageDirectory: () => ({ path: root }),
  };
  const h: any = {
    Zotero: z,
    PathUtils: { join: path.join, parent: path.dirname, filename: path.basename, split: (p: string) => p.split(path.sep) },
    Services: {
      uuid: { generateUUID: () => '{' + randomUUID() + '}' },
      prefs: {
        addObserver: (_: string, o: any) => {
          prefObserver = o;
        },
        removeObserver: () => {
          prefObserver = null;
        },
        savePrefFile: noop,
      },
    },
    IOUtils: {
      read: noop, write: noop, getChildren: async () => [], readUTF8: noop, readJSON: noop,
      makeDirectory: (p: string) => mkdir(p, { recursive: true }),
      exists: async (p: string) => !!(await stat(p).catch(() => null)),
      writeUTF8: (p: string, text: string) => writeFile(p, text),
      copy: (from: string, to: string) => copyFile(from, to, constants.COPYFILE_EXCL),
      move: async (from: string, to: string) => {
        moves++;
        await link(from, to);
        await unlink(from);
      },
      remove: (p: string) =>
        unlink(p).catch((e: any) => {
          if (e.code !== 'ENOENT') throw e;
        }),
      stat,
    },
    setTimeout: (fn: any, ms: number) => setTimeout(fn, ms).unref(),
    clearTimeout,
  };
  const config: any = {
    schemaVersion: 1,
    profileId: randomUUID(),
    dataDir: root,
    storageNamespace: 'test-space',
    groupIds: ['123'],
    expectedUserId: '10',
    autoUpload: false,
    endpoint: 'http://127.0.0.1:28472/',
    sessionToken: 'a'.repeat(64),
    maxBytes: 4096,
    standardHashes: {},
  };
  const c = new Controller(h, config, {
    schemaVersion: 1,
    profileId: config.profileId,
    userId: user,
    manifests: {},
    tasks: {},
    conflicts: {},
  });
  const file = path.join(root, 'paper.pdf'),
    bytes = Buffer.from('%PDF-1.7\nsynthetic controller test\n');
  const expected = { sha256: createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length };
  const manifest: any = {
    ...c.identity(item),
    ...expected,
    schemaVersion: 1,
    zoteroAPIOrigin: 'https://api.zotero.org',
    libraryType: 'group',
    parentItemKey: null,
    manifestRevision: 1,
    contentRevision: 1,
    status: 'ready',
    mimeType: 'application/pdf',
  };
  c.files.noLinks = async () => {};
  c.files.space = async () => {};
  c.files.attachmentPath = async () => file;
  c.files.digest = async (p: string) => {
    const b = await readFile(p);
    return { sha256: createHash('sha256').update(b).digest('hex'), sizeBytes: b.length };
  };
  c.transport.manifest = async () => {
    throw new GateError('not_published');
  };
  c.transport.metadata = async () => ({
    key: item.key,
    version: 1,
    parentItemKey: null,
    hasOfficialFile: false,
  });
  c.transport.download = async (_: any, __: any, dest: string) => {
    transportCalls++;
    await writeFile(dest, bytes, { flag: 'wx' });
  };
  c.transport.publish = async () => {
    transportCalls++;
    return manifest;
  };
  return {
    c,
    h,
    z,
    root,
    item,
    file,
    bytes,
    manifest,
    setUser: (v: string) => {
      user = v;
    },
    calls: () => transportCalls,
    moves: () => moves,
  };
}

test('account switch during final path resolution cannot commit a downloaded PDF', async () => {
  const { c, item, file, setUser, moves, manifest } = await harness();
  let calls = 0;
  c.transport.manifest = async () => manifest;
  c.files.attachmentPath = async () => {
    if (++calls === 2) setUser('20');
    return file;
  };
  await assert.rejects(c.ensure(item), /account_changed/);
  assert.equal(moves(), 0, 'download committed after account switch');
  assert.equal(await stat(file).catch(() => null), null);
});
test('write permission lost during snapshot preparation blocks network publication', async () => {
  const { c, item, file, bytes, calls } = await harness();
  await writeFile(file, bytes);
  const digest = c.files.digest;
  c.files.digest = async (p) => {
    const result = await digest(p);
    if (p.includes('/staging/')) item.library.filesEditable = false;
    return result;
  };
  await assert.rejects(c.publish(item), /permission_denied/);
  assert.equal(calls(), 0);
  assert.equal(c.state.tasks[identityKey(c.identity(item))].state, 'needs_auth');
});
test('changed source cannot reuse an already staged operation with a different hash', async () => {
  const { c, item, root, file, bytes, calls } = await harness();
  await writeFile(file, bytes);
  const op = randomUUID(),
    staging = path.join(root, 'group-cloud-sync', 'staging');
  await mkdir(staging);
  const snapshot = path.join(staging, op + '.pdf');
  await writeFile(snapshot, '%PDF-1.7\nprevious immutable candidate\n');
  c.state.tasks[identityKey(c.identity(item))] = {
    operationId: op,
    userId: '10',
    profileId: c.config.profileId,
    state: 'retry_wait',
    snapshot,
  };
  await assert.rejects(c.publish(item), /content_conflict/);
  assert.equal(calls(), 0);
  assert.equal(c.state.tasks[identityKey(c.identity(item))].state, 'conflict');
  assert.equal(await readFile(snapshot, 'utf8'), '%PDF-1.7\nprevious immutable candidate\n');
});
test('an accidental native file-sync enable latches publication until explicit repair verification', async () => {
  const { c, z, item, file, bytes, calls } = await harness();
  await writeFile(file, bytes);
  await c.initialize();
  z.Prefs.set('sync.storage.groups.enabled', true);
  assert.equal(z.Prefs.get(), false);
  await assert.rejects(c.publish(item), /isolation_broken/);
  assert.equal(calls(), 0);
  await (c as any).confirmIsolation();
  await c.publish(item);
  assert.equal(calls(), 1);
  await c.stop();
});
test('plugin shutdown waits for its pending operation before returning', async () => {
  const { c } = await harness();
  await c.initialize();
  let finish: any,
    stopped = false;
  const pending = c.exclusive(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  const stop = c.stop().then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false, 'shutdown returned while old instance could still write state');
  finish();
  await pending;
  await stop;
  assert.equal(stopped, true);
});
test('startup closes an enabled native group transfer setting before asynchronous setup', async () => {
  const { c, z, h, item } = await harness();
  z.Prefs.set('sync.storage.groups.enabled', true);
  const make = h.IOUtils.makeDirectory;
  h.IOUtils.makeDirectory = async (p) => {
    assert.equal(z.Prefs.get(), false);
    return make(p);
  };
  await c.initialize();
  assert.equal(c.state.isolationFault, true);
  await assert.rejects(c.publish(item), /isolation_broken/);
  await c.stop();
});
test('verification finishing after plugin shutdown cannot create stale conflict state', async () => {
  const { c, item, manifest } = await harness();
  await c.initialize();
  c.state.manifests[identityKey(c.identity(item))] = manifest;
  let entered: any, finish: any;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  c.files.digest = async () => {
    entered();
    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  const verify = c.verify(item),
    rejected = assert.rejects(verify, /plugin_stopped/);
  await started;
  await c.stop();
  finish({ sha256: 'f'.repeat(64), sizeBytes: 100 });
  await rejected;
  assert.deepEqual(c.state.conflicts, {});
});
test('native remote annotation application does not require a local PDF and local saves cannot borrow its queue', async () => {
  const { c, z, item } = await harness();
  let persisted = 0,
    entered: any,
    release: any;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const continueRemote = new Promise((resolve) => {
    release = resolve;
  });
  z.Item.prototype._saveData = async () => {
    persisted++;
  };
  z.Sync.Data.Local._saveObjectFromJSON = async (obj: any, json: any, options: any) => {
    entered();
    await continueRemote;
    return obj.save({ notifierQueue: options.notifierQueue, skipEditCheck: true });
  };
  await c.initialize();
  c.verify = async () => {
    throw Error('missing_local_pdf');
  };
  const make = (): any => ({
    parentItem: item,
    isAnnotation: () => true,
    _changed: { annotation: { comment: true } },
    save(options: any) {
      return z.Item.prototype._saveData.call(this, { options: { ...options } });
    },
  });
  const remote = make(),
    other = make(),
    queue = {};
  const pending = z.Sync.Data.Local._saveObjectFromJSON(remote, {}, { notifierQueue: queue });
  await started;
  await assert.rejects(remote.save({ skipSyncedUpdate: true }), /missing_local_pdf/);
  await assert.rejects(other.save({ notifierQueue: queue }), /missing_local_pdf/);
  release();
  await pending;
  assert.equal(persisted, 1);
  await assert.rejects(remote.save({ notifierQueue: queue }), /missing_local_pdf/);
  remote._changed = { primaryData: { version: true, synced: true } };
  await remote.save({ skipAll: true });
  assert.equal(persisted, 2);
  await c.stop();
});

for (const data of [{ md5: 'a'.repeat(32) }, { mtime: 1000000000000 }]) {
  test(
    'received legacy storage metadata requires explicit consensus even without a native synced hash: ' +
      Object.keys(data)[0],
    async () => {
      const { c, z, item, file, bytes, calls, manifest } = await harness();
      await writeFile(file, bytes);
      c.transport.metadata = async () => ({
        key: item.key,
        version: 1,
        parentItemKey: null,
        hasOfficialFile: !!('md5' in data || 'mtime' in data),
      });
      assert.equal(item.attachmentSyncedHash, null);
      await assert.rejects(c.publish(item), /legacy_requires_consensus/);
      assert.equal(calls(), 0);
      c.config.standardHashes[item.key] = manifest.sha256;
      await c.publish(item);
      assert.equal(calls(), 1);
    },
  );
}
test('missing or newer official metadata and stale parents cannot be published', async () => {
  const { c, item, file, bytes, calls } = await harness();
  await writeFile(file, bytes);
  c.transport.metadata = async () => {
    throw new GateError('invalid_metadata');
  };
  await assert.rejects(c.publish(item), /invalid_metadata/);
  for (const meta of [
    { version: 2, parentItemKey: null },
    { version: 1, parentItemKey: 'PARENT01' },
  ]) {
    c.transport.metadata = async () => ({ key: item.key, ...meta, hasOfficialFile: false });
    await assert.rejects(c.publish(item), /waiting_metadata/);
    assert.equal(calls(), 0);
  }
});
test('native uploaded legacy hash still requires consensus without any sync cache row', async () => {
  const { c, z, item, file, bytes, calls, manifest } = await harness();
  await writeFile(file, bytes);
  item.attachmentSyncedHash = 'b'.repeat(32);
  z.Sync.Data.Local.getCacheObject = async () => false;
  await assert.rejects(c.publish(item), /legacy_requires_consensus/);
  assert.equal(calls(), 0);
  c.config.standardHashes[item.key] = manifest.sha256;
  await c.publish(item);
  assert.equal(calls(), 1);
});
test('desktop API factory stays untouched and only the bound service can check metadata', async () => {
  const { c, z, item, file, bytes, calls, setUser } = await harness();
  await writeFile(file, bytes);
  let reads = 0;
  const untouched = () => {
    throw Error('desktop API must not be used');
  };
  z.Sync.Runner.getAPIClient = untouched;
  z.Sync.Data.Local.getCacheObject = untouched;
  c.transport.metadata = async (i) => {
    reads++;
    assert.deepEqual(i, c.identity(item));
    return { key: item.key, version: 1, parentItemKey: null, hasOfficialFile: true };
  };
  await c.initialize();
  assert.equal(z.Sync.Runner.getAPIClient, untouched);
  await assert.rejects(c.publish(item), /legacy_requires_consensus/);
  assert.equal(calls(), 0);
  assert.equal(reads, 1);
  setUser('20');
  await assert.rejects(c.publish(item), /account_changed/);
  assert.equal(reads, 1);
  await c.stop();
});
test('native batch version may be newer than authoritative unchanged item version', async () => {
  const { c, item, file, bytes, calls } = await harness();
  await writeFile(file, bytes);
  item.version = 2;
  await c.initialize();
  await c.publish(item);
  assert.equal(calls(), 1);
  await c.stop();
});
test('parent merge preserves each managed attachment key before native deduplication and direct coalescing is blocked', async () => {
  const { c, z, item } = await harness();
  let moved = false,
    merged = false;
  const master = { id: 30, libraryID: 2, isRegularItem: () => true },
    parent = { id: 20, libraryID: 2, getAttachments: () => [item.id] };
  item.parentItemID = 20;
  item.parentItem = parent;
  item.save = async () => {
    moved = true;
  };
  let inTransaction = false,
    transactions = 0;
  z.DB = {
    executeTransaction: async (fn: any) => {
      assert.equal(inTransaction, false);
      inTransaction = true;
      transactions++;
      try {
        return await fn();
      } finally {
        inTransaction = false;
      }
    },
  };
  z.Items.merge = () =>
    z.DB.executeTransaction(async () => {
      assert.equal(item.parentItemID, 30);
      assert.equal(moved, true);
      merged = true;
    });
  await c.initialize();
  await z.Items.merge(master, [parent]);
  assert.equal(merged, true);
  assert.equal(item.key, 'ATTACH01');
  assert.equal(transactions, 1);
  assert.throws(() => z.Items.moveChildItems(item, { ...item, key: 'ATTACH02' }), /attachment_merge_blocked/);
  await c.stop();
});

async function p3Harness() {
  const f = await harness();
  f.c.config.autoUpload = true;
  f.c.transport.manifest = async () => f.manifest;
  f.h.setTimeout = (fn: any, ms: number) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  };
  f.item.getFilePath = () => f.file;
  f.c.transport.metadata = async () => ({
    key: f.item.key,
    version: 1,
    parentItemKey: null,
    hasOfficialFile: false,
  });
  f.z.Groups.getLibraryIDFromGroupID = () => 2;
  f.z.Items.getByLibraryAndKeyAsync = async () => f.item;
  f.z.Items.getAll = async () => [f.item, { isPDFAttachment: () => false }];
  f.z.Notifier.registerObserver = () => 1;
  f.z.Notifier.unregisterObserver = () => {};
  return f;
}
test('P3 startup reconciliation deduplicates events and skips metadata/annotation changes after ready', async () => {
  const f = await p3Harness();
  await writeFile(f.file, f.bytes);
  let writes = 0;
  f.c.transport.publish = async () => {
    writes++;
    return f.manifest;
  };
  await f.c.initialize();
  await f.c.reconcile();
  await f.c.reconcile();
  assert.equal(Object.keys(f.c.state.tasks).length, 1);
  await (f.c as any).runQueue();
  assert.equal(writes, 0, 'existing server manifest should require no PUT');
  await f.c.reconcile();
  await (f.c as any).runQueue();
  assert.equal(writes, 0);
  assert.equal(Object.values(f.c.state.tasks)[0].state, 'ready');
  await f.c.stop();
});
test('P3 new upload waits for official metadata, then persists one immutable operation', async () => {
  const f = await p3Harness();
  await writeFile(f.file, f.bytes);
  let writes = 0;
  f.c.transport.manifest = async () => {
    throw new GateError('not_published');
  };
  f.c.transport.publish = async () => {
    writes++;
    return f.manifest;
  };
  f.item.synced = false;
  f.z.Sync.Data.Local.getCacheObject = async () => {
    throw Error('native_cache_not_used_in_P3');
  };
  await f.c.initialize();
  await f.c.reconcile();
  await (f.c as any).runQueue();
  const task = Object.values(f.c.state.tasks)[0],
    op = task.operationId;
  assert.equal(task.state, 'waiting_metadata');
  assert.equal(writes, 0);
  f.item.synced = true;
  task.nextAttemptAt = 0;
  await (f.c as any).runQueue();
  assert.equal(task.state, 'ready');
  assert.equal(task.operationId, op);
  assert.equal(writes, 1);
  await f.c.stop();
});
test('P3 metadata-only missing PDF is not prefetched; an open failure queues one download with retry', async () => {
  const f = await p3Harness();
  let attempts = 0;
  const download = f.c.transport.download;
  f.c.transport.download = async (...args: any[]) => {
    attempts++;
    if (attempts === 1) throw new GateError('transport_failed');
    return (download as any)(...args);
  };
  await f.c.initialize();
  await f.c.reconcile();
  assert.equal(Object.keys(f.c.state.tasks).length, 0);
  await assert.rejects(f.c.ensure(f.item), /transport_failed/);
  const task = Object.values(f.c.state.tasks)[0];
  assert.equal(task.kind, 'download');
  assert.equal(task.state, 'retry_wait');
  await f.c.retryPending();
  await (f.c as any).runQueue();
  assert.equal(task.state, 'ready');
  assert.equal(attempts, 2);
  assert.equal((await readFile(f.file)).toString(), f.bytes.toString());
  await f.c.stop();
});
test('P3 permission loss before publish and account switch stop queued work without losing original binding', async () => {
  const f = await p3Harness();
  await writeFile(f.file, f.bytes);
  await f.c.initialize();
  await f.c.reconcile();
  f.item.library.filesEditable = false;
  await (f.c as any).runQueue();
  const task = Object.values(f.c.state.tasks)[0];
  assert.equal(task.state, 'needs_auth');
  assert.equal(f.calls(), 0);
  f.setUser('20');
  await (f.c as any).runQueue();
  assert.equal(task.error, 'account_changed');
  assert.equal(task.userId, '10');
  assert.equal(f.calls(), 0);
  await f.c.stop();
});

test('P3 ready metadata moves remain readable without another publication', async () => {
  const f = await p3Harness();
  await writeFile(f.file, f.bytes);
  let puts = 0;
  f.c.transport.publish = async () => {
    puts++;
    return f.manifest;
  };
  await f.c.initialize();
  await f.c.reconcile();
  await (f.c as any).runQueue();
  f.item.parentItem = { key: 'PARENT02' };
  await f.c.publish(f.item);
  assert.equal(puts, 0);
  assert.equal(Object.values(f.c.state.tasks)[0].state, 'ready');
  await f.c.stop();
});
test('P3 cancelling and requeueing retains old operation and rejects changed snapshot bytes', async () => {
  const f = await p3Harness();
  await writeFile(f.file, f.bytes);
  await f.c.initialize();
  await f.c.reconcile();
  const key = identityKey(f.c.identity(f.item)),
    old = f.c.state.tasks[key];
  const snapshot = path.join(f.root, 'original.pdf');
  await writeFile(snapshot, f.bytes);
  old.snapshot = snapshot;
  await f.c.cancelTask(f.item);
  assert.equal(old.state, 'cancelled');
  await f.c.restartTask(f.item);
  assert.notEqual(f.c.state.tasks[key].operationId, old.operationId);
  assert.equal(f.c.state.retiredTasks?.[old.operationId].snapshot, snapshot);
  f.c.state.tasks[key].snapshot = snapshot;
  await writeFile(f.file, '%PDF-changed');
  await assert.rejects(f.c.restartTask(f.item), /local_content_changed/);
  await f.c.stop();
});

test('P3 startup rejects missing or mismatched account binding before installing hooks', async () => {
  const f = await harness();
  const profile = path.join(f.root, 'profile');
  await mkdir(profile);
  f.z.Profile = { dir: profile };
  f.z.DataDirectory = { dir: f.root };
  f.z.version = '10.0.11';
  f.h.Services.appinfo = { OS: 'Darwin', appBuildID: '20261216160235' };
  f.h.IOUtils.readJSON = async (p: string) => JSON.parse(await readFile(p, 'utf8'));
  const file = path.join(profile, 'group-cloud-sync.json');
  await writeFile(file, JSON.stringify({ ...f.c.config, expectedUserId: undefined }));
  await assert.rejects(start(f.h), /invalid_config/);
  f.c.config.expectedUserId = '8';
  await writeFile(file, JSON.stringify(f.c.config));
  await assert.rejects(start(f.h), /account_changed/);
  assert.equal(f.calls(), 0);
});
test('persisted operation traversal or outside snapshot is rejected before startup file work', async () => {
  const f = await harness();
  f.c.config.expectedUserId = '10';
  const profile = path.join(f.root, 'profile');
  await mkdir(profile);
  f.z.Profile = { dir: profile };
  f.z.DataDirectory = { dir: f.root };
  f.z.version = '10.0.11';
  f.h.Services.appinfo = { OS: 'Darwin', appBuildID: '20261216160235' };
  f.h.IOUtils.readJSON = async (p: string) => JSON.parse(await readFile(p, 'utf8'));
  await writeFile(path.join(profile, 'group-cloud-sync.json'), JSON.stringify(f.c.config));
  await writeFile(
    path.join(f.root, '.zgcs-isolated.json'),
    JSON.stringify({ profileId: f.c.config.profileId, profileDir: profile }),
  );
  const key = identityKey(f.c.identity(f.item));
  for (const fields of [
    { operationId: '../../outside' },
    { operationId: randomUUID(), snapshot: path.join(f.root, 'outside.pdf') },
  ]) {
    f.c.state.tasks[key] = {
      userId: '10',
      profileId: f.c.config.profileId,
      state: 'staged',
      kind: 'upload',
      groupId: '123',
      attachmentKey: f.item.key,
      ...fields,
    };
    await writeFile(path.join(f.root, 'group-cloud-sync/state.json'), JSON.stringify(f.c.state));
    await assert.rejects(start(f.h), /invalid_state/);
    assert.equal(f.calls(), 0);
  }
});

test('a cancelled upload cannot resume through opening, sync isolation, account switches or retry', async () => {
  const f = await p3Harness();
  await writeFile(f.file, f.bytes);
  await f.c.initialize();
  await f.c.reconcile();
  const key = identityKey(f.c.identity(f.item));
  await f.c.cancelTask(f.item);
  const record = { ...f.c.state.tasks[key] };
  f.c.transport.manifest = async () => {
    throw new GateError('not_published');
  };
  await assert.rejects(f.c.ensure(f.item), /not_published/);
  f.z.Prefs.set('sync.storage.groups.enabled', true);
  await f.c.confirmIsolation();
  f.setUser('20');
  await (f.c as any).runQueue();
  f.setUser('10');
  await f.c.retryPending();
  await (f.c as any).runQueue();
  await assert.rejects(f.c.publish(f.item), /task_cancelled/);
  assert.deepEqual(f.c.state.tasks[key], record);
  assert.equal(f.calls(), 0);
  await f.c.stop();
});
test('a scope change cannot process a queued task from another namespace or removed group', async () => {
  const f = await p3Harness();
  f.c.config.autoUpload = false;
  const original = { ...f.c.identity(f.item), storageNamespace: 'previous-deployment' };
  for (const i of [original, { ...f.c.identity(f.item), groupId: '999' }])
    f.c.state.tasks[identityKey(i)] = {
      operationId: randomUUID(),
      userId: '10',
      profileId: f.c.config.profileId,
      groupId: i.groupId,
      attachmentKey: i.attachmentKey,
      kind: 'upload',
      state: 'waiting_metadata',
      attempts: 3,
    };
  const before = JSON.stringify(f.c.state.tasks);
  await f.c.initialize();
  await f.c.retryPending();
  await (f.c as any).runQueue();
  assert.equal(JSON.stringify(f.c.state.tasks), before);
  assert.equal(f.calls(), 0);
  await f.c.stop();
});
test('inactive maintenance does not rewrite the state file or rescan for annotation events', async () => {
  const f = await p3Harness();
  let writes = 0,
    observer: any;
  const write = f.h.IOUtils.writeUTF8;
  f.h.IOUtils.writeUTF8 = async (...args: any[]) => {
    writes++;
    return write(...args);
  };
  f.z.Notifier.registerObserver = (o: any) => {
    observer = o;
    return 1;
  };
  f.z.Items.get = () => ({ isAnnotation: () => true });
  await f.c.initialize();
  await f.c.reconcile();
  const stamp = (f.c as any).lastReconcile;
  for (let i = 0; i < 20; i++) {
    observer.notify('modify', 'item', [101]);
    observer.notify('refresh', 'item', [102]);
  }
  assert.equal((f.c as any).lastReconcile, stamp);
  await f.c.reconcile();
  assert.equal(writes, 1);
  await writeFile(f.file, f.bytes);
  await f.c.reconcile();
  assert.equal(writes, 2);
  await f.c.reconcile();
  assert.equal(writes, 2);
  await f.c.stop();
});
test('opening an unpublished file in manual mode cannot schedule or send an upload', async () => {
  const f = await p3Harness();
  f.c.config.autoUpload = false;
  await writeFile(f.file, f.bytes);
  let writes = 0;
  f.c.transport.manifest = async () => {
    throw new GateError('not_published');
  };
  f.c.transport.publish = async () => {
    writes++;
    return f.manifest;
  };
  await f.c.initialize();
  await assert.rejects(f.c.ensure(f.item), /not_published/);
  await f.c.retryPending();
  await (f.c as any).runQueue();
  assert.equal(writes, 0);
  assert.equal(Object.values(f.c.state.tasks)[0].kind, 'download');
  await f.c.stop();
});
test('a failed open retains an existing upload intent, and reopening verified cache causes no write', async () => {
  const f = await p3Harness();
  await writeFile(f.file, f.bytes);
  await f.c.initialize();
  await f.c.reconcile();
  const task = Object.values(f.c.state.tasks)[0];
  const get = f.c.transport.manifest;
  f.c.transport.manifest = async () => {
    throw new GateError('transport_failed');
  };
  await assert.rejects(f.c.ensure(f.item), /transport_failed/);
  assert.equal(task.kind, 'upload');
  f.c.transport.manifest = get;
  await f.c.retryPending();
  await (f.c as any).runQueue();
  assert.equal(task.state, 'ready');
  f.h.IOUtils.writeUTF8 = () => {
    throw Error('unexpected cache write');
  };
  await f.c.ensure(f.item);
  await f.c.ensure(f.item);
  await f.c.stop();
});
test('parent changed during snapshot, or permission lost before actual network send, prevents publication', async () => {
  for (const event of ['reparent', 'permission']) {
    const f = await p3Harness();
    await writeFile(f.file, f.bytes);
    f.c.transport.manifest = async () => {
      throw new GateError('not_published');
    };
    let sent = false;
    const copy = f.h.IOUtils.copy;
    f.h.IOUtils.copy = async (...args: any[]) => {
      await copy(...args);
      if (event === 'reparent') f.item.parentItem = { key: 'PARENT01' };
    };
    f.c.transport.publish = async (_i, _path, _m, _id, beforeSend) => {
      f.item.library.filesEditable = false;
      beforeSend?.();
      sent = true;
      return f.manifest;
    };
    await assert.rejects(f.c.publish(f.item), event === 'reparent' ? /parent_changed/ : /permission_denied/);
    assert.equal(sent, false);
    await f.c.stop();
  }
});
test('a missing bound snapshot does not silently rebind changed original bytes', async () => {
  const f = await p3Harness();
  await writeFile(f.file, f.bytes);
  await f.c.reconcile();
  const task = Object.values(f.c.state.tasks)[0];
  task.snapshot = path.join(f.root, 'group-cloud-sync', 'staging', task.operationId + '.pdf');
  task.parentItemKey = null;
  f.c.transport.manifest = async () => {
    throw new GateError('not_published');
  };
  await assert.rejects(f.c.publish(f.item), /snapshot_missing/);
  assert.equal(task.state, 'blocked');
  assert.equal(f.calls(), 0);
  await f.c.stop();
});
test('different groups never inherit a single-group legacy baseline', async () => {
  const f = await p3Harness();
  await writeFile(f.file, f.bytes);
  f.c.config.groupIds.push('456');
  f.c.config.standardHashes[f.item.key] = f.manifest.sha256;
  f.c.transport.manifest = async () => {
    throw new GateError('not_published');
  };
  f.c.transport.metadata = async () => ({
    key: f.item.key,
    version: 1,
    parentItemKey: null,
    hasOfficialFile: true,
  });
  await assert.rejects(f.c.publish(f.item), /legacy_requires_consensus/);
  assert.equal(f.calls(), 0);
  f.c.config.standardHashes['123/' + f.item.key] = f.manifest.sha256;
  await f.c.publish(f.item);
  assert.equal(f.calls(), 1);
  await f.c.stop();
});
test('service session rotation is scoped to the same user, namespace and verified predecessor', async (t) => {
  const f = await p3Harness();
  const profile = path.join(f.root, 'profile');
  await mkdir(profile);
  f.z.Profile = { dir: profile };
  const configFile = path.join(profile, 'group-cloud-sync.json');
  await writeFile(configFile, JSON.stringify(f.c.config));
  f.h.IOUtils.readJSON = async (p: string) => JSON.parse(await readFile(p, 'utf8'));
  f.h.IOUtils.setPermissions = async () => {};
  f.h.IOUtils.move = async (from: string, to: string) => {
    await (await import('node:fs/promises')).rename(from, to);
  };
  f.h.Components = {
    interfaces: { nsICryptoHash: {} },
    classes: {
      '@mozilla.org/security/hash;1': {
        createInstance: () => {
          const hash = createHash('sha256');
          return {
            init() {},
            update(b: Uint8Array) {
              hash.update(b);
            },
            finish() {
              return hash.digest('latin1');
            },
          };
        },
      },
    },
  };
  const { Transport } = await import('../plugin/src/transport.ts');
  let previousHash = 'f'.repeat(64);
  t.mock.method(
    Transport.prototype,
    'validateConnection',
    async function (this: InstanceType<typeof Transport>) {
      this.session = { groups: [{ groupId: '123', write: true }], previousTokenSha256: previousHash };
    },
  );
  await writeFile(f.file, f.bytes);
  await f.c.initialize();
  await f.c.reconcile();
  const task = Object.values(f.c.state.tasks)[0];
  task.state = 'needs_auth';
  task.error = 'needs_auth';
  const bound = { ...task };
  const next = { ...f.c.config, sessionToken: 'c'.repeat(64) };
  await assert.rejects(f.c.saveConnection(next, true), /renewal_not_verified/);
  await assert.rejects(f.c.saveConnection({ ...next, groupIds: ['456'] }, true), /invalid_config/);
  await assert.rejects(
    f.c.saveConnection({ ...next, storageNamespace: 'new-namespace' }),
    /namespace_change/,
  );
  previousHash = createHash('sha256').update(f.c.config.sessionToken).digest('hex');
  const move = f.h.IOUtils.move;
  f.h.IOUtils.move = async () => {
    throw Error('rename failed');
  };
  await assert.rejects(f.c.saveConnection(next, true), /rename failed/);
  assert.equal(JSON.parse(await readFile(configFile, 'utf8')).sessionToken, f.c.config.sessionToken);
  assert.equal((f.c as any).running, true);
  assert.equal((f.c as any).restartRequired, false);
  f.h.IOUtils.move = move;
  await f.c.saveConnection(next, true);
  assert.equal(JSON.parse(await readFile(configFile, 'utf8')).sessionToken, next.sessionToken);
  assert.deepEqual(task, bound);
  assert.ok(f.c.statusText().includes('待重启'));
  assert.ok(!f.c.statusText().includes(next.sessionToken));
  await assert.rejects(f.z.PDFWorker.rotatePages(1, [0], 90), /immutable_pdf/);
  await f.c.stop();
});

test('moving an already published attachment with its retained snapshot never republishes', async () => {
  const f = await p3Harness();
  await writeFile(f.file, f.bytes);
  f.c.transport.manifest = async () => {
    throw new GateError('not_published');
  };
  await f.c.publish(f.item);
  const task = Object.values(f.c.state.tasks)[0];
  assert.ok(task.snapshot);
  assert.equal(task.parentItemKey, null);
  f.item.parentItem = { key: 'PARENT01' };
  await f.c.publish(f.item);
  assert.equal(f.calls(), 1);
  assert.equal(task.state, 'ready');
  await f.c.stop();
});
test('a transient failure on the first open cannot strand a resident PDF behind a download', async () => {
  const f = await p3Harness();
  await writeFile(f.file, f.bytes);
  f.c.transport.manifest = async () => {
    throw new GateError('transport_failed');
  };
  await assert.rejects(f.c.ensure(f.item), /transport_failed/);
  await f.c.reconcile();
  assert.equal(Object.values(f.c.state.tasks)[0].kind, 'upload');
  f.c.transport.manifest = async () => {
    throw new GateError('not_published');
  };
  await (f.c as any).runQueue();
  assert.equal(f.calls(), 1);
  await f.c.stop();
});
test('manual publication converts a failed read to an upload with one retry operation', async () => {
  const f = await p3Harness();
  f.c.config.autoUpload = false;
  await writeFile(f.file, f.bytes);
  f.c.transport.manifest = async () => {
    throw new GateError('not_published');
  };
  await assert.rejects(f.c.ensure(f.item), /not_published/);
  const task = Object.values(f.c.state.tasks)[0],
    op = task.operationId;
  const send = f.c.transport.publish;
  f.c.transport.publish = async () => {
    throw new GateError('transport_failed');
  };
  await assert.rejects(f.c.publish(f.item), /transport_failed/);
  assert.equal(task.kind, 'upload');
  assert.equal(task.operationId, op);
  f.c.transport.publish = send;
  await f.c.retryPending();
  await (f.c as any).runQueue();
  assert.equal(task.state, 'ready');
  assert.equal(f.calls(), 1);
  await f.c.stop();
});
test('reopening during interruption cannot clear a blocked or unauthorised upload', async () => {
  for (const state of ['needs_auth', 'blocked'] as const) {
    const f = await p3Harness();
    await writeFile(f.file, f.bytes);
    await f.c.reconcile();
    const task = Object.values(f.c.state.tasks)[0];
    task.state = state;
    const before = { ...task };
    f.c.transport.manifest = async () => {
      throw new GateError('transport_failed');
    };
    await assert.rejects(f.c.ensure(f.item), /transport_failed/);
    await (f.c as any).runQueue();
    assert.deepEqual(task, before);
    assert.equal(f.calls(), 0);
    await f.c.stop();
  }
});
test('10,000 settled attachments: idle reconciliation needs zero file probes, state writes or transfers', async (t) => {
  const f = await p3Harness();
  const items = new Map<string, any>();
  for (let n = 0; n < 10000; n++) {
    const item = { ...f.item, key: 'A' + String(n).padStart(7, '0'), id: n + 1 };
    items.set(item.key, item);
    const id = f.c.identity(item),
      key = identityKey(id);
    f.c.state.manifests[key] = { ...f.manifest, ...id };
    f.c.state.tasks[key] = {
      operationId: randomUUID(),
      userId: f.c.state.userId,
      profileId: f.c.config.profileId,
      state: 'ready',
      kind: 'upload',
      attachmentKey: item.key,
      groupId: '123',
    };
  }
  f.z.Items.getByLibraryAndKeyAsync = async (_: number, key: string) => items.get(key);
  f.z.Items.getAll = async () => items.values();
  let probes = 0,
    writes = 0,
    network = 0;
  f.h.IOUtils.exists = async () => {
    probes++;
    return true;
  };
  f.h.IOUtils.writeUTF8 = async () => {
    writes++;
  };
  f.c.transport.manifest = async () => {
    network++;
    return f.manifest;
  };
  const start = performance.now();
  await f.c.reconcile();
  await (f.c as any).runQueue();
  assert.equal(probes, 0);
  assert.equal(writes, 0);
  assert.equal(network, 0);
  assert.equal(f.calls(), 0);
  t.diagnostic(
    '10k synthetic settled records, one reconciliation plus idle run: ' +
      Math.round(performance.now() - start) +
      ' ms, zero I/O',
  );
  await f.c.stop();
});

test('idle timers sleep until the next scan, while notifications during a scan are never lost', async () => {
  const f = await p3Harness();
  let observer: any;
  f.z.Notifier.registerObserver = (o: any) => {
    observer = o;
    return 1;
  };
  await f.c.initialize();
  await f.c.reconcile();
  const c: any = f.c;
  assert.equal(c.nextQueueDelay(c.lastReconcile), 120000);
  await writeFile(f.file, f.bytes);
  const all = f.z.Items.getAll;
  f.z.Items.getAll = async () => {
    observer.notify('add', 'item', [f.item.id]);
    return [];
  };
  await f.c.reconcile();
  assert.equal(c.lastReconcile, 0);
  assert.equal(c.nextQueueDelay(), 1000);
  f.z.Items.getAll = all;
  await f.c.reconcile();
  const task = Object.values(f.c.state.tasks)[0];
  task.state = 'retry_wait';
  task.nextAttemptAt = c.lastReconcile + 23500;
  assert.equal(c.nextQueueDelay(c.lastReconcile), 23500);
  await f.c.stop();
});

test('cold-start retry loads the attachment and its parent asynchronously without selecting the group', async () => {
  const f = await p3Harness();
  f.c.config.autoUpload = false;
  f.c.transport.manifest = async () => {
    throw new GateError('transport_failed');
  };
  await assert.rejects(f.c.ensure(f.item), /transport_failed/);
  const task = Object.values(f.c.state.tasks)[0],
    op = task.operationId;
  let loaded = false,
    loads = 0;
  const parent = { key: 'PARENT01', deleted: false };
  f.item.parentItemID = 22;
  Object.defineProperty(f.item, 'parentItem', {
    get() {
      if (!loaded) throw Error('parent not in cache');
      return parent;
    },
  });
  f.z.Items.getByLibraryAndKey = () => {
    throw Error('synchronous lookup');
  };
  f.z.Items.getByLibraryAndKeyAsync = async () => {
    loads++;
    return f.item;
  };
  f.z.Items.getAsync = async (id: number) => {
    assert.equal(id, 22);
    loaded = true;
    return parent;
  };
  f.c.transport.manifest = async () => ({ ...f.manifest, parentItemKey: parent.key });
  task.nextAttemptAt = 0;
  await (f.c as any).runQueue();
  assert.ok(loaded && loads > 0);
  assert.equal(task.state, 'ready');
  assert.equal(task.operationId, op);
  assert.deepEqual(await readFile(f.file), f.bytes);
  await f.c.stop();
});
test('asynchronous item load cannot revive a cancelled task or send for a switched account', async () => {
  for (const event of ['cancel', 'switch']) {
    const f = await p3Harness();
    await writeFile(f.file, f.bytes);
    await f.c.reconcile();
    const task = Object.values(f.c.state.tasks)[0];
    f.z.Items.getByLibraryAndKeyAsync = async () => {
      if (event === 'cancel') await f.c.cancelTask(f.item);
      else f.setUser('20');
      return f.item;
    };
    if (event === 'switch') await assert.rejects((f.c as any).runQueue(), /account_changed/);
    else {
      await (f.c as any).runQueue();
      assert.equal(task.state, 'cancelled');
    }
    assert.equal(f.calls(), 0);
    assert.equal(task.userId, '10');
    await f.c.stop();
  }
});

test('coverage groups PDFs by paper, excludes trash, counts local copies once and stops on account change',async()=>{
  const f=await p3Harness();
  const c=f.c as any;
  f.z.Libraries={get:()=>f.item.library};
  const docs = ['ATTACH01','ATTACH02','ATTACH03','ATTACH04','ATTACH05'].map((attachmentKey,i)=>({
    ...f.manifest,attachmentKey,parentItemKey:i<2?'PARENT01':null,
    mimeType:i===4?'image/png':'application/pdf',
  }));
  f.z.Items.getByLibraryAndKeyAsync=async (_:any,key:string)=>({...f.item,key,deleted:key==='ATTACH04'});
  c.state.hints=Object.fromEntries(docs.map(m=>[identityKey(m),m]));
  f.h.IOUtils.stat=async()=>({type:'regular',size:f.manifest.sizeBytes});
  c.files.attachmentPath=async (item:any)=>item.key;
  f.h.IOUtils.exists=async (key:string)=>key!=='ATTACH03';
  assert.equal(await c.localCoverage('123'),'1/2/0');
  c.state.received={[identityKey(docs[1])]:true};
  assert.equal(await c.localCoverage('123'),'1/2/1');
  f.h.IOUtils.exists=async()=>false;
  assert.equal(await c.localCoverage('123'),'0/2/0');
  f.setUser('20');
  assert.equal(await c.localCoverage('123'),undefined);
  assert.equal(f.calls(),0);
  await c.stop();
});

test('a caught-up returning desktop reports aggregate coverage after its first handshake',async()=>{
  const f=await dailyHarness();
  const c=f.c as any;
  const key=c.config.storageNamespace+'/123';
  const cursor='1'.repeat(24)+'.8';
  c.state.publicationCursors={[key]:cursor};
  const sent:string[]=[];
  c.localCoverage=async()=>'2/5/1';
  c.transport.changes=async(group:string,since:string,coverage?:string)=>{
    assert.equal(group,'123');
    assert.equal(since,cursor);
    if(coverage)sent.push(coverage);
    c.transport.session={activityFeed:true,deviceStats:true,groups:[{groupId:'123',write:true}]};
    return {cursor,entries:[],more:false};
  };
  await c.refreshIndex();
  assert.deepEqual(sent,[]);
  assert.ok(c.indexAt<=Date.now()+2500);
  c.indexAt=0;
  await c.refreshIndex();
  assert.deepEqual(sent,['2/5/1']);
  assert.ok(c.indexAt>Date.now()+110000);
  c.indexAt=0;
  await c.refreshIndex();
  assert.deepEqual(sent,['2/5/1']);
  await c.stop();
});

test('publication hints do not prefetch, can skip one lookup and are promoted only after verification',async()=>{
  const f=await p3Harness();
  const cursor='a'.repeat(24)+'.1';
  (f.c.transport as any).changes=async()=>({entries:[f.manifest],more:false,cursor});
  let probes=0;
  f.c.transport.manifest=async()=>{probes++;return f.manifest};
  await (f.c as any).refreshIndex();
  const key=identityKey(f.c.identity(f.item));
  assert.equal(f.calls(),0);
  assert.equal(f.c.state.hints?.[key]?.sha256,f.manifest.sha256);
  assert.equal(f.c.state.manifests[key],undefined);
  assert.equal(f.c.state.publicationCursors?.['test-space/123'],cursor);
  await f.c.ensure(f.item);
  assert.equal(f.calls(),1);
  assert.equal(probes,0);
  assert.equal(f.c.state.hints?.[key],undefined);
  assert.equal(Object.keys(f.c.state.manifests).length,1);
  await f.c.ensure(f.item);
  assert.equal(f.calls(),1);
  await f.c.stop();
});
test('an offline index failure leaves the on-demand path available',async()=>{
  const f=await p3Harness();
  (f.c.transport as any).changes=async()=>{throw new GateError('transport_failed')};
  await (f.c as any).refreshIndex();
  assert.equal(f.c.state.publicationCursors,undefined);
  await f.c.ensure(f.item);
  assert.equal(f.calls(),1);
  await f.c.stop();
});
test('account switch or pause during index fetch discards the page',async()=>{
  for(const event of ['switch','pause']){
    const f=await p3Harness();
    (f.c.transport as any).changes=async()=>{
      if(event==='switch')f.setUser('20');else f.c.state.paused=true;
      return {entries:[f.manifest],more:false,cursor:'b'.repeat(24)+'.1'};
    };
    await (f.c as any).refreshIndex();
    assert.equal(f.c.state.hints,undefined);
    assert.equal(f.c.state.publicationCursors,undefined);
    await f.c.stop();
  }
});
test('a rejected transfer does not promote an index hint to a local file grant',async()=>{
  const f=await p3Harness();
  const key=identityKey(f.c.identity(f.item));
  f.c.state.hints={[key]:f.manifest};
  f.c.transport.download=async()=>{throw new GateError('permission_denied')};
  await assert.rejects(f.c.ensure(f.item),/permission_denied/);
  assert.equal(f.c.state.manifests[key],undefined);
  assert.equal(f.moves(),0);
  await f.c.stop();
});

// Default desktop integration. IDs here are library-local, not group IDs.
async function dailyHarness() {
  const f = await harness(),
    { c, z, h } = f;
  c.config.daily = true;
  z.Libraries = {
    get: (id: number) => ({ libraryType: id === 1 ? 'user' : 'group', name: 'library-' + id }),
  };
  z.Groups.getGroupIDFromLibraryID = (id: number) => (id === 2 ? 123 : id === 3 ? 456 : false);
  z.Groups.getLibraryIDFromGroupID = (id: number) => (id === 123 ? 2 : 3);
  z.Notes = { ensureEmbeddedImagesAreAvailable: async () => true };
  z.Sync.Runner.downloadFile = async (i: any, cb: any) => [i, cb];
  z.Sync.Storage.Local.getEnabledForLibrary = (id: number, extra: any) => 'native-' + id + '-' + extra;
  z.Sync.Storage.Mode.ZFS.prototype.uploadFile = async (...args: any[]) => args;
  z.Sync.Storage.Mode.ZFS.prototype.downloadFile = async (...args: any[]) => args;
  z.Prefs.set('sync.storage.groups.enabled', true);
  const changes: string[] = [];
  z.Prefs.set = (key: string) => changes.push(key);
  h.Services.prefs.addObserver = () => assert.fail('daily mode observed global sync');
  return { ...f, changes };
}
test('daily integration is per-account and per-group with no global preference writes', async () => {
  const f = await dailyHarness(),
    { c, z, item, changes } = f;
  const local = z.Sync.Storage.Local,
    proto = z.Sync.Storage.Mode.ZFS.prototype;
  const original = local.getEnabledForLibrary;
  await c.initialize();
  assert.equal(local.getEnabledForLibrary(2), false);
  for (const id of [1, 3]) {
    assert.equal(local.getEnabledForLibrary(id, 9), 'native-' + id + '-9');
    assert(!c.managed({ ...item, libraryID: id }));
    for (const method of ['downloadFile', 'uploadFile']) {
      const req = { libraryID: id, name: id + '/SOMEITEM' };
      assert.deepEqual(await proto[method](req, 42), [req, 42]);
      await assert.rejects(proto[method]({ name: '2/SOMEITEM' }), /official_group_transfer_blocked/);
    }
    assert.deepEqual(await z.Sync.Runner.downloadFile({ libraryID: id }, 9), [{ libraryID: id }, 9]);
  }
  assert.equal(c.managed(item), true);
  f.setUser('77');
  assert(!c.managed(item));
  assert.equal(local.getEnabledForLibrary(2, 1), 'native-2-1');
  await c.stop();
  assert.equal(local.getEnabledForLibrary, original);
  assert.deepEqual(changes, []);
});
test('later extensions retain their wrappers on shutdown and call through to the earlier owner', async () => {
  const { c, z } = await dailyHarness();
  await c.initialize();
  const local = z.Sync.Storage.Local,
    old = local.getEnabledForLibrary;
  const later = (id: number) => old(id, 17);
  local.getEnabledForLibrary = later;
  assert.equal(later(2), false);
  await c.stop();
  assert.equal(local.getEnabledForLibrary, later);
  assert.equal(later(2), 'native-2-17');
});
test('daily mode downloads missing images in the note only for the selected group', async () => {
  const { c, z, item, changes } = await dailyHarness();
  const image = {
    ...item,
    isPDFAttachment: () => false,
    attachmentContentType: 'image/png',
    getFilePathAsync: async () => false,
  };
  let fetched = 0;
  z.Items.get = () => [image];
  c.ensure = async () => {
    fetched++;
    return 'fixture.png';
  };
  await c.initialize();
  for (const libraryID of [1, 3, 2])
    assert(await z.Notes.ensureEmbeddedImagesAreAvailable({ libraryID, getAttachments: () => [1] }));
  assert.equal(fetched, 1);
  await z.Sync.Runner.downloadFile(image);
  assert.equal(fetched, 2);
  await c.stop();
  assert.deepEqual(changes, []);
});
test('unconfigured daily profile gets onboarding only, no library guards or storage edits', async () => {
  const { z, h, changes } = await dailyHarness();
  z.Profile = { dir: '/fake' };
  z.DataDirectory = { dir: '/fake-data' };
  z.version = '10.0.11';
  h.Services.appinfo = { OS: 'Darwin', appBuildID: '20261216160235' };
  const local = z.Sync.Storage.Local,
    fn = local.getEnabledForLibrary;
  const module = await start(h);
  assert.equal(typeof (module as any).connect, 'function');
  await module?.stop();
  assert.equal(local.getEnabledForLibrary, fn);
  assert.deepEqual(changes, []);
});
test('daily profile checks attachment MIME and leaves local unpublished material usable', async () => {
  const { c, item, file, bytes } = await dailyHarness();
  await c.initialize();
  await writeFile(file, bytes);
  assert.equal(await c.ensure(item), file);
  assert.equal(Object.keys(c.state.tasks).length, 0);
  for (const contentType of ['text/html', 'image/png', 'image/jpeg', 'image/gif', 'image/webp']) {
    const x = { ...item, isPDFAttachment: () => false, attachmentContentType: contentType };
    assert(c.managed(x));
    assert(!c.managed({ ...x, isStoredFileAttachment: () => false }));
  }
  assert(
    !c.managed({ ...item, isPDFAttachment: () => false, attachmentContentType: 'application/octet-stream' }),
  );
  await c.stop();
});
test('daily mode verifies upstream MIME before a manual attachment upload', async () => {
  const { c, item, file, bytes } = await dailyHarness();
  await c.initialize();
  await writeFile(file, bytes);
  const metadata = c.transport.metadata.bind(c.transport);
  c.transport.metadata = async (i) => ({ ...(await metadata(i)), mimeType: 'text/html' });
  c.transport.publish = async () => assert.fail('wrong type must not be sent');
  await assert.rejects(c.publish(item), /invalid_metadata/);
  await c.stop();
});
test('manual snapshot publishing checks siblings and preserves the native file', async () => {
  const { c, h, item, file, manifest } = await dailyHarness();
  await c.initialize();
  const bytes = Buffer.from('<!DOCTYPE html><html>test</html>');
  item.isPDFAttachment = () => false;
  item.attachmentContentType = 'text/html';
  h.PathUtils.filename = path.basename;
  await writeFile(file, bytes);
  h.IOUtils.getChildren = async () => [file, file + '.images'];
  await assert.rejects(c.publish(item), /snapshot_multiple/);
  h.IOUtils.getChildren = async () => [file, path.join(path.dirname(file), '.zotero-ft-cache')];
  const metadata = c.transport.metadata.bind(c.transport);
  c.transport.metadata = async (i) => ({ ...(await metadata(i)), mimeType: 'text/html' });
  let uploads = 0;
  c.transport.publish = async (_id, snapshot, m) => {
    assert.equal(m.mimeType, 'text/html');
    assert(snapshot.endsWith('.bin'));
    assert.deepEqual(await readFile(snapshot), bytes);
    uploads++;
    return { ...manifest, ...m };
  };
  await c.publish(item);
  await c.publish(item);
  assert.deepEqual(await readFile(file), bytes);
  assert.equal(uploads, 1);
  await c.stop();
});
test('daily mode preserves personal exports while rejecting an alias to a shared PDF', async () => {
  const { c, z, item } = await dailyHarness();
  const personal = { ...item, libraryID: 1 };
  const directory = { path: '/storage' };
  z.getStorageDirectory = () => directory;
  z.Items.getAsync = async () => personal;
  z.Items.getAll = async () => [item];
  item.getFilePath = () => '/storage/ATTACH01/paper.pdf';
  z.File = {
    pathToFile: (name: string) => ({
      path: name,
      parent: { parent: { equals: (d: any) => name.startsWith(d.path + '/') } },
      equals: (other: any) => other.path === name,
    }),
  };
  c.files.canonicalPath = async (p) => (p === '/alias.pdf' ? item.getFilePath() : p);
  z.PDFWorker.export = async (...args: any[]) => args;
  await c.initialize();
  const args = [2, '/exports/paper.pdf', false, undefined, false, 'other-extension'];
  assert.deepEqual(await z.PDFWorker.export(...args), args);
  await assert.rejects(z.PDFWorker.export(2, '/alias.pdf'), /immutable_pdf/);
  await c.stop();
});
test('reading a local copy never acknowledges a pending manual upload', async () => {
  const { c, file, item, bytes } = await dailyHarness();
  await c.initialize();
  await writeFile(file, bytes);
  item.synced = false;
  await assert.rejects(c.publish(item), /waiting_metadata/);
  const task = Object.values(c.state.tasks)[0];
  assert.equal(task.kind, 'upload');
  assert.equal(await c.ensure(item), file);
  assert.equal(task.state, 'waiting_metadata');
  assert.equal(task.kind, 'upload');
  await c.stop();
});
test('daily manual PDF publication accepts the service default and preserves the attachment key', async () => {
  const { c, file, item, bytes, manifest } = await dailyHarness();
  await c.initialize();
  await writeFile(file, bytes);
  let sent = 0;
  c.transport.publish = async (id, snapshot, m, _op, check) => {
    check?.();
    assert.deepEqual(id, c.identity(item));
    assert.deepEqual(m, manifest);
    assert.deepEqual(await readFile(snapshot), bytes);
    sent++;
    return manifest;
  };
  assert.deepEqual(await c.publish(item), manifest);
  assert.equal(sent, 1);
  assert.deepEqual(c.state.manifests[identityKey(manifest)], manifest);
  assert.equal(Object.values(c.state.tasks)[0].state, 'ready');
  await c.stop();
});
test('missing upstream MIME can never authorize a non-PDF attachment', async () => {
  const { c, item, file } = await dailyHarness();
  await c.initialize();
  item.isPDFAttachment = () => false;
  item.attachmentContentType = 'image/png';
  await writeFile(file, Buffer.from('89504e470d0a1a0a', 'hex'));
  c.transport.publish = async () => assert.fail('untyped image must not be sent');
  await assert.rejects(c.publish(item), /invalid_metadata/);
  await c.stop();
});
async function newDevice() {
  const f = await dailyHarness(),
    { c, z, h, item, file, bytes } = f;
  // The older fixture flips daily after construction. Match the daily journal
  // location selected by the actual controller constructor for snapshot tests.
  (c as any).stateDir = path.join(f.root, 'paperbridge-' + c.config.profileId);
  (c as any).statePath = path.join((c as any).stateDir, 'state.json');
  let observer: any;
  h.setTimeout = () => 0;
  z.Notifier.registerObserver = (o: any) => {
    observer = o;
    return 1;
  };
  z.Items.get = () => item;
  z.Items.getByLibraryAndKeyAsync = async () => item;
  z.Items.getAll = () => assert.fail('must not scan history');
  item.isAnnotation = () => false;
  item.synced = false;
  item.version = 0;
  item.getFilePath = () => file;
  await writeFile(file, bytes);
  const m: any = {
    role: 'member',
    groupId: '123',
    deviceId: randomUUID(),
    policy: {
      mode: 'all',
      maxBytes: 4096,
      retry: true,
      generation: randomUUID(),
      revision: randomUUID(),
      enabledAt: Date.now() - 1000,
    },
  };
  c.transport.session = { membership: m, groups: [{ groupId: '123', write: true }] };
  c.transport.validateConnection = async () => {};
  c.transport.changes = async () => undefined;
  let sends = 0;
  c.transport.publish = async (_i, _s, manifest, _o, check, gen) => {
    check();
    assert.equal(gen, m.policy.generation);
    sends++;
    return manifest;
  };
  await c.initialize();
  const add = async (extra: any = {}) => {
    const env: any = { isNew: true, options: {}, notifierData: {}, ...extra };
    await z.Item.prototype._saveData.call(item, env);
    await observer.notify('add', 'item', [1], { 1: env.notifierData });
  };
  const sync = () => {
    item.synced = true;
    item.version = 1;
  };
  const run = () => (c as any).runQueue();
  return { ...f, add, sync, run, m, sends: () => sends, notify: observer.notify };
}
test('daily auto uses only local committed new events, waits for metadata and deduplicates', async () => {
  const f = await newDevice(),
    { c, item, run, add, m } = f;
  await run();
  await f.notify('add', 'item', [1], {});
  await f.notify('modify', 'item', [1], { 1: { paperBridgeLocalAdd: c.localAddMarker } });
  assert.deepEqual(c.state.tasks, {});
  await add();
  await add();
  const [task] = Object.values(c.state.tasks);
  assert.equal(task.auto.generation, m.policy.generation);
  await run();
  assert.equal(f.sends(), 0);
  assert.equal(task.error, 'waiting_metadata');
  f.sync();
  task.nextAttemptAt = 0;
  await run();
  assert.equal(f.sends(), 1);
  assert.equal(task.state, 'ready');
  await add();
  await run();
  assert.equal(f.sends(), 1);
  assert.equal(Object.keys(c.state.tasks).length, 1);
  await c.stop();
});
test('daily ignores received items, previous rows, linked files, other libraries, reader and disabled modes', async () => {
  const f = await newDevice(),
    { add, c, z, item, m } = f;
  await add({ isNew: false });
  await add({ options: { skipNotifier: true } });
  item.version = 2;
  item.synced = true;
  await add();
  item.version = 0;
  item.synced = false;
  item.attachmentSyncedHash = 'a'.repeat(32);
  await add();
  item.attachmentSyncedHash = null;
  item.isStoredFileAttachment = () => false;
  await add();
  item.isStoredFileAttachment = () => true;
  for (const id of [1, 3]) {
    item.libraryID = id;
    await add();
  }
  item.libraryID = 2;
  m.role = 'reader';
  await add();
  m.role = 'member';
  m.policy.mode = 'manual';
  await add();
  m.policy.mode = 'pdf';
  item.isPDFAttachment = () => false;
  item.attachmentContentType = 'image/png';
  await add();
  m.policy.mode = 'all';
  item.deleted = true;
  await add();
  item.deleted = false;
  item.save = async (options: any) =>
    z.Item.prototype._saveData.call(item, { options, isNew: true, notifierData: {} });
  await z.Sync.Data.Local._saveObjectFromJSON(item, {}, { notifierQueue: {} });
  await f.run();
  assert.deepEqual(c.state.tasks, {});
  await c.stop();
});
test('policy change does not revive old work and manual publishing remains explicit', async () => {
  const f = await newDevice(),
    { add, c, item, m } = f;
  await add();
  f.sync();
  const task = Object.values(c.state.tasks)[0];
  m.policy.generation = randomUUID();
  await f.run();
  assert.equal(f.sends(), 0);
  assert.equal(task.error, 'policy_changed');
  assert.equal(task.state, 'blocked');
  m.policy.mode = 'manual';
  c.transport.publish = async (_i, _s, manifest, _o, check, g) => {
    check();
    assert.equal(g, undefined);
    return manifest;
  };
  await c.publish(item);
  assert.equal(task.state, 'ready');
  assert(!task.auto);
  await c.stop();
});
test('auto tasks stop when size or retry policy forbids transfer, survive restart validation', async () => {
  const { validateState } = await import('../plugin/src/state.ts');
  for (const scenario of ['size', 'retry', 'delete', 'reader', 'unknown', 'offline']) {
    const f = await newDevice(),
      { add, c, item, m } = f;
    if (scenario === 'retry') m.policy.retry = false;
    if (scenario === 'unknown') delete (c.transport as any).session;
    await add();
    f.sync();
    const task = Object.values(c.state.tasks)[0];
    assert.equal(
      validateState(JSON.parse(JSON.stringify(c.state)), c.config, path).tasks[identityKey(f.manifest)].auto
        ?.generation,
      task.auto?.generation,
    );
    if (scenario === 'size') m.policy.maxBytes = 8;
    if (scenario === 'delete') item.deleted = true;
    if (scenario === 'reader') m.role = 'reader';
    if (scenario === 'offline' || scenario === 'retry')
      c.transport.validateConnection = async () => {
        throw new GateError('transport_failed');
      };
    await f.run();
    assert.equal(f.sends(), 0);
    assert.equal(
      task.state,
      scenario === 'offline'
        ? 'retry_wait'
        : scenario === 'delete'
          ? 'cancelled'
          : scenario === 'reader'
            ? 'needs_auth'
            : 'blocked',
      scenario,
    );
    await c.stop();
  }
});
test('a failed download after automatic publication leaves a reloadable download task', async () => {
  const { validateState } = await import('../plugin/src/state.ts');
  const f = await newDevice();
  await f.add();
  f.sync();
  await f.run();
  await unlink(f.file);
  f.c.transport.download = async () => {
    throw new GateError('transport_failed');
  };
  await assert.rejects(f.c.ensure(f.item), /transport_failed/);
  const restored = validateState(JSON.parse(JSON.stringify(f.c.state)), f.c.config, path);
  const task = restored.tasks[identityKey(f.manifest)];
  assert.equal(task.kind, 'download');
  assert.equal(task.auto, undefined);
  assert.equal(f.sends(), 1);
  await f.c.stop();
});

async function packedDevice(count: number) {
  const f = await newDevice();
  const { c, z, item, file } = f;
  const items = new Map();
  c.transport.session.smallPacks = true;
  z.Items.getByLibraryAndKeyAsync = async (_id: number, key: string) => items.get(key);
  for (let i = 0; i < count; i++) {
    item.key = 'FILE' + String(i).padStart(4, '0');
    await f.add();
    items.set(item.key, { ...item, id: i + 1, synced: true, version: 1, getFilePath: () => file });
  }
  const packs: string[][] = [];
  c.transport.publishPack = async (entries, generation, before) => {
    before();
    assert.equal(generation, f.m.policy.generation);
    packs.push(entries.map(e => e.operationId));
    return entries.map(e => e.manifest);
  };
  return { ...f, items, packs };
}

test('small automatic uploads partition into multiple packs, one file uses legacy transport', async () => {
  const f = await packedDevice(17);
  f.c.transport.metadata = async i => ({ key: i.attachmentKey, version: 1, parentItemKey: null, hasOfficialFile: false });
  await f.run();
  assert.deepEqual(f.packs.map(g => g.length), [8, 8]);
  assert.equal(f.sends(), 1);
  assert.equal(Object.keys(f.c.state.manifests).length, 17);
  await f.c.stop();
});
test('transport loss preserves all pack IDs, retries once and validates restart state', async () => {
  const f = await packedDevice(3);
  const send = f.c.transport.publishPack;
  let saved;
  f.c.transport.publishPack = async (entries) => {
    saved = entries.map(e => e.operationId);
    throw new GateError('transport_failed');
  };
  await f.run();
  const {validateState} = await import('../plugin/src/state.ts');
  const state = validateState(structuredClone(f.c.state), f.c.config, f.h.PathUtils);
  for (const t of Object.values(state.tasks)) {
    assert.equal(t.state, 'retry_wait');
    assert.equal(t.pack, saved.join(','));
    t.nextAttemptAt = 0;
  }
  f.c.state = state;
  f.c.transport.publishPack = send;
  await f.run();
  assert.deepEqual(f.packs,[saved]);
  assert.equal(f.sends(),0);
  assert.ok(Object.values(state.tasks).every(t => t.state === 'ready' && !t.pack));
  await f.c.stop();
});
test('disabled capability falls back per attachment', async () => {
  const f = await packedDevice(3);
  delete f.c.transport.session.smallPacks;
  await f.run();
  assert.equal(f.sends(),3);
  assert.equal(f.packs.length,0);
  await f.c.stop();
});
test('a stale pack policy stops all members without individual fallback', async () => {
  const f = await packedDevice(3);
  f.c.transport.publishPack = async () => { throw new GateError('policy_changed'); };
  await f.run();
  assert.ok(Object.values(f.c.state.tasks).every(t => t.state === 'blocked'));
  assert.equal(f.sends(),0);
  await f.c.stop();
});

test('staggered metadata waits coalesce after sync without shortening server backoff', async () => {
  const f = await packedDevice(9);
  const tasks = Object.values(f.c.state.tasks);
  const later = Date.now() + 8000;
  for (const t of tasks.slice(3)) t.nextAttemptAt = later;
  tasks[8].state = 'retry_wait';
  tasks[8].error = 'authorization_backoff';
  await f.run();
  assert.deepEqual(f.packs.map(g => g.length),[8]);
  assert.equal(tasks[8].state,'retry_wait');
  assert.equal(tasks[8].nextAttemptAt,later);
  assert.equal(f.sends(),0);
  await f.c.stop();
});

test('sync finish wakes only automatic metadata waits, including an empty library list', async () => {
  const f = await packedDevice(3);
  const [a, b, busy] = Object.values(f.c.state.tasks);
  const later = Date.now() + 8000;
  for (const task of [a, b, busy]) task.nextAttemptAt = later;
  busy.state = 'retry_wait';
  busy.error = 'authorization_backoff';
  await f.notify('start', 'sync', []);
  assert.equal(a.nextAttemptAt, later);
  await f.notify('finish', 'sync', []);
  assert.equal(a.nextAttemptAt, 0);
  assert.equal(b.nextAttemptAt, 0);
  await f.run();
  assert.deepEqual(f.packs, [[a.operationId, b.operationId]]);
  assert.equal(busy.nextAttemptAt, later);
  assert.equal(busy.state, 'retry_wait');
  assert.equal(f.sends(), 0);
  await f.c.stop();
});

test('a sync notification alone cannot publish an unsynced item or a paused job', async () => {
  const f = await newDevice();
  await f.add();
  await f.run();
  const [task] = Object.values(f.c.state.tasks);
  await f.notify('finish', 'sync', [1]);
  await f.run();
  assert.equal(f.sends(), 0);
  assert.equal(task.state, 'waiting_metadata');
  const deadline = task.nextAttemptAt;
  f.c.state.paused = true;
  f.sync();
  await f.notify('finish', 'sync', []);
  assert.equal(task.nextAttemptAt, deadline);
  assert.equal(f.sends(), 0);
  await f.c.stop();
});

test('failed index persistence cannot advance the next device acknowledgement',async()=>{
  const f=await p3Harness();
  const prior='b'.repeat(24)+'.1', next='b'.repeat(24)+'.2';
  f.c.state.publicationCursors={'test-space/123':prior};
  const incoming:string[]=[];
  (f.c.transport as any).changes=async(_:string,cursor:string)=>{
    incoming.push(cursor);
    return {entries:[f.manifest],more:false,cursor:next};
  };
  const save=f.c.save.bind(f.c);
  f.c.save=async()=>{throw Error('local storage unavailable');};
  await (f.c as any).refreshIndex();
  assert.equal(f.c.state.publicationCursors['test-space/123'],prior);
  f.c.save=save;
  (f.c as any).indexAt=0;
  await (f.c as any).refreshIndex();
  assert.deepEqual(incoming,[prior,prior]);
  assert.equal(f.c.state.publicationCursors['test-space/123'],next);
  await f.c.stop();
});

test('overlapping reader and preview opens share one transfer, with no retained success or failure',async()=>{
  const f=await p3Harness();
  let n=0;
  const download=f.c.transport.download;
  f.c.transport.download=async(...args:any[])=>{
    if(++n===1) throw new GateError('transport_failed');
    return (download as any)(...args);
  };
  const opens=()=>Promise.allSettled([f.c.ensure(f.item),f.c.ensure(f.item)]);
  assert.deepEqual((await opens()).map(r=>r.status),['rejected','rejected']);
  assert.equal(n,1);
  assert.deepEqual((await opens()).map(r=>r.status),['fulfilled','fulfilled']);
  assert.equal(n,2);
  assert.equal(f.calls(),1);
  await writeFile(f.file,'changed');
  await assert.rejects(f.c.ensure(f.item));
  await f.c.stop();
});

test('required update keeps verified local papers readable and retains the retry queue',async()=>{
  const {c,item,file,bytes,manifest,z}=await dailyHarness();
  const host=c.h;
  host.setTimeout=(()=>0) as any;
  const key=identityKey(c.identity(item));
  c.state.hints={[key]:manifest};
  await writeFile(file,bytes);
  await c.initialize();
  try {
    (c.transport as any).recordUpdate({kind:'required',minimum:'0.19.1'});
    const counts=JSON.stringify(c.state.tasks);
    assert.equal(await c.ensure(item),file);
    assert.equal(JSON.stringify(c.state.tasks),counts);
    assert.equal(z.Sync.Storage.Local.getEnabledForLibrary(item.libraryID),false);
    assert.throws(()=>c.writable(item),/update_required/);
    assert.match(c.statusText(),/0\.19\.1/);
    await unlink(file);
    c.transport.download=async()=>{throw new GateError('update_required',300000);};
    await assert.rejects(c.ensure(item),/update_required/);
    assert.equal(c.state.tasks[key].kind,'download');
    assert.equal(c.state.tasks[key].state,'retry_wait');
    const job=c.state.tasks[key].operationId;
    await (c as any).runQueue();
    assert.equal(job,c.state.tasks[key].operationId);
  } finally {await c.stop();}
});

async function repairDevice() {
  const f=await newDevice(),{c,z,h,item,m}=f;
  f.sync();
  const clock=Math.floor(Date.now()/1000);
  m.policy.enabledAt=clock*1000-5000;
  const row={id:item.id,attachment:item.key,parent:null,version:1,synced:1,mime:'application/pdf',creator:10,added:clock,official:0};
  const gap={key:item.key,parent:null,version:1,mimeType:'application/pdf',creator:'10',added:clock*1000};
  const client=c.transport as any;
  client.session.gapCheck=true;
  item.createdByUserID=10;item.getField=()=> 'Same title';item.attachmentFilename='same-file.pdf';
  z.DB={queryAsync:async (sql:string,args:any[])=>{
    assert.match(sql,/libraryID=\?/);assert.match(sql,/deletedItems/);assert.match(sql,/LIMIT 128/);
    assert.equal(args[0],2);return [row];
  }};
  h.IOUtils.stat=async (name:string)=>({type:'regular',size:(await stat(name)).size});
  let probes=0;
  client.gaps=async(group:string,keys:string[],purpose:string)=>{
    assert.equal(group,'123');assert.deepEqual(keys,[item.key]);probes++;
    return {examined:1,unavailable:0,generation:m.policy.generation,
      items:[{...gap,...(purpose==='admin'?{name:'Group Author',official:false}:{})}]};
  };
  return {...f,client,gap,row,probes:()=>probes};
}
test('daily startup repairs a synchronized local gap, persists its exact version and publishes only once',async()=>{
  const f=await repairDevice(),{c,client}=f;
  const orig=client.publish;
  client.publish=async (...args:any[])=>{
    assert.equal(args[6],1);assert.equal(args[5],f.m.policy.generation);
    const saved=JSON.parse(await readFile((c as any).statePath,'utf8'));
    assert.equal(saved.tasks[identityKey(f.manifest)].repairVersion,1);
    return orig(...args);
  };
  await f.run();
  const t=c.state.tasks[identityKey(f.manifest)];
  assert.equal(t.state,'ready');assert.equal(t.repairVersion,undefined);assert.equal(f.sends(),1);
  await f.notify('finish','sync',[],{});await f.run();
  assert.equal(f.sends(),1);assert.equal(f.probes(),1);
  assert.doesNotThrow(()=>validateState(JSON.parse(JSON.stringify(c.state)),c.config,path));
  await c.stop();
});
test('repair after sync does not require an original add event; offline failures keep the same snapshot',async()=>{
  const f=await repairDevice(),{c,client}=f;
  const lookup=client.gaps;
  client.gaps=async()=>{throw new GateError('service_busy');};
  await f.run();assert.deepEqual(c.state.tasks,{});
  client.gaps=lookup;
  const publish=client.publish;
  client.publish=async()=>{throw new GateError('transport_failed');};
  await f.notify('finish','sync',[],{});await f.run();
  const t=c.state.tasks[identityKey(f.manifest)];
  assert.equal(t.state,'retry_wait');assert.equal(t.kind,'upload');
  const op=t.operationId,snapshot=t.snapshot;
  assert(snapshot);assert.equal(t.repairVersion,1);
  t.nextAttemptAt=0;client.publish=publish;await f.run();
  assert.equal(t.state,'ready');assert.equal(t.operationId,op);assert.equal(t.snapshot,snapshot);
  assert.equal(f.probes(),1);assert.equal(f.sends(),1);
  await c.stop();
});
test('historical, incoming, linked, missing and unsafe attachment rows never start repairs',async()=>{
  for (const mutate of [
    (f:any)=>f.row.creator=11,(f:any)=>f.row.official=1,(f:any)=>f.row.added-=10,
    (f:any)=>f.m.policy.mode='manual',(f:any)=>f.m.role='reader',(f:any)=>f.client.session.groups[0].write=false,
    (f:any)=>f.item.synced=false,(f:any)=>f.gap.creator='11',(f:any)=>f.item.createdByUserID=11,
    (f:any)=>f.gap.parent='OTHERKEY',(f:any)=>f.gap.added=1,(f:any)=>f.gap.version=2,
    (f:any)=>f.item.isStoredFileAttachment=()=>false,(f:any)=>f.item.libraryID=3,
    (f:any)=>f.item.attachmentSyncedHash='a'.repeat(32),(f:any)=>f.item.deleted=true,
    (f:any)=>f.item.library.filesEditable=false,(f:any)=>f.c.state.paused=true,
    (f:any)=>f.z.Sync.Runner.syncInProgress=true,(f:any)=>f.c.files.attachmentPath=async()=>{throw new GateError('path_escape');},
    (f:any)=>unlink(f.file),(f:any)=>f.c.state.received={[identityKey(f.manifest)]:true},
    (f:any)=>f.c.state.hints={[identityKey(f.manifest)]:f.manifest},(f:any)=>f.client.session.gapCheck=false,
  ]) {
    const f=await repairDevice();await mutate(f);await f.run();
    assert.equal(f.sends(),0);assert.deepEqual(f.c.state.tasks,{});
    await f.c.stop();
  }
});
test('a repair never repurposes a pending download, canceled publication or conflict',async()=>{
  for(const state of ['cancelled','waiting_metadata','blocked','conflict','needs_auth']) {
    const f=await repairDevice(),{c,item}=f;
    const known=(c as any).taskFor(item,state==='waiting_metadata'?'download':'upload');
    known.state=state;known.nextAttemptAt=Date.now()+30000;
    const before=JSON.stringify(known);await f.run();
    assert.equal(JSON.stringify(known),before);assert.equal(f.probes(),0);assert.equal(f.sends(),0);
    await c.stop();
  }
});
test('shutdown, deletion, policy or account change during lookup cannot start an upload',async()=>{
  for(const mutate of [(f:any)=>f.setUser('11'),(f:any)=>f.m.role='reader',
      (f:any)=>f.c.state.paused=true,(f:any)=>f.item.deleted=true,
      (f:any)=>f.m.policy={...f.m.policy,revision:randomUUID()},(f:any)=>f.c.stop()]) {
    const f=await repairDevice(),original=f.client.gaps;
    f.client.gaps=async (...args:any[])=>{const value=await original(...args);await mutate(f);return value;};
    await f.run();
    assert.equal(f.sends(),0);assert.deepEqual(f.c.state.tasks,{});
    await f.c.stop();
  }
});
test('repair retries block changed versions, cannot be packed, and require a live capable server',async()=>{
  for(const mutate of [(f:any)=>f.item.version=2,(f:any)=>f.client.session.gapCheck=false,
      (f:any)=>f.item.createdByUserID=11,(f:any)=>f.item.attachmentSyncedHash='changed']) {
    const f=await repairDevice();
    await (f.c as any).repairMissing();
    const t=f.c.state.tasks[identityKey(f.manifest)];
    assert.equal(t.repairVersion,1);assert(t.singleOnly);
    let saved=JSON.parse(JSON.stringify(f.c.state));
    saved.tasks[identityKey(f.manifest)].singleOnly=false;
    assert.throws(()=>validateState(saved,f.c.config,path),/invalid_state/);
    mutate(f);await f.run();assert.equal(t.state,'blocked');assert.equal(t.error,'repair_changed');
    assert.equal(f.sends(),0);await f.c.stop();
  }
});
test('administrator comparison needs no local file or upload task and protects revoked views',async()=>{
  const f=await repairDevice(),{c,m,client}=f;
  await unlink(f.file);
  await assert.rejects(c.unpublished(0,()=>true),/permission_denied/);
  m.role='admin';
  const page=await c.unpublished(0,()=>true);
  assert.equal(page.items.length,1);
  assert.equal(page.items[0].filename,'same-file.pdf');
  assert.equal(page.items[0].name,'Group Author');assert.equal(page.items[0].creator,'10');
  assert.deepEqual(c.state.tasks,{});
  const original=client.gaps;
  client.gaps=async(...args:any[])=>{const data=await original(...args);m.role='member';return data;};
  await assert.rejects(c.unpublished(0,()=>true),/permission_denied/);
  assert.deepEqual(c.state.tasks,{});await c.stop();
});

test('an unchanged feed can report new metadata and later a local PDF without sending any identifiers',async()=>{
  const f=await newDevice(),c=f.c as any;
  try {
    const client=c.transport,scope=c.config.storageNamespace+'/123';
    const cursor='a'.repeat(24)+'.8',seen:string[]=[];
    f.sync();
    c.state.publicationCursors={[scope]:cursor};
    c.state.hints={[identityKey(f.manifest)]:f.manifest};
    c.state.manifests={};
    client.session.activityFeed=true;
    client.changes=async(group:string,pos:string,counts:string)=>{
      assert.equal(group,'123');assert.equal(pos,cursor);
      if(counts)seen.push(counts);
      return {cursor,entries:[],more:false};
    };
    let hasItem=false,hasFile=false;
    f.z.Items.getByLibraryAndKeyAsync=async()=>hasItem?f.item:false;
    c.files.attachmentPath=async()=>f.file;
    f.h.IOUtils.exists=async()=>hasFile;
    f.h.IOUtils.stat=async()=>({type:'regular',size:f.manifest.sizeBytes});
    c.indexAt=0;
    await c.refreshIndex();
    assert.deepEqual(seen,['0/0/0']);
    const later=c.indexAt;
    await f.notify('finish','sync',[1],{});
    assert.equal(c.indexAt,later);
    hasItem=true;
    await f.notify('finish','sync',[2],{});
    assert.ok(c.indexAt<=Date.now()+15000);
    c.indexAt=0;await c.refreshIndex();
    assert.deepEqual(seen,['0/0/0','0/1/0']);
    hasFile=true;c.state.received={[identityKey(f.manifest)]:true};
    await f.notify('finish','sync',[],{});
    c.indexAt=0;await c.refreshIndex();
    assert.deepEqual(seen,['0/0/0','0/1/0','1/1/1']);
    assert.equal(f.sends(),0);
    assert.equal(c.state.publicationCursors[scope],cursor);
  }finally{await c.stop();}
});
test('Zotero finish during the report re-arms coverage but never overrides backoff or pause',async()=>{
  const f=await newDevice(),c=f.c as any;
  try {
    const cursor='b'.repeat(24)+'.1';
    c.state.publicationCursors={[c.config.storageNamespace+'/123']:cursor};
    c.transport.session.activityFeed=true;
    c.localCoverage=async()=>'0/0/0';
    c.transport.changes=async()=>{
      await f.notify('finish','sync',[],{});
      return {cursor,entries:[],more:false};
    };
    c.indexAt=0;await c.refreshIndex();
    assert.equal(c.countAfter,0);
    assert.ok(c.indexAt<=Date.now()+3000);
    c.indexError='authorization_backoff';
    const later=c.indexAt=Date.now()+90000;
    await f.notify('finish','sync',[],{});assert.equal(c.indexAt,later);
    c.indexError='';c.state.paused=true;
    await f.notify('finish','sync',[],{});assert.equal(c.indexAt,later);
    assert.equal(f.sends(),0);
  }finally{await c.stop();}
});

test('a compatible future build runs with the real scope boundary, an absent hook fails before disk or network',async t=>{
  const f=await dailyHarness();
  t.after(()=>import('node:fs/promises').then(fs=>fs.rm(f.root,{recursive:true,force:true})));
  const {h,z,changes}=f;
  z.Profile={dir:'/fake'};
  z.DataDirectory={dir:f.root};
  z.version='11.2.4';
  h.Services.appinfo={OS:'WINNT',appBuildID:'20280416210304'};
  const module=await start(h);
  assert.equal(typeof (module as any).connect,'function');
  await module.stop();
  let io=0;
  h.IOUtils.exists=()=>{io++;return false;};
  const original=z.Sync.Storage.Local.getEnabledForLibrary;
  for (const [owner,name] of [
    [z.Sync.Storage.Local,'getEnabledForLibrary'],[z.Sync.Storage.Mode.ZFS.prototype,'uploadFile'],
    [z.Item.prototype,'_saveData'],[z.Groups,'getGroupIDFromLibraryID'],[z.Reader,'open'],
    [z.PDFWorker,'export'],[z.Notifier,'registerObserver'],[h.PathUtils,'join'],[h.IOUtils,'move'],
    [z.Users,'getCurrentUserID'],[z,'getMainWindows'],
  ] as const) {
    const prev=owner[name];
    delete owner[name];
    await assert.rejects(start(h),/host_hook_unavailable/);
    owner[name]=prev;
    assert.equal(z.Sync.Storage.Local.getEnabledForLibrary,original);
  }
  z.version='12.0';
  await assert.rejects(start(h),/unsupported_build/);
  assert.equal(io,0);
  assert.equal(f.calls(),0);
  assert.deepEqual(changes,[]);
});
