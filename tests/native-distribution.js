// A separate observer for the exact, unmodified release XPI. Use only in the
// signed-out private directory created by scripts/native_smoke.py --lifecycle.
async function startup() {
  await Zotero.initializationPromise;
  await Zotero.uiReadyPromise;
  const profile = Zotero.Profile.dir;
  const root = PathUtils.parent(profile);
  if (Zotero.Users.getCurrentUserID() || !/^paperbridge-smoke-[\w-]+$/.test(PathUtils.filename(root))) return;
  const f = await IOUtils.readJSON(PathUtils.join(profile, 'native-fixtures.json'));
  if (
    f.profile !== profile ||
    f.data !== Zotero.DataDirectory.dir ||
    f.data !== PathUtils.join(root, 'data') ||
    !['installed', 'disabled', 'uninstalled'].includes(f.phase) ||
    (await IOUtils.exists(PathUtils.join(profile, 'group-cloud-sync.json')))
  )
    return;
  const report = {
    phase: f.phase,
    os: Services.appinfo.OS,
    version: Zotero.version,
    build: Services.appinfo.appBuildID,
    realAccounts: false,
    status: 'fail',
  };
  const check = (b, msg) => {
    if (!b) throw Error(msg);
  };
  setTimeout(async () => {
    try {
      check(!Zotero.Users.getCurrentUserID(), 'not_signed_out');
      const { AddonManager } = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
      const id = 'paperbridge@local.research';
      const addon = await AddonManager.getAddonByID(id);
      const verifyInert = async () => {
        check(!!Zotero.getMainWindow().document.getElementById('paperbridge-import') === !!(await AddonManager.getAddonByID(id))?.isActive, 'onboarding_visibility');
        check(!Zotero.getMainWindow().document.getElementById('paperbridge-activity'), 'unconfigured_guard');
        check(Zotero.Prefs.get('sync.storage.groups.enabled') === true, 'preference_changed');
        check(!(await IOUtils.exists(PathUtils.join(f.data, 'group-cloud-sync'))), 'unexpected_state');
      };
      await verifyInert();
      if (f.phase === 'installed') {
        check(addon?.isActive && addon.version === f.version, 'wrong_or_inactive_package');
        const item = await Zotero.Attachments.importFromFile({
          file: PathUtils.join(f.root, 'plain.pdf'),
          libraryID: Zotero.Libraries.userLibraryID,
          contentType: 'application/pdf',
        });
        report.attachmentKey = item.key;
        await addon.disable();
        check(!addon.isActive, 'disable_failed');
      } else {
        report.attachmentKey = f.savedKey;
        if (f.phase === 'disabled') {
          check(addon?.userDisabled && !addon.isActive, 'disabled_state_lost');
          await addon.uninstall();
          check(!(await AddonManager.getAddonByID(id)), 'uninstall_failed');
        } else check(!addon, 'still_installed');
      }
      await verifyInert();
      const item = Zotero.Items.getByLibraryAndKey(Zotero.Libraries.userLibraryID, report.attachmentKey);
      check(item, 'original_missing');
      report.sha256 = await IOUtils.computeHexDigest(await item.getFilePathAsync(), 'sha256');
      check(report.sha256 === f.originalSHA256, 'bytes_changed');
      report.status = 'pass';
    } catch (error) {
      report.error = String(error);
    }
    await IOUtils.writeJSON(PathUtils.join(profile, 'distribution-' + f.phase + '.json'), report);
    if (!Zotero.Users.getCurrentUserID())
      Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit);
  }, 1200);
}
function shutdown() {}
function install() {}
function uninstall() {}
