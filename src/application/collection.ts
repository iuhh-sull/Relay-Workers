import {z} from 'zod';
import {projectId} from '../config/fields.js';
import {rehearsal} from '../core/variant.js';
import {config,fail,reason,type Files,type Job} from '../task-policy.js';
import {snapshot,access,cancelled,type RecordJob} from '../state.js';
import {current} from '../sessions/records.js';
import {getLocal,setLocal} from '../permissions/live-tools.js';
import {activeIssue} from '../permissions/active.js';
import {workspace,boundWorkspace,workspaceIssue,type Workspace} from '../permissions/workspaces.js';
import {smallContent,contentHash} from '../permissions/file-content.js';
import {projectOutput} from '../permissions/project-output.js';
import {verifyPins} from '../permissions/copy-filter.js';
import {store,transaction,once,operationResult,type Store} from '../storage/database.js';
import {collectionChanges,exported,omittedCount,type Bases,type CollectionItem,type Inheritance} from '../artifacts/collection.js';
import {standardCapacity,MiB} from '../../shared/project-capacity.js';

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
 manifest:digest,host_sha256:digest.nullable(),confirmed:z.literal(true),operation_id:z.uuid()
});
type Mode='review'|'merge';
type Policy={mode:Mode,version:number,workspace_version:number};
type Summary={
 mode:Mode,changed:number,collected:number,merged:number,pending:number,conflicts:number,omitted:number,
 complete:boolean,last_full_sync?:number,can_inherit:boolean,issue?:string,available?:boolean,writable?:boolean
};
type Receipt={reply:number,manifest:string,confirmed:Bases,summary:Summary};
const key=(id:string)=>'collection:'+id;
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
// A live UI refresh must never read the host project or hash any asset.
export function collectionSummary(r:RecordJob):Summary{
 const s=store(),last=getLocal<Receipt>(s,key(r.id));
 const w=grant(r),mode=w?policy(w,s).mode:'review';
 const active={available:!!w,writable:!!w&&['write','exec'].includes(access(r.job))};
 if(!exported(r)||!matches(r,last))return {...fallback(r,mode,last,r.result?.collection?.issue),...active};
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
function scan(r:RecordJob,base:Files,apply:boolean,finishing=false){
 const s=store(),last=getLocal<Receipt>(s,key(r.id));
 const w=grant(r),mode=w?policy(w,s).mode:'review';
 const {files,items,omitted,unverified}=collectionChanges(r,base,last?.confirmed??[]);
 const collected=items.filter(c=>c.collected).length;
 const full=!omitted&&collected===items.length&&!unverified.length;
 const canWrite=!!w&&mode==='merge'&&['write','exec'].includes(access(r.job))&&full&&apply;
 let output:ReturnType<typeof projectOutput>|undefined;
 let issue=unverified[0];
 if(w){
  try{output=projectOutput(w,r.job,inheritedScope(r))}catch{issue='工作区已变化，未同步本机文件'}
 }else if(r.job.bundle)issue='当前副本没有可用的工作区授权';
 const checked=new Map(last?.confirmed);
 function compare(item:CollectionItem){
  if(!output||!item.collected)return;
  try{
   const {hash}=output.inspect(item.file);
   item.merged=hash===item.sha256;
   if(item.merged){
    checked.set(item.file,hash);
    return;
   }
   if(hash!==item.base){
    item.conflict=true;
    if(canResolve&&item.sha256)item.host_sha256=hash;
    item.reason='本机文件有独立修改';
   }else if(item.status==='deleted')item.reason='删除需手动核对';
  }catch(e){item.conflict=true;item.reason=reason(e)}
 }
 const canResolve=!!w&&full&&['write','exec'].includes(access(r.job));
 for(const item of items)compare(item);
 // Commit code and tests first. Don't publish a handoff note if the
 // corresponding sources are still pending or the export was truncated.
 if(output&&canWrite){
  const ordered=[...items].sort((a,b)=>Number(documentation(a))-Number(documentation(b)));
  for(const item of ordered){
   if(item.merged||item.conflict||!item.sha256)continue;
   if(documentation(item)&&ordered.some(other=>!documentation(other)&&!other.merged)){
    item.reason='代码或其他成果仍待合并，暂缓更新文档';
    continue;
   }
   try{
    const out=output;
    const data=smallContent(files.get(item.file)!);
    transaction(db=>{
     validateTurn(r,db,finishing);
     const active=grant(r);
     if(!active||active.version!==w.version||policy(active,db).mode!=='merge')fail('工作区回收设置已变化');
     out.write(item.file,data,item.base);
    });
    compare(item);
    if(!item.merged)fail('本机写回校验未通过');
   }catch(e){item.conflict=true;item.reason=reason(e)}
  }
 }
 const merged=items.filter(c=>c.merged).length,pending=items.length-merged;
 const conflicts=items.filter(c=>c.conflict).length;
 const complete=!!output&&full&&!pending;
 const summary:Summary={mode,changed:items.length,collected,merged,pending,conflicts,omitted,complete,
  available:!!w,writable:!!w&&['write','exec'].includes(access(r.job)),
  last_full_sync:complete&&(!matches(r,last)||!last?.summary.complete)?Date.now():last?.summary.last_full_sync,
  can_inherit:full&&!!w&&canCarry(r,w,files)&&outputAllowed(output,files),issue};
 transaction(db=>{
  validateTurn(r,db,finishing);
  const next:Receipt={reply:r.reply??0,manifest:r.result.manifest_sha256,confirmed:[...checked],summary};
  setLocal(db,key(r.id),next);
 });
 return {summary,items};
}

// A merge problem cannot invalidate an already durable answer or trigger a
// retry of its commands. Explicit collection will recheck the sealed bytes.
export function finishCollection(r:RecordJob,files:Files){
 if(!exported(r))return;
 try{r.result.collection=scan(r,files,true,true).summary}
 catch(error){r.result.collection=fallback(r,'review',undefined,reason(error))}
}
function collect(q:z.infer<typeof collectSchema>,local:boolean){
 const r=current(store(),q.job_id);
 if(q.expected_version!==undefined&&q.expected_version!==r.event)fail('任务版本已变化，请核对最新答复');
 const {offset=0,limit=100}=q;
 let summary:Summary,items:CollectionItem[]=[];
 if(exported(r)){
  try{
   ({summary,items}=scan(r,snapshot(r,{lazy:true}),q.op!=='inspect'));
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
 if(!local)for(const item of page)delete item.host_sha256;
 return {job_id:r.id,status:r.status,reply:r.reply??0,manifest:r.result?.manifest_sha256,...summary,
  offset,has_more:offset+limit<items.length,items:page};
}
function collectRequest(input:unknown,local:boolean){
 const q=collectSchema.parse(input);
 if(!q.operation_id)return collect(q,local);
 const payload=[local?'local_collection':'worker_collect',q];
 const prior=operationResult<ReturnType<typeof collect>>(store(),q.job_id,q.operation_id,payload);
 if(prior)return prior;
 const receipt=collect(q,local);
 return transaction(s=>once(s,q.job_id,q.operation_id,payload,()=>receipt));
}
export function collectResult(input:unknown){return collectRequest(input,false)}
// A local, single-file decision is bound to both visible versions. It
// never changes the project policy and is not part of the MCP schema.
function resolveConflict(input:unknown){
 const q=resolution.parse(input);
 const prior=operationResult(store(),q.job_id,q.operation_id,q);
 if(prior)return prior;
 const r=current(store(),q.job_id),w=grant(r);
 if(!w||!exported(r)||r.reply!==q.reply||r.result.manifest_sha256!==q.manifest||
    !['write','exec'].includes(access(r.job)))fail('答复或工作区已变化，请重新核对');
 const base=snapshot(r,{lazy:true});
 const changes=collectionChanges(r,base,getLocal<Receipt>(store(),key(r.id))?.confirmed??[]);
 const item=changes.items.find(c=>c.file===q.file);
 if(!item?.sha256||!item.collected||changes.omitted||changes.unverified.length||
    item.base===q.host_sha256||item.sha256===q.host_sha256)fail('不再是可替换的文件冲突，请重新核对');
 const data=smallContent(changes.files.get(q.file)!);
 const receipt=transaction(s=>once(s,r.id,q.operation_id,q,()=>{
  validateTurn(r,s,false);
  if(grant(r)?.version!==w.version)fail('工作区授权已变化，请刷新');
  const out=projectOutput(w,r.job,inheritedScope(r));
  out.write(q.file,data,q.host_sha256);
  if(out.inspect(q.file).hash!==item.sha256)fail('写回后本机文件有变化，请核对');
  return {job_id:r.id,reply:r.reply,manifest:q.manifest,file:q.file,merged:true};
 }));
 scan(r,base,false);
 return receipt;
}
export function localCollection(input:unknown){
 if(rehearsal)fail('本机演练不连接项目工作区');
 const kind=(input as {op?:unknown})?.op;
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
export function inheritedFiles(sourceId:string,job:Job):Files{
 const s=store(),r=current(s,z.uuid().parse(sourceId)),w=grant(r);
 if(!w||w.bundle!==job.bundle||workspaceIssue(w,job,config.providers[job.provider])||!exported(r)||cancelled(r.id))
  fail('请使用同一已授权工作区、助手和站点的完整答复');
 const last=getLocal<Receipt>(s,key(r.id));
 const {files,items,omitted,unverified}=collectionChanges(r,snapshot(r,{lazy:true}),last?.confirmed??[]);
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
 inherited.set(files,{source_id:r.id,source_reply:r.reply??0,source_manifest:r.result.manifest_sha256,
  workspace_version:w.version,bases,scope:inheritedScope(r)});
 return files;
}
export function markInheritance(entry:RecordJob,sourceId:string,files:Files){
 const proof=inherited.get(files);
 const r=current(store(),sourceId);
 if(!proof||proof.source_id!==sourceId||proof.source_reply!==(r.reply??0)||!exported(r)||
    proof.source_manifest!==r.result.manifest_sha256||proof.workspace_version!==grant(r)?.version||
    grant(entry)?.bundle!==r.job.bundle||entry.context?.workspaceVersion!==proof.workspace_version)
  fail('继承来源或工作区已变化，请重新确认');
 entry.context!.inheritance=proof;
 // Preserve a per-task restriction even if the new request omitted its
 // selection. In particular, never turn on whole-folder incremental sync.
 if(proof.scope&&!entry.job.selected_files)entry.job.selected_files=[...files.keys()].map(file=>({file}));
 inherited.delete(files);
}
