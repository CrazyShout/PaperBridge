var controller;
var stopUpdateChecks;
var startupGeneration = 0;
var loginTimer;
var waitingGeneration;
async function waitForMemberLogin(generation, host) {
  if (Zotero.Users.getCurrentUserID()) return false;
  // start() already validated this profile before reporting account_changed.
  // Do not read daily credentials here or resume a controller across accounts.
  const daily = PathUtils.join(Zotero.Profile.dir, 'paperbridge', 'binding.json');
  if (!(await IOUtils.exists(daily))) {
    const file = PathUtils.join(Zotero.Profile.dir, 'group-cloud-sync.json');
    const config = await IOUtils.readJSON(file);
    if (!config.relay || !config.expectedUserId) return false;
  }
  if (generation !== startupGeneration) return true;
  waitingGeneration = generation;
  function check() {
    if (generation !== startupGeneration || generation !== waitingGeneration) return;
    const user = Zotero.Users.getCurrentUserID();
    if (!user) {
      loginTimer = setTimeout(check, 1500);
      return;
    }
    waitingGeneration = undefined;
    void startup(host);
  }
  loginTimer = setTimeout(check, 1500);
  return true;
}

async function startup({ rootURI, version }, reason) {
  const generation = ++startupGeneration;
  await Zotero.initializationPromise;
  if (generation !== startupGeneration) return;
  let host;
  try {
    // Only the bundled entry, resolved from Zotero's own install descriptor.
    if (Zotero.platformMajorVersion >= 153) {
      Services.scriptloader.loadSubScriptWithOptions(rootURI + 'plugin.js', {
        target: this, allowUnsafeURL: true,
      });
    } else {
      Services.scriptloader.loadSubScript(rootURI + 'plugin.js', this);
    }
    host = {
      Zotero,
      Services,
      IOUtils,
      PathUtils,
      ChromeUtils,
      Components,
      setTimeout,
      clearTimeout,
      rootURI,
      pluginVersion: version,
      justInstalled: reason === 5, // Zotero ADDON_INSTALL, never an ordinary startup or update
    };
    const next = await ZGCS.start(host);
    if (generation !== startupGeneration) {
      await next?.stop();
      return;
    }
    controller = next;
    for (const win of Zotero.getMainWindows()) controller?.attachWindow(win);
    if (controller) stopUpdateChecks = ZGCS.startUpdateChecks?.(host, () =>
      generation === startupGeneration && next.updateIdle());
  } catch (error) {
    if (error?.code === 'account_changed' && generation === startupGeneration &&
        await waitForMemberLogin(generation, { rootURI, version }).catch(() => false)) return;
    if (generation !== startupGeneration) return;
    const failed = controller;
    controller = undefined;
    await failed?.stop().catch(() => {});
    if (generation !== startupGeneration) return;
    if (host && typeof ZGCS !== 'undefined') {
      controller = ZGCS.recovery?.(host, error);
      if (controller) {
        for (const win of Zotero.getMainWindows?.() ?? []) controller.attachWindow(win);
        stopUpdateChecks = ZGCS.startUpdateChecks?.(host, () =>
          generation === startupGeneration && !!controller?.updateIdle());
      }
    }
    // Do not display raw exceptions. JSON parsing and file errors can contain
    // credentials, sensitive paths or other details from the local profile.
    const text = typeof ZGCS === 'undefined' ? '请检查插件安装包。' : ZGCS.startupMessage(error);
    Zotero.debug('PaperBridge disabled. ' + text);
    Zotero.uiReadyPromise
      .then(() => {
        if (generation !== startupGeneration || !Zotero.ProgressWindow) return;
        const message = new Zotero.ProgressWindow({ closeOnClick: true });
        message.changeHeadline('PaperBridge 未启用');
        message.addDescription(text + ' 文件保护未生效，请先不要修改共享附件。');
        message.show();
        message.startCloseTimer(15000);
      })
      .catch(() => {});
  }
}
function onMainWindowLoad({ window }) {
  controller?.attachWindow(window);
}
function onMainWindowUnload({ window }) {
  controller?.detachWindow(window);
}
async function shutdown() {
  ++startupGeneration;
  clearTimeout(loginTimer);
  stopUpdateChecks?.();
  stopUpdateChecks = undefined;
  waitingGeneration = undefined;
  const previous = controller;
  controller = undefined;
  await previous?.stop();
}
function install() {}
function uninstall() {}
