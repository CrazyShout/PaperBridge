import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { verifiedBody } from '../resume.mjs';
import { OpenListBackend } from '../openlist.mjs';
import { sha } from '../common.mjs';

const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(600000, 42)]);
const expected = {sizeBytes:pdf.length, sha256:sha(pdf), mimeType:'application/pdf'};
for (const stage of ['lookup','headers','revoked','cancel']) {
  test('cold proxy recovery is bounded and reauthorizes before retry: '+stage, {timeout:7000}, async t=>{
    let calls=0, bodies=0, grants=0;
    const blocked=Promise.withResolvers(), client=new AbortController();
    const server=createServer(async(req,res)=>{
      for await (const _ of req) { /* consume */ }
      if(req.url==='/api/fs/get'){
        if (++calls===1 && stage!=='headers') { blocked.resolve(); return; }
        res.end(JSON.stringify({code:200,data:{sign:'ready'}}));
        return;
      }
      if (++bodies===1 && stage==='headers') { blocked.resolve(); return; }
      res.end(pdf);
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>{server.closeAllConnections();server.close()});
    const cloud=new OpenListBackend({openlistOrigin:'http://127.0.0.1:'+server.address().port,
      storageNamespace:'fixture-scope'},'local-test');
    const object='/paperbridge/fixture-scope/123/FILE0001/'+randomUUID()+'/op.pdf';
    const task=cloud.readVerified(object,expected,{readHint:true,clientSignal:client.signal,beforeResume(){
      grants++;
      if (stage==='revoked') throw Object.assign(Error('revoked'),{status:403});
    }});
    await blocked.promise;
    if(stage==='cancel') client.abort();
    if(['revoked','cancel'].includes(stage)){
      await assert.rejects(task,stage==='revoked'?/revoked/:/upstream_unavailable/);
      assert.equal(bodies,0);
      assert.equal(calls,1);
    }else{
      await task;
      assert.equal(calls,stage==='lookup'?2:1);
      assert.equal(bodies,stage==='headers'?2:1);
    }
    assert.equal(grants,stage==='cancel'?0:1);
  });
}
test('an over-budget read may continue but cannot add timed lookup or header retries',async t=>{
  const set=globalThis.setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>set(fn,[2600,3800].includes(ms)?10:ms,...args));
  let calls=0, bodies=0, checks=0, pressure=0;
  const server=createServer(async(req,res)=>{
    req.resume();
    await new Promise(r=>set(r,50));
    if(req.url==='/api/fs/get'){
      calls++;
      res.end(JSON.stringify({code:200,data:{sign:'ready'}}));
    }else {bodies++;res.end(pdf);}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const backend=new OpenListBackend({openlistOrigin:'http://127.0.0.1:'+server.address().port,
    storageNamespace:'fixture-scope'},'test-key');
  await backend.readVerified('/paperbridge/fixture-scope/123/FILE0001/'+randomUUID()+'/op.pdf',expected,{
    readHint:true,beforeResume:()=>{checks++;},canRetry(){pressure++;return false;},
  });
  assert.deepEqual([calls,bodies,checks,pressure],[1,1,0,2]);
});

function part(offset, body, headers = {}, status = offset ? 206 : 200) {
  return {
    statusCode:status, complete:true,
    headers:{...(offset ? {'content-range':'bytes ' + offset + '-' + (pdf.length - 1) + '/' + pdf.length} : {}), ...headers},
    async *[Symbol.asyncIterator]() { yield body; },
    destroy() { this.closed = true; },
  };
}
async function collect(first, reopen, options = {}) {
  const chunks = [], marks = [];
  const file = { async writeFile(b) {
    await options.onWrite?.();
    chunks.push(Buffer.from(b));
  }};
  await verifiedBody(first, expected, file, n => marks.push(n), {
    signal: options.signal ?? new AbortController().signal, reopen,
  });
  assert.deepEqual(Buffer.concat(chunks),pdf);
  assert.deepEqual(marks,[131072,262144,393216,524288,pdf.length]);
}
test('two resumptions retain the exact partial block, digest and release offsets', async () => {
  const offsets = [];
  const first = part(0, pdf.subarray(0, 137011));
  await collect(first, async offset => {
    assert.equal(first.closed, true);
    offsets.push(offset);
    return part(offset,pdf.subarray(offset, offsets.length === 1 ? 391113 : pdf.length));
  });
  assert.deepEqual(offsets, [137011,391113]);
});
test('resume from zero and discard an ignored Range prefix only once', async () => {
  const offsets = [];
  await collect(part(0,Buffer.alloc(0)), async offset => {
    offsets.push(offset);
    return part(0,offset ? pdf : pdf.subarray(0,137011));
  });
  assert.deepEqual(offsets,[0,137011]);
});
test('an ignored range beyond the replay cap fails before reading a second whole file', async () => {
  const bytes = Buffer.alloc(2100000);
  const second = part(0,pdf);
  second[Symbol.asyncIterator] = () => { throw Error('unexpected body'); };
  await assert.rejects(verifiedBody(part(0,bytes),{sizeBytes:bytes.length+1000},undefined,undefined,
    {signal:new AbortController().signal,reopen:async()=>second}),/cloud_read_failed/);
  assert.equal(second.closed,true);
});
test('the third broken body stops and a disconnected client never reopens', async () => {
  let calls = 0;
  const reopen = async offset => { calls++; return part(offset,pdf.subarray(offset,offset+1)); };
  await assert.rejects(collect(part(0,pdf.subarray(0,1)),reopen),/cloud_read_failed/);
  assert.equal(calls,2);
  const ac = new AbortController();
  await assert.rejects(collect(part(0,pdf.subarray(0,150000)),reopen,
    {signal:ac.signal,onWrite(){ ac.abort(); }}),{name:'AbortError'});
  assert.equal(calls,2);
});
for (const [fault,headers,status] of [
  ['wrong start',{'content-range':'bytes 17-600008/600009'},206],
  ['wrong end',{'content-range':'bytes 13-600007/600009'},206],
  ['wrong total',{'content-range':'bytes 13-600008/600010'},206],
  ['wrong length',{'content-length':'999'},206],
  ['compressed suffix',{'content-encoding':'gzip'},206],
  ['unmarked partial',{},200],
  ['redirect',{},302],
  ['unsatisfiable',{},416],
  ['forbidden',{},403],
  ['changed bytes',{},206],
]) {
  test('never release an invalid continuation: '+fault, async () => {
    const suffix=Buffer.from(pdf.subarray(13));
    if (fault==='changed bytes') suffix[100] ^= 1;
    const second=part(13,suffix,headers,status);
    let n=0;
    await assert.rejects(collect(part(0,pdf.subarray(0,13)),async()=>{ n++; return second; }),
      /cloud_read_failed|object_corrupt/);
    assert.equal(n,1);
    assert.equal(second.closed,true);
  });
}
test('slow upstream progress triggers a range, slow disk alone does not', async t => {
  let time=0;
  t.mock.method(performance,'now',()=>time);
  const first=part(0,pdf);
  first[Symbol.asyncIterator]=async function*(){
    for(let i=0;i<pdf.length;i+=32000){
      time+=2100;
      yield pdf.subarray(i,i+32000);
    }
  };
  const calls=[];
  await collect(first,async offset=>{
    calls.push(offset);
    return part(offset,pdf.subarray(offset));
  });
  assert.deepEqual(calls,[128000]);
  const source=part(0,pdf);
  source[Symbol.asyncIterator]=async function*(){
    for(let i=0;i<pdf.length;i+=32000)yield pdf.subarray(i,i+32000);
  };
  await collect(source,async()=>{throw Error('unexpected reopen');},{onWrite(){time+=11000;}});
});
// A throttled proxy can keep emitting chunks without ever hitting the
// idle watchdog. Simulate upstream time independently from spool time.
function paced(t, size = 5042420) {
  const data = Buffer.alloc(size, 42);
  data.write('%PDF-1.7\n');
  const metadata = {sizeBytes:size, sha256:sha(data), mimeType:'application/pdf'};
  let time = 0;
  t.mock.method(performance, 'now', () => time);
  const advance = ms => { time += ms; };
  function response(start, delay, end = size) {
    const headers = start ? {'content-range':'bytes '+start+'-'+(size-1)+'/'+size} : {};
    const r = part(start, data, headers);
    r[Symbol.asyncIterator] = async function* () {
      for (let n = start; n < end; n += 65536) {
        advance(delay(n / 65536));
        yield data.subarray(n, Math.min(n + 65536, end));
      }
    };
    return r;
  }
  const offsets = [], marks = [];
  async function run(delay, { writeMs = 0, suffix, ...options } = {}) {
    let current = response(0, delay), position = 0;
    const file = { async writeFile(b) {
      assert.ok(b.equals(data.subarray(position, position+b.length)));
      position += b.length;
      advance(writeMs);
    }};
    await verifiedBody(current, metadata, file, n => marks.push(n), {
      signal:new AbortController().signal,
      async reopen(offset) {
        assert.ok(current.closed);
        offsets.push(offset);
        current = suffix ? suffix(offset, response) : response(offset, () => 1);
        return current;
      }, ...options,
    });
    assert.ok(current.closed);
    assert.equal(position, size);
    assert.equal(marks.at(-1), size);
    assert.ok(marks.every((n,i) => n === Math.min(size, (i + 1)*131072)));
    return offsets;
  }
  return run;
}
test('two 320 KiB/s windows resume once, even on a still throttled suffix',async t=>{
  const run = paced(t);
  assert.deepEqual(await run(() => 200, {suffix:(offset, response) => response(offset, () => 600)}), [1048576]);
});
test('a forced disconnect after a slow recovery still has a hard retry', async t=>{
  assert.deepEqual(await paced(t)(() => 200, {
    suffix:(offset, response) => response(offset, () => 200, offset===1048576 ? 1500001 : undefined),
  }), [1048576,1500001]);
});
test('ignored speculative Range replays a bounded prefix without duplicating writes',async t=>{
  assert.deepEqual(await paced(t)(() => 200, {suffix:(_, response) => response(0, () => 200)}),[1048576]);
});
for (const [name, delay, options, size] of [
  ['one slow window', i => i < 8 ? 200 : 20],
  ['two isolated pauses', i => i < 2 ? 1800 : 1],
  ['slow local writes', () => 5, {writeMs:900}],
  ['little time remaining', () => 200, {}, 2250000],
  ['long sign and header setup', () => 200, {setupMs:7000}],
  ['pressure or busy retry slot', () => 200, {reserveSlow:() => false}],
  ['late slowdown beyond replay limit', i => i < 36 ? 3 : 250],
  ['fast path', () => 60],
]) {
  test('sustained-rate guard retains the working body: '+name, async t=>{
    assert.deepEqual(await paced(t,size)(delay,options), []);
  });
}
test('a live throttled proxy is closed and reauthorized before an exact 206', {timeout:12000}, async t=>{
  const data = Buffer.alloc(5042420, 42);
  data.write('%PDF-1.7\n');
  let signs = 0, checks = 0, ranges = 0, sent = 0;
  const server = createServer(async (req,res)=>{
    for await (const _ of req) { /* consume */ }
    if (req.url === '/api/fs/get') {
      res.end(JSON.stringify({code:200,data:{sign:'signed'+ ++signs}}));
    } else if (req.headers.range) {
      ranges++;
      const start = Number(req.headers.range.slice(6).split('-')[0]);
      assert.ok(start >= 65536 && start <= 2097152);
      assert.equal(req.headers.range,'bytes='+start+'-'+(data.length-1));
      assert.ok(req.url.endsWith('sign=signed2'));
      assert.equal(checks,1);
      res.writeHead(206, {'Content-Range':'bytes '+start+'-'+(data.length-1)+'/'+data.length});
      res.end(data.subarray(start));
    } else {
      res.writeHead(200, {'Content-Length':data.length});
      res.flushHeaders();
      const timer = setInterval(() => {
        res.write(data.subarray(sent, sent + 65536));
        sent += 65536;
        if (sent >= data.length) res.end();
      },200);
      res.on('close',()=>clearInterval(timer));
    }
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections(); server.close();});
  const cloud = new OpenListBackend({openlistOrigin:'http://127.0.0.1:'+server.address().port,
    storageNamespace:'fixture-scope'},'local-test');
  const path = '/paperbridge/fixture-scope/123/FILE0001/'+randomUUID()+'/op.pdf';
  await cloud.readVerified(path,{sizeBytes:data.length,sha256:sha(data),mimeType:'application/pdf'},
    {readHint:true, beforeResume(){checks++;}, canRetrySlow:()=>true});
  assert.deepEqual([signs,checks,ranges],[2,1,1]);
});
test('an idle iterator is closed before reopening, even with a partial block', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const reading=Promise.withResolvers(), blocked=Promise.withResolvers();
  const first=part(0,pdf);
  first[Symbol.asyncIterator]=async function*(){
    yield pdf.subarray(0,1033);
    reading.resolve();
    await blocked.promise;
  };
  first.destroy=()=>{first.closed=true;blocked.resolve();};
  let calls=0;
  const task=collect(first,async offset=>{
    calls++;
    assert.ok(first.closed);
    assert.equal(offset,1033);
    return part(offset,pdf.subarray(offset));
  });
  await reading.promise;
  t.mock.timers.tick(4999);
  assert.equal(calls,0);
  t.mock.timers.tick(1);
  await task;
  assert.equal(calls,1);
});
for (const revoke of [false,true]) {
  test('real socket interruption refreshes permission and signature, revoked = '+revoke, async t => {
    let gets=0,grants=0;
    const ranges=[];
    const server=createServer(async(req,res)=>{
      for await (const _ of req) { /* consume request */ }
      if (req.url==='/api/fs/get') {
        res.end(JSON.stringify({code:200,data:{sign:'stub-'+(++gets)}}));
        return;
      }
      assert.equal(new URL(req.url,'http://localhost').searchParams.get('sign'),'stub-'+gets);
      assert.equal(req.headers['accept-encoding'],'identity');
      ranges.push(req.headers.range);
      if(ranges.length===1) {
        res.writeHead(200,{'Content-Length':pdf.length});
        res.write(pdf.subarray(0,154321),()=>setTimeout(()=>res.destroy(),10));
        return;
      }
      assert.equal(grants,1);
      res.writeHead(206,{'Content-Range':'bytes 154321-600008/600009','Content-Length':pdf.length-154321});
      res.end(pdf.subarray(154321));
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>{server.closeAllConnections();server.close();});
    const cloud=new OpenListBackend({openlistOrigin:'http://127.0.0.1:'+server.address().port,
      storageNamespace:'fixture-scope'},'local-test');
    const obj='/paperbridge/fixture-scope/123/FILE0001/'+randomUUID()+'/op.pdf';
    const chunks=[];
    const task=cloud.readVerified(obj,expected,{readHint:true,onWritten(){},beforeResume(){
      grants++;
      if(revoke)throw Object.assign(Error('revoked'),{status:403});
    }},{async writeFile(b){chunks.push(Buffer.from(b));}});
    if(revoke) {
      await assert.rejects(task,/revoked/);
      assert.deepEqual(ranges,[undefined]);
      assert.equal(gets,1);
      assert.ok(!cloud.hasProxy(obj));
    } else {
      await task;
      assert.deepEqual(ranges,[undefined,'bytes=154321-600008']);
      assert.equal(gets,2);
      assert.deepEqual(Buffer.concat(chunks),pdf);
      assert.ok(cloud.hasProxy(obj));
    }
    assert.equal(grants,1);
  });
}
