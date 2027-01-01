// Test-only observer. Only the disposable profile prepared by native_update.py
// may use its temporary loopback test CA or invoke a background update check.
async function startup() {
  await Zotero.initializationPromise;
  await Zotero.uiReadyPromise;
  const profile = Zotero.Profile.dir;
  const root = PathUtils.parent(profile);
  if (Zotero.Users.getCurrentUserID() || !/^paperbridge-update-[a-z0-9_-]+$/.test(PathUtils.filename(root)) ||
      Zotero.DataDirectory.dir !== PathUtils.join(root, 'data') ||
      !await IOUtils.exists(PathUtils.join(root, 'fixture-only'))) return;
  const spec = await IOUtils.readJSON(PathUtils.join(root, 'case.json'));
  if (spec.profile !== profile || !['incompatible','hash','upgrade','github','current'].includes(spec.mode)) return;
  const report = { mode:spec.mode, zotero:Zotero.version, build:Services.appinfo.appBuildID, success:false };
  const save = () => IOUtils.writeJSON(PathUtils.join(root, 'report.json'), report);
  const check = (test, label) => { if (!test) throw Error(label); };
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const id = 'paperbridge@local.research';
  const installed = PathUtils.join(profile, 'extensions', id + '.xpi');
  const hash = path => IOUtils.computeHexDigest(path, 'sha256');
  async function test() {
    const { AddonManager: manager, AddonManagerPrivate } = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
    if (spec.ca) {
      check(/^https:\/\/127\.0\.0\.1:\d+\/updates\.json$/.test(spec.url), 'nonlocal');
      const db = Components.classes['@mozilla.org/security/x509certdb;1']
        .getService(Components.interfaces.nsIX509CertDB);
      db.addCertFromBase64(spec.ca, 'C,,');
    }
    const get = () => manager.getAddonByID(id);
    const before = await get();
    // The manager can still update an old build disabled by Zotero itself.
    // Never treat a deliberate user disable as an upgrade fixture.
    const blocked = !!spec.incompatibleStart;
    check(before?.version === spec.start && !before.userDisabled, 'initial-version');
    check(blocked ? !before.isActive && before.appDisabled && !before.isCompatible :
      before.isActive && before.isCompatible, 'initial-compatibility');
    report.blockedBefore = blocked;
    check(manager.updateEnabled && manager.shouldAutoUpdate(before), 'policy');
    const doc = Zotero.getMainWindow().document;
    check(!!doc.getElementById('paperbridge-import') === !blocked, 'initial-menu');
    const file = await Zotero.Attachments.importFromFile({
      file:PathUtils.join(root,'plain.pdf'), libraryID:Zotero.Libraries.userLibraryID, contentType:'application/pdf',
    });
    const key = file.key;
    const sentinel = PathUtils.join(profile,'paperbridge','preserve-me.txt');
    await IOUtils.makeDirectory(PathUtils.parent(sentinel), {ignoreExisting:true});
    await IOUtils.writeUTF8(sentinel, 'unchanged');
    report.before = before.version;
    report.security = !!manager.checkUpdateSecurity;
    check(report.security, 'insecure-update-policy');
    await save();
    if (['incompatible','current'].includes(spec.mode)) {
      let offered = false;
      const code = await new Promise(resolve=>before.findUpdates({
        onUpdateAvailable(){ offered = true; },
        onUpdateFinished(_addon,status){resolve(status);},
      }, manager.UPDATE_WHEN_USER_REQUESTED));
      report.status = code;
      check(code === manager.UPDATE_STATUS_NO_ERROR && !offered, 'unexpected-offer-or-error');
    } else {
      let listener;
      const ended = new Promise(resolve => {
        const done = (i, stage) => {
          if (i.existingAddon?.id === id || i.addon?.id === id) resolve({stage,error:i.error});
        };
        listener = {
          onDownloadFailed:i=>done(i,'download-failed'),
          onInstallFailed:i=>done(i,'install-failed'),
          onInstallEnded:i=>done(i,'installed'),
          onInstallCancelled:i=>done(i,'cancelled'),
        };
        manager.addInstallListener(listener);
      });
      try {
        await AddonManagerPrivate.backgroundUpdateCheck();
        report.result = await Promise.race([ended, pause(45000).then(()=>({stage:'timeout'}))]);
        await save();
        if (spec.mode==='hash') {
          check(report.result.stage==='download-failed' && report.result.error===manager.ERROR_INCORRECT_HASH, 'digest-mismatch-not-rejected');
        } else {
          check(report.result.stage==='installed', 'native-install-failed');
        }
      } finally { manager.removeInstallListener(listener); }
    }
    const needsMenu = ['upgrade','github','current'].includes(spec.mode);
    for (let n=0;n<50 && needsMenu && !doc.getElementById('paperbridge-updates');n++) await pause(100);
    const after = await get();
    report.after = after.version;
    const shouldRun = needsMenu || !blocked;
    check(after.version === spec.expected && after.isActive === shouldRun &&
      after.isCompatible === shouldRun && !after.userDisabled, 'final-version');
    check(await hash(installed) === spec.digest, 'installed-bytes');
    check(!!doc.getElementById('paperbridge-import') === shouldRun &&
      (!needsMenu && !blocked || !!doc.getElementById('paperbridge-updates') === shouldRun), 'final-menu');
    check(await IOUtils.readUTF8(sentinel)==='unchanged', 'profile-changed');
    const same = Zotero.Items.getByLibraryAndKey(Zotero.Libraries.userLibraryID, key);
    check(same && await hash(await same.getFilePathAsync())===spec.paper, 'personal-file');
    check(Zotero.Prefs.get('sync.storage.groups.enabled')===true,'sync-pref');
    report.success = true;
  }
  setTimeout(async () => {
    try { await test(); }
    catch(e) { report.error = /^[a-z-]+$/.test(e.message) ? e.message : e.name; report.line = e.lineNumber; }
    await save();
    // A Windows test profile can still be completing the fixture import
    // and add-on registration when the last observer callback returns.
    if (Services.appinfo.OS === 'WINNT') await pause(4000);
    if (!Zotero.Users.getCurrentUserID()) Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit);
  },1200);
}
function shutdown() {}
function install() {}
function uninstall() {}
