// Test only. Run against a disposable, signed-out native host with no real invite or network service.
async function startup({ rootURI }) {
  await Zotero.initializationPromise;
  const profile = Zotero.Profile.dir,
    root = PathUtils.parent(profile);
  if (
    Zotero.Users.getCurrentUserID() ||
    !/^paperbridge-daily-[a-z0-9_-]+$/.test(PathUtils.filename(root)) ||
    Zotero.DataDirectory.dir !== PathUtils.join(root, 'data') ||
    !(await IOUtils.exists(PathUtils.join(root, 'fixture-only')))
  )
    return;
  const proofs = { os: Services.appinfo.OS, version: Zotero.version, checks: [], result: 'failed' };
  const check = (condition, text) => {
    if (!condition) throw Error(text);
    proofs.checks.push(text);
  };
  const save = () => IOUtils.writeJSON(PathUtils.join(root, 'native.json'), proofs);
  try {
    Services.scriptloader.loadSubScript(rootURI + 'plugin.js', this);
    const group = async (id) => {
      const g = new Zotero.Group({
        groupID: id,
        name: 'Synthetic group ' + id,
        description: '',
        version: 0,
        editable: true,
        filesEditable: true,
      });
      await g.saveTx();
      return g;
    };
    const a = await group(999000001),
      b = await group(999000002);
    const storage = Zotero.Sync.Storage.Local;
    const previous = storage.getEnabledForLibrary;
    const helper = function (id) {
      if (id === a.libraryID || id === b.libraryID) return true;
      return previous.call(this, id);
    };
    storage.getEnabledForLibrary = helper;
    const pp = Zotero.Libraries.userLibraryID,
      before = storage.getEnabledForLibrary(pp);
    let user = 900001;
    const z = new Proxy(Zotero, { get: (t, k) => (k === 'Users' ? { getCurrentUserID: () => user } : t[k]) });
    const h = {
      Zotero: z,
      Services,
      IOUtils,
      PathUtils,
      ChromeUtils,
      Components,
      setTimeout,
      clearTimeout,
      rootURI,
    };
    const first = await ZGCS.start(h);
    check(typeof first.connect === 'function' && storage.getEnabledForLibrary === helper, 'idle-no-hooks');
    await first.stop();
    const cfg = {
      schemaVersion: 1,
      daily: true,
      profileId: '11111111-2222-4333-8444-555555555555',
      dataDir: Zotero.DataDirectory.dir,
      expectedUserId: String(user),
      storageNamespace: 'test-namespace',
      groupIds: ['999000001'],
      autoUpload: false,
      standardHashes: {},
      sessionToken: '1'.repeat(64),
      endpoint: 'http://127.0.0.1:31556/',
      maxBytes: 104857600,
      relay: {
        host: '8.8.8.8',
        sshPort: 22,
        remotePort: 31555,
        localPort: 31556,
        sshUser: 'fake',
        hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + 'A'.repeat(43),
      },
    };
    const d = PathUtils.join(profile, 'paperbridge');
    await IOUtils.makeDirectory(d, { permissions: 0o700 });
    const keydir = PathUtils.join(d, cfg.profileId);
    await IOUtils.makeDirectory(keydir, { permissions: 0o700 });
    await save();
    const publicPart = await ZGCS.runKeygen(h, keydir);
    check(
      publicPart.startsWith('ssh-ed25519 ') && (await IOUtils.exists(PathUtils.join(keydir, 'device'))),
      'native-ssh-keygen',
    );
    await IOUtils.remove(PathUtils.join(keydir, 'device'));
    await IOUtils.remove(PathUtils.join(keydir, 'device.pub'));
    await IOUtils.writeJSON(PathUtils.join(d, 'binding.json'), cfg);
    const host = { ...h, setTimeout: () => 0, clearTimeout: () => {} };
    const c = await ZGCS.start(host);
    try {
      check(storage.getEnabledForLibrary(a.libraryID) === false, 'chosen-group-only');
      check(storage.getEnabledForLibrary(b.libraryID) === true, 'other-group-unchanged');
      check(storage.getEnabledForLibrary(pp) === before, 'personal-unchanged');
      check(Zotero.Prefs.get('sync.storage.groups.enabled') === true, 'preference-unchanged');
      user = 900002;
      check(storage.getEnabledForLibrary(a.libraryID) === true, 'different-account-not-intercepted');
      user = 900001;
      for (const [name, contentType] of [
        ['sample.pdf', 'application/pdf'],
        ['sample.html', 'text/html'],
        ['sample.png', 'image/png'],
      ]) {
        const path = PathUtils.join(root, name);
        const item = await Zotero.Attachments.importFromFile({
          file: path,
          libraryID: a.libraryID,
          contentType,
        });
        check(c.managed(item), 'accept-' + name);
        const dest = await c.files.attachmentPath(item);
        const digest = await c.files.digest(dest, contentType);
        check(digest.sha256 === (await IOUtils.computeHexDigest(path, 'sha256')), 'verify-' + name);
        // Local publication fixture. Only the transport is mocked. Staging,
        // source checks, type selection and committed journal run natively.
        let uploads = 0;
        c.transport.manifest = async () => {
          throw Object.assign(new Error('unpublished'), { code: 'not_published' });
        };
        c.transport.metadata = async () => ({
          key: item.key,
          version: 1,
          parentItemKey: null,
          hasOfficialFile: false,
          ...(contentType === 'application/pdf' ? {} : { mimeType: contentType }),
        });
        c.transport.publish = async (identity, snapshot, manifest, operationId, before) => {
          before();
          if (
            identity.attachmentKey !== item.key ||
            manifest.mimeType !== contentType ||
            manifest.sha256 !== (await IOUtils.computeHexDigest(snapshot, 'sha256'))
          )
            throw Error('staging-' + name);
          uploads++;
          return manifest;
        };
        item.version = 1;
        item.synced = true;
        await item.saveTx({ skipSyncedUpdate: true });
        await c.publish(item);
        await c.publish(item);
        check(
          uploads === 1 && (await IOUtils.computeHexDigest(dest, 'sha256')) === digest.sha256,
          'publish-once-' + name,
        );
        const other = await Zotero.Attachments.importFromFile({
          file: path,
          libraryID: b.libraryID,
          contentType,
        });
        check(!c.managed(other), 'skip-' + name);
      }
      const target = await Zotero.Attachments.importFromFile({
        file: PathUtils.join(root, 'sample.pdf'),
        libraryID: pp,
        contentType: 'application/pdf',
      });
      check(!c.managed(target), 'skip-personal-pdf');
      check(
        !(await IOUtils.exists(PathUtils.join(Zotero.DataDirectory.dir, 'group-cloud-sync'))),
        'no-legacy-directory',
      );
    } finally {
      await c.stop();
    }
    check(storage.getEnabledForLibrary === helper, 'earlier-wrapper-restored');
    storage.getEnabledForLibrary = previous;
    proofs.result = 'pass';
  } catch (e) {
    proofs.error = String(e?.message || e)
      .replace(/([A-Z]:\\|\/Users\/).*/i, '[path]')
      .slice(0, 130);
    proofs.at = e?.lineNumber || 0;
  }
  await save();
  if (!Zotero.Users.getCurrentUserID())
    Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit);
}
function shutdown() {}
function install() {}
function uninstall() {}
