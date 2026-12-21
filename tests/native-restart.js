// Two process runs. Only the first one requests an open. The second
// observes automatic recovery without invoking retry, ensure or publish.
var runNativeSmoke = async function (c) {
  const p = Zotero.Profile.dir;
  if (
    Zotero.Users.getCurrentUserID() ||
    !/^paperbridge-smoke-[\w-]+$/.test(PathUtils.filename(PathUtils.parent(p)))
  )
    return;
  const f = await IOUtils.readJSON(PathUtils.join(p, 'native-fixtures.json'));
  if (f.profile !== p || f.data !== Zotero.DataDirectory.dir || !['offline', 'automatic'].includes(f.phase))
    return;
  const output = PathUtils.join(p, 'restart-' + f.phase + '.json');
  const report = {
    status: 'fail',
    test: 'cold-restart',
    phase: f.phase,
    os: Services.appinfo.OS,
    version: Zotero.version,
    build: Services.appinfo.appBuildID,
    realAccounts: false,
    started: Date.now(),
    manualRetry: false,
  };
  const check = (b, error) => {
    if (!b) throw Error(error);
  };
  try {
    await Zotero.uiReadyPromise;
    const win = Zotero.getMainWindow();
    c.attachWindow(win);
    let item;
    const task = () => Object.values(c.state.tasks).find((t) => t.attachmentKey === 'RETRY234');
    if (f.phase === 'offline') {
      const group = new Zotero.Group({
        groupID: 999000001,
        name: 'Local restart test',
        version: 0,
        editable: true,
        filesEditable: true,
        description: '',
      });
      await group.saveTx();
      const parent = new Zotero.Item('journalArticle');
      parent.libraryID = group.libraryID;
      parent.key = 'PARENT23';
      await parent.loadPrimaryData();
      parent.setField('title', 'Cold parent');
      await parent.saveTx();
      item = new Zotero.Item('attachment');
      item.libraryID = group.libraryID;
      item.key = 'RETRY234';
      await item.loadPrimaryData();
      item.parentItemID = parent.id;
      item.setField('title', 'Restart fixture');
      item.attachmentLinkMode = Zotero.Attachments.LINK_MODE_IMPORTED_FILE;
      item.attachmentContentType = 'application/pdf';
      item.attachmentFilename = '断连后恢复.pdf';
      await item.saveTx();
      await item.updateVersion(1);
      await item.updateSynced(true);
      check(!(await IOUtils.exists(await c.files.attachmentPath(item))), 'unexpected cache');
      await win.ZoteroPane.viewAttachment(item.id);
      check(
        task()?.kind === 'download' && task().state === 'retry_wait' && task().error === 'transport_failed',
        'offline state not durable',
      );
      check(!(await IOUtils.exists(await c.files.attachmentPath(item))), 'unexpected offline download');
    } else {
      check(task()?.operationId === f.op, 'changed operation');
      // Do not pre-load the item. Cold library loading must be handled by
      // PaperBridge itself, even if nobody opens this group's library.
      // Wait for a second observed failed attempt after process startup.
      for (let i = 0; i < 300 && task().attempts <= f.attempts; i++) {
        await Zotero.Promise.delay(100);
        check(!c.statusText().includes('队列异常'), 'queue failed before a retry');
      }
      check(task().attempts > f.attempts && task().state === 'retry_wait', 'no automatic offline retry');
      report.failedAttempts = task().attempts;
      const group = Zotero.Groups.get(999000001);
      item = await Zotero.Items.getByLibraryAndKeyAsync(group.libraryID, 'RETRY234');
      const file = await c.files.attachmentPath(item);
      check(!(await IOUtils.exists(file)), 'file present before reconnect');
      await IOUtils.writeJSON(PathUtils.join(p, 'awaiting-reconnect.json'), {
        attempts: task().attempts,
        operationId: task().operationId,
      });
      for (let i = 0; i < 650 && task().state !== 'ready'; i++) await Zotero.Promise.delay(100);
      check(task().state === 'ready', 'retry failed to finish');
      check((await c.files.digest(file)).sha256 === f.sha256, 'content changed');
      report.sha256 = f.sha256;
      report.filename = item.attachmentFilename;
      check(task().operationId === f.op, 'operation replaced');
    }
    check(item.parentItem?.key === 'PARENT23', 'parent changed');
    report.parentKey = item.parentItem.key;
    report.attachmentKey = item.key;
    report.operationId = task().operationId;
    report.attempts = task().attempts;
    report.state = task().state;
    report.groupTransferOff = Zotero.Prefs.get('sync.storage.groups.enabled') === false;
    check(report.groupTransferOff, 'group sync preference changed');
    report.status = 'pass';
  } catch (e) {
    report.error = String(e);
    report.stack = e.stack;
  } finally {
    report.finished = Date.now();
    await IOUtils.writeJSON(output, report);
    if (!Zotero.Users.getCurrentUserID())
      Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit);
  }
};
