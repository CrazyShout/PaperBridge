// Test only. Run against a disposable, signed-out native host with no real invite or network service.
async function startup({ rootURI, version:installedVersion }) {
  await Zotero.initializationPromise;
  await Zotero.uiReadyPromise;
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
    let clipboard = '';
    const z = new Proxy(Zotero, { get: (t, k) => k === 'Users' ? {
      getCurrentUserID: () => user, getCurrentName: () => 'Test member',
      getCurrentEmails: () => ['member@example.org'],
    } : k === 'Utilities' ? new Proxy(t[k],{get:(v,n)=>n==='Internal'?new Proxy(v[n],{
      get:(obj,key)=> key==='copyTextToClipboard' ? text=>{ clipboard=text; } : obj[key],
    }):v[n]}) : t[k] });
    const h = {
      Zotero: z,
      Services,
      IOUtils,
      PathUtils,
      ChromeUtils,
      Components,
      setTimeout,
      clearTimeout,
      rootURI, pluginVersion:installedVersion,
    };
    const win = Zotero.getMainWindow();
    const doc = win.document;
    const find = (id) => doc.getElementById('paperbridge-' + id);
    const server = {
      kind: 'paperbridge-server-v2',
      mode: 'baidu-openlist',
      siteId: '11111111-2222-4333-8444-555555555555',
      groupId: '999000001',
      origin: 'https://join.example.org',
      storageNamespace: 'test-namespace',
      hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + 'A'.repeat(43),
    };
    const source = PathUtils.join(root, 'group.paperbridge');
    await IOUtils.writeJSON(source, server);
    let picked = source;
    class Picker {
      init() {}
      appendFilter() {}
      async show() {
        return 1;
      }
      get returnOK() {
        return 1;
      }
      get file() {
        return picked;
      }
    }
    const fakeServices=new Proxy(Services,{get:(t,k)=>k==='prompt'?{
      alert(_win,_title,text){ proofs.alert=text; },
    }:t[k]});
    const onboardingHost = {
      ...h,
      ChromeUtils: {
        importESModule(path) {
          if (path.endsWith('filePicker.mjs')) return { FilePicker: Picker };
          return ChromeUtils.importESModule(path);
        },
      },
      Services: fakeServices,
    };
    const waitUntil = async (ready) => {
      for (let i = 0; i < 60 && !ready(); i++) await Zotero.Promise.delay(25);
    };
    const checkSetup = name => {
      const panel = find('panel').querySelector('section');
      const original = panel.style.width;
      for (const width of [320, 400, 474]) {
        panel.style.width = width+'px';
        if (panel.scrollWidth > panel.clientWidth+1) throw Error('setup-overflow-'+name);
        for (const el of panel.querySelectorAll('button,input,select')) {
          if (!el.getClientRects().length) continue;
          const r=el.getBoundingClientRect();
          if (r.height<27 || el.scrollHeight>el.clientHeight+1 ||
            el.localName==='button' && el.scrollWidth>el.clientWidth+1) throw Error('setup-clipped-'+name+'-'+el.localName);
        }
      }
      panel.style.width = original;
      check(true, 'setup-layout-'+name);
    };
    // Exercise a later patch and a removed storage hook with the actual host's
    // remaining interfaces. Both substitutions are confined to this sandbox.
    const later = new Proxy(z, { get: (t,k) => k==='version' ? '11.8.9' : t[k] });
    const nextHost = { ...onboardingHost, Zotero:later,
      Services:new Proxy(fakeServices,{get:(t,k)=>k==='appinfo' ?
        {OS:Services.appinfo.OS,appBuildID:'20300101000000'}:t[k]}) };
    const laterSetup=await ZGCS.start(nextHost);
    laterSetup.attachWindow(win);
    check(find('join') && !find('activity') && storage.getEnabledForLibrary===helper,'later-build-onboarding');
    await laterSetup.stop();
    const missing=new Proxy(later,{get:(t,k)=>k==='Sync' ?
      {Storage:{Local:{}},Runner:t.Sync.Runner,Data:t.Sync.Data}:t[k]});
    let issue;
    try { await ZGCS.start({...nextHost,Zotero:missing}); } catch(e) { issue=e; }
    check(issue?.code==='host_hook_unavailable' && issue.section==='storage','missing-hook-detected');
    const fallback=ZGCS.recovery(nextHost,issue);
    fallback.attachWindow(win);fallback.attachWindow(win);
    check(find('recovery') && find('updates') && find('plugins') &&
      !find('join') && !find('manage') && !find('activity') && !doc.getElementById('zgcs-publish') &&
      storage.getEnabledForLibrary===helper && Zotero.Prefs.get('sync.storage.groups.enabled')===true &&
      doc.querySelectorAll('#paperbridge-menu').length===1,'recovery-ui-only');
    await fallback.stop();
    check(!find('menu') && !find('recovery') && !find('updates'),'recovery-cleanup');
    const first = await ZGCS.start(onboardingHost);
    check(typeof first.connect === 'function' && storage.getEnabledForLibrary === helper, 'idle-no-hooks');
    first.attachWindow(win);
    check(find('join')?.textContent==='连接群组','generic-toolbar');
    const opening = first.connect(win);
    await waitUntil(() => find('panel'));
    const form = find('panel');
    check(find('recover')?.getClientRects().length && find('first')?.getClientRects().length &&
      !find('submit')?.getClientRects().length && !form.querySelector('input')?.getClientRects().length,
      'account-choice-before-contact');
    checkSetup('account-choice');
    find('first').click();
    check(
      form?.querySelectorAll('input').length === 2 && form.querySelector('select')?.options.length === 3,
      'native-contact-and-roles',
    );
    check(
      form.querySelector('select').value === 'member' && form.textContent.includes('OpenList'),
      'member-default',
    );
    check(form.querySelector('input').value==='Test member' && form.querySelector('input[type=email]').value==='member@example.org','local-prefill');
    checkSetup('submit');
    check(find('recover')?.textContent==='用 Zotero 账号恢复','account-recovery-visible');
    check(form.querySelector('select').parentElement.style.display==='none','member-simple-default');
    [...form.querySelectorAll('button')].find(b=>b.textContent==='更改身份').click();
    check(form.querySelector('select').parentElement.style.display==='block','optional-roles');
    const bounds = form.querySelector('section').getBoundingClientRect();
    check(bounds.width > 300 && bounds.height > 150, 'application-form-visible');
    form.querySelector('button').click();
    await opening;
    check(
      !find('panel') && !(await IOUtils.exists(PathUtils.join(profile, 'paperbridge', 'binding.json'))),
      'cancel-no-binding',
    );
    const oldName = b.name;
    b.name='VeryLongSharedGroupName'.repeat(4);
    await b.saveTx();
    const second = {...server,groupId:String(b.groupID),origin:'https://two.example.org'};
    const directory = {kind:'paperbridge-groups-v1',groups:[server,second,{...server,groupId:'999000099'}]};
    await IOUtils.writeJSON(source,directory);
    const selection = first.connect(win);
    await waitUntil(() => find('choices'));
    const activeGroups = find('choices').querySelectorAll('button[data-group]');
    check(activeGroups.length===2 && !find('choices').textContent.includes('999000099'),'only-synced-groups');
    checkSetup('choose');
    find('choices').querySelector('[data-group="999000002"]').click();
    await waitUntil(() => find('submit'));
    check(find('panel').textContent.includes('two.example.org') && find('panel').textContent.includes(b.name) &&
      !find('panel').textContent.includes('join.example.org'),'selected-server-only');
    find('panel').querySelector('button').click();
    await selection;
    check(!(await IOUtils.exists(PathUtils.join(profile,'paperbridge','request.json'))),'no-unrequested-application');
    b.name=oldName;
    await b.saveTx();
    const previousDescription=a.description;
    a.description='Team [PaperBridge] https://untrusted.example.org';
    await a.saveTx();
    const marked=first.connect(win,'quick');
    await waitUntil(()=>find('choices'));
    check(find('choices').querySelectorAll('button[data-group]').length===1 &&
      !find('choices').textContent.includes('untrusted.example.org'),'marker-has-no-authority');
    find('choices').querySelector('[data-group]').click();
    await waitUntil(()=>find('submit'));
    check(find('panel').textContent.includes(server.origin)&&!find('panel').textContent.includes(second.origin),'marker-pinned-to-import');
    find('panel').querySelector('button').click();
    await marked;
    a.description=previousDescription;
    await a.saveTx();
    await IOUtils.writeJSON(source,server);
    // Use the real host key generator and loopback HTTP listener. No web
    // identity, external SSH connection or storage provider is required.
    const nativeFetch=globalThis.fetch;
    let launched='',identityCalls=0,identityError='';
    const oauthToken=Services.uuid.generateUUID().toString().slice(1,-1);
    const verifier=Services.uuid.generateUUID().toString().slice(1,-1);
    const callback='http://127.0.0.1:43119/paperbridge/zotero';
    const fakeDirectory=PathUtils.join(root,'account-test');
    await IOUtils.makeDirectory(fakeDirectory);
    let verifiedRequest,sessionReads=0,allow=false;
    const accountHost={...onboardingHost,Zotero:new Proxy(z,{get:(target,k)=>
      k==='Profile'?{dir:fakeDirectory}:k==='launchURL'?url=>{launched=url;}:target[k]})};
    const relay={host:'8.8.8.8',sshUser:'fake',sshPort:22,hostKey:server.hostKey,localPort:31556,remotePort:31555};
    // Only the pinned-connection transport is simulated. Never launch SSH.
    accountHost.ChromeUtils={importESModule(uri){
      const original=onboardingHost.ChromeUtils.importESModule(uri);
      if (!uri.endsWith('/Subprocess.sys.mjs')) return original;
      const subprocess=original.Subprocess;
      return {Subprocess:{
        ERROR_END_OF_FILE:subprocess.ERROR_END_OF_FILE,
        getEnvironment:()=>subprocess.getEnvironment(),
        async call(options) {
          if (options.command==='/usr/bin/ssh-keygen' ||
              (options.command.endsWith('cmd.exe') && options.arguments.some(a=>a.includes('ssh-keygen.exe'))))
            return subprocess.call(options);
          if (!allow || !options.arguments.includes('-NT') || !options.arguments.includes('fake@8.8.8.8'))
            throw Error('unexpected-subprocess');
          const gate=Promise.withResolvers();
          let ready=false;
          return {wait:()=>gate.promise,kill:async()=>gate.resolve({exitCode:0}),stdin:{close:async()=>{}},
            stderr:{read:async()=>{
              const text=ready?'':'Local forwarding listening on 127.0.0.1 port 31556.\nEntering interactive session';
              ready=true;
              return new win.TextEncoder().encode(text);
            }}};
        },
      }};
    }};
    const accountSetup=await ZGCS.start(accountHost);
    await first.stop();
    accountSetup.attachWindow(win);
    try {
      globalThis.fetch=async (url,opts)=>{
        if (url==='http://127.0.0.1:31556/v1/session' && allow && verifiedRequest) {
          sessionReads++;
          return new win.Response(JSON.stringify({schemaVersion:1,storageNamespace:server.storageNamespace,
            userId:verifiedRequest.userId,groups:[{groupId:server.groupId,write:true}],boundReads:1,
            publicationIndex:1,maxBytes:104857600,attachmentFormats:['application/pdf','text/html','image/png'],
            membership:{role:'member',deviceId:verifiedRequest.requestId,groupId:server.groupId}}));
        }
        const data=JSON.parse(opts.body);
        if (url!==server.origin+'/paperbridge/v1/receipt' || data.email || data.name ||
            data.userId!==String(user) || !data.bearerHash || data.requested!=='member') {
          identityError='unexpected-request';
          throw Error(identityError);
        }
        identityCalls++;
        if (data.action==='account-start')
          return new win.Response(JSON.stringify({kind:'paperbridge-identity-v1',requestId:data.requestId,oauthToken}));
        if (data.action==='account-finish' && data.oauthToken===oauthToken && data.verifier===verifier) {
          if (!allow) return new win.Response('{}',{status:403});
          verifiedRequest=data;
          return new win.Response(JSON.stringify({kind:'paperbridge-receipt-v2',status:'approved',
            userId:data.userId,requestId:data.requestId,requested:'member',role:'member',relay,
            siteId:server.siteId,groupId:server.groupId,storageNamespace:server.storageNamespace,maxBytes:104857600}));
        }
        identityError='unexpected-proof';
        throw Error(identityError);
      };
      const begin=accountSetup.connect(win);
      await waitUntil(()=>find('recover'));
      find('recover').click();
      for (let i=0;i<220 && !launched && !proofs.alert;i++)await Zotero.Promise.delay(50);
      if (!launched)throw Error('native-identity-launch '+(proofs.alert||identityError||'timeout'));
      check(launched==='https://www.zotero.org/oauth/authorize?oauth_token='+oauthToken+'&identity=1' &&
        find('panel')?.textContent.includes('在浏览器中确认身份'),'native-identity-only');
      checkSetup('identity');
      const send=token=>nativeFetch(callback+'?oauth_token='+token+'&oauth_verifier='+verifier,
        {redirect:'error',credentials:'omit',cache:'no-store',referrerPolicy:'no-referrer'});
      const wrong=await send('wrong');
      check(wrong.status===400 && identityCalls===1,'native-wrong-callback-denied');
      const success=await send(oauthToken);
      if (success.status!==200)throw Error('callback HTTP '+success.status);
      check(!(await success.text()).includes(verifier),'native-callback-private');
      await begin;
      const suspended=PathUtils.join(fakeDirectory,'paperbridge','request.json');
      const requestText=await IOUtils.readUTF8(suspended);
      check(!identityError && identityCalls===2 && proofs.alert?.includes('identity_denied') &&
        !requestText.includes(oauthToken) && !requestText.includes(verifier) && !requestText.includes('member@example.org') &&
        !await IOUtils.exists(PathUtils.join(fakeDirectory,'paperbridge','binding.json')) &&
        accountSetup.app.needsIdentity && !find('copy') && !find('activity'),'native-identity-fail-closed');
      delete proofs.alert;
      const closed=await send(oauthToken).then(()=>false,()=>true);
      check(closed,'native-callback-closed');
      checkSetup('resume');
      const cancel=Array.from(find('panel').querySelectorAll('button')).find(b=>b.textContent==='退出恢复');
      cancel.click();
      await waitUntil(()=>!accountSetup.app.pending);
      check(identityCalls===2 && !accountSetup.app.pending && storage.getEnabledForLibrary===helper,
        'native-recovery-no-application');
      await waitUntil(()=>!accountSetup.connecting);
      launched='';
      const changed=accountSetup.connect(win);
      await waitUntil(()=>find('recover'));
      find('recover').click();
      for (let i=0;i<200 && !launched && !proofs.alert;i++)await Zotero.Promise.delay(40);
      if (!launched) {
        const cause=String(proofs.alert || '').match(/\[([a-z_]+)\]/)?.[1] || (proofs.alert?'other':'timeout');
        throw Error('native-account-restart-'+cause);
      }
      check(!!launched,'native-account-restart');
      user=900002;
      const switched=await send(oauthToken);
      await changed;
      check(switched.status===400 && identityCalls===3 &&
        !await IOUtils.exists(PathUtils.join(fakeDirectory,'paperbridge','binding.json')) &&
        !accountSetup.app.current,'native-switched-during-identity');
      user=900001;
      delete proofs.alert;
      allow=true;launched='';
      const accepted=accountSetup.connect(win,'recover');
      await waitUntil(()=>launched);
      check(!!launched && identityCalls===4,'native-same-account-retry');
      const reply=await send(oauthToken);
      await accepted;
      if (!find('activity')) throw Error('account-not-active '+(proofs.alert||identityError||'unknown'));
      const installed=await IOUtils.readJSON(PathUtils.join(fakeDirectory,'paperbridge','binding.json'));
      check(reply.status===200 && identityCalls===5 && sessionReads>0 && installed.expectedUserId==='900001' &&
        installed.profileId===verifiedRequest.requestId && !find('join') && !await IOUtils.exists(suspended) &&
        storage.getEnabledForLibrary(a.libraryID)===false && storage.getEnabledForLibrary(b.libraryID)===true &&
        storage.getEnabledForLibrary(pp)===before,'native-recovered-device-attached');
      delete proofs.alert;
    } finally {
      globalThis.fetch=nativeFetch;
      await accountSetup.stop();
    }
    check(!find('join'),'onboarding-cleanup');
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
      c.attachWindow(win);
      check(find('manage')?.hidden === true, 'admin-hidden-until-verified');
      check(find('admin-code')?.hidden === true,'admin-code-hidden-until-verified');
      check(find('export')?.hidden === true, 'profile-export-hidden');
      check(find('uploads')?.hidden === true, 'history-hidden-until-verified');
      const membership = {
        groupId: '999000001',
        deviceId: cfg.profileId,
        role: 'owner',
        pending: 1,
        notice: 1,
      };
      c.transport.session = {
        membership,
        maxBytes: 104857600,
        groups: [{ groupId: membership.groupId, write: true }],
      };
      membership.policy = {
        mode: 'manual',
        generation: 'initial',
        revision: 'initial',
        retry: true,
        maxBytes: 104857600,
        enabledAt: 0,
      };
      const pending = {
        name: 'Test member',
        email: 'member@example.org',
        id: '11111111-a111-4000-8111-111111111111',
        userId: '900003',
        status: 'pending',
        requested: 'admin',
        created: Date.now(),
      };
      let items = [pending, {...pending,id:'33333333-3333-4333-8333-333333333333',requested:'member',name:'Second device'}];
      const decisions = [];
      const prompts = [];
      host.Services = {
        appinfo: Services.appinfo,
        prompt: {
          confirm(_win, _title, txt) {
            prompts.push(txt);
            return true;
          },
        },
      };
      c.transport.validateConnection = async () => {};
      let versions={revision:'initial',now:Date.now(),rules:[]};
      const savedVersions=[];
      let testList, listCalls=0;
      const reminders=[];
      const confirmations=[];
      const roleChanges=[];
      c.transport.manage = async (data) => {
        if (data.action==='set-role') {
          const old=testList.items[0];
          if(data.revision!==old.roleRevision || data.id!==old.id) throw Error('role-revision');
          roleChanges.push(data);
          testList.items[0]={...old,role:data.role,roleChangedAt:Date.now(),roleRevision:'d'.repeat(64),
            roleAdmins:data.role==='admin'?1:0};
          return {ok:true,id:data.id,role:data.role};
        }
        if (data.action==='confirm-admin') {
          confirmations.push(data);
          testList.items[0]={...testList.items[0],role:'admin',adminChallenge:false,adminConfirmedAt:Date.now()};
          return {ok:true};
        }
        if (data.action === 'list') {
          listCalls++;
          return { role: membership.role, groupId: membership.groupId, policy: membership.policy,clientPolicies:versions,
            stats: {version:1,now:Date.now(),total:24},
            items: items.map(i=>i.status==='pending' ? i : {...i,clientVersion:'0.19.0',usage:{
              seen:Date.now(),checked:Date.now(),indexed:12,uploads:3,upBytes:1024,downloads:2,
              downBytes:2097152,lastAt:Date.now(),direction:'down',result:'cloud',
              coverage:{present:3,total:4,received:2,reported:Date.now()-1000},
            }}),
            ...testList,
          };
        }
        if (data.action === 'remind') {
          reminders.push(data);
          const device=testList.items.find(x=>x.id===data.id);
          const reminder={state:'pending',target:data.target,sentAt:testList.stats.now,fetchedAt:0};
          device.update={reminder,health:null};
          return reminder;
        }
        if (data.action === 'clients') {
          if(data.revision!==versions.revision)throw Error('revision');
          savedVersions.push(data);
          const now=Date.now();
          versions={revision:savedVersions.length===1?'31111111-1111-4111-8111-111111111111':
            '42222222-2222-4222-8222-222222222222',now,rules:data.mode==='off'?[]:[
              {minimum:data.minimum,mode:data.mode,enforceAt:now+data.graceHours*3600000,changedAt:now},
            ]};
          return versions;
        }
        if (data.action === 'policy') {
          membership.policy = {
            ...data,
            generation: '31204105-0101-4101-8101-321000000000',
            revision: '41100000-0101-4101-8101-321000000000',
            enabledAt: Date.now()-60000,
          };
          return membership.policy;
        }
        decisions.push(data);
        items = data.action === 'approve' ? [{ ...pending, status: 'approved', role: data.role }] : [];
        return { ok: true };
      };
      c.refreshStatus();
      check(
        !find('manage').hidden && find('manage').getAttribute('label').includes('1'),
        'admin-pending-count',
      );
      check(!find('export').hidden, 'profile-export-owner-only');
      find('activity').click();
      await waitUntil(() => find('panel')?.querySelector('select'));
      check(
        find('panel')?.textContent.includes('Test member') &&
          find('panel').querySelector('select')?.value === 'admin',
        'approval-panel',
      );
      check(
        find('panel').textContent.includes('拒绝') && find('panel').textContent.includes('通过'),
        'approval-actions',
      );
      const inspectLayout = async (name) => {
        const panel=find('panel').querySelector('section');
        const measure=()=> {
          const rect = n=>n.getBoundingClientRect();
          const summary = [];
          const initial=panel.style.cssText;
          const scroller=panel.querySelector('.pb-content');
          const priorOffset=scroller?.scrollTop;
          for (const w of [868,708,490,320]){
            panel.style.maxWidth='none';
            panel.style.width = w+'px';
            // Compare complete row geometry at a common origin. A scrolled
            // child can share screen coordinates with the toolbar outside
            // its clipping rectangle. Check the scroll boundary separately.
            if (scroller) scroller.scrollTop=0;
            const ctrl = [...panel.querySelectorAll('input,select,button')];
            const rows=ctrl.map(n=>rect(n));
            if (panel.scrollWidth>panel.clientWidth+1) throw Error('panel-overflow-'+name+'-'+w);
            for(let j=0;j<rows.length;j++){
              const a=rows[j];
              if(!a.width||!a.height||a.left<rect(panel).left-1||a.right>rect(panel).right+1)
                throw Error('bounds-'+name+'-'+w+'-'+j);
              for(let i=0;i<j;i++){
                const b=rows[i];
                if(Math.min(a.right,b.right)-Math.max(a.left,b.left)>1&&Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>1)
                  throw Error('overlap-'+name+'-'+w);
              }
            }
            const actions=panel.querySelector('.pb-actions');
            if(actions && w===708){
              const bottoms=Array.from(actions.querySelectorAll('input,select,button')).map(n=>rect(n).bottom);
              if(Math.max(...bottoms)-Math.min(...bottoms)>1)throw Error('action-baseline');
            }
            if (scroller) {
              if (scroller.scrollWidth>scroller.clientWidth+1) throw Error('content-overflow-'+name+'-'+w);
              const nav=panel.querySelector('.pb-nav') || panel.querySelector('.pb-header');
              const initialNav=rect(nav);
              const labels=scroller.querySelector('.pb-columns, .pb-file-cols');
              const naturalTop=labels?.getClientRects().length ? rect(labels).top-rect(scroller).top : null;
              scroller.scrollTop=scroller.scrollHeight;
              if (scroller.scrollTop>0) {
                const top=rect(scroller).top;
                if (rect(nav).bottom>top+1 || Math.abs(rect(nav).top-initialNav.top)>1 ||
                    !['auto','scroll'].includes(win.getComputedStyle(scroller).overflowY))
                  throw Error('scroll-boundary-'+name+'-'+w);
                // A short list can scroll less than the preceding totals row.
                // Until it reaches the edge, the sticky header scrolls normally.
                if (naturalTop!==null && (win.getComputedStyle(labels).position!=='sticky' ||
                    Math.abs(rect(labels).top-top-Math.max(0,naturalTop-scroller.scrollTop))>1))
                  throw Error('column-heading-'+name+'-'+w);
              }
            }
            summary.push([w,rows.length,Math.round(rect(panel).height)]);
          }
          panel.style.cssText=initial;
          if (scroller) scroller.scrollTop=priorOffset;
          return summary;
        };
        const results=measure();
        check(results.length===4,'alignment-'+name);
      };

      await inspectLayout('pending');
      const button = (label) =>
        Array.from(find('panel').querySelectorAll('button')).find((b) => b.textContent.startsWith(label));
      button('通过').click();
      check(
        !decisions.length && !prompts.length && find('panel').textContent.includes('10 位'),
        'code-required',
      );
      find('panel').querySelector('select').value = 'reader';
      const field=find('panel').querySelector('.pb-actions input');
      const paste=(text, target=field)=>{
        const event=new win.Event('paste',{cancelable:true});
        Object.defineProperty(event,'clipboardData',{value:{getData:()=>text}});
        target.dispatchEvent(event);
      };
      const msg='PaperBridge 入组核对 · 群组 999000001 · Zotero ID 900003 · 设备 11111111 · 核对码 ABCDE12345';
      const quickPaste=find('panel').querySelector('input[aria-label="粘贴核对信息"]');
      paste(msg.replace('11111111','33333333'),quickPaste);
      check(!field.value && find('panel').querySelectorAll('.pb-actions input')[1].value==='ABCDE12345' &&
        !decisions.length,'same-user-different-device');
      paste(msg.replace('900003','900004'));
      check(!field.value && !decisions.length && !prompts.length,'reject-wrong-message');
      paste(msg);
      check(field.value==='ABCDE12345' && !decisions.length && !prompts.length,'paste-never-approves');
      await inspectLayout('matched');
      button('通过').click();
      await waitUntil(() => find('panel')?.textContent.includes('暂无待审批'));
      check(
        decisions.length === 1 &&
          decisions[0].action === 'approve' &&
          decisions[0].role === 'reader' &&
          decisions[0].code === 'ABCDE12345' &&
          prompts[0]?.includes('只读成员'),
        'approval-downgrade-confirmed',
      );
      button('已授权').click();
      await waitUntil(() => button('详情'));
      const panelText=()=>find('panel')?.textContent || '';
      const cards=()=>Array.from(find('panel').querySelectorAll('.pb-device'));
      const summary=()=>cards()[0].querySelector('.pb-metrics');
      check(panelText().includes('只读成员') && !button('通过') && !button('撤销权限'),'approved-device-row');
      const metrics = summary();
      check(metrics?.querySelectorAll('.pb-metric').length===4 &&
        ['本地文献','目录同步','待更新','3 份','2 份','1 KiB','2 MiB'].every(label=>metrics.textContent.includes(label)) &&
        ['在线','最近连接','下载失败','网盘暂不可用'].every(label=>panelText().includes(label)),
        'private-device-summary');
      const ring = find('panel').querySelector('.pb-ring');
      check(ring?.textContent === '75%' && ring.getAttribute('aria-valuenow') === '3' &&
        ring.getAttribute('aria-valuemax') === '4' && panelText().includes('其中插件下载 2 篇'),
        'distinct-local-papers');
      check(panelText().includes('PaperBridge 0.19.0') && !find('panel').querySelector('.pb-version-low'),'member-version');
      const toggle=button('详情');
      const detail=doc.getElementById(toggle.getAttribute('aria-controls'));
      check(detail?.hidden && !detail.childNodes.length && toggle.getAttribute('aria-expanded')==='false' &&
        !panelText().includes('索引进度') && !panelText().includes('12 / 24'),'directory-number-collapsed');
      await inspectLayout('approved');
      const columns=find('panel').querySelector('.pb-columns');
      const dialog=find('panel').querySelector('section');
      const savedWidth=dialog.style.cssText;
      dialog.style.maxWidth='none';
      dialog.style.width='868px';
      const align=(x,y,edge='left')=>Math.abs(x.getBoundingClientRect()[edge]-y.getBoundingClientRect()[edge])<=1;
      const cells=['.pb-identity','.pb-build','.pb-coverage','.pb-directory','.pb-sent','.pb-downloaded'];
      check(columns.children.length===6 && cells.every((name,j)=>
        align(columns.children[j],cards()[0].querySelector(name),j<4?'left':'right')) &&
        win.getComputedStyle(columns).position==='sticky','device-column-alignment');
      check(!panelText().includes(pending.email) && !panelText().includes('Zotero ID '+pending.userId) &&
        !find('panel').querySelector('details.pb-note').open,'summary-no-private-contact');
      dialog.style.width='320px';
      check(!columns.getClientRects().length &&
        Array.from(metrics.querySelectorAll('.pb-label')).every(el=>el.getBoundingClientRect().height>=15),
        'narrow-visible-metric-labels');
      dialog.style.cssText=savedWidth;
      const baseCalls=listCalls;
      toggle.click();
      check(toggle.textContent==='收起' && toggle.getAttribute('aria-expanded')==='true' && !detail.hidden &&
        ['目录确认','12 / 24 条','目录检查','文献上报','设备编号','申请时间','撤销权限'].every(s=>detail.textContent.includes(s)),
        'directory-expanded');
      check(detail.textContent.includes(pending.email) && detail.textContent.includes(pending.userId),
        'disclosure-restores-contact');
      await inspectLayout('directory-open');
      toggle.click();
      check(detail.hidden && !button('撤销权限') && !panelText().includes('12 / 24') && listCalls===baseCalls,
        'directory-toggle-local');
      const savedItems=items;
      check(pending.id !== membership.deviceId,'distinct-application-and-owner');
      const newDevice=(id,fields={})=>({...savedItems[0],id:id+'2222222-1111-4111-8111-222222222222',...fields});
      const now=Date.now();
      const done={seen:now-480000,checked:now-480000,indexed:855,uploads:0,upBytes:0,downloads:0,downBytes:0,
        direction:null,result:null,lastAt:null};
      testList={stats:{version:1,now,total:855},ownerVersion:installedVersion,ownerUsage:done,
        legacy:[{id:newDevice('6').id,role:'reader',userId:'900006',clientVersion:'0.19.0',usage:done}],
        items:[newDevice('1',{name:'Synthetic device',usage:done,clientVersion:null}),
          newDevice('2',{usage:{...done,indexed:null,checked:null},clientVersion:'0.19.0'}),
          newDevice('3',{userId:'900004',usage:null,clientVersion:null}),
          newDevice('4',{userId:'900005',usage:{...done,indexed:856},clientVersion:'not-a-version'})]};
      button('刷新').click();
      await waitUntil(()=>cards().length===6);
      const [synced,waiting,empty,bad,legacy,owner]=cards();
      check(synced.textContent.includes('已是最新') && synced.textContent.includes('离线') &&
        synced.textContent.includes('版本未上报') && synced.textContent.includes('待上报') &&
        !synced.querySelector('.pb-ring') && !panelText().includes('855 / 855') &&
        !synced.textContent.includes('需升级'),'directory-current-independent');
      check(synced.querySelector('.pb-summary').textContent.includes('12222222') &&
        waiting.querySelector('.pb-summary').textContent.includes('22222222'),'same-user-devices');
      check(waiting.textContent.includes('待同步') && !waiting.textContent.includes('已是最新') &&
        empty.textContent.includes('尚未收到设备活动') && bad.textContent.includes('设备统计暂不可用') &&
        !bad.textContent.includes('not-a-version'),'directory-missing-data');
      check(legacy.textContent.includes('PaperBridge 0.19.0') && owner.textContent.includes('PaperBridge '+installedVersion),
        'version-legacy-and-owner');
      const open=card=>card.querySelector('.pb-disclosure').click();
      open(synced);open(waiting);open(legacy);open(owner);
      check(synced.textContent.includes('855 / 855 条') && waiting.textContent.includes('尚未确认') &&
        !waiting.textContent.includes('855 / 855') && !legacy.textContent.includes('撤销权限') &&
        !owner.textContent.includes('撤销权限') && !empty.querySelector('.pb-device-details').childNodes.length,
        'independent-details-and-roles');
      await inspectLayout('directory-multiple');
      testList={...testList,stats:{...testList.stats,total:856},items:[...testList.items].reverse()};
      button('刷新').click();
      await waitUntil(()=>cards().length===6 && cards()[3].textContent.includes('855 / 856 条'));
      check(cards()[3].textContent.includes('待更新') && !cards()[0].querySelector('.pb-device-details').childNodes.length,
        'directory-refresh-by-device');
      // Devices on older clients still report their own metadata and local
      // availability. A newer admin can show both against a common denominator.
      const priorList=testList;
      const report=(total,present)=>({...done,coverage:{total,present,received:0,reported:now-480000}});
      const renderCounts=async (total,stale=false)=>{
        const first=cards()[0];
        testList={...priorList,stats:{...priorList.stats,papers:{total,checked:total==null?null:now,stale}},
          items:priorList.items.map((v,i)=>({...v,usage:i===3?report(412,409):i===1?report(415,409):v.usage})),
          ownerUsage:report(415,415)};
        button('刷新').click();
        await waitUntil(()=>!first.isConnected && cards().length===6);
      };
      await renderCounts(415);
      const idle=cards()[3], myRecord=cards().at(-1);
      check(find('panel').querySelector('.pb-scope-total')?.textContent.includes('415 篇') &&
        idle.textContent.includes('离线') && idle.textContent.includes('409 / 415 篇') &&
        idle.textContent.includes('412 / 415 篇') && idle.textContent.includes('待同步 3 篇') &&
        idle.querySelector('.pb-ring')?.textContent==='98%' &&
        idle.querySelector('.pb-ring')?.getAttribute('aria-valuemax')==='415','group-denominator-offline');
      check(idle.textContent.includes('待取 PDF3 篇') && idle.textContent.includes('855 / 856 条') &&
        cards()[1].textContent.includes('415 / 415 篇') && cards()[1].textContent.includes('409 / 415 篇') &&
        myRecord.querySelector('.pb-ring')?.textContent==='100%' && !cards()[4].querySelector('.pb-ring'),
        'metadata-and-files-independent');
      await inspectLayout('paper-counts');
      await renderCounts(416);
      check(cards()[3].textContent.includes('待同步 4 篇') && cards()[3].textContent.includes('409 / 416 篇') &&
        cards()[5].textContent.includes('415 / 416 篇'),'offline-total-changes-on-upload');
      await renderCounts(411);
      check(!cards()[3].querySelector('.pb-ring')&&cards()[3].textContent.includes('待重新核对')&&
        !panelText().includes('415 / 411'),'obsolete-counts-hidden');
      await renderCounts(415,true);
      check(panelText().includes('总数待更新')&&!find('panel').querySelector('.pb-ring') &&
        !panelText().includes('待同步 3 篇'),'stale-group-count');
      await renderCounts(null,true);
      check(panelText().includes('全组文献总数待核对')&&!find('panel').querySelector('.pb-ring')&&
        !panelText().includes('409 / 412'),'unavailable-group-count');
      testList=priorList;
      const failure={automatic:'on',result:'timeout',checkedAt:now-20000,offer:''};
      const health={automatic:'plugin_off',result:'current',checkedAt:now-20000,offer:''};
      testList.updateSupport=1;
      testList.ownerUpdate={health,reminder:null};
      testList.items[0].clientVersion=installedVersion;
      testList.items[0].update={health:failure,reminder:null};
      testList.items[1].clientVersion=installedVersion;
      testList.items[1].update={health:{...failure,result:'private-error'},reminder:null};
      button('刷新').click();
      await waitUntil(()=>cards().length===6 && cards()[0].textContent.includes('更新检查异常'));
      const [failed,invalid,eligible,unknown,early,mine]=cards();
      open(failed);open(invalid);
      check(failed.textContent.includes('自动更新已开启') && failed.textContent.includes('上次检查') &&
        failed.textContent.includes('失败原因连接 GitHub 超时') &&
        !failed.querySelector('.pb-remind'),'update-check-and-failure');
      check(mine.textContent.includes('本插件未开启') && !mine.querySelector('.pb-remind') &&
        !panelText().includes('private-error') && invalid.textContent.includes('自动更新未上报'),'update-privacy');
      check(unknown.querySelector('.pb-remind').textContent==='复制提醒' &&
        eligible.querySelector('.pb-remind').textContent==='发送更新提醒' &&
        early.querySelector('.pb-remind').textContent==='发送更新提醒','update-old-fallback');
      await inspectLayout('update-status');
      const backupFetch=globalThis.fetch,originalConfirm=host.Services.prompt.confirm;
      try {
        const control=eligible.querySelector('.pb-remind');
        host.Services.prompt.confirm=()=>false;
        control.click();
        check(!reminders.length && !control.disabled,'reminder-cancel');
        host.Services.prompt.confirm=()=>true;
        const base='https://github.com/CrazyShout/PaperBridge/releases/download/v'+installedVersion+'/';
        const xpi=base+'PaperBridge-'+installedVersion+'.xpi';
        const entry={version:installedVersion,update_link:xpi,
          update_hash:'sha256:f16d05ec6b29248d2c61adb1e9263f78e4f7bace1b955014a2d17872cfe4064d',
          applications:{zotero:{strict_min_version:'10.0.11',strict_max_version:'11.*'}}};
        let badPackage=true;
        globalThis.fetch=async url=>{
          if(url!==xpi && url!==base+'updates.json')throw Error('unexpected-url');
          const bytes=new win.TextEncoder().encode(url===xpi?(badPackage?'wrong':'fixture'):
            JSON.stringify({addons:{'paperbridge@local.research':{updates:[entry]}}}));
          const stream=new win.Response(bytes);
          return {ok:true,url,body:stream.body,headers:stream.headers};
        };
        control.click();
        await waitUntil(()=>panelText().includes('提醒未发送'));
        check(!reminders.length && !control.disabled,'reminder-rejects-unverified-package');
        badPackage=false;
        control.click();control.click();
        await waitUntil(()=>cards().length===6 && cards()[2].textContent.includes('待设备连接'));
        check(reminders.length===1 && reminders[0].id===testList.items[2].id &&
          reminders[0].target===installedVersion && cards()[2].querySelector('.pb-remind').disabled &&
          !savedVersions.length && versions.rules.length===0,'reminder-one-device-only');
      } finally {globalThis.fetch=backupFetch;host.Services.prompt.confirm=originalConfirm;}
      testList={accountRecovery:1,items:[{...savedItems[0],viaAccount:true,
        accountId:'abb00000-2111-4111-8111-222222222222'}],
        inactiveAccounts:[{id:'abb00000-3111-4111-8111-222222222222',role:'member',userId:'900004',name:'Dormant'}]};
      button('刷新').click();
      await waitUntil(()=>panelText().includes('Dormant'));
      button('详情').click();
      check(panelText().includes('Zotero 账号恢复') && !!button('移除这台设备') &&
        find('panel').querySelectorAll('.pb-danger').length>=2 && !!button('撤销账号权限'),
        'account-and-device-distinct');
      await inspectLayout('account-actions');
      const questions=[];
      host.Services.prompt.confirm=(_w,_t,p)=>{questions.push(p);return false;};
      button('移除这台设备').click();
      button('撤销账号权限').click();
      host.Services.prompt.confirm=originalConfirm;
      check(questions.length===2 && questions[0].includes('保留账号授权') &&
        questions[1].includes('所有设备') && decisions.length===1,'account-actions-cancel');
      check(!button('确认管理权限'),'no-admin-for-ordinary-device');
      testList.items[0]={...testList.items[0],role:'member',requested:'member',adminChallenge:true};
      button('刷新').click();
      await waitUntil(()=>button('确认管理权限'));
      check(!!button('确认管理权限') && panelText().includes('待确认管理权限'),'owner-device-confirmation');
      await inspectLayout('admin-confirmation');
      let offeredCode='bad',accepted=false;
      host.Services.prompt.prompt=(_w,_t,p,input)=>{input.value=offeredCode;return true;};
      host.Services.prompt.confirm=(_w,_t,p)=>accepted && p.includes('仅授予这台设备') && p.includes('主管理员权限');
      button('确认管理权限').click();
      check(!confirmations.length && panelText().includes('10 位管理核对码'),'admin-code-required');
      offeredCode='aaabbbccc1';
      button('确认管理权限').click();
      check(!confirmations.length,'admin-code-cancelled');
      accepted=true;
      button('确认管理权限').click();
      await waitUntil(()=>panelText().includes('管理确认'));
      host.Services.prompt.confirm=originalConfirm;
      delete host.Services.prompt.prompt;
      check(confirmations.length===1 && confirmations[0].code==='AAABBBCCC1' &&
        confirmations[0].id===testList.items[0].id && !button('确认管理权限') &&
        !panelText().includes('AAABBBCCC1') && panelText().includes('管理确认'),'admin-confirmed-once');
      check(!button('保存角色'),'old-service-no-role-editor');
      testList={roleManagement:1,accountRecovery:1,items:[
        {...savedItems[0],requested:'member',role:'member',canPromote:true,roleRevision:'c'.repeat(64),
          roleAdmins:0,roleDevices:2,viaAccount:false,accountId:'abb00000-2111-4111-8111-222222222222'}]};
      const editor=()=>find('panel')?.querySelector('.pb-role-editor select');
      const selectRole=r=>{editor().value=r;editor().dispatchEvent(new win.Event('change'));};
      button('刷新').click();
      await waitUntil(()=>editor());
      check(editor()?.value==='member' && button('保存角色')?.disabled &&
        Array.from(editor().options).map(o=>o.textContent).join()==='只读成员,组员,管理员','owner-role-options');
      selectRole('admin');
      check(!button('保存角色').disabled && panelText().includes('仅授予这台设备管理权限'),'admin-role-scope');
      await inspectLayout('role-editor');
      const rolePrompts=[];
      let acceptedRole=false;
      host.Services.prompt.confirm=(_w,_t,message)=>{rolePrompts.push(message);return acceptedRole;};
      button('保存角色').click();
      check(!roleChanges.length && rolePrompts[0].includes('组员 → 管理员') &&
        rolePrompts[0].includes('设备 '+pending.id.slice(0,8)),'role-cancel-no-write');
      acceptedRole=true;
      const roleButton=button('保存角色');
      roleButton.click();roleButton.click();
      await waitUntil(()=>editor()?.value==='admin' && panelText().includes('已保存'));
      check(roleChanges.length===1 && roleChanges[0].id===pending.id && roleChanges[0].role==='admin' &&
        roleChanges[0].revision==='c'.repeat(64) && panelText().includes('角色修改') &&
        !panelText().includes('c'.repeat(64)),'role-editor-promoted');
      selectRole('reader');
      check(panelText().includes('全部管理权限') && panelText().includes('2 台已授权设备'),'role-demotion-scope');
      button('保存角色').click();
      await waitUntil(()=>editor()?.value==='reader' && panelText().includes('已保存'));
      check(roleChanges.length===2 && roleChanges[1].role==='reader' &&
        rolePrompts.at(-1).includes('管理员 → 只读成员'),'role-editor-demoted');
      host.Services.prompt.confirm=originalConfirm;
      testList.items[0]={...testList.items[0],canPromote:false};
      button('刷新').click();
      await waitUntil(()=>editor()?.options[2].disabled);
      check(editor().options[2].disabled && editor().options[1].disabled,'role-before-first-connection');
      testList.items[0]={...testList.items[0],role:'member',requiresCode:true,viaAccount:true};
      button('刷新').click();
      await waitUntil(()=>editor()?.value==='member');
      check(editor().options[2].disabled && panelText().includes('获取管理核对码'),'role-restored-code-required');
      testList.items[0]={...testList.items[0],self:true,canPromote:true};
      button('刷新').click();
      await waitUntil(()=>panelText().includes('本人设备'));
      check(!editor() && !button('保存角色'),'role-no-self-promotion');
      button('收起').click();
      testList=undefined;
      button('刷新').click();
      await waitUntil(()=>cards().length===1);
      check(!button('撤销权限') && !panelText().includes('855 / 856') && prompts.length===1 && decisions.length===1,
        'details-no-write');
      button('详情').click();
      button('撤销权限').click();
      await waitUntil(() => find('panel')?.textContent.includes('暂无已批准'));
      check(
        decisions[1]?.action === 'revoke' && decisions[1].id === pending.id && prompts.length === 2,
        'revoke-confirmed',
      );
      items = [pending];
      button('待审批').click();
      await waitUntil(() => button('拒绝'));
      button('拒绝').click();
      await waitUntil(() => find('panel')?.textContent.includes('暂无待审批'));
      check(decisions[2]?.action === 'reject' && prompts.length === 3, 'reject-confirmed');
      button('群组同步设置').click();
      await waitUntil(() => button('保存群组设置'));
      await inspectLayout('policy');
      check(find('panel').querySelector('select').value === 'manual', 'manual-initial-policy');
      find('panel').querySelector('select').value = 'all';
      button('保存群组设置').click();
      await waitUntil(() => find('panel').textContent.includes('已保存到服务器'));
      check(
        membership.policy.mode === 'all' &&
          prompts.length === 4 &&
          find('panel').textContent.includes('已保存到服务器'),
        'save-policy',
      );
      button('版本要求').click();
      await waitUntil(()=>button('保存版本要求'));
      let controls=Array.from(find('panel').querySelectorAll('select'));
      check(controls.length===3 && controls[0].value===installedVersion && controls[1].value==='off' &&
        controls[2].disabled && !!button('保存版本要求').disabled,'releases-default-optional');
      check(find('panel').textContent.includes('0.18.0') && find('panel').textContent.includes('未限制'),'legacy-warning');
      controls[1].value='required';
      controls[1].dispatchEvent(new win.Event('change'));
      check(!controls[2].disabled && !button('保存版本要求').disabled &&
        find('panel').textContent.includes('需升级'),'release-requirement');
      await inspectLayout('release');
      // Intercept both tagged requests in the signed-out fixture. Never touch
      // the network or install an extension during the owner workflow.
      const restoreFetch=globalThis.fetch;
      let mismatch=true, hits=0;
      try {
        const base='https://github.com/CrazyShout/PaperBridge/releases/download/v'+installedVersion+'/';
        const xpi=base+'PaperBridge-'+installedVersion+'.xpi';
        const entry={version:installedVersion,update_link:xpi,
          update_hash:'sha256:f16d05ec6b29248d2c61adb1e9263f78e4f7bace1b955014a2d17872cfe4064d',
          applications:{zotero:{strict_min_version:'10.0.11',strict_max_version:'11.*'}}};
        globalThis.fetch=async url=>{
          if(url!==xpi && url!==base+'updates.json')throw Error('unexpected-url');
          hits++;
          const bytes=new win.TextEncoder().encode(url===xpi?(mismatch?'bad':'fixture'):
            JSON.stringify({addons:{'paperbridge@local.research':{updates:[entry]}}}));
          const stream=new win.Response(bytes);
          return {ok:true,url,body:stream.body,headers:stream.headers};
        };
        controls[2].value='24';
        controls[2].dispatchEvent(new win.Event('change'));
        button('保存版本要求').click();
        await waitUntil(()=>find('panel').textContent.includes('无法核验'));
        check(hits===2 && !savedVersions.length && !button('保存版本要求').disabled,'owner-rejects-corrupt-xpi');
        mismatch=false;
        button('保存版本要求').click();
        await waitUntil(()=>find('panel').textContent.includes('已保存版本要求'));
        check(hits===4 && savedVersions[0].mode==='required' && savedVersions[0].graceHours===24 &&
          savedVersions[0].minimum===installedVersion && prompts.at(-1).includes('未上报'),'owner-schedules-version');
        controls=Array.from(find('panel').querySelectorAll('select'));
        controls[1].value='off';
        controls[1].dispatchEvent(new win.Event('change'));
        button('保存版本要求').click();
        await waitUntil(()=>savedVersions.length===2 && find('panel').textContent.includes('已保存版本要求'));
        check(hits===4 && savedVersions[1].mode==='off' && !versions.rules.length,'owner-rollback-without-github');
        controls=Array.from(find('panel').querySelectorAll('select'));
      }finally{globalThis.fetch=restoreFetch;}
      controls[0].value='other';
      controls[0].dispatchEvent(new win.Event('change'));
      const custom=find('panel').querySelector('input');
      custom.value='99999.0.0';custom.dispatchEvent(new win.Event('input'));
      check(button('保存版本要求').disabled,'future-version-refused');
      await inspectLayout('custom-release');
      membership.role='admin';
      button('刷新').click();
      await waitUntil(()=>find('panel').textContent.includes('仅主管理员'));
      check(!button('保存版本要求') && !find('panel').querySelector('input'),'delegates-read-only');
      membership.role='owner';
      host.Services = fakeServices;
      host.ChromeUtils = onboardingHost.ChromeUtils;
      picked=PathUtils.join(root,'team.xpi');
      c.transport.manage=async data=>data.action==='profile'?server:undefined;
      check(!find('package').hidden && find('more')?.contains(find('export')),'private-package-requires-owner');
      find('package').dispatchEvent(new win.Event('command'));
      await waitUntil(()=>proofs.alert);
      check(!!(await IOUtils.exists(picked)) && proofs.alert?.includes('只把这个 XPI'),'native-owner-export');
      delete proofs.alert;
      const jar='jar:'+Services.io.newFileURI(Zotero.File.pathToFile(picked)).spec+'!/';
      const tmpPr=PathUtils.join(root,'onboarding');
      await IOUtils.makeDirectory(tmpPr);
      const memberHost={...onboardingHost, rootURI:jar, justInstalled:true,
        Zotero:new Proxy(z,{get:(t,k)=>k==='Profile'?{dir:tmpPr}:t[k]})};
      const unbound=await new ZGCS.Onboarding(memberHost).restore();
      find('panel')?.dispatchEvent(new win.Event('pb-close'));
      const menu=find('menu');
      menu.remove();
      try {
        unbound.attachWindow(win);
        await waitUntil(()=>find('panel')?.querySelector('input[type=email]'));
        check(find('join')?.textContent==='正在处理…' && find('panel')?.textContent.includes(server.origin),'one-package-entry');
        check(!await IOUtils.exists(PathUtils.join(tmpPr,'paperbridge','request.json')),'no-call-before-consent');
        let sent=0;
        const request={userId:'900003',group:server.groupId,device:'11111111',role:'member',
          status:'pending',submitted:true,code:'ABCDE12345'};
        unbound.app.submit=async (site,form)=>{
          if(site.origin!==server.origin||form.requested!=='member'||form.email!=='member@example.org') throw Error('form');
          sent++;unbound.app={pending:true,current:request};
        };
        find('first').click();
        find('submit').click();
        await waitUntil(()=>find('copy'));
        check(sent===1 && clipboard==='' && !!find('copy'),'explicit-submit');
        check(!!find('recover'),'prior-pending-recovery');
        checkSetup('copy');
        find('copy').click();
        check(clipboard.includes('Zotero ID 900003') && clipboard.includes(request.code) &&
          !clipboard.includes('@')&&!clipboard.includes(server.origin),'safe-copy');
      } finally {
        await unbound.stop();
        doc.getElementById('menu_ToolsPopup').appendChild(menu);
        host.Services=Services;
      }
      membership.role = 'member';
      delete membership.pending;
      c.refreshStatus();
      check(find('manage').hidden && find('package').hidden && !find('panel'), 'admin-view-clears-after-role-change');
      check(find('admin-code').hidden,'ordinary-member-no-admin-code');
      membership.adminEligible=true;
      const initialService=host.Services, requestCode=c.transport.adminCode;
      let shownCode='';
      try {
        host.Services={appinfo:Services.appinfo,prompt:{alert(_w,_t,txt){shownCode=txt;}}};
        c.transport.adminCode=async()=>'AB12345678';
        c.refreshStatus();
        check(!find('admin-code').hidden && find('manage').hidden && find('package').hidden,'eligible-device-no-admin');
        find('admin-code').dispatchEvent(new win.Event('command'));
        await waitUntil(()=>shownCode.includes('AB12345678'));
        check(shownCode.includes('AB12345678') && shownCode.includes(cfg.profileId.slice(0,8)) &&
          !String(find('activity').title).includes('AB12345678'),'eligible-device-code-private');
        c.transport.session.groups[0].write=false;
        c.refreshStatus();
        check(find('admin-code').hidden,'read-only-no-admin-code');
      } finally {
        c.transport.session.groups[0].write=true;
        host.Services=initialService;c.transport.adminCode=requestCode;
        delete membership.adminEligible;c.refreshStatus();
      }
      check(find('uploads').hidden, 'history-capability-required');
      c.transport.session.activityFeed = true;
      c.refreshStatus();
      check(!find('uploads').hidden && find('manage').hidden, 'member-history-without-admin');
      const originalUploads = c.transport.uploads;
      c.transport.uploads = async (groupId,before) => {
        if (groupId !== '999000001') throw Error('history-scope');
        return {uploads:[{attachmentKey:'ATTACH01',userId:'900003',sizeBytes:2048,
          at:before ? null : Date.now(),mimeType:'application/pdf'}],next:before ? null : 2};
      };
      find('activity').click();
      await waitUntil(()=>find('panel')?.hasAttribute('data-transfers'));
      check(!!button('群组上传记录') && !button('成员管理')?.getClientRects().length &&
        !button('查看未上传')?.getClientRects().length &&
        !find('panel').querySelector('details').open,'status-member-no-admin');
      button('群组上传记录').click();
      await waitUntil(()=>find('panel')?.querySelector('article'));
      check(find('panel')?.textContent.includes('Zotero ID 900003') &&
        find('panel')?.textContent.includes('附件 ATTACH01') && !!button('下一页'), 'upload-history-entry');
      check(find('panel').querySelector('.pb-file-cols').textContent.includes('发布者') &&
        find('panel').querySelector('.pb-file-row .pb-key').textContent==='ATTACH01' &&
        find('panel').querySelector('.pb-gap-by').textContent.includes('Zotero ID 900003'),
        'publication-columns');
      await inspectLayout('uploads');
      button('下一页').click();
      await waitUntil(()=>find('panel')?.textContent.includes('时间未记录'));
      check(!!button('上一页') && !button('下一页'), 'history-missing-time');
      button('上一页').click();
      await waitUntil(()=>button('下一页'));
      check(!button('上一页') && !!button('下一页'),'history-back');
      c.transport.session.activityFeed = false;
      c.refreshStatus();
      check(find('uploads').hidden && !find('panel'),'history-closes-after-capability-change');
      c.transport.uploads = originalUploads;
      check(storage.getEnabledForLibrary(a.libraryID) === false, 'chosen-group-only');
      check(storage.getEnabledForLibrary(b.libraryID) === true, 'other-group-unchanged');
      check(storage.getEnabledForLibrary(pp) === before, 'personal-unchanged');
      check(Zotero.Prefs.get('sync.storage.groups.enabled') === true, 'preference-unchanged');
      doc.getElementById('zgcs-status').dispatchEvent(new win.Event('command'));
      await waitUntil(()=>find('panel')?.hasAttribute('data-transfers'));
      check(find('panel')?.hasAttribute('data-transfers') && find('panel').querySelector('details').open &&
        !panelText().includes(cfg.sessionToken),'status-technical-details');
      user = 900002;
      c.refreshStatus();
      check(!find('panel'),'status-cleared-on-account-change');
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
        const newTask = Object.values(c.state.tasks).find((t) => t.attachmentKey === item.key);
        check(
          newTask?.auto?.generation === membership.policy.generation && newTask.state === 'waiting_metadata',
          'auto-enqueue-' + name,
        );
        item.version = 1;
        item.synced = true;
        await item.saveTx({ skipSyncedUpdate: true });
        c.transport.changes = async () => undefined;
        await c.runQueue();
        check(uploads === 1 && newTask.state === 'ready', 'auto-upload-' + name);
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
      // A real Zotero transaction can omit the add notification. The lookup
      // is synthetic, the SQL inventory, staging, old and new keys are real.
      const aParent=new Zotero.Item('journalArticle');
      aParent.libraryID=a.libraryID;
      aParent.setField('title','PaperBridge fixture · same-name translation');
      await aParent.saveTx();
      const syncedItem=async(it,v)=>{
        it.version=v;it.synced=true;await it.saveTx({skipSyncedUpdate:true});
      };
      await syncedItem(aParent,2);
      const example=PathUtils.join(root,'translated.pdf');
      await IOUtils.copy(PathUtils.join(root,'sample.pdf'),example);
      const imported=async(silent=false)=>Zotero.Attachments.importFromFile({
        file:example,title:'Translated attachment',parentItemID:aParent.id,contentType:'application/pdf',
        saveOptions:{skipNotifier:silent},
      });
      const published=new Map(),sent=[];
      const activeTask=it=>Object.values(c.state.tasks).find(t=>t.attachmentKey===it.key);
      c.transport.metadata=async i=>{
        const item=await z.Items.getByLibraryAndKeyAsync(a.libraryID,i.attachmentKey);
        return {key:item.key,version:item.version,parentItemKey:aParent.key,hasOfficialFile:false};
      };
      c.transport.publish=async(i,snapshot,m,op,checkBefore,gen,revision)=>{
        checkBefore();
        if(gen!==membership.policy.generation || m.parentItemKey!==aParent.key ||
            await IOUtils.computeHexDigest(snapshot,'sha256')!==m.sha256) throw Error('repair-staging');
        published.set(i.attachmentKey,m);sent.push({key:i.attachmentKey,revision});return m;
      };
      const firstFile=await imported();
      await syncedItem(firstFile,3);
      await c.runQueue();
      check(activeTask(firstFile)?.state==='ready' && published.has(firstFile.key),'initial-pdf-uploaded');
      firstFile.deleted=true;await firstFile.saveTx();
      const nextBytes=await IOUtils.read(PathUtils.join(root,'sample.pdf'));
      await IOUtils.write(example,new win.Uint8Array([...nextBytes,10,37,50,10]));
      const replacement=await imported(true);
      await syncedItem(replacement,5);
      check(firstFile.key!==replacement.key && PathUtils.filename(firstFile.getFilePath())===PathUtils.filename(replacement.getFilePath()) &&
        !activeTask(replacement),'missed-add-same-name');
      const comparisons=[];
      const service=c.transport;
      service.session.gapCheck=true;
      service.gaps=async(group,keys,purpose)=>{
        if(group!=='999000001'||keys.includes(firstFile.key)||!keys.includes(replacement.key))throw Error('candidate-set');
        comparisons.push(purpose);
        return {generation:membership.policy.generation,examined:keys.length,unavailable:0,
          items:[{key:replacement.key,version:5,creator:String(user),name:'Add User',added:Date.now()-1000,
            parent:aParent.key,mimeType:'application/pdf',official:false}]};
      };
      const manageOriginal=service.manage;
      service.manage=async data=>{
        if(data.action!=='list')throw Error('read-only');
        return {role:'admin',items:[],groupId:membership.groupId,policy:membership.policy,clientPolicies:versions};
      };
      membership.role='admin';
      c.refreshStatus();
      check(!find('manage').hidden,'admin-access-restored');
      const waitingForSource=c.taskFor(replacement,'download');
      waitingForSource.error='not_published';
      const stateBeforeView=JSON.stringify(c.state.tasks);
      find('activity').click();
      await waitUntil(()=>find('panel')?.querySelector('.pb-issue-title')?.textContent.includes('translated.pdf'));
      check(panelText().includes('1 项待办') && !!button('查看未上传')?.getClientRects().length &&
        !!button('成员管理')?.getClientRects().length && !comparisons.length &&
        find('panel').querySelector('.pb-issue-title')?.textContent==='translated.pdf' &&
        find('panel').querySelector('.pb-issue-meta')?.textContent.includes(replacement.key),
        'status-exact-filename-without-query');
      checkSetup('transfers');
      membership.role='member';c.refreshStatus();
      check(!button('查看未上传').getClientRects().length && !button('成员管理').getClientRects().length &&
        JSON.stringify(c.state.tasks)===stateBeforeView && !comparisons.length,'status-role-rechecked');
      membership.role='admin';c.refreshStatus();
      button('查看未上传').click();
      await waitUntil(()=>find('panel')?.querySelector('.pb-gap'));
      check(find('panel').querySelector('.pb-gap')?.textContent.includes(replacement.key) &&
        comparisons.join()==='admin' && JSON.stringify(c.state.tasks)===stateBeforeView,'status-opens-live-gap');
      find('panel').querySelector('.pb-close').click();
      // Remove only the fixture's synthetic download and restore the missed-add setup.
      delete c.state.tasks[Object.keys(c.state.tasks).find(k=>c.state.tasks[k]===waitingForSource)];
      comparisons.length=0;
      find('activity').click();
      check(find('panel')?.hasAttribute('data-transfers') && !button('查看未上传').getClientRects().length &&
        !panelText().includes(replacement.key),'status-cleared-after-resolution');
      button('成员管理').click();
      await waitUntil(()=>find('panel')?.querySelector('.pb-tab[data-page=approved]'));
      check(find('panel').querySelector('.pb-tab[data-page=approved]').getAttribute('aria-pressed')==='true',
        'status-opens-approved');
      find('panel').querySelector('.pb-close').click();
      find('manage').dispatchEvent(new win.Event('command'));
      await waitUntil(()=>find('panel') && button('未上传'));
      check(!!find('panel') && !!button('未上传'),'admin-can-inspect-gaps');
      button('未上传').click();
      await waitUntil(()=>find('panel')?.querySelector('.pb-gap'));
      check(panelText().includes('Add User') && panelText().includes('Zotero ID '+user) &&
        panelText().includes('translated.pdf') && panelText().includes(replacement.key) &&
        !panelText().includes(firstFile.key) && !!button('定位附件') && !activeTask(replacement),'gap-creator-and-filename');
      const gapRow=find('panel').querySelector('.pb-gap');
      const gapHelp=find('panel').querySelector('details.pb-note');
      check(gapRow.querySelector('.pb-key').textContent===replacement.key &&
        gapRow.querySelector('.pb-gap-by').textContent.includes('添加者') &&
        gapRow.querySelector('.pb-file-mark').textContent==='PDF' &&
        !gapHelp.open,'gap-file-identity');
      gapHelp.querySelector('summary').click();
      check(gapHelp.open && gapHelp.textContent.includes('发布所选附件') && comparisons.join()==='admin',
        'gap-help-local');
      await inspectLayout('unpublished');
      find('panel').querySelector('.pb-close').click();
      membership.role='member';service.manage=manageOriginal;
      c.refreshStatus();
      check(find('manage').hidden && sent.length===1 && comparisons.join()==='admin','gap-view-no-write');
      c.scheduleRepair();await c.runQueue();
      check(sent.length===2 && sent[1].revision===5 && sent[1].key===replacement.key &&
        activeTask(replacement)?.state==='ready' && !activeTask(replacement).repairVersion,'automatic-repair');
      check(published.get(replacement.key).sha256!==published.get(firstFile.key).sha256 &&
        await IOUtils.computeHexDigest(replacement.getFilePath(),'sha256')===published.get(replacement.key).sha256,
        'no-deleted-sibling-reuse');
      c.scheduleRepair();await c.runQueue();
      check(sent.length===2 && comparisons.join()==='admin,repair','no-duplicate-repair');
      membership.role='admin';
      const clean=await c.unpublished(0,()=>true);
      check(!clean.items.length && clean.checked===4 && !clean.unavailable,'resolved-gap-disappears');
      membership.role='member';
      service.session.gapCheck=false;
      const target = await Zotero.Attachments.importFromFile({
        file: PathUtils.join(root, 'sample.pdf'),
        libraryID: pp,
        contentType: 'application/pdf',
      });
      check(!c.managed(target), 'skip-personal-pdf');
      check(Object.keys(c.state.tasks).length === 5, 'no-extra-uploads');
      if (Zotero.platformMajorVersion>=153) {
        // The second library tab has different element ids. No paper may be
        // published from the previous view while a tab is selected.
        const tabs=win.Zotero_Tabs, pane=win.ZoteroPane, firstTab=tabs.selectedID;
        const firstView=pane.libraryView, publish=c.publish, originalServices=host.Services;
        host.Services=fakeServices;
        const picked=[];
        const previousError=c.showError;
        c.showError=(_win,error)=>{proofs.tabError=String(error.code||error.name);};
        c.publish=async item=>{picked.push(item.id);};
        const secondTab=tabs.addLibraryTab({select:true});
        try {
          const view=await pane.waitForLibraryView(secondTab);
          check(view?.loaded && view!==firstView && view.tabID===tabs.selectedID,'second-library-loaded');
          await pane.selectItem(replacement.id,{libraryView:view});
          check(pane.getSelectedItems().length===1 && pane.getSelectedItems()[0].id===replacement.id,
            'second-library-selected');
          check(c.managed(pane.getSelectedItems()[0]), 'second-selected-managed');
          const publishMenu=doc.getElementById('zgcs-publish');
          check(!publishMenu.disabled,'second-publish-available');
          publishMenu.dispatchEvent(new win.Event('command'));
          await waitUntil(()=>picked.length || proofs.tabError);
          check(!proofs.tabError && picked.join()===String(replacement.id),'publish-only-active-library');
          tabs.select(firstTab);
          await pane.selectItem(target.id,{libraryView:firstView});
          check(tabs.selectedID===firstTab && pane.getSelectedItems()[0]?.id===target.id &&
            !c.managed(pane.getSelectedItems()[0]),'first-library-still-private');
          check(doc.querySelectorAll('#paperbridge-activity').length===1 &&
            doc.querySelectorAll('#paperbridge-menu').length===1,'one-menu-per-window');
        } finally {
          c.publish=publish;
          c.showError=previousError;
          host.Services=originalServices;
          delete proofs.alert;
          tabs.close(secondTab);
        }
      }
      const duplicate = await Zotero.DB.executeTransaction(async () =>
        Zotero.Attachments.copyAttachmentToLibrary(target, a.libraryID),
      );
      check(
        duplicate.key !== target.key &&
          Object.values(c.state.tasks).some((t) => t.attachmentKey === duplicate.key && t.auto),
        'personal-copy-event',
      );
      check(
        (await IOUtils.computeHexDigest(duplicate.getFilePath(), 'sha256')) ===
          (await IOUtils.computeHexDigest(target.getFilePath(), 'sha256')),
        'personal-copy-unchanged',
      );
      const oldSession=c.transport.session;
      const blocked={kind:'required',minimum:'99.0.0'};
      c.transport.recordUpdate(blocked);
      await waitUntil(()=>!!find('upgrade-now'));
      check(find('upgrade-now')?.textContent==='立即升级' && find('panel').textContent.includes('需要升级') &&
        find('panel').textContent.includes('99.0.0') && !find('panel').textContent.includes('稍后'),'forced-dialog');
      checkSetup('forced-update');
      check(find('activity').textContent.includes('需要更新') && find('manage').hidden &&
        find('uploads').hidden && doc.getElementById('zgcs-publish').disabled,'blocked-actions');
      const kept=JSON.stringify(c.state.tasks);
      await c.runQueue();
      check(kept===JSON.stringify(c.state.tasks),'forced-update-keeps-tasks');
      check(!c.managed(target)&&storage.getEnabledForLibrary(b.libraryID)===true &&
        storage.getEnabledForLibrary(a.libraryID)===false,'forced-update-preserves-libraries');
      find('panel').dispatchEvent(new win.Event('pb-close'));
      check(c.transport.requiresUpdate && !find('panel'),'dismissal-cannot-resume');
      find('activity').click();
      check(!!find('upgrade-now'),'click-reopens-upgrade');
      c.transport.recordUpdate(undefined);
      c.transport.session=oldSession;
      c.refreshStatus();
      check(!find('panel') && !c.transport.requiresUpdate && !doc.getElementById('zgcs-publish').disabled,'restriction-removed');
      c.transport.recordUpdate({kind:'warn',minimum:'99.0.1'});
      check(!find('panel') && find('activity').textContent.includes('建议更新') && !c.transport.requiresUpdate,'optional-no-forced-dialog');
      c.transport.recordUpdate(undefined);
      membership.policy.mode = 'manual';
      const manual = await Zotero.Attachments.importFromFile({
        file: PathUtils.join(root, 'sample.pdf'),
        libraryID: a.libraryID,
        contentType: 'application/pdf',
      });
      check(
        !Object.values(c.state.tasks).some((t) => t.attachmentKey === manual.key),
        'disabled-ignores-new-local',
      );
      check(
        !(await IOUtils.exists(PathUtils.join(Zotero.DataDirectory.dir, 'group-cloud-sync'))),
        'no-legacy-directory',
      );
    } finally {
      await c.stop();
    }
    check(storage.getEnabledForLibrary === helper, 'earlier-wrapper-restored');
    const bindingFile=PathUtils.join(d,'binding.json');
    const bindingHash=await IOUtils.computeHexDigest(bindingFile,'sha256');
    const restored=await ZGCS.start({...host,Zotero:later,Services:nextHost.Services});
    try{
      restored.attachWindow(win);
      check(!!find('activity')&&!find('join')&&restored.config.profileId===cfg.profileId&&
        storage.getEnabledForLibrary(a.libraryID)===false && storage.getEnabledForLibrary(b.libraryID)===true &&
        storage.getEnabledForLibrary(pp)===before,'later-build-resumes-binding');
      check((await IOUtils.computeHexDigest(bindingFile,'sha256'))===bindingHash &&
        Object.keys(restored.state.tasks).length===Object.keys(c.state.tasks).length,'later-build-preserves-journal');
    }finally{await restored.stop();}
    check(storage.getEnabledForLibrary===helper && !find('activity') && !find('menu'),'later-build-shutdown');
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
