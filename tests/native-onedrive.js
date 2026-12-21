// Disposable signed-out native test only. No network, no external login.
var runNativeSmoke=async function(c){
 const profile=Zotero.Profile.dir;
 if (Zotero.Users.getCurrentUserID() || !/^paperbridge-smoke-od-/.test(PathUtils.filename(PathUtils.parent(profile))))return;
 const fixtures=await IOUtils.readJSON(PathUtils.join(profile,'native-fixtures.json'));
 if(fixtures.data!==Zotero.DataDirectory.dir||fixtures.profile!==profile)return;
 const result={os:Services.appinfo.OS,version:Zotero.version,build:Services.appinfo.appBuildID,status:'fail',
   realAccounts:false,graph:'simulation in memory',actualNetwork:false,checks:[],rows:[],stage:'init'};
 function check(b,msg){if(!b)throw Error(msg);}
 const save=()=>IOUtils.writeJSON(PathUtils.join(profile,'native-report.json'),result);
 try{
  await Zotero.uiReadyPromise;
  const win=Zotero.getMainWindow(),doc=win.document;
  c.attachWindow(win);
  check(doc.getElementById('paperbridge-login')&&doc.getElementById('paperbridge-drive-join')&&!doc.getElementById('paperbridge-session'),'menu_missing');
  result.checks.push('menu');
  const group=new Zotero.Group({groupID:999000001,name:'Offline OneDrive provider check',version:0,editable:true,filesEditable:true,description:''});
  await group.saveTx();
  const stored=new Map(),parts=new Map();
  const response=(data,status=200,raw=false)=>{
    const b=raw?data:new TextEncoder().encode(JSON.stringify(data));
    let next=b;
    const rd={async read(){if(!next)return{done:true};const value=next;next=null;return{done:false,value}},async cancel(){}};
    return {status,ok:status>=200&&status<300,headers:{get:n=>n==='Content-Length'?String(b.length):null},
      body:{getReader:()=>rd,async cancel(){}}};
  };
  const folder={name:c.transport.folderName,id:'ABC!1',folder:{},parentReference:{driveId:'b!test'}};
  const remote=key=>({id:'ABC!2',name:'999000001-'+key+'.pdf',size:stored.get(key).length,file:{},parentReference:{driveId:'b!test',id:folder.id},
    '@microsoft.graph.downloadUrl':'https://mock.sharepoint.com/file/'+key});
  const original=fetch;
  fetch=async(url,opts)=>{
    if (opts.redirect!=='error'||opts.credentials!=='omit')throw Error('network_policy');
    const u=new URL(url);
    result.stage=u.hostname==='graph.microsoft.com'?'graph':u.hostname==='mock.sharepoint.com'?'bytes':'login';
    if(u.hostname==='login.microsoftonline.com'){
      if(u.pathname.endsWith('devicecode'))return response({device_code:'local-code',user_code:'EXAMPLE',expires_in:45,interval:5});
      return response({access_token:'test-bearer',refresh_token:'local-fake',expires_in:3600,token_type:'Bearer'});
    }
    if(u.hostname==='graph.microsoft.com'){
      check(opts.headers.Authorization==='Bearer test-bearer','bearer');
      if(u.pathname.endsWith('/me/drive'))return response({id:'acct-123'});
      if(u.pathname.includes('/root:/')||u.pathname.endsWith('/ABC!1'))return response(folder);
      const key=u.pathname.match(/999000001-([A-Z0-9]{8})\.pdf/)?.[1];check(!!key,'unknown_url');
      if(u.pathname.endsWith('createUploadSession')){
        check(JSON.parse(opts.body).item['@microsoft.graph.conflictBehavior']==='fail','replace_attempt');
        parts.set(key,[]);return response({uploadUrl:'https://mock.sharepoint.com/upload/'+key});
      }
      return stored.has(key)?response(remote(key)):response({},404);
    }
    if(u.hostname==='mock.sharepoint.com'){
      check(!opts.headers?.Authorization,'leak');
      const k=u.pathname.split('/').pop();
      if(u.pathname.startsWith('/file/'))return response(stored.get(k),200,true);
      const m=opts.headers['Content-Range'].match(/^bytes (\d+)-(\d+)\/(\d+)$/);const off=Number(m[1]),end=Number(m[2])+1,size=Number(m[3]);
      if(off===0)parts.set(k,new Uint8Array(size));
      parts.get(k).set(opts.body,off);
      if(end<size)return response({nextExpectedRanges:[end+'-']},202);
      stored.set(k,parts.get(k));return response(remote(k),201);
    }
    throw Error('unexpected_host');
  };
  result.stage='auth';
  await c.transport.login(code=>check(code==='EXAMPLE','bad_code'));
  result.checks.push('vault');
  await c.transport.bind();
  result.checks.push('bind');
  await c.stop();
  controller=await ZGCS.start(c.h);c=controller;c.attachWindow(win);
  await c.transport.validateConnection(true);result.checks.push('renewal');
  for(const [key,pin] of Object.entries(c.config.oneDrive.papers)){
    result.stage='fixture';await save();
    const item=new Zotero.Item('attachment');
    item.libraryID=group.libraryID;item.key=key;await item.loadPrimaryData();
    item.setField('title','OneDrive local control '+key);
    item.attachmentLinkMode=Zotero.Attachments.LINK_MODE_IMPORTED_FILE;item.attachmentContentType='application/pdf';item.attachmentFilename=key+'.pdf';
    await item.saveTx();await item.updateVersion(1);await item.updateSynced(true);
    const origin=PathUtils.join(fixtures.root,key+'.pdf'),path=await c.files.attachmentPath(item);
    await IOUtils.makeDirectory(PathUtils.parent(path),{ignoreExisting:true,permissions:0o700});
    await IOUtils.copy(origin,path,{noOverwrite:true});item._updateAttachmentStates(true);
    result.stage='publish';
    await c.publish(item);
    const retained=PathUtils.join(fixtures.data,'held-'+key+'.pdf');
    await IOUtils.move(path,retained,{noOverwrite:true});item._updateAttachmentStates(false);
    check(!await IOUtils.exists(path),'local_hit');
    result.stage='download';
    await c.ensure(item);
    check((await c.files.digest(path)).sha256===pin.sha256,'wrong_hash');
    result.stage='reader';
    await win.ZoteroPane.viewAttachment(item.id);
    const reader=Zotero.Reader._readers.find(r=>r.itemID===item.id);
    await reader._initPromise;const view=reader._internalReader._primaryView;await view.initializedPromise;
    await view._ensureBasicPageData(0);
    const pages=view._iframeWindow.PDFViewerApplication.pdfDocument.numPages;
    if (fixtures.expectedPages[key]) check(pages===fixtures.expectedPages[key],'wrong_pages');
    result.rows.push({key,pages,sha256:pin.sha256});
    reader.close();await Zotero.Promise.delay(180);
  }
  result.counters=c.transport.counters;
  const n=Object.keys(c.config.oneDrive.papers).length;
  check(n>0&&result.counters.uploaded===n&&result.counters.readbacks===n&&result.counters.downloaded===n,'counts');
  check(!c.statusText().includes('local-fake'),'private_status');
  result.checks.push('all_pdfs');
  await c.stop();fetch=original;
  result.stage='complete';result.status='pass';
 } catch(e){
  result.code=e.code||e.name;
  if(/^[\w -]{1,100}$/.test(e.message))result.detail=e.message;
  result.stack=(e.stack||'').split('\n').slice(0,4).map(l=>l.split('@')[0].slice(0,40));
 }
 await save();
 Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit);
}
