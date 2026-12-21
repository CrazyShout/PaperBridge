// Signed-out, temp-profile integration host, packaged only by scripts/native_smoke.py.
// The account view and remote network boundaries are synthetic. Never supply real credentials.
var controller;
async function startup({ rootURI }) {
  await Zotero.initializationPromise;
  const profile = Zotero.Profile.dir;
  if (
    Zotero.Users.getCurrentUserID() ||
    !/^paperbridge-smoke-[\w-]+$/.test(PathUtils.filename(PathUtils.parent(profile)))
  )
    return;
  const fixture = await IOUtils.readJSON(PathUtils.join(profile, 'native-fixtures.json'));
  if (
    fixture.profile !== profile ||
    fixture.data !== Zotero.DataDirectory.dir ||
    PathUtils.parent(fixture.data) !== PathUtils.parent(profile) ||
    fixture.data !== PathUtils.join(PathUtils.parent(profile), 'data')
  )
    return;
  try {
    Services.scriptloader.loadSubScript(rootURI + 'plugin.js', this);
    // Only this add-on sees the test identity. The real signed-out client,
    // desktop sync engine and its credentials are never modified.
    const uid = fixture.role === 'B' ? 900002 : 900001;
    const z = new Proxy(Zotero, {
      get: (target, name) => (name === 'Users' ? { getCurrentUserID: () => uid } : target[name]),
    });
    controller = await ZGCS.start({
      Zotero: z,
      Services,
      IOUtils,
      PathUtils,
      ChromeUtils,
      Components,
      setTimeout,
      clearTimeout,
      rootURI,
    });
    if (!controller) throw Error('Controller did not start');
    Services.scriptloader.loadSubScript(rootURI + 'native-smoke.js', this);
    setTimeout(() => runNativeSmoke(controller), 800);
  } catch (e) {
    await IOUtils.writeJSON(PathUtils.join(profile, 'native-report.json'), {
      setupError: { message: String(e), stack: e.stack },
      finishedAt: new Date().toISOString(),
    });
    Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit);
  }
}
function onMainWindowLoad({ window }) {
  controller?.attachWindow(window);
}
function onMainWindowUnload({ window }) {
  controller?.detachWindow(window);
}
async function shutdown() {
  await controller?.stop();
}
function install() {}
function uninstall() {}
