import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { startupMessage, recovery } from '../plugin/src/main.ts';
import { GateError } from '../shared/model.ts';

const script = await readFile(new URL('../plugin/bootstrap.js', import.meta.url), 'utf8');
function fixture(start) {
  const notices = [],
    debug = [];
  const realm = vm.createContext({
    ZGCS: { start, startupMessage, recovery },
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

for (const daily of [false,true]) test((daily?'daily binding':'invitation')+' waits for desktop sign-in and only attaches the matching account', async () => {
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
    realm.IOUtils.exists=async file=>daily && file==='/test/paperbridge/binding.json';
    realm.IOUtils.readJSON = async file => {
      assert.equal(file,'/test/group-cloud-sync.json');
      if (daily) throw Error('missing legacy file');
      return { relay: {}, expectedUserId: '8' };
    };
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

test('platform 153 loads only the local bundled entry in the bootstrap scope', async () => {
  let loaded;
  const { realm, notices } = fixture(async () => undefined);
  realm.Zotero.platformMajorVersion = 153;
  realm.Services.scriptloader = { loadSubScriptWithOptions(url, opts) {
    loaded = url;
    assert.equal(opts.allowUnsafeURL, true);
    assert.equal(opts.target.Zotero, realm.Zotero);
  }};
  await realm.startup({rootURI:'jar:file:///fixture.xpi!/'});
  assert.equal(loaded,'jar:file:///fixture.xpi!/plugin.js');
  assert.deepEqual(notices,[]);
  await realm.shutdown();
});

test('a broken host keeps one diagnostic menu per window and allows recovery upgrades', async () => {
  let active=0, stopped=0, idle, opened=0;
  const {realm,notices}=fixture(async()=>{throw new GateError('host_hook_unavailable');});
  realm.ZGCS.startUpdateChecks=(_,check)=>{active++;idle=check;return ()=>stopped++;};
  const makeWindow=()=>{
    const element=()=>({
      nodes:[],style:{},events:{},setAttribute(k,v){this[k]=v;},addEventListener(k,v){this.events[k]=v;},
      appendChild(e){e.parent=this;this.nodes.push(e);},remove(){this.parent.nodes=this.parent.nodes.filter(n=>n!==this);},
    });
    const menu=element(),bar=element();
    return {menu,bar,ZoteroStandalone:{openAddonsWindow(){opened++;}},document:{
      getElementById:id=>id==='menu_ToolsPopup'?menu:id==='zotero-tabs-toolbar'?bar:null,
      createXULElement:element,createElementNS:element,
    }};
  };
  const first=makeWindow(),second=makeWindow();
  realm.Zotero.getMainWindows=()=>[first];
  await realm.startup({rootURI:'resource://test/'});
  realm.onMainWindowLoad({window:first});realm.onMainWindowLoad({window:second});
  assert.ok(idle());assert.equal(active,1);
  assert.match(notices.at(-1),/文件保护未生效/);
  for (const w of [first,second]) {
    assert.equal(w.menu.nodes.length,1);
    assert.equal(w.bar.nodes.length,1);
    assert.deepEqual(w.menu.nodes[0].nodes[0].nodes.map(n=>n.id),['paperbridge-updates','paperbridge-plugins']);
    assert.equal(w.bar.nodes[0].id,'paperbridge-recovery');
    w.bar.nodes[0].events.click();
  }
  assert.equal(opened,2);
  realm.onMainWindowUnload({window:second});
  assert.equal(second.menu.nodes.length+second.bar.nodes.length,0);
  assert.equal(first.menu.nodes.length,1);
  await realm.shutdown();
  assert.equal(first.menu.nodes.length+first.bar.nodes.length,0);
  assert.equal(stopped,1);
  assert.ok(!idle());
});
