import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { startupMessage } from '../plugin/src/main.ts';
import { GateError } from '../shared/model.ts';

const script = await readFile(new URL('../plugin/bootstrap.js', import.meta.url), 'utf8');
function fixture(start) {
  const notices = [],
    debug = [];
  const realm = vm.createContext({
    ZGCS: { start, startupMessage },
    Zotero: {
      initializationPromise: Promise.resolve(),
      uiReadyPromise: Promise.resolve(),
      getMainWindows: () => [{}],
      debug: (msg) => debug.push(msg),
      ProgressWindow: class {
        changeHeadline(value) {
          notices.push(value);
        }
        addDescription(value) {
          notices.push(value);
        }
        show() {}
        startCloseTimer() {}
      },
    },
    Services: { scriptloader: { loadSubScript() {} } },
    IOUtils: {},
    PathUtils: {},
    ChromeUtils: {},
    Components: {},
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(script, realm);
  return { realm, notices, debug };
}
test('bootstrap tolerates an inactive controller without warnings or preference edits', async () => {
  const { realm, notices } = fixture(async () => undefined);
  await realm.startup({ rootURI: 'resource://test/' });
  await realm.shutdown();
  assert.deepEqual(notices, []);
});
test('startup diagnostics are actionable and never echo JSON, bearer or paths', async () => {
  for (const e of [
    Error('sensitive/secret/path'),
    new GateError('unsupported_build'),
    new GateError('invalid_state'),
  ]) {
    const { realm, notices, debug } = fixture(async () => {
      throw e;
    });
    await realm.startup({ rootURI: 'resource://test/' });
    await new Promise((r) => setImmediate(r));
    assert.equal(notices.length, 2);
    assert.ok(notices[1].includes('文件保护未生效'));
    assert.ok(![...debug, ...notices].join(' ').includes('secret'));
  }
});
test('shutdown during startup drains the late controller and never attaches it', async () => {
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers();
  let stops = 0,
    windows = 0;
  const { realm } = fixture(async () => {
    started.resolve();
    return gate.promise;
  });
  const job = realm.startup({ rootURI: 'resource://test/' });
  await started.promise;
  await realm.shutdown();
  gate.resolve({
    attachWindow() {
      windows++;
    },
    async stop() {
      stops++;
    },
  });
  await job;
  assert.equal(windows, 0);
  assert.equal(stops, 1);
});
test('failure while attaching a window unwinds active guards exactly once', async () => {
  let stops = 0;
  const { realm } = fixture(async () => ({
    attachWindow() {
      throw Error('failure');
    },
    async stop() {
      stops++;
    },
  }));
  await realm.startup({ rootURI: 'resource://test/' });
  await realm.shutdown();
  assert.equal(stops, 1);
});

test('invitation waits for desktop sign-in and only attaches the matching account', async () => {
  for (const branch of ['match', 'wrong', 'shutdown']) {
    let id = false,
      attaches = 0,
      attempts = 0;
    const { realm, notices } = fixture(async () => {
      attempts++;
      if (id !== 8) throw new GateError('account_changed');
      return {
        attachWindow() {
          attaches++;
        },
        async stop() {},
      };
    });
    const queue = [];
    realm.setTimeout = (cb) => queue.push(cb);
    realm.clearTimeout = () => {};
    realm.Zotero.Profile = { dir: '/test' };
    realm.Zotero.Users = { getCurrentUserID: () => id };
    realm.PathUtils.join = (...args) => args.join('/');
    realm.IOUtils.readJSON = async () => ({ relay: {}, expectedUserId: '8' });
    await realm.startup({ rootURI: 'resource://test/' });
    assert.equal(notices.length, 0);
    assert.equal(queue.length, 1);
    queue.shift()();
    assert.equal(attempts, 1);
    if (branch === 'shutdown') await realm.shutdown();
    id = branch === 'wrong' ? 9 : 8;
    queue.shift()();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(attempts, branch === 'shutdown' ? 1 : 2);
    assert.equal(attaches, branch === 'match' ? 1 : 0);
    assert.equal(notices.length, branch === 'wrong' ? 2 : 0);
    assert.equal(queue.length, 0);
    await realm.shutdown();
  }
});
