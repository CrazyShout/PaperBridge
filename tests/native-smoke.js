// Included only in the generated smoke-test XPI, never in the distributable XPI.
var runNativeSmoke = async function (c) {
  const report = {
    kind: 'native-component-test',
    realAccounts: false,
    officialSyncTested: false,
    zoteroVersion: Zotero.version,
    buildID: Services.appinfo.appBuildID,
    startedAt: new Date().toISOString(),
    results: [],
  };
  const out = PathUtils.join(Zotero.Profile.dir, 'native-report.json');
  const checkpoint = () => IOUtils.writeUTF8(out, JSON.stringify(report, null, 2), { tmpPath: out + '.tmp' });
  const check = (value, message) => {
    if (!value) throw Error(message);
  };
  const rejects = async (fn, code) => {
    let caught;
    try {
      await fn();
    } catch (e) {
      caught = e;
    }
    check(caught?.code === code, `Expected ${code}, received ${caught?.message || 'success'}`);
  };
  async function test(name, fn) {
    const start = Date.now();
    try {
      await fn();
      report.results.push({ name, status: 'pass', ms: Date.now() - start });
    } catch (e) {
      report.results.push({ name, status: 'fail', error: String(e), stack: e.stack });
    }
    await checkpoint();
  }
  try {
    check(c && !Zotero.Users.getCurrentUserID(), 'Native smoke must have NO real account');
    check(
      /^paperbridge-smoke-[\w-]+$/.test(PathUtils.filename(PathUtils.parent(Zotero.Profile.dir))),
      'Not a native smoke profile',
    );
    await Zotero.uiReadyPromise;
    await checkpoint();
    const fixtures = await IOUtils.readJSON(PathUtils.join(Zotero.Profile.dir, 'native-fixtures.json'));
    check(
      fixtures.profile === Zotero.Profile.dir && fixtures.data === Zotero.DataDirectory.dir,
      'Scope mismatch',
    );
    await test('expired session, verified replacement, private config write and controller restart', async () => {
      check(!!fixtures.renewal, 'Expected a synthetic renewal');
      await rejects(() => c.transport.validateConnection(true), 'needs_auth');
      c.attachWindow(Zotero.getMainWindow());
      const before = JSON.stringify(c.state);
      const prefs = PathUtils.join(Zotero.Profile.dir, 'group-cloud-sync.json');
      await c.saveConnection({ ...c.config, sessionToken: fixtures.renewal }, true);
      check((await IOUtils.readJSON(prefs)).sessionToken === fixtures.renewal, 'Replacement not persisted');
      check(c.statusText().includes('待重启'), 'Missing restart indicator');
      check(JSON.stringify(c.state) === before, 'Task data changed during renewal');
      await c.stop();
      controller = await ZGCS.start(c.h);
      c = controller;
      check(c && JSON.stringify(c.state) === before, 'State changed at startup');
      check(!c.statusText().includes(fixtures.renewal), 'Token exposed by status');
    });
    await test('native menu and real loopback service session validation', async () => {
      const win = Zotero.getMainWindow();
      c.attachWindow(win);
      check(
        win.document.getElementById('paperbridge-menu') && win.document.getElementById('paperbridge-session'),
        'Missing PaperBridge actions',
      );
      await c.transport.validateConnection(true);
      check(c.transport.session?.expiresAt > Date.now(), 'Expected synthetic session expiry');
    });
    const group = new Zotero.Group({
      groupID: 999000001,
      name: 'LOCAL SYNTHETIC TEST — NOT A REAL GROUP',
      description: '',
      version: 0,
      editable: true,
      filesEditable: true,
    });
    await group.saveTx();
    const managed = await Zotero.Attachments.importFromFile({
      file: PathUtils.join(fixtures.root, 'plain.pdf'),
      libraryID: group.libraryID,
      contentType: 'application/pdf',
    });
    const embedded = await Zotero.Attachments.importFromFile({
      file: PathUtils.join(fixtures.root, 'embedded.pdf'),
      libraryID: group.libraryID,
      contentType: 'application/pdf',
    });
    const unmanaged = await Zotero.Attachments.importFromFile({
      file: PathUtils.join(fixtures.root, 'plain.pdf'),
      libraryID: Zotero.Libraries.userLibraryID,
      contentType: 'application/pdf',
    });
    for (const item of [managed, embedded]) {
      const i = c.identity(item),
        digest = await c.files.digest(item.getFilePath());
      const key = `https://api.zotero.org/${i.storageNamespace}/groups/${i.groupId}/${i.attachmentKey}`;
      c.state.manifests[key] = {
        ...i,
        ...digest,
        schemaVersion: 1,
        zoteroAPIOrigin: 'https://api.zotero.org',
        libraryType: 'group',
        parentItemKey: null,
        manifestRevision: 1,
        contentRevision: 1,
        status: 'ready',
        mimeType: 'application/pdf',
      };
    }
    await c.save();
    await test('real Gecko transport roundtrip restores the existing stored attachment', async () => {
      const i = c.identity(managed),
        key = `https://api.zotero.org/${i.storageNamespace}/groups/${i.groupId}/${i.attachmentKey}`;
      const m = c.state.manifests[key],
        path = managed.getFilePath();
      const beforeMetadata = {
        key: managed.key,
        syncState: managed.attachmentSyncState,
        syncedHash: managed.attachmentSyncedHash,
      };
      await c.transport.publish(i, path, m, Services.uuid.generateUUID().toString().slice(1, -1));
      const retained = PathUtils.join(c.config.dataDir, 'retained-original.pdf');
      await IOUtils.copy(path, retained, { noOverwrite: true });
      await IOUtils.remove(path); // Disposable synthetic copy only; original retained above.
      await c.ensure(managed);
      check((await c.files.digest(path)).sha256 === m.sha256, 'Downloaded bytes differ');
      check(
        managed.key === beforeMetadata.key &&
          managed.attachmentSyncState === beforeMetadata.syncState &&
          managed.attachmentSyncedHash === beforeMetadata.syncedHash,
        'Official attachment state altered',
      );
    });
    await test('toolbar reports the download stages and clears activity after completion', async () => {
      const button = Zotero.getMainWindow().document.getElementById('paperbridge-activity');
      check(button && button.getBoundingClientRect().width > 0, 'Missing toolbar button');
      check(button.title.includes('最近下载 ' + managed.key), 'Missing download details');
      check(button.title.includes('接收文件') && button.title.includes('校验文件'), 'Missing transfer stages');
      check(!button.title.includes(fixtures.renewal), 'Leaked session');
      check(button.textContent === 'PaperBridge', 'Busy state left on toolbar');
    });
    await test('a blocked background PUT cannot delay another attachment in the native reader', async () => {
      const local = await Zotero.Attachments.importFromFile({
        file: PathUtils.join(fixtures.root, 'different.pdf'), libraryID: group.libraryID, contentType: 'application/pdf',
      });
      await local.updateVersion(1);
      await local.updateSynced(true);
      const original = c.transport.publish.bind(c.transport);
      let notify, release;
      const started = new Promise(resolve => { notify = resolve; });
      const hold = new Promise(resolve => { release = resolve; });
      c.transport.publish = async (...args) => {
        notify();
        await hold;
        return original(...args);
      };
      const upload = c.publish(local);
      const win = Zotero.getMainWindow();
      const button = win.document.getElementById('paperbridge-activity');
      let reader;
      try {
        await Promise.race([started, upload, Zotero.Promise.delay(5000)]);
        check(button.textContent.includes('上传并核验'), 'Missing live upload state');
        const retained = PathUtils.join(c.config.dataDir, 'second-original.pdf');
        await IOUtils.move(managed.getFilePath(), retained, { noOverwrite: true });
        managed._updateAttachmentStates(false);
        const opened = await Promise.race([
          (async () => {
            await win.ZoteroPane.viewAttachment(managed.id);
            reader = Zotero.Reader._readers.find(r => r.itemID === managed.id);
            await reader._initPromise;
            await reader._internalReader._primaryView.initializedPromise;
            return true;
          })(),
          Zotero.Promise.delay(10000).then(() => false),
        ]);
        check(opened && button.textContent.includes('上传并核验'), 'Reader waited for another upload');
        check(button.title.includes('最近下载 ' + managed.key), 'Missing concurrent download state');
      } finally {
        release();
        c.transport.publish = original;
        await upload;
        reader?.close();
        await Zotero.Promise.delay(250);
      }
    });
    const makeAnnotation = (key) => ({
      key,
      type: 'highlight',
      text: 'Highlight this line.',
      comment: 'Native smoke comment',
      color: '#ffd400',
      pageLabel: '2',
      sortIndex: '00001|000000|00000',
      position: { pageIndex: 1, rects: [[72, 663, 250, 685]] },
      tags: [],
    });
    const originalAnnotationKey = Zotero.DataObjectUtilities.generateKey();
    const blockedAnnotationKey = Zotero.DataObjectUtilities.generateKey();
    report.attachmentKey = managed.key;
    report.annotationKey = originalAnnotationKey;
    report.groupId = String(group.groupID);
    let annotation;
    if (Zotero.platformMajorVersion >= 153) {
      await test('reader-only window owns one menu and preserves the first window', async () => {
        const first = Zotero.getMainWindow();
        const extra = await Zotero.Reader.open(managed.id, undefined, {openInWindow:true,allowDuplicate:true});
        const other = extra?._window;
        check(other && first !== other, 'Expected a second main window');
        try {
          await extra._initPromise;
          await extra._internalReader._primaryView.initializedPromise;
          check(!other.ZoteroPane.libraryView && other.Zotero_Tabs.selectedType === 'reader',
            'Unexpected library tab');
          check(other.document.querySelectorAll('#paperbridge-menu').length === 1 &&
            other.document.querySelectorAll('#paperbridge-activity').length === 1,
            'Reader window controls unavailable');
          check(extra.itemID === managed.id && extra._internalReader._primaryView._iframeWindow
            .PDFViewerApplication.pdfDocument.numPages === 3, 'Wrong reader attachment');
          check(await c.ensure(managed) === managed.getFilePath(), 'Reader changed the file identity');
          await other.ZoteroPane.viewAttachment(managed.id);
          check(other.ZoteroPane.libraryView?.loaded &&
            other.document.querySelectorAll('#paperbridge-activity').length === 1,
            'Reader-only window failed to open the attachment again');
        } finally {
          other.close();
          for (let i=0; i<60 && !other.closed; i++) await Zotero.Promise.delay(50);
        }
        check(other.closed && first.document.querySelectorAll('#paperbridge-menu').length === 1,
          'Opening a second window affected the first window');
      });
    }
    await test('native annotation creation with verified PDF', async () => {
      annotation = await Zotero.Annotations.saveFromJSON(managed, makeAnnotation(originalAnnotationKey));
      check(annotation.parentID === managed.id, 'Wrong parent attachment');
    });
    const before = await c.files.digest(managed.getFilePath());
    report.originalContent = before;
    const annotationBefore = annotation ? JSON.stringify(annotation.toJSON()) : null;
    await test('deletePages blocked before file and annotation writes', async () => {
      await rejects(() => Zotero.PDFWorker.deletePages(managed.id, [1]), 'immutable_pdf');
      check((await c.files.digest(managed.getFilePath())).sha256 === before.sha256, 'PDF changed');
      check(JSON.stringify(annotation.toJSON()) === annotationBefore, 'Annotation changed');
    });
    await test('rotatePages blocked', () =>
      rejects(() => Zotero.PDFWorker.rotatePages(managed.id, [0], 90), 'immutable_pdf'));
    await test('embedded annotation transfer blocked before import', () =>
      rejects(() => Zotero.PDFWorker.import(embedded.id, true, '', true), 'immutable_pdf'));
    await test('overwrite export and transfer export blocked', async () => {
      await rejects(() => Zotero.PDFWorker.export(managed.id, managed.getFilePath()), 'immutable_pdf');
      await rejects(
        () =>
          Zotero.PDFWorker.export(
            managed.id,
            PathUtils.join(c.config.dataDir, 'transfer.pdf'),
            false,
            '',
            true,
          ),
        'annotation_transfer_blocked',
      );
    });
    await test('unmanaged personal PDF can rotate using real PDFWorker', async () => {
      const original = await c.files.digest(unmanaged.getFilePath());
      await Zotero.PDFWorker.rotatePages(unmanaged.id, [0], 90);
      check(
        (await c.files.digest(unmanaged.getFilePath())).sha256 !== original.sha256,
        'Control PDF was not rotated',
      );
    });
    await test('export annotated copy preserves original and annotations', async () => {
      const output = PathUtils.join(c.config.dataDir, 'exported-copy.pdf');
      await Zotero.PDFWorker.export(managed.id, output);
      check(await IOUtils.exists(output), 'Export missing');
      check((await c.files.digest(managed.getFilePath())).sha256 === before.sha256, 'Original changed');
      check(JSON.stringify(annotation.toJSON()) === annotationBefore, 'Annotation changed');
    });
    let reader;
    await test('native viewAttachment opens existing attachment in reader', async () => {
      const win = Zotero.getMainWindow();
      c.attachWindow(win);
      await win.ZoteroPane.viewAttachment(managed.id);
      reader = Zotero.Reader._readers.find((r) => r.itemID === managed.id);
      check(reader, 'No reader instance');
      await Promise.race([
        reader._initPromise,
        Zotero.Promise.delay(20000).then(() => {
          throw Error('Reader init timeout');
        }),
      ]);
      check(reader._internalReader && reader.itemID === managed.id, 'Reader identity mismatch');
      c.guardReader(reader);
    });
    await test('PDF renderer loads three pages and the native annotation at its original position', async () => {
      check(reader, 'Reader missing');
      const view = reader._internalReader._primaryView;
      await Promise.race([
        view.initializedPromise,
        Zotero.Promise.delay(20000).then(() => {
          throw Error('PDF rendering initialization timeout');
        }),
      ]);
      const document = view._iframeWindow.PDFViewerApplication.pdfDocument;
      check(document?.numPages === 3, 'Expected three loaded PDF pages');
      // Construct the worker request in the reader's own compartment.
      await view._ensureBasicPageData(1);
      const pageData = view._pdfPages[1];
      const text = pageData.chars
        .map((c) => c.u)
        .join('')
        .replace(/\s/g, '');
      check(text.includes('ZGCSsyntheticfixtureApage2'), 'Reader loaded incorrect content');
      const shown = reader._internalReader._state.annotations.find((a) => a.id === originalAnnotationKey);
      check(shown?.position.pageIndex === 1, 'Native annotation position not loaded');
      report.readerPages = document.numPages;
    });
    await test('group file-sync toggle immediately returns to disabled', async () => {
      Zotero.Prefs.set('sync.storage.groups.enabled', true);
      check(Zotero.Prefs.get('sync.storage.groups.enabled') === false, 'Preference did not reset');
      check(c.state.isolationFault === true, 'Publication was not latched');
      await rejects(() => c.publish(managed), 'isolation_broken');
      await c.confirmIsolation();
    });
    await test('direct ZFS upload and download entry points blocked', async () => {
      const proto = Zotero.Sync.Storage.Mode.ZFS.prototype,
        request = { name: group.libraryID + '/' + managed.key };
      await rejects(() => proto.uploadFile.call({}, request), 'official_group_transfer_blocked');
      await rejects(() => proto.downloadFile.call({}, request), 'official_group_transfer_blocked');
    });
    await test('external rewrite blocks next annotation and preserves changed copy', async () => {
      await IOUtils.write(
        managed.getFilePath(),
        await IOUtils.read(PathUtils.join(fixtures.root, 'different.pdf')),
      );
      await rejects(
        () => Zotero.Annotations.saveFromJSON(managed, makeAnnotation(blockedAnnotationKey)),
        'local_content_changed',
      );
      check(
        !Zotero.Items.getByLibraryAndKey(group.libraryID, blockedAnnotationKey),
        'Unexpected annotation persisted',
      );
      const copies = Object.values(c.state.conflicts);
      check(copies.length === 1 && (await IOUtils.exists(copies[0])), 'Conflict copy absent');
      check(JSON.stringify(annotation.toJSON()) === annotationBefore, 'Existing annotation changed');
      check(reader._internalReader._state.readOnly === true, 'Reader did not become read-only');
    });
    await test('external rewrite blocks edits and deletion of an existing native annotation', async () => {
      await rejects(
        () =>
          Zotero.Annotations.saveFromJSON(managed, {
            ...makeAnnotation(originalAnnotationKey),
            comment: 'Must not persist',
          }),
        'local_content_changed',
      );
      await rejects(() => annotation.eraseTx(), 'local_content_changed');
      check(Zotero.Items.exists(annotation.id), 'Existing annotation was removed');
      check(JSON.stringify(annotation.toJSON()) === annotationBefore, 'Existing annotation was changed');
    });
    await test('already-open reader reload is blocked after external rewrite', async () => {
      check(reader, 'Reader did not open');
      await rejects(() => reader.reload(), 'local_content_changed');
    });
    await test('plugin disable preserves native file-sync setting and cached files', async () => {
      const { AddonManager } = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
      const addon = await AddonManager.getAddonByID('paperbridge@local.research');
      check(addon?.isActive, 'Test XPI not active');
      await addon.disable();
      check(!addon.isActive, 'Disable failed');
      check(Zotero.Prefs.get('sync.storage.groups.enabled') === false, 'Native setting was restored');
      check(await IOUtils.exists(managed.getFilePath()), 'Cache removed on disable');
      Services.prefs.savePrefFile(null);
    });
  } catch (e) {
    report.setupError = { message: String(e), stack: e.stack };
  }
  report.finishedAt = new Date().toISOString();
  await checkpoint();
  Zotero.debug('ZGCS_NATIVE_REPORT ' + JSON.stringify(report));
  // Only this explicit isolated, signed-out test process is terminated.
  if (
    /^paperbridge-smoke-[\w-]+$/.test(PathUtils.filename(PathUtils.parent(Zotero.Profile.dir))) &&
    !Zotero.Users.getCurrentUserID()
  ) {
    Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit);
  }
};
