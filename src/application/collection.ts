import {z} from 'zod';
import {projectId} from '../config/fields.js';
import {rehearsal} from '../core/variant.js';
import {config,fail,reason,type Files,type Job} from '../task-policy.js';
import {snapshot,access,cancelled,type RecordJob} from '../state.js';
import {legacyChain,requireInheritedAccess} from '../permissions/inherited-access.js';
import {branchBases,pendingFiles} from './inheritance.js';
import {current} from '../sessions/records.js';
import {getLocal,setLocal} from '../permissions/live-tools.js';
import {activeIssue} from '../permissions/active.js';
import {workspace,boundWorkspace,workspaceIssue,type Workspace} from '../permissions/workspaces.js';
import {smallContent,contentHash} from '../permissions/file-content.js';
import {projectOutput} from '../permissions/project-output.js';
import {verifyPins} from '../permissions/copy-filter.js';
import {store,transaction,once,operationResult,type Store} from '../storage/database.js';
import {collectionBases,collectionChanges,exported,omittedCount,type Bases,type CollectionItem,type Inheritance} from '../artifacts/collection.js';
import {standardCapacity,MiB} from '../../shared/project-capacity.js';
import {hasMerge,heldMerge,mergeJournal,recentMerge,releaseMerge,undoBatch,undoMerge} from './merge-undo.js';

const stamp={expected_version:z.int().nonnegative().optional(),operation_id:z.string().min(1).max(256).optional()};
export const collectSchema=z.strictObject({
 job_id:z.uuid(),op:z.enum(['inspect','collect']).optional(),offset:z.int().nonnegative().optional(),
 limit:z.int().min(1).max(1000).optional(),...stamp
});
const settings=z.strictObject({
 op:z.enum(['get','set']),bundle:projectId,mode:z.enum(['review','merge']).optional(),
 workspace_version:z.int().positive().optional(),...stamp
});
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const resolution=z.strictObject({
 op:z.literal('resolve'),job_id:z.uuid(),file:z.string().min(1).max(200),reply:z.int().nonnegative(),
 manifest:digest,host_sha256:digest.nullable(),confirmed:z.literal(true),operation_id:z.uuid(),reapply:z.uuid().optional(),review:z.uuid().optional()
});
type Mode='review'|'merge';
type Policy={mode:Mode,version:number,workspace_version:number};
type Summary={
 mode:Mode,changed:number,collected:number,merged:number,pending:number,conflicts:number,omitted:number,undone?:number,
 complete:boolean,last_full_sync?:number,can_inherit:boolean,issue?:string,available?:boolean,writable?:boolean,recovery_only?:boolean
};
type Receipt={reply:number,manifest:string,confirmed:Bases,base_layers?:number,summary:Summary,undone?:string[],writtenAt?:[string,number][]};
const key=(id:string)=>'collection:'+id;
// The SQLite commit and the host filesystem cannot share a transaction.
// Keep a sealed fingerprint until the operation receipt commits. In
// particular, a repeated local confirmation may not authorize a new write.
function attempt(id:string,operation:string,payload:unknown){
 // Reserve the ID in the existing operations table. A prior version
 // reopening the store rejects the different payload rather than
 // executing a still unacknowledged confirmation a second time.
 const reserved=['pending_collection',payload];
 function pending(db:Store){
  const prior=operationResult<{pending_collection?:boolean}>(db,id,operation);
  return prior?.pending_collection===true&&!!operationResult(db,id,operation,reserved);
 }
 function begin(db:Store){
  if(pending(db)||operationResult(db,id,operation,payload)!==undefined)
   fail('上次写回结果待核对，请刷新后重新确认');
  once(db,id,operation,reserved,()=>({pending_collection:true}));
 }
 function commit<T>(db:Store,write:()=>T):T{
  if(!pending(db))fail('写回记录已变化，请重新核对');
  db.db.prepare('DELETE FROM operations WHERE scope=? AND op=?').run(id,db.vault.digest('op:'+operation));
  return once(db,id,operation,payload,write);
 }
 return {pending,begin,commit};
}
// The same answer can be inspected or collected in another process without
// changing its task version. Compare the sealed receipt inside the writer.
function checkReceipt(s:Store,id:string,last?:Receipt,writing=false){
 const current=getLocal<Receipt>(s,key(id));
 // Inspecting a prepared write can refresh only the displayed counts.
 // Retain strict comparison for readers. A writer still checks every
 // comparison field, the current authorization and the live file.
 if(writing&&current&&last){
  const proof=(v:Receipt)=>JSON.stringify([v.reply,v.manifest,v.base_layers,v.confirmed,v.writtenAt,v.undone]);
  return proof(current)===proof(last);
 }
 return JSON.stringify(current)===JSON.stringify(last);
}
// The comparison base is the version the writer may have installed. Store
// it with the backup, before touching the host. Only the journal's done
// flag and a fresh inspection can report success. An interrupted write
// must not turn a manual rollback into permission to replace the file.
function recordWrite(s:Store,r:RecordJob,last:Receipt|undefined,bases:Bases,file:string,hash:string){
 const confirmed=new Map(bases),times=new Map(last?.writtenAt);
 confirmed.set(file,hash);
 const cursor=s.db.prepare(`SELECT max(coalesce((SELECT max(rowid) FROM events),0),
  coalesce((SELECT CAST(value AS INTEGER) FROM meta WHERE key='events:floor'),0)) AS n`).get();
 times.set(file,Number(cursor!.n));
 const next:Receipt={...last,reply:r.reply??0,manifest:r.result.manifest_sha256,
  confirmed:[...confirmed],base_layers:r.context?.workspaceLayers?.length??0,writtenAt:[...times],
  summary:fallback(r,last?.summary.mode??'review',last)};
 if(!matches(r,last))delete next.undone;
 setLocal(s,key(r.id),next);
 return next;
}
const policyKey=(s:Store,bundle:string)=>'collection-policy:'+s.vault.digest(bundle);
function policy(w:Workspace,s=store()):Policy{
 const saved=getLocal<Policy>(s,policyKey(s,w.bundle));
 if(saved&&boundWorkspace(w.bundle,saved.workspace_version))return saved;
 return {mode:'review',version:saved?.version??0,workspace_version:w.version};
}
function grant(r:RecordJob){
 const w=r.job.bundle&&r.context?.workspaceVersion&&boundWorkspace(r.job.bundle,r.context.workspaceVersion);
 if(!w||rehearsal||r.backend!=='codex'||r.provider!==r.job.provider||
    w.destination!==r.context?.destination||activeIssue(r,'workspace'))return;
 return w as Workspace;
}
function matches(r:RecordJob,last?:Receipt){
 return !!last&&last.manifest===r.result?.manifest_sha256&&last.reply===(r.reply??0);
}
function fallback(r:RecordJob,mode:Mode,last?:Receipt,issue?:string):Summary{
 const changed=r.result?.count??0,omitted=omittedCount(r);
 return {mode,changed,collected:0,merged:0,pending:changed,omitted,conflicts:0,complete:false,
  can_inherit:false,last_full_sync:last?.summary.last_full_sync,issue};
}
// A process can stop after renaming files but before persisting its answer.
// The sealed undo record is independent of the missing answer and never
// authorizes applying new changes.
function offlineRecovery(s:Store,r:RecordJob){
 return r.status==='interrupted'&&!r.pid&&!cancelled(r.id)&&hasMerge(s,r.id);
}
// A live UI refresh must never read the host project or hash any asset.
export function collectionSummary(r:RecordJob):Summary{
 const s=store(),last=getLocal<Receipt>(s,key(r.id));
 const w=grant(r),mode=w?policy(w,s).mode:'review';
 const active={available:!!w,writable:!!w&&['write','exec'].includes(access(r.job))};
 if(!exported(r)||!matches(r,last))return {...fallback(r,mode,last,r.result?.collection?.issue),...active,
  ...active.writable&&offlineRecovery(s,r)?{recovery_only:true}:{}};
 return {...last!.summary,mode,...active,can_inherit:!!w&&last!.summary.can_inherit,complete:!!w&&last!.summary.complete};
}
function validateTurn(r:RecordJob,s:Store,finishing:boolean){
 const now=current(s,r.id);
 if(cancelled(r.id)||now.status==='cancelled'||now.revision!==r.revision||now.staged!==r.staged||
    now.context?.workspaceVersion!==r.context?.workspaceVersion||now.generation!==r.generation||
    JSON.stringify(now.context?.workspaceLayers)!==JSON.stringify(r.context?.workspaceLayers)||
    (finishing?(now.reply??0)>(r.reply??0):
     !exported(now)||now.reply!==r.reply||now.result?.manifest_sha256!==r.result?.manifest_sha256))
  fail('任务已变化，请核对最新答复');
}
function inheritedScope(r:RecordJob):string[]|undefined{
 const prior:Inheritance|undefined=r.context?.inheritance;
 const scopes=[prior?.scope,r.context?.included as string[]|undefined,r.job.selected_files?.map(f=>f.file)]
  .filter((x):x is string[]=>x!==undefined).map(names=>new Set(names));
 if(scopes.length)return [...scopes[0]].filter(f=>scopes.every(scope=>scope.has(f)));
}
function canCarry(r:RecordJob,w:Workspace,files:Files){
 const capacity=w.capacity??standardCapacity,scope=inheritedScope(r),selected=scope&&new Set(scope);
 if(!files.size||files.size>capacity.files||selected&&[...files.keys()].some(f=>!selected.has(f)))return false;
 if(w.file_scope){
  const granted=new Set(w.file_scope),expected=scope??w.file_scope;
  if(expected.length!==files.size||expected.some(f=>!granted.has(f)||!files.has(f)))return false;
 }
 if(w.lock_manifest&&!w.pins?.length)return false;
 try{verifyPins(w.pins,files,!!scope)}catch{return false}
 let total=0;
 for(const b of files.values())if(b.length>capacity.file_mib*MiB||(total+=b.length)>capacity.total_mib*MiB)return false;
 return true;
}
function outputAllowed(output:ReturnType<typeof projectOutput>|undefined,files:Files){
 if(!output)return false;
 try{
  for(const file of files.keys())output.allowInheritance(file);
  return true;
 }catch{return false}
}
const documentation=(item:CollectionItem)=>/\.(?:md|mdx|rst|txt|adoc)$/i.test(item.file);
// A dropped sync reply can leave a host input in the running copy before
// its baseline has been committed. Never treat it as a worker edit.
function unsettled(s:Store,r:RecordJob){
 const alias=(file:string)=>file.normalize('NFC').toLowerCase();
 const names=new Set(pendingFiles(s,r).map(alias));
 return (file:string)=>names.has(alias(file));
}
function scan(r:RecordJob,base:Files,apply:boolean,finishing=false,rechecked=false):{summary:Summary,items:CollectionItem[]}{
 const s=store(),last=getLocal<Receipt>(s,key(r.id));
 let expectedReceipt=last;
 const w=grant(r),mode=w?policy(w,s).mode:'review';
 const confirmed=collectionBases(r,base,last);
 const {lineage}=legacyChain(s,r);
 const branch=branchBases(s,r,base,confirmed,lineage);
 const {files,items,omitted,unverified}=collectionChanges(r,base,branch.bases);
 const collected=items.filter(c=>c.collected).length;
 const full=!omitted&&collected===items.length&&!unverified.length;
 const canWrite=!!w&&mode==='merge'&&['write','exec'].includes(access(r.job))&&full&&apply;
 let output:ReturnType<typeof projectOutput>|undefined;
 let issue=unverified[0];
 if(w){
  try{output=projectOutput(w,r.job,inheritedScope(r))}catch{issue='工作区已变化，未同步本机文件'}
 }else if(r.job.bundle)issue='当前副本没有可用的工作区授权';
 const checked=new Map(confirmed);
 // Pre-release receipts only recorded paths. Respect those on the exact
 // answer they were issued for. New decisions are keyed by content.
 const legacy=new Set(matches(r,last)?last?.undone:[]);
 function compare(item:CollectionItem){
  if(!output||!item.collected)return;
  try{
   const {hash}=output.inspect(item.file);
   item.merged=hash===item.sha256;
   if(item.merged){
    checked.set(item.file,hash);
    return;
   }
   const held=w&&item.sha256?heldMerge(s,r.id,w,item.file,item.sha256,lineage):undefined;
   if(held||legacy.has(item.file)){
    item.undone=true;
    item.reason='已撤销，未再次写回';
    if(held&&canResolve){item.host_sha256=hash;item.reapply=held}
   }
   if(hash!==item.base||branch.changed.has(item.file)){
    item.conflict=true;
    if(canResolve&&item.sha256)item.host_sha256=hash;
    item.reason='本机文件有独立修改';
   }else if(item.status==='deleted')item.reason='删除需手动核对';
   if(item.host_sha256!==undefined&&branch.reviews.has(item.file))item.review=branch.reviews.get(item.file);
  }catch(e){item.conflict=true;item.reason=reason(e)}
 }
 const canResolve=!!w&&full&&['write','exec'].includes(access(r.job));
 const pendingSync=unsettled(s,r);
 for(const item of items){
  if(pendingSync(item.file)){
   item.conflict=true;
   item.reason='同步送达待核对，请重新同步工作区';
  }else compare(item);
 }
 // Commit code and tests first. Don't publish a handoff note if the
 // corresponding sources are still pending or the export was truncated.
 if(output&&canWrite){
  const journal=mergeJournal(r,w,output);
  const ordered=[...items].sort((a,b)=>Number(documentation(a))-Number(documentation(b)));
  for(const item of ordered){
   if(item.merged||item.conflict||!item.sha256)continue;
   if(item.undone)continue;
   if(documentation(item)&&ordered.some(other=>!documentation(other)&&!other.merged&&(!other.undone||other.conflict))){
    item.reason='代码或其他成果仍待合并，暂缓更新文档';
    continue;
   }
   try{
    const out=output;
    const data=smallContent(files.get(item.file)!);
    const check=(db:Store,prepared=false)=>{
     validateTurn(r,db,finishing);
     if(!checkReceipt(db,r.id,expectedReceipt,prepared))fail('写回记录已变化，请重新核对');
     if(r.context?.inheritance){
      const live=branchBases(db,r,base,confirmed,lineage,item.file);
      const expected=new Map(live.bases).get(item.file);
      if(live.changed.has(item.file)||expected!==new Map(branch.bases).get(item.file))fail('来源任务已变化，请重新核对');
     }
     if(unsettled(db,r)(item.file))fail('同步送达待核对，请重新同步工作区');
     const active=grant(r);
     if(!active||active.version!==w.version||policy(active,db).mode!=='merge')fail('工作区回收设置已变化');
     if(heldMerge(db,r.id,active,item.file,item.sha256!,legacyChain(db,r).lineage))fail('已撤销，未再次写回');
    };
    const done=journal(item.file,item.base,item.sha256,check,db=>{
     expectedReceipt=recordWrite(db,r,expectedReceipt,[...checked],item.file,item.sha256!);
    });
    checked.set(item.file,item.sha256);
    expectedReceipt=transaction(db=>{
     check(db,true);
     done(db);
     out.write(item.file,data,item.base);
     // Publish the expected host version together with the journal entry,
     // before another branch can observe a subsequent manual edit.
     return recordWrite(db,r,expectedReceipt,[...checked],item.file,item.sha256!);
    });
    compare(item);
    if(!item.merged)fail('本机写回校验未通过');
   }catch(e){item.conflict=true;item.reason=reason(e)}
  }
 }
 const merged=items.filter(c=>c.merged).length,pending=items.length-merged;
 const conflicts=items.filter(c=>c.conflict).length;
 const undone=items.filter(c=>c.undone&&!c.conflict).length;
 const complete=!!output&&full&&!pending;
 const summary:Summary={mode,changed:items.length,collected,merged,pending,conflicts,omitted,complete,
  ...undone?{undone}:{},
  available:!!w,writable:!!w&&['write','exec'].includes(access(r.job)),
  last_full_sync:complete&&(!matches(r,last)||!last?.summary.complete)?Date.now():last?.summary.last_full_sync,
  can_inherit:full&&!!w&&canCarry(r,w,files)&&outputAllowed(output,files),issue};
 const saved=transaction(db=>{
  validateTurn(r,db,finishing);
  if(!checkReceipt(db,r.id,expectedReceipt))return false;
  const next:Receipt={reply:r.reply??0,manifest:r.result.manifest_sha256,confirmed:[...checked],base_layers:r.context?.workspaceLayers?.length??0,summary,
   writtenAt:expectedReceipt?.writtenAt,
   ...legacy.size?{undone:[...legacy]}:{}};
  setLocal(db,key(r.id),next);
  return true;
 });
 if(!saved){
  if(rechecked)fail('写回记录已变化，请重新核对');
  return scan(r,base,false,finishing,true);
 }
 return {summary,items};
}

// A merge problem cannot invalidate an already durable answer or trigger a
// retry of its commands. Explicit collection will recheck the sealed bytes.
export function finishCollection(r:RecordJob,files:Files){
 if(r.result?.manifest_sha256)r.result.input_layers??=r.context?.workspaceLayers?.length??0;
 if(!exported(r))return;
 try{r.result.collection=scan(r,files,true,true).summary}
 catch(error){r.result.collection=fallback(r,'review',undefined,reason(error))}
}
function collect(q:z.infer<typeof collectSchema>,local:boolean,begin?:(s:Store)=>void){
 const r=current(store(),q.job_id);
 if(q.expected_version!==undefined&&q.expected_version!==r.event)fail('任务版本已变化，请核对最新答复');
 const {offset=0,limit=100}=q;
 let summary:Summary,items:CollectionItem[]=[];
 if(exported(r)){
  try{
   const base=snapshot(r,{lazy:true});
   if(begin)transaction(begin);
   ({summary,items}=scan(r,base,q.op!=='inspect'));
  }catch(error){
   // A previous full sync is still historical evidence. It cannot
   // certify a manifest or output that has since become unreadable.
   transaction(s=>{
    validateTurn(r,s,false);
    const last=getLocal<Receipt>(s,key(r.id));
    if(matches(r,last))setLocal(s,key(r.id),{...last,
     summary:fallback(r,last!.summary.mode,last,reason(error))});
   });
   throw error;
  }
 }else summary=collectionSummary(r);
 const page=items.slice(offset,offset+limit);
 if(!local)for(const item of page){delete item.host_sha256;delete item.reapply;delete item.review}
 return {job_id:r.id,status:r.status,reply:r.reply??0,manifest:r.result?.manifest_sha256,...summary,
  ...(local&&summary.writable?{undo:recentMerge(r.id)}:{}),
  offset,has_more:offset+limit<items.length,items:page};
}
function collectRequest(input:unknown,local:boolean){
 const q=collectSchema.parse(input);
 if(!q.operation_id)return collect(q,local);
 const payload=[local?'local_collection':'worker_collect',q];
 const claim=attempt(q.job_id,q.operation_id,payload);
 if(claim.pending(store()))return collect({...q,op:'inspect',expected_version:undefined},local);
 const prior=operationResult<ReturnType<typeof collect>>(store(),q.job_id,q.operation_id,payload);
 if(prior){
  // Host edits need not change the task version. The original precondition
  // guarded the write; a retry can only inspect the currently allowed page.
  const currentPage=collect({...q,op:'inspect',expected_version:undefined},local);
  // A successful merge advances its own comparison base to the output
  // hash. Ignore only that bookkeeping change when comparing wire values.
  const items=currentPage.items.map((item,i)=>{
   const old=prior.items[i];
   return item.merged&&old?.merged&&item.base===item.sha256?{...item,base:old.base}:item;
  });
  if(JSON.stringify({...currentPage,items})===JSON.stringify(prior))return prior;
  // Preserve the old outcome, not historical paths or resolution proofs.
  const {status,reply,changed,collected,merged,pending,conflicts,undone,omitted,complete}=prior;
  return {...currentPage,original_receipt:{op:q.op??'collect',status,reply,changed,collected,
   merged,pending,conflicts,undone,omitted,complete}};
 }
 let started=false;
 const receipt=collect(q,local,q.op==='inspect'?undefined:s=>{claim.begin(s);started=true});
 return transaction(s=>started?claim.commit(s,()=>receipt):once(s,q.job_id,q.operation_id,payload,()=>receipt));
}
export function collectResult(input:unknown){return collectRequest(input,false)}
// A local, single-file decision is bound to both visible versions. It
// never changes the project policy and is not part of the MCP schema.
function resolveConflict(input:unknown){
 const q=resolution.parse(input);
 const claim=attempt(q.job_id,q.operation_id,q);
 if(claim.pending(store()))fail('上次替换结果待核对，请刷新后重新确认');
 const prior=operationResult(store(),q.job_id,q.operation_id,q);
 if(prior)return prior;
 const r=current(store(),q.job_id),w=grant(r);
 if(!w||!exported(r)||r.reply!==q.reply||r.result.manifest_sha256!==q.manifest||
    !['write','exec'].includes(access(r.job)))fail('答复或工作区已变化，请重新核对');
 const base=snapshot(r,{lazy:true});
 const s=store();
 let last=getLocal<Receipt>(s,key(r.id));
 const own=collectionBases(r,base,last);
 const branch=branchBases(s,r,base,own,legacyChain(s,r).lineage,q.file);
 if(branch.reviews.get(q.file)!==q.review)fail('旧版写回结果待核对，请刷新后重新确认');
 const changes=collectionChanges(r,base,branch.bases);
 const item=changes.items.find(c=>c.file===q.file);
 if(!item?.sha256||!item.collected||changes.omitted||changes.unverified.length||
    !q.reapply&&!branch.changed.has(q.file)&&item.base===q.host_sha256||item.sha256===q.host_sha256)fail('不再是可替换的文件冲突，请重新核对');
 const data=smallContent(changes.files.get(q.file)!);
 const out=projectOutput(w,r.job,inheritedScope(r));
 const check=(s:Store,prepared=false)=>{
  validateTurn(r,s,false);
  if(!checkReceipt(s,r.id,last,prepared))fail('写回记录已变化，请重新核对');
  if(unsettled(s,r)(q.file))fail('同步送达待核对，请重新同步工作区');
  if(grant(r)?.version!==w.version)fail('工作区授权已变化，请刷新');
  if(heldMerge(s,r.id,w,q.file,item.sha256!,legacyChain(s,r).lineage)!==q.reapply)fail('撤销记录已变化，请重新核对');
 };
 const done=mergeJournal(r,w,out)(q.file,q.host_sha256,item.sha256,check,s=>{
  claim.begin(s);
  last=recordWrite(s,r,last,own,q.file,item.sha256!);
 });
 const receipt=transaction(s=>claim.commit(s,()=>{
  check(s,true);
  done(s);
  out.write(q.file,data,q.host_sha256);
  if(out.inspect(q.file).hash!==item.sha256)fail('写回后本机文件有变化，请核对');
  if(q.reapply)releaseMerge(s,r.id,w,q.file,item.sha256!,legacyChain(s,r).lineage);
  recordWrite(s,r,last,own,q.file,item.sha256!);
  return {job_id:r.id,reply:r.reply,manifest:q.manifest,file:q.file,merged:true};
 }));
 scan(r,base,false);
 return receipt;
}
export function localCollection(input:unknown){
 if(rehearsal)fail('本机演练不连接项目工作区');
 const kind=(input as {op?:unknown})?.op;
 if(kind==='undo'){
  const q=z.strictObject({op:z.literal('undo'),job_id:z.uuid(),batch:z.uuid(),confirmed:z.literal(true),
   remove_additions:z.boolean().default(false),operation_id:z.uuid()}).parse(input);
  const claim=attempt(q.job_id,q.operation_id,q);
  if(claim.pending(store()))fail('上次撤销结果待核对，请刷新后重新确认');
  const prior=operationResult(store(),q.job_id,q.operation_id,q);
  if(prior)return prior;
  const validate=(s:Store)=>{
   const r=current(s,q.job_id),w=grant(r);
   if(!w||!['write','exec'].includes(access(r.job)))fail('回收授权已变化');
   if(!offlineRecovery(s,r))validateTurn(r,s,false);
   return {r,w};
  };
  transaction(s=>{
   const {r,w}=validate(s);
   undoBatch(s,r,w,q.batch);
   claim.begin(s);
  });
  return transaction(s=>claim.commit(s,()=>{
   const {r,w}=validate(s);
   const out=projectOutput(w,r.job,inheritedScope(r));
   const {confirmed,result}=undoMerge(s,r,w,out,q.batch,q.remove_additions);
   const last=getLocal<Receipt>(s,key(r.id));
   if(last){
    const base_layers=r.context?.workspaceLayers?.length??0;
    const bases=new Map(last.base_layers!==base_layers&&(base_layers||last.base_layers!==undefined)?
     collectionBases(r,snapshot(r,{lazy:true}),last):last.confirmed);
    for(const [file,hash] of confirmed)bases.set(file,hash);
    setLocal(s,key(r.id),{...last,base_layers,confirmed:[...bases],
     writtenAt:last.writtenAt?.filter(([file])=>!confirmed.has(file)),
     summary:fallback(r,last.summary.mode,last,'写回已撤销，请重新核对变更')});
   }
   return result;
  }));
 }
 if(kind==='resolve')return resolveConflict(input);
 if(kind!=='get'&&kind!=='set')return collectRequest(input,true);
 const q=settings.parse(input);
 const load=(s:Store)=>{
  const w=workspace(q.bundle,s);
  if(!w)fail('未找到已授权工作区');
  if(q.workspace_version!==undefined&&q.workspace_version!==w.version)fail('工作区设置已变化，请重新核对');
  const old=policy(w,s);
  const data={...old,bundle:q.bundle,workspace_version:w.version,writable:w.access!=='read'};
  if(q.op==='get')return data;
  if(!q.mode||q.mode==='merge'&&w.access==='read')fail('请选择可写工作区和回收方式');
  if(q.expected_version!==undefined&&q.expected_version!==old.version)fail('回收设置已变化，请刷新后再试');
  const next:Policy={mode:q.mode,version:old.version+1,workspace_version:w.version};
  setLocal(s,policyKey(s,q.bundle),next);
  return {...data,...next};
 };
 return q.op==='get'?load(store()):transaction(s=>once(s,'desk:collection',q.operation_id,q,()=>load(s)));
}

// Private association with the exact verified map avoids accepting
// inheritance metadata or a thawed host directory supplied by a caller.
const inherited=new WeakMap<Files,Inheritance>();
export function inheritanceProof(files:Files){
 const proof=inherited.get(files);
 if(!proof)fail('继承来源或工作区已变化，请重新确认');
 return proof;
}
// A source can be synced or undone without creating a new reply. Pin its
// effective inputs and local decisions until the child's submission commits.
const sourceState=new WeakMap<Inheritance,string>();
function sourceVersion(r:RecordJob,last:Receipt|undefined,pending:string[]){
 return JSON.stringify([r.revision,r.generation,r.staged,r.context?.workspaceLayers,last?.confirmed,last?.writtenAt,pending]);
}
export function inheritedFiles(sourceId:string,job:Job):Files{
 const s=store(),r=current(s,z.uuid().parse(sourceId)),w=grant(r);
 if(!w||w.bundle!==job.bundle||workspaceIssue(w,job,config.providers[job.provider])||!exported(r)||cancelled(r.id))
  fail('请使用同一已授权工作区、助手和站点的完整答复');
 requireInheritedAccess(r.job,job);
 const last=getLocal<Receipt>(s,key(r.id));
 const pending=pendingFiles(s,r);
 const base=snapshot(r,{lazy:true});
 const branch=branchBases(s,r,base,collectionBases(r,base,last),legacyChain(s,r).lineage);
 const {files,items,omitted,unverified}=collectionChanges(r,base,branch.bases);
 if(omitted||unverified.length||items.some(c=>!c.collected)||!files.size)
  fail('原任务有未回收文件或结果不完整，未继承副本');
 if(job.selected_files){
  const selected=new Map(job.selected_files.map(f=>[f.file,f.sha256]));
  if(files.size!==selected.size||[...files].some(([file,bytes])=>!selected.has(file)||
      selected.get(file)&&contentHash(bytes)!==selected.get(file)))fail('完整副本与指定文件清单不一致');
 }
 if(!canCarry(r,w,files)||!outputAllowed(projectOutput(w,r.job,inheritedScope(r)),files))
  fail('继承副本超出原任务的文件清单、工作区规则或容量');
 const bases:Bases=items.filter(c=>c.base!==c.sha256).map(c=>[c.file,c.base]);
 const proof:Inheritance={source_id:r.id,source_reply:r.reply??0,source_manifest:r.result.manifest_sha256,
  workspace_version:w.version,bases,scope:inheritedScope(r),lineage:[r.id,...legacyChain(s,r).lineage],
  ...branch.changed.size?{diverged:[...branch.changed]}:{},
  ...pending.length?{unverified:pending}:{}};
 sourceState.set(proof,sourceVersion(r,last,pending));
 inherited.set(files,proof);
 return files;
}
export function validateInheritance(entry:RecordJob,sourceId:string,proof:Inheritance|undefined=entry.context?.inheritance){
 const s=store(),r=current(s,sourceId);
 if(!proof||proof.source_id!==sourceId||proof.source_reply!==(r.reply??0)||!exported(r)||
    cancelled(r.id)||sourceState.get(proof)!==sourceVersion(r,getLocal<Receipt>(s,key(r.id)),pendingFiles(s,r))||
    proof.source_manifest!==r.result.manifest_sha256||proof.workspace_version!==grant(r)?.version||
    grant(entry)?.bundle!==r.job.bundle||entry.context?.workspaceVersion!==proof.workspace_version)
  fail('继承来源或工作区已变化，请重新确认');
}
export function markInheritance(entry:RecordJob,sourceId:string,files:Files){
 const proof=inheritanceProof(files);
 validateInheritance(entry,sourceId,proof);
 // An explicitly skipped input is absent, not a deletion by the assistant.
 proof.bases=proof.bases.filter(([file])=>files.has(file));
 entry.context!.inheritance=proof;
 // Preserve a per-task restriction even if the new request omitted its
 // selection. In particular, never turn on whole-folder incremental sync.
 if(proof.scope&&!entry.job.selected_files)entry.job.selected_files=[...files.keys()].map(file=>({file}));
 inherited.delete(files);
}
