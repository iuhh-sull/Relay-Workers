import {createHash,randomUUID} from 'node:crypto';
import type {RecordJob} from '../state.js';
import {boundWorkspace,type Workspace} from '../permissions/workspaces.js';
import type {projectOutput} from '../permissions/project-output.js';
import {getLocal,setLocal} from '../permissions/live-tools.js';
import {store,transaction,type Store} from '../storage/database.js';
import {contentHash} from '../permissions/file-content.js';
import {fail} from '../core/errors.js';

type Entry={file:string,before:string|null,after:string|null,copyHash?:string,bytes:number,mode?:number,prepared?:boolean,done?:boolean,reverted?:boolean};
type Batch={id:string,version:number,identity:string,manifest:string,reply:number,at:number,entries:Entry[],
 previous?:string,batches?:number,earlier_unconfirmed?:number,prepared_through?:string};
type Output=ReturnType<typeof projectOutput>;
const prefix=(id:string)=>'merge-undo:'+id+':';
const label=(id:string,batch:string)=>prefix(id)+batch;
const head=(id:string)=>prefix(id)+'head';
// Retain the decision independently of the answer and the recovery stack.
// Only a keyed digest and the sealed batch ID survive disposal of the backup.
function heldSuffix(s:Store,w:Workspace,file:string,after:string|null){
 // Additive edits do not invalidate the task's grant. Reauthorizing the
 // same workspace name starts a different lifetime.
 return 'held:'+s.vault.digest(JSON.stringify([w.identity,w.continuous_from??w.version,file,after]));
}
// A branch can acknowledge one inherited batch without clearing it for
// siblings. A later undo on the same path has a different batch ID.
function heldDecision(s:Store,id:string,suffix:string,lineage:string[]){
 const chain=[id,...lineage];
 for(const [i,source] of chain.entries()){
  const batch=getLocal<string>(s,prefix(source)+suffix);
  if(!batch)continue;
  const release=suffix+':release:'+source;
  if(!chain.slice(0,i).some(branch=>getLocal<string>(s,prefix(branch)+release)===batch))
   return {source,batch,release};
 }
}
export function heldMerge(s:Store,id:string,w:Workspace,file:string,after:string|null,lineage:string[]=[]){
 return heldDecision(s,id,heldSuffix(s,w,file,after),lineage)?.batch;
}
export function releaseMerge(s:Store,id:string,w:Workspace,file:string,after:string|null,lineage:string[]=[]){
 const suffix=heldSuffix(s,w,file,after),held=heldDecision(s,id,suffix,lineage);
 if(!held)fail('撤销记录已变化，请重新核对');
 if(held.source===id)s.db.prepare('DELETE FROM meta WHERE key=?').run(prefix(id)+suffix);
 else setLocal(s,prefix(id)+held.release,held.batch);
}
const load=(s:Store,id:string,batch:string)=>getLocal<Batch>(s,label(id,batch));
const pending=(log:Batch)=>log.entries.filter(e=>!e.done&&!e.reverted).length;

// Only the head can change in place. Bind its summary to the sealed rows
// below it, so a missing or replaced predecessor cannot hide an older write.
// Backup contents and the head itself are never part of this scan.
function prefixStamp(s:Store,id:string,first:string,exclude=''){
 const p=prefix(id),hash=createHash('sha256').update(first);
 const query=s.db.prepare('SELECT key,value FROM meta WHERE key GLOB ? AND key NOT GLOB ? AND key<>? AND key<>? ORDER BY key');
 for(const row of query.iterate(p+'*',p+'*:*',head(id),label(id,exclude))){
  hash.update(JSON.stringify([row.key,row.value]));
 }
 return hash.digest('hex');
}

// A legacy zero count can follow a missing count. Remember only the last
// verified clean prefix, never a file name, backup or decrypted batch.
const checked=new WeakMap<Store,string>();
function* history(s:Store,id:string,batch:string|undefined){
 const visited=new Set<string>();
 let clean:string|undefined,expected=0;
 while(batch){
  if(visited.has(batch))fail('写回记录无法核对');
  visited.add(batch);
  const log=load(s,id,batch);
  if(!log)fail('未找到上次写回记录');
  if(log.id!==batch||log.previous&&visited.has(log.previous))fail('写回记录无法核对');
  if(visited.size===1&&log.previous){
   const {batches,earlier_unconfirmed:count}=log;
   if(batches!==undefined&&Number.isSafeInteger(batches)&&batches>1&&
      count!==undefined&&Number.isSafeInteger(count)&&count>=0&&(log.prepared_through||count===0)){
    const stamp=prefixStamp(s,id,log.previous,batch);
    if(log.prepared_through===stamp||(count===0&&checked.get(s)===stamp)){
     yield {log,prior:{batches:batches-1,count}};
     return;
    }
    if(count===0){clean=stamp;expected=batches}
   }
  }else if(clean&&pending(log))clean=undefined;
  yield {log,prior:undefined};
  batch=log.previous;
 }
 if(clean&&expected===visited.size)checked.set(s,clean);
}

// Prepared attempts still count towards undo. Only older entries without
// preparation need the per-file reconciliation in interruptedWrites.
function previous(s:Store,id:string){
 const batch=getLocal<string>(s,head(id));
 if(!batch)return {batches:1,earlier_unconfirmed:0};
 let batches=1,earlier_unconfirmed=0,legacy=false;
 for(const {log,prior} of history(s,id,batch)){
  batches+=1+(prior?.batches??0);
  earlier_unconfirmed+=pending(log)+(prior?.count??0);
  if(log.entries.some(e=>!e.prepared&&!e.done&&!e.reverted))legacy=true;
 }
 return {previous:batch,batches,earlier_unconfirmed,...legacy?{}:{prepared_through:prefixStamp(s,id,batch)}};
}

// Commit before the filesystem operation. A crash between rename and receipt
// can be reconciled by comparing the live file with both known versions.
export function mergeJournal(r:RecordJob,w:Workspace,output:Output,manifest:string=r.result.manifest_sha256){
 const id=r.id,batch=randomUUID(),key=label(id,batch);
 let started=false;
 return (file:string,before:string|null,after:string|null,check:(s:Store)=>void,prepare:(s:Store)=>void,copyHash?:string)=>{
  if(after===null&&before===null)fail('删除前需要核对原文件');
  const data=output.beforeWrite(file,before);
  let mode:number|undefined;
  if(after===null){
   const current=output.inspect(file);
   if(!data||current.hash!==before)fail('删除前本机文件有变化');
   mode=current.mode;
  }
  const index=transaction(s=>{
   check(s);
   const existing=load(s,id,batch);
   if(started&&(!existing||existing.entries.some(e=>e.reverted)))fail('合并批次已变化');
   const log:Batch=existing??{...previous(s,id),id:batch,version:w.version,identity:w.identity,manifest,
    reply:r.reply??0,at:Date.now(),entries:[]};
   if(log.entries.length&&getLocal(s,head(id))!==batch)fail('已有新的合并批次，请重新核对');
   const index=log.entries.length;
   if(data)setLocal(s,key+':'+index,data.toString('base64'));
   log.entries.push({file,before,after,...copyHash?{copyHash}:{},bytes:data?.length??0,mode,prepared:true});
   setLocal(s,key,log);
   setLocal(s,head(id),batch);
   prepare(s);
   return index;
  });
  started=true;
  return (s:Store)=>{
   const log=load(s,id,batch);
   if(!log||getLocal(s,head(id))!==batch||log.entries.some(e=>e.reverted))fail('合并批次已变化');
   log.entries[index].done=true;
   setLocal(s,key,log);
  };
 };
}

// Older journals committed only the backup. Recover the comparison
// target without declaring success or reading the backed-up contents.
// A newer write or reversal on the same path supersedes that attempt.
export function* interruptedWrites(s:Store,id:string){
 const seen=new Set<string>();
 for(const {log} of history(s,id,getLocal<string>(s,head(id)))){
  for(const entry of log.entries){
   if(seen.has(entry.file))continue;
   seen.add(entry.file);
   if(entry.done||entry.reverted||entry.prepared||entry.after===null)continue;
   yield {file:entry.file,after:entry.after,at:log.at,batch:log.id};
  }
 }
}

export function hasMerge(s:Store,id:string){
 return !!s.db.prepare('SELECT 1 FROM meta WHERE key=?').get(head(id));
}

// Older clients could lose the entire undo operation at a process exit.
// Give those batches a stable, distinct local confirmation ID on upgrade.
// A completed request is still replayed from its original receipt.
function confirmation(log:Batch){
 if(log.entries.every(e=>e.prepared))return log.id;
 const h=contentHash(Buffer.from('legacy-undo:'+log.id));
 return [h.slice(0,8),h.slice(8,12),'8'+h.slice(13,16),'a'+h.slice(17,20),h.slice(20,32)].join('-');
}

export function recentMerge(id:string){
 const s=store(),batch=getLocal<string>(s,head(id));
 if(!batch)return;
 const log=load(s,id,batch);
 if(!log)return;
 const entries=log.entries.filter(e=>!e.reverted);
 if(!entries.length)return;
 // Report sealed value bytes, not allocated SQLite pages or raw file sizes.
 const row=s.db.prepare('SELECT sum(length(CAST(value AS BLOB))) AS bytes FROM meta WHERE key GLOB ? AND key NOT GLOB ?')
  .get(prefix(id)+'*',prefix(id)+'held:*');
 return {batch:confirmation(log),at:log.at,bytes:entries.reduce((sum,e)=>sum+e.bytes,0),files:entries.map(e=>e.file),
  batches:log.batches??1,stored_bytes:Number(row?.bytes??0),earlier_unconfirmed:log.earlier_unconfirmed??0,
  additions:entries.filter(e=>e.before===null).length,unconfirmed:pending(log)};
}

export function undoBatch(s:Store,r:RecordJob,w:Workspace,batch:string){
 const id=r.id,latest=getLocal<string>(s,head(id)),log=latest?load(s,id,latest):undefined;
 // Reuse the task's continuity check so additive edits preserve older batches.
 if(!log||log.id!==latest||confirmation(log)!==batch||log.identity!==w.identity||
    boundWorkspace(w.bundle,log.version)?.version!==w.version)
  fail('合并批次或工作区授权已变化，请刷新后重新核对');
 return log;
}
type KeepLocal={file:string,proof:string};
export function undoMerge(s:Store,r:RecordJob,w:Workspace,output:Output,batch:string,remove:boolean,keep?:KeepLocal[],resolved?:[string,string,string][]){
 const id=r.id,log=undoBatch(s,r,w,batch);
 // Validate the older recovery points before touching the host files.
 if(log.previous)for(const _ of history(s,id,log.id)){}
 const skipped:string[]=[],restored:string[]=[],already:string[]=[];
 const missing:string[]=[],conflicts:string[]=[],unavailable:string[]=[];
 const confirmed=new Map<string,string|null>();
 const keepable:KeepLocal[]=[],kept=new Set<string>();
 const proof=(file:string,hash:string|null)=>s.vault.digest(JSON.stringify(['keep_local',id,batch,file,hash]));
 // Keeping a reviewed conflict only changes the journal. Never retry any
 // other path or make the retained host version a new write baseline.
 if(keep){
  const pending=new Map(log.entries.filter(e=>e.done&&!e.reverted).map(e=>[e.file,e]));
  // Older journals only recorded the merged output. Use an existing
  // resolution only when its path and installed digest still match.
  const pairs=new Map(resolved?.map(([file,installed,copy])=>[file,{installed,copy}]));
  for(const choice of keep){
   const entry=pending.get(choice.file);
   if(!entry||kept.has(choice.file))fail('撤销记录已变化，请重新核对');
   const {hash}=output.inspect(entry.file);
   if(hash===entry.before||hash===entry.after||proof(entry.file,hash)!==choice.proof)
    fail('本机文件已变化，请重新核对撤销结果');
   // The next automatic collection compares against the sandbox version,
   // which may differ from the three-way result installed on the host.
   const pair=pairs.get(entry.file);
   const copy=entry.copyHash??(pair&&pair.installed===entry.after?pair.copy:undefined);
   if(copy)setLocal(s,prefix(id)+heldSuffix(s,w,entry.file,copy),batch);
   kept.add(entry.file);
   entry.reverted=true;
  }
 }
 for(const [i,e] of log.entries.entries()){
  if(e.reverted)continue;
  if(keep){skipped.push(e.file);continue}
  try{
   const {hash}=output.inspect(e.file);
   if(hash===e.before)already.push(e.file);
   else{
    // A missing file alone cannot prove an interrupted deletion completed.
    // Keep its backup until the user has reconciled the original locally.
    if(hash!==e.after||e.after===null&&!e.done){
     if(e.done)keepable.push({file:e.file,proof:proof(e.file,hash)});
     if(hash===null)missing.push(e.file);
     else conflicts.push(e.file);
     skipped.push(e.file);
     continue;
    }
    if(e.before===null){
     if(!remove||e.after===null)fail('未确认删除新增文件');
     output.removeAddition(e.file,e.after);
    }else{
     let bytes:Buffer;
     try{
      const data=getLocal<string>(s,label(id,log.id)+':'+i);
      if(typeof data!=='string')fail('未找到写回前版本');
      bytes=Buffer.from(data,'base64');
      if(contentHash(bytes)!==e.before)fail('写回前版本已变化');
     }catch{
      unavailable.push(e.file);
      skipped.push(e.file);
      continue;
     }
     // A null expected hash uses exclusive creation and never replaces a
     // same-path file created between inspection and the final copy.
     output.write(e.file,bytes,e.after,e.after===null?e.mode:undefined);
    }
    if(output.inspect(e.file).hash!==e.before)fail('恢复后文件已变化');
    restored.push(e.file);
   }
   confirmed.set(e.file,e.before);
   e.reverted=true;
  }catch{skipped.push(e.file)}
 }
 const drop=s.db.prepare('DELETE FROM meta WHERE key=?'),key=label(id,log.id);
 for(const [i,e] of log.entries.entries())if(e.reverted){
  if(confirmed.has(e.file)||kept.has(e.file))setLocal(s,prefix(id)+heldSuffix(s,w,e.file,e.after),batch);
  drop.run(key+':'+i);
 }
 if(log.entries.every(e=>e.reverted)){
  drop.run(key);
  if(log.previous)setLocal(s,head(id),log.previous);
  else drop.run(head(id));
 }else setLocal(s,key,log);
 return {confirmed,result:{job_id:id,batch,restored,already,skipped,missing,conflicts,
  ...keepable.length?{keepable}:{},...kept.size?{kept:[...kept]}:{},
  ...unavailable.length?{unavailable}:{}}};
}
