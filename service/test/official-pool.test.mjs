import assert from 'node:assert/strict';
import test from 'node:test';
import { connect } from 'node:net';
import { EventEmitter } from 'node:events';
import { createServer, constants, sensitiveHeaders } from 'node:http2';
import { OfficialPool } from '../official-pool.mjs';
import { safeFetch } from '../common.mjs';
import { ZoteroAuthority } from '../zotero.mjs';

const origin='https://api.zotero.org';
const headers={'Zotero-API-Key':'fixture', 'Zotero-API-Version':'3', Accept:'application/json'};

// Use real HTTP/2 frames on a local socket. Only the TLS handshake is
// simulated, so no real credentials or network access are necessary.
async function fixture(t, handler, fallback=()=>assert.fail('unexpected fallback')) {
  const server=createServer();
  let opens=0, warm=0;
  const seen=[];
  server.on('stream',(stream,h)=>{
    stream.on('error',()=>{});
    seen.push(h[':path']);
    assert.equal(h[':authority'],'api.zotero.org');
    assert.equal(h[':scheme'],'https');
    assert.equal(h[':method'],'GET');
    assert.equal(h['zotero-api-key'],headers['Zotero-API-Key']);
    assert.ok(h[sensitiveHeaders].includes('zotero-api-key'));
    assert.ok(h[sensitiveHeaders].includes(':path'));
    handler(stream,h[':path']);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const pool=new OfficialPool(undefined,fallback,config=>{
    assert.equal(config.host,'api.zotero.org');
    assert.equal(config.servername,config.host);
    assert.equal(config.port,443);
    assert.ok(config.rejectUnauthorized);
    opens++;
    const socket=connect(server.address().port,'127.0.0.1');
    socket.once('connect',()=>{
      Object.assign(socket,{authorized:true,alpnProtocol:'h2'});
      socket.emit('secureConnect');
    });
    return socket;
  });
  t.after(()=>{pool.close();server.close();});
  const read=(path,extra={})=>safeFetch(pool.fetch.bind(pool),origin+path,
    {headers,onReused:()=>{warm++;},...extra},1048576,4000);
  return {read,pool,seen,counts:()=>[opens,warm]};
}
function success(s,value) {
  s.respond({':status':200});
  s.end(value);
}
test('one official session shares concurrent setup and resets only the delayed stream',async t=>{
  const entered=Promise.withResolvers();
  const f=await fixture(t,(s,path)=>{
    if(path==='/groups/123') {entered.resolve(s);return;}
    success(s,path);
  });
  const ctrl=new AbortController();
  const stalled=f.read('/groups/123',{signal:ctrl.signal});
  const others=['/keys/current','/groups/123/items/ABCDEFGH'].map(k=>f.read(k));
  const stream=await entered.promise;
  const cancelled=new Promise(r=>stream.once('close',r));
  const [key,item]=await Promise.all(others);
  assert.equal(key.bytes.toString(),'/keys/current');
  assert.equal(item.bytes.toString(),'/groups/123/items/ABCDEFGH');
  ctrl.abort();
  await assert.rejects(stalled,/upstream_unavailable/);
  await cancelled;
  assert.equal(stream.rstCode,constants.NGHTTP2_CANCEL);
  assert.equal((await f.read('/keys/current')).status,200);
  assert.deepEqual(f.counts(),[1,1]);
  assert.equal(f.seen.length,4);
});
test('a graceful GOAWAY drains the existing read and allows one new session without replay', {timeout:5000}, async t=>{
  const entered=Promise.withResolvers();
  const f=await fixture(t,(s,path)=>{
    if (path==='/first') {
      entered.resolve(s);
      s.session.goaway(constants.NGHTTP2_NO_ERROR,s.id);
    } else success(s,path);
  });
  const first=f.read('/first');
  const stream=await entered.promise;
  try {
    while(f.pool.ready) await new Promise(resolve=>setImmediate(resolve));
    const [a,b]=await Promise.all([f.read('/second'),f.read('/third')]);
    assert.equal(a.bytes.toString(),'/second');
    assert.equal(b.bytes.toString(),'/third');
    assert.equal(f.counts()[0],2);
    assert.equal(f.seen.length,3);
  } finally {success(stream,'first');}
  assert.equal((await first).bytes.toString(),'first');
});
test('a delayed live permission check cancels one stream and uses the same connection for the next file', {timeout:6000}, async t=>{
  const current={userID:7,access:{groups:{123:{library:true}}}};
  const group={id:123,data:{type:'Private',owner:7}};
  const item={key:'ABCDEFGH',data:{key:'ABCDEFGH',itemType:'attachment',linkMode:'imported_file',contentType:'application/pdf'}};
  let delayed,attempts=0;
  const f=await fixture(t,(s,path)=>{
    if (path.includes('/items/') && ++attempts===5) {delayed=s;return;}
    success(s,JSON.stringify(path.includes('/items/')?item:path.endsWith('current')?current:group));
  });
  const auth=new ZoteroAuthority({groups:['123']},{fetch:f.pool.fetch.bind(f.pool)});
  auth.pool=f.pool;
  const read=()=>auth.inspect('fixture','123','ABCDEFGH',false,undefined,{fresh:true,canRetry:()=>true});
  for(let i=0;i<6;i++)assert.equal((await read()).userId,'7');
  assert.equal(delayed.rstCode,constants.NGHTTP2_CANCEL);
  assert.equal(attempts,7);
  assert.equal(f.seen.length,19);
  assert.equal(f.counts()[0],1);
  assert.equal(auth.inFlight,0);
  assert.equal(auth.pendingGrants.size,0);
});
test('discarding unread gateway DATA destroys the stream while keeping the connection', {timeout:5000},async t=>{
  const f=await fixture(t,(s,path)=>{
    if(path==='/ok')return success(s,'ok');
    s.respond({':status':502});
    s.end(Buffer.alloc(24576,42));
  });
  for(let i=0;i<24;i++){
    const reply=await f.pool.fetch(origin+'/gateway',{signal:AbortSignal.timeout(3000),headers});
    assert.equal(reply.status,502);
    await new Promise(r=>setImmediate(r));
    await reply.body.cancel();
    await assert.rejects(async()=>{
      for await(const _ of reply.body)assert.fail('discarded bytes remained readable');
    },/authorization_unavailable|premature close|aborted/i);
  }
  assert.equal((await f.read('/ok')).bytes.toString(),'ok');
  assert.equal(f.counts()[0],1);
  assert.equal(f.seen.length,25);
});
test('a real HTTP/2 gateway error recovers once after both companions succeed', {timeout:5000},async t=>{
  const current={userID:7,access:{groups:{123:{library:true}}}};
  const group={id:123,data:{type:'Private',owner:7}};
  const item={key:'ABCDEFGH',data:{key:'ABCDEFGH',itemType:'attachment',linkMode:'imported_file',contentType:'application/pdf'}};
  let delayed,tries=0;
  const f=await fixture(t,(s,path)=>{
    if(path.includes('/items/')){
      if(++tries===1){
        delayed=s;
        s.respond({':status':502});
        s.write('temporary gateway failure');
        return;
      }
      success(s,JSON.stringify(item));
      return;
    }
    setTimeout(()=>success(s,JSON.stringify(path.endsWith('current')?current:group)),30);
  });
  const auth=new ZoteroAuthority({groups:['123']},{fetch:f.pool.fetch.bind(f.pool)});
  auth.pool=f.pool;
  const result=await auth.inspect('fixture','123','ABCDEFGH',false,undefined,{fresh:true,canRetry:()=>true});
  assert.equal(result.userId,'7');
  assert.equal(delayed.rstCode,constants.NGHTTP2_CANCEL);
  assert.equal(f.seen.length,4);
  assert.equal(f.counts()[0],1);
  assert.equal(tries,2);
  assert.equal(auth.inFlight,0);
});
test('no redirect, denial, rate limit, overlong body or reset can fall back and replay a key', async t=>{
  let fallback=0;
  const f=await fixture(t,(s,path)=>{
    if(path==='/large')return success(s,Buffer.alloc(1048577));
    if(path==='/wrong-length'){
      s.respond({':status':200,'content-length':900});
      s.end('short');
      return;
    }
    if(path==='/broken'){
      s.respond({':status':200});
      s.write('{"userID":7}');
      // close() first sends a clean END_STREAM on Node. Destroy with
      // an error so the peer actually receives an incomplete stream.
      setImmediate(()=>s.destroy(Error('fixture reset')));
      return;
    }
    s.respond({':status':Number(path.slice(1)), 'retry-after':'5', 'backoff':'2'});
    s.end();
  },()=>{fallback++;});
  await assert.rejects(f.read('/302'),/upstream_redirect_rejected/);
  const throttled=await f.read('/429');
  assert.equal(throttled.headers.get('Retry-After'),'5');
  assert.equal(throttled.headers.get('Backoff'),'2');
  assert.equal((await f.read('/403')).status,403);
  await assert.rejects(f.read('/large'),/upstream_too_large/);
  await assert.rejects(f.read('/broken'));
  await assert.rejects(f.read('/wrong-length'));
  assert.equal(fallback,0);
  assert.equal(f.seen.length,6);
});
test('a 500 while opening a device session discards the response and rechecks on the original connection', {timeout:5000},async t=>{
  let attempts=0;
  const f=await fixture(t,(s,path)=>{
    if(path==='/keys/current'){
      if(++attempts===1){
        s.respond({':status':500});
        s.write('temporary failure');
      }else success(s,JSON.stringify({userID:7,access:{groups:{123:{library:true}}}}));
    }else success(s,JSON.stringify({id:123,data:{type:'Private',owner:7,members:[8]}}));
  });
  const auth=new ZoteroAuthority({groups:['123']},{fetch:f.pool.fetch.bind(f.pool)});
  auth.pool=f.pool;
  const checked=await auth.inspect('fixture','123',null,false,undefined,{
    checkDeviceSession:true,issuer:'7',recipient:'8',canRetry:()=>true,beforeNetwork(){},
  });
  assert.equal(checked.userId,'8');
  assert.deepEqual(f.seen,['/keys/current','/keys/current','/groups/123']);
  assert.equal(f.counts()[0],1);
  assert.equal(auth.inFlight,0);
});
test('session setup checks the local grant again before any credential is sent',async t=>{
  const f=await fixture(t,s=>success(s,'ok'));
  await assert.rejects(f.read('/keys/current',{beforeSend(){throw Error('revoked')}}));
  await assert.rejects(f.pool.fetch('https://elsewhere.invalid/',{headers}),/invalid_official_path/);
  assert.equal(f.seen.length,0);
  f.pool.close();
  await assert.rejects(f.read('/keys/current'));
  assert.equal(f.seen.length,0);
});
test('a valid non-h2 handshake selects the original agent, failed TLS stays closed',async()=>{
  for(const authorized of [true,false]){
    let opened=0, fallbacks=0;
    const pool=new OfficialPool(undefined,async()=>{fallbacks++;return new Response('ok');},()=>{
      opened++;
      const sock=Object.assign(new EventEmitter(),{authorized,alpnProtocol:'http/1.1',destroy(){}});
      queueMicrotask(()=>sock.emit('secureConnect'));
      return sock;
    });
    const read=()=>pool.fetch(origin+'/keys/current',{signal:new AbortController().signal,headers});
    if(authorized) {
      await Promise.all([read(),read(),read()]);
      await read();
    } else await assert.rejects(read());
    assert.equal(opened,1);
    assert.equal(fallbacks,authorized?4:0);
    pool.close();
  }
});
test('an aborted waiter returns immediately during a shared handshake',async()=>{
  const sock=Object.assign(new EventEmitter(),{destroy(){}});
  const pool=new OfficialPool(undefined,()=>assert.fail(),()=>sock);
  const ac=new AbortController();
  const call=signal=>pool.fetch(origin+'/keys/current',{headers,signal});
  const first=call(ac.signal),second=call(new AbortController().signal);
  ac.abort();
  await assert.rejects(first,{name:'AbortError'});
  pool.close();
  sock.emit('close');
  await assert.rejects(second);
});
