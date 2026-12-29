import { fail } from './common.mjs';
import { groupPolicy } from './policy.mjs';

const keyPattern=/^[A-Z0-9]{8}$/;
const userPattern=/^[1-9][0-9]{0,14}$/;
const deny=()=>fail(403,'permission_denied');

// Only metadata needed for a comparison. No attachment name, path or bytes.
export function gapMetadata(record) {
  const item=record.data, creator=record.meta?.createdByUser;
  const userId=String(creator?.id ?? '');
  const added=typeof item.dateAdded==='string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(item.dateAdded)
    ? Date.parse(item.dateAdded) : NaN;
  const label=[creator?.name,creator?.username].find(s=>typeof s==='string' && s.trim() &&
    s.length<=100 && !/[\p{C}<>]/u.test(s));
  return {
    creator:userPattern.test(userId)?userId:null,
    name:userPattern.test(userId) && label ? label.trim() : '',
    added:Number.isSafeInteger(added) && added>0 ? added:null,
    official:!!(item.md5 || item.mtime),parent:item.parentItem || null,
    mimeType:item.contentType,version:record.version,
  };
}

function eligible(m,session,policy) {
  return !!m && m.creator===session.userId && m.added!==null && m.added>=policy.enabledAt &&
    !m.official && policy.mode!=='manual' && (policy.mode==='all' || m.mimeType==='application/pdf');
}

// A repair is stricter than an explicit publication. Recheck the live
// attachment and its version both before staging and immediately before commit.
export function authorizeRepair(req,session,policy,metadata) {
  const value=req.headers['x-paperbridge-repair'];
  if (value===undefined) return;
  if (!req.headers['x-paperbridge-auto'] || !session.issuer || !policy ||
      typeof value!=='string' || !/^[1-9][0-9]{0,14}$/.test(value) ||
      metadata?.version!==Number(value) || !eligible(metadata?.repair,session,policy))
    throw fail(409,'repair_changed');
}

async function input(req) {
  const length=Number(req.headers['content-length']);
  if (req.method!=='POST' || req.headers['content-type']!=='application/json' ||
      req.headers['transfer-encoding'] || !Number.isSafeInteger(length) || length<2 || length>2048)
    throw fail(400,'invalid_batch');
  let bytes=0;
  const parts=[];
  for await(const part of req) {
    if ((bytes+=part.length)>2048) throw fail(413,'invalid_batch');
    parts.push(part);
  }
  let data;
  try {data=JSON.parse(Buffer.concat(parts).toString('utf8'));} catch {throw fail(400,'invalid_batch');}
  if (!data || Object.keys(data).sort().join(',')!=='keys,purpose' ||
      !['admin','repair'].includes(data.purpose) || !Array.isArray(data.keys) ||
      !data.keys.length || data.keys.length>128 || new Set(data.keys).size!==data.keys.length ||
      data.keys.some(k=>typeof k!=='string' || !keyPattern.test(k))) throw fail(400,'invalid_batch');
  return data;
}

// Indexed presence checks are bounded and stateless. A positive match
// needs no Zotero item lookup. Only absent keys receive a fresh batch lookup.
export async function checkGaps(req,group,{config,store,session,role,check,authority}) {
  if (!role || !session.write || config.membership?.groupId!==group || session.issuer!==config.autoRenewSponsor ||
      session.groups.length!==1 || session.groups[0]!==group) throw deny();
  const {purpose,keys}=await input(req);
  const admin=purpose==='admin';
  if (admin ? !['owner','admin'].includes(role) : role==='reader') throw deny();
  check();
  const contains=store.db.prepare('SELECT 1 FROM manifests WHERE identity=?');
  const exists=k=>!!contains.get(group+'/'+k);
  const missing=[];
  let examined=0;
  for (const k of keys) {
    examined++;
    if (!exists(k)) missing.push(k);
    if (missing.length===24) break;
  }
  const grant=await authority.inspect(session.key,group,null,false,undefined,{
    issuer:session.issuer,recipient:session.userId,beforeNetwork:check,
    fresh:true,batch:missing,gaps:true,
  });
  check();
  if (grant.userId!==session.userId || !grant.write) throw deny();
  if (missing.length && !(grant.gaps instanceof Map)) throw fail(503,'invalid_metadata');
  const policy=groupPolicy(store.db,config);
  const items=[];
  let unavailable=0;
  for (const k of missing) {
    if (exists(k)) continue;
    const meta=grant.gaps.get(k);
    if (!meta) {unavailable++;continue;}
    if (!Number.isSafeInteger(meta.version) || meta.version<1 ||
        (meta.parent!==null && (typeof meta.parent!=='string' || !keyPattern.test(meta.parent))))
      throw fail(503,'invalid_metadata');
    if (!admin && !eligible(meta,session,policy)) continue;
    const {version,parent,mimeType,added,creator,name,official}=meta;
    items.push({key:k,version,parent,mimeType,added,creator,...(admin ? {name,official} : {})});
  }
  return {groupId:group,purpose,examined,items,unavailable:admin?unavailable:0,generation:policy.generation};
}
