// This host runs only in a fresh, signed-out synthetic profile.
// No official metadata or external cloud is touched. Each peer owns a different file.
var runNativeSmoke = async function (c) {
  const p = Zotero.Profile.dir;
  if (
    Zotero.Users.getCurrentUserID() ||
    !/^paperbridge-smoke-[\w-]+$/.test(PathUtils.filename(PathUtils.parent(p)))
  )
    return;
  const f = await IOUtils.readJSON(PathUtils.join(p, 'native-fixtures.json'));
  if (f.profile !== p || f.data !== Zotero.DataDirectory.dir || !['A', 'B'].includes(f.role)) return;
  const report = {
    test: 'native-pair',
    realAccounts: false,
    officialSync: false,
    externalCloud: false,
    storage: f.storage,
    os: Services.appinfo.OS,
    build: Services.appinfo.appBuildID,
    role: f.role,
    startedAt: new Date().toISOString(),
  };
  const checkpoint = () => IOUtils.writeJSON(PathUtils.join(p, 'native-report.json'), report);
  const assert = (x, message) => {
    if (!x) throw Error(message);
  };
  try {
    await Zotero.uiReadyPromise;
    c.attachWindow(Zotero.getMainWindow());
    const group = new Zotero.Group({
      groupID: 999000001,
      name: 'PaperBridge Local Test',
      version: 0,
      editable: true,
      filesEditable: true,
      description: '',
    });
    await group.saveTx();
    const own = f.role === 'A' ? 'APDF2345' : 'BPDF2345',
      peer = f.role === 'A' ? 'BPDF2345' : 'APDF2345';
    async function attachment(key) {
      const item = new Zotero.Item('attachment');
      item.libraryID = group.libraryID;
      item.key = key;
      await item.loadPrimaryData();
      item.setField('title', 'Paired test ' + key);
      item.attachmentLinkMode = Zotero.Attachments.LINK_MODE_IMPORTED_FILE;
      item.attachmentContentType = 'application/pdf';
      item.attachmentFilename = '跨端核验 ' + key + '.pdf';
      await item.saveTx();
      await item.updateVersion(1);
      await item.updateSynced(true);
      return item;
    }
    const a = await attachment(own),
      b = await attachment(peer);
    const origin = PathUtils.join(f.root, 'outbound.pdf');
    const file = await c.files.attachmentPath(a);
    await IOUtils.makeDirectory(PathUtils.parent(file), { ignoreExisting: true, permissions: 0o700 });
    await IOUtils.copy(origin, file, { noOverwrite: true });
    a._updateAttachmentStates(true);
    // Exercise startup discovery and the notifier. No explicit publication.
    await Zotero.Notifier.trigger('modify', 'item', [a.id]);
    const queued = () => Object.values(c.state.tasks).find((task) => task.attachmentKey === own);
    for (let tries = 0; tries < 400 && queued()?.state !== 'ready'; tries++) {
      if (queued() && ['blocked', 'conflict', 'needs_auth', 'cancelled'].includes(queued().state))
        throw Error('automatic publication failed: ' + queued().state);
      await Zotero.Promise.delay(100);
    }
    assert(queued()?.state === 'ready' && queued().kind === 'upload', 'No automatic publication');
    report.automaticUpload = true;
    report.sent = Object.values(c.state.manifests).find((m) => m.attachmentKey === own);
    assert(report.sent, 'No persisted manifest');
    report.peerInitiallyMissing = !(await IOUtils.exists(await c.files.attachmentPath(b)));
    assert(report.peerInitiallyMissing, 'Peer file already cached');
    await checkpoint();
    let path;
    for (let tries = 0; tries < 80 && !path; tries++) {
      try {
        path = await c.ensure(b);
      } catch (e) {
        if (e.code !== 'not_published') throw e;
        await Zotero.Promise.delay(1000);
      }
    }
    assert(path, 'Peer did not publish in time');
    const received = await c.files.digest(path);
    report.received = { ...received, key: b.key, filename: b.attachmentFilename };
    assert(
      received.sha256 === f.peerSHA256 && received.sha256 !== report.sent.sha256,
      'Wrong or locally reused PDF',
    );
    await Zotero.getMainWindow().ZoteroPane.viewAttachment(b.id);
    let reader;
    for (let i = 0; i < 200 && !reader; i++) {
      reader = Zotero.Reader._readers.find((r) => r.itemID === b.id && !r._isUninitialized);
      if (!reader) await Zotero.Promise.delay(50);
    }
    assert(reader, 'No PDF reader');
    await reader._initPromise;
    const view = reader._internalReader._primaryView;
    await view.initializedPromise;
    await view._ensureBasicPageData(1);
    report.readerPages = view._iframeWindow.PDFViewerApplication.pdfDocument.numPages;
    assert(report.readerPages === 3, 'Unexpected page count');
    assert((await c.ensure(b)) === path, 'Cache path changed');
    report.cachedRead = true;
    report.groupFileSyncDisabled = Zotero.Prefs.get('sync.storage.groups.enabled') === false;
    assert(report.groupFileSyncDisabled, 'Isolation lost');
    report.status = 'pass';
  } catch (e) {
    report.status = 'fail';
    report.error = e.code || String(e);
    report.stack = e.stack;
  } finally {
    report.finishedAt = new Date().toISOString();
    await checkpoint();
    if (!Zotero.Users.getCurrentUserID())
      Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit);
  }
};
