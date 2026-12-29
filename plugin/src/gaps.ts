import { GateError, supportedType, type AttachmentType } from '../../shared/model.ts';
import type { Host } from './host.ts';
import { includesType, validGeneration, type UploadPolicy } from './policy.ts';

export type GapPurpose = 'admin' | 'repair';
export type Gap = {
  key:string; parent:string|null; mimeType:AttachmentType; version:number; added:number|null;
  creator:string|null; name?:string; official?:boolean;
};
export type GapPage = { examined:number; unavailable:number; generation:string; items:Gap[] };
export type LocalAttachment = {
  id:number; key:string; parent:string|null; mimeType:AttachmentType; version:number;
  synced:boolean; added:number; creator:string|null; official:boolean;
};
export const gapLimit=128;
const key=(v:unknown)=>typeof v==='string' && /^[A-Z0-9]{8}$/.test(v);
const user=(v:unknown)=>typeof v==='string' && /^[1-9][0-9]{0,14}$/.test(v);
const validTime=(v:unknown)=>Number.isSafeInteger(v) && Number(v)>0 && Number(v)<=8640000000000000;

export function checkKeys(keys:string[]) {
  if (!Array.isArray(keys) || !keys.length || keys.length>gapLimit ||
      !keys.every(key) || new Set(keys).size!==keys.length) throw new GateError('invalid_batch');
}

export function parseGaps(page:any,group:string,keys:string[],purpose:GapPurpose):GapPage {
  checkKeys(keys);
  if (page?.groupId!==group || page.purpose!==purpose ||
      !Number.isInteger(page.examined) || page.examined<1 || page.examined>keys.length ||
      !Number.isInteger(page.unavailable) || page.unavailable<0 ||
      !Array.isArray(page.items) || page.items.length+page.unavailable>Math.min(page.examined,24) ||
      (page.generation!=='initial' && !validGeneration(page.generation))) throw new GateError('invalid_metadata');
  const remaining=new Set(keys.slice(0,page.examined));
  const items=page.items.map((g:any)=>{
    if (!g || !remaining.delete(g.key) || !supportedType(g.mimeType) ||
        (g.parent!==null && !key(g.parent)) || !Number.isSafeInteger(g.version) || g.version<1 ||
        (g.added!==null && !validTime(g.added)) || (g.creator!==null && !user(g.creator)) ||
        (purpose==='admin' && (typeof g.name!=='string' || g.name.length>100 || /[\p{C}<>]/u.test(g.name) ||
          typeof g.official!=='boolean'))) throw new GateError('invalid_metadata');
    const {key:attachment,parent,mimeType,version,added,creator}=g;
    return {key:attachment,parent,mimeType,version,added,creator,
      ...(purpose==='admin'?{name:g.name,official:g.official}:{})};
  });
  return {examined:page.examined,unavailable:page.unavailable,items,generation:page.generation};
}

// Read only synchronized, live, stored rows of this one group. No file names,
// titles or content are read during inventory. A stable ID cursor tolerates
// items disappearing while a paged scan is in progress.
export async function localPage(h:Host,library:number,before=0,own?:{userId:string;since:number}):Promise<LocalAttachment[]> {
  if (!Number.isSafeInteger(library) || library<=0 || !Number.isSafeInteger(before) || before<0 ||
      (own && (!user(own.userId) || !validTime(own.since)))) throw new GateError('invalid_identity');
  const rows=await h.Zotero.DB.queryAsync(
    'SELECT i.itemID AS id,i.key AS attachment,p.key AS parent,i.version AS version,i.synced AS synced,'+
    " strftime('%s',i.dateAdded) AS added, a.contentType AS mime, g.createdByUserID AS creator,"+
    ' (a.storageHash IS NOT NULL OR a.storageModTime IS NOT NULL) AS official'+
    ' FROM items i JOIN itemAttachments a ON i.itemID=a.itemID'+
    ' LEFT JOIN items p ON p.itemID=a.parentItemID LEFT JOIN groupItems g ON g.itemID=i.itemID'+
    ' WHERE i.libraryID=? AND (?=0 OR i.itemID<?) AND i.synced=1 AND i.version>0'+
    ' AND (p.libraryID=i.libraryID OR a.parentItemID IS NULL)'+
    " AND (a.linkMode IN (0,1) OR (a.linkMode=4 AND substr(a.contentType,1,6)='image/' AND p.key IS NOT NULL))"+
    " AND a.contentType IN ('application/pdf','text/html','image/png','image/jpeg','image/gif','image/webp')"+
    ' AND NOT EXISTS(SELECT 1 FROM deletedItems t WHERE t.itemID=i.itemID OR t.itemID=p.itemID)'+
    (own ? " AND (g.createdByUserID=? OR g.createdByUserID IS NULL) AND i.dateAdded>=datetime(?,'unixepoch')"+
      ' AND a.storageHash IS NULL AND a.storageModTime IS NULL' : '')+
    ' ORDER BY i.itemID DESC LIMIT '+gapLimit,
    [library,before,before,...(own?[Number(own.userId),Math.ceil(own.since/1000)]:[])]);
  if (!Array.isArray(rows) || rows.length>gapLimit) throw new GateError('invalid_metadata');
  let high=before||Infinity;
  return rows.map((r:any)=>{
    if (!Number.isSafeInteger(r.id) || r.id<1 || r.id>=high || !key(r.attachment) ||
        (r.parent!==null && !key(r.parent)) || !supportedType(r.mime) ||
        !Number.isSafeInteger(r.version) || r.version<=0 || r.synced!==1) throw new GateError('invalid_metadata');
    high=r.id;
    return {id:r.id,key:r.attachment,parent:r.parent,mimeType:r.mime,version:r.version,
      added:Number(r.added)*1000,creator:r.creator==null?null:String(r.creator),
      official:!!r.official,synced:true};
  });
}

export function eligibleLocal(row:LocalAttachment,policy:UploadPolicy,userId:string) {
  return user(userId) && (!row.creator || row.creator===userId) && !row.official && row.synced &&
    validTime(row.added) && validTime(policy.enabledAt) && row.added>=policy.enabledAt &&
    includesType(policy,row.mimeType);
}
export function matchesGap(row:LocalAttachment,gap:Gap) {
  return row.key===gap.key && gap.version===row.version && row.parent===gap.parent && row.mimeType===gap.mimeType;
}
export function canRepair(row:LocalAttachment,gap:Gap,policy:UploadPolicy,userId:string) {
  return eligibleLocal(row,policy,userId) && matchesGap(row,gap) && gap.creator===userId &&
    gap.added!==null && gap.added>=policy.enabledAt && !gap.official;
}
export type GapDisplay=Gap & {id:number;title:string;filename:string;reason:string};
export type GapList={items:GapDisplay[]; next:number; unavailable:number; checked:number};
export type LoadGaps=(before:number,live:()=>boolean)=>Promise<GapList>;
