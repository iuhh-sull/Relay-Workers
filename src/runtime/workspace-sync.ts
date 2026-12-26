import {z} from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {deflate} from 'node:zlib';
import {promisify} from 'node:util';
import {config,fail,reason,type Files} from '../policy.js';
import {answerInputLayers,cancelled,dir,read,snapshot,workspaceLayer,type RecordJob,type WorkspaceLayer} from '../state.js';
import {current,put} from '../sessions/records.js';
import {append,head,mutate} from '../sessions/events.js';
import {writeFact} from '../sessions/facts.js';
import {saveCheckpoint} from '../sessions/checkpoints.js';
import {once,operationResult,store,transaction,type Store} from '../storage/database.js';
import {getLocal,setLocal} from '../permissions/live-tools.js';
import {projectIssue,requireActive} from '../permissions/active.js';
import {dynamicWorkspace} from '../permissions/writeback.js';
import {lookupWorkspace,projectSourceOptions,workspace} from '../permissions/workspaces.js';
import {writeSnapshot} from '../permissions/input-snapshot.js';
import {readProjectSource} from '../permissions/project-source.js';
import {projectOutput} from '../permissions/project-output.js';
import {blocks,contentHash,equalContent,smallContent,blockBytes} from '../permissions/file-content.js';
import {retainMaskedBase,verifyMaskedCapacity,reviewCopy,splitReview,skipKey,skipDigest} from '../application/copy-review.js';
import {applyRemembered,rememberMasked} from '../application/review-delegation.js';
import {reviewItems} from '../permissions/copy-report.js';
import {standardCapacity,MiB} from '../../shared/project-capacity.js';
import {rebindProgress,savedFiles} from './progress.js';
import {sealedArtifacts} from '../artifacts/review.js';
import type {Bases} from '../artifacts/collection.js';
import {deskIO,hasDeskIO,type Pipe} from './desk-io.js';
import {rehearsal} from '../core/variant.js';
import {canReopen} from '../application/reopen.js';
import {unpublishedSyncFiles} from './workspace-sync-state.js';
import type {Box} from '../box.js';

const request=z.strictObject({job_id:z.uuid(),revision:z.int().positive(),operation_id:z.uuid(),review_skipped:z.boolean().optional()});
type Sync={mid?:string,operation:string,state:'queued'|'applying'|'done'|'failed',added:number,skipped:number,conflicts:string[],
 message?:string,layer?:WorkspaceLayer,verify_only?:string[],revision:number,owner?:number,version:number,warnings?:number,refreshed?:number,
 review_required?:number,missing?:string[],missing_count?:number,unverified?:string[],unsent?:number,inflight?:string};
const key=(id:string)=>'workspace:sync:'+id;
const cursorKey=(id:string)=>key(id)+':cursor';
type Cursor=Pick<Sync,'operation'|'inflight'|'added'|'refreshed'|'unsent'>;
function saved(id:string,s=store()){
 const item=getLocal<Sync>(s,key(id));
 if(item?.state!=='applying')return item;
 const cursor=getLocal<Cursor>(s,cursorKey(id));
 return cursor?.operation===item.operation?{...item,...cursor}:item;
}
const active=(sync?:Sync)=>sync?.state==='queued'||sync?.state==='applying';
const eligible=(r:RecordJob)=>!rehearsal&&r.backend==='codex'&&r.job.bundle&&r.context?.workspaceVersion&&
 !r.job.selected_files&&!r.context?.included&&!r.context?.inheritance?.scope&&!r.handoff&&!r.from&&!r.limit&&!cancelled(r.id)&&
 (!r.pid?['interrupted','sleeping','answered','awaiting_confirmation'].includes(r.status)||canReopen(r):
 ['running','answered','interrupted'].includes(r.status)&&!r.context?.terminal?.halted&&[1,2,3].includes(r.context?.toolRuntime?.workspaceSync));
const sameOwner=(r:RecordJob,item:Sync)=>r.pid===item.owner&&item.revision===r.revision;
const pendingNames=(item?:Sync,r?:RecordJob)=>[...new Set<string>([
 ...(item?.unverified??[]),...(item?.inflight?[item.inflight]:[]),...(r?.context?.inheritance?.unverified??[])
])];
function detached(s:Store,id:string,item:Sync):Sync{
 return {...item,state:'failed',inflight:undefined,unverified:unpublishedSyncFiles(s,id,item)};
}
const receiptKey=(id:string,operation:string)=>key(id)+':'+operation;
// The acceptance is immutable. Preserve each subsequent outcome separately
// so a replay never reports a different operation's state or repeats a write.
function remember(s:Store,id:string,item:Sync){
 const {state,added,refreshed,conflicts,unsent}=item;
 s.db.prepare('DELETE FROM meta WHERE key=?').run(cursorKey(id));
 setLocal(s,receiptKey(id,item.operation),{state,added,refreshed,conflicts,unsent,unknown:pendingNames(item).length});
}
function replay(id:string,prior:any,agent:boolean){
 if(prior.state!=='queued')return prior;
 const item=saved(id);
 const live=item?.operation===prior.operation?item:undefined;
 const result=live??getLocal<Sync&{unknown:number}>(store(),receiptKey(id,prior.operation));
 if(!result)return {...prior,state:'failed',message:'原同步回执已过期，请核对工作区'};
 const state=live&&active(live)&&!sameOwner(read(id),live)?'failed':result.state;
 const unknown=live?pendingNames(state!==live.state?detached(store(),id,live):live).length:('unknown' in result?result.unknown:0);
 const {unknown:_unknown,unsent:_unsent,...accepted}=prior;
 return {...accepted,state,added:result.added,refreshed:result.refreshed,conflicts:agent?result.conflicts.length:result.conflicts,
  ...(unknown?{unknown}:{}),...(result.unsent?{unsent:result.unsent}:{})};
}
export function workspaceSyncInfo(r:RecordJob){
 if(!r.context?.workspaceVersion)return;
 const available=!!eligible(r)&&!projectIssue(r),item=saved(r.id);
 const revisit=available&&!!store().db.prepare('SELECT 1 FROM meta WHERE key=?').get(skipKey(r.id));
 if(!item){
  const unknown=pendingNames(undefined,r).length;
  return available||unknown?{available,revisit:revisit||undefined,...(unknown?{unknown}:{})}:undefined;
 }
 const {operation,state,added,skipped,conflicts,message,warnings}=item;
 const offline=active(item)&&!sameOwner(r,item);
 return {available,revisit:revisit||undefined,operation,state:offline?'failed':state,added,refreshed:item.refreshed,skipped,conflicts,
  unknown:pendingNames(offline?detached(store(),r.id,item):item,r).length,unsent:item.unsent,message:offline?'原终端已离线，请重新同步':message,warnings,
  review_required:item.review_required,missing:item.missing?.slice(0,100),missing_count:item.missing_count};
}

function authorize(r:RecordJob,revision:number){
 if(!eligible(r)||r.revision!==revision||!r.job.bundle)fail('请在已授权的整份工作区任务中同步，或刷新任务状态');
 requireActive(r,'workspace');
 const w=workspace(r.job.bundle);
 if(!w||!config.providers[r.provider])fail('项目授权已变化');
 if(!dynamicWorkspace(w))fail('已锁定文件清单的工作区不导入新增文件');
 return w;
}
const alias=(name:string)=>name.normalize('NFC').toLowerCase();
// Reconcile the current grant with the immutable baseline. Deletions are
// never propagated. The live bridge compares against the baseline again.
export function workspaceDelta(r:RecordJob,base:Files,files:Files,capacity=standardCapacity,confirmed?:Bases){
 const existing=new Map([...base.keys()].map(name=>[alias(name),name]));
 const missing=new Set(base.keys()),conflicts:string[]=[];
 // Confirmed removals survive the transition from a command to a final
 // receipt. Only exclude them from missing counts, never restore input bytes.
 const removed=new Set<string>();
 if(confirmed)for(const [file,hash] of confirmed)if(hash===null){
  missing.delete(file);
  removed.add(file);
 }else if(!base.has(file)){
  // A worker-created file has no input baseline. Its confirmed write
  // distinguishes an echo from a removal by the IDE.
  const current=files.get(file);
  if(!current)missing.add(file);
  else if(contentHash(current)===hash)files.delete(file);
 }
 const refresh:[string,string][]=[];
 const reviewed=new Set(reviewItems(files).map(hit=>hit.file));
 let bytes=0,count=base.size,limited=0;
 for(const data of base.values())bytes+=data.length;
 for(const [name,data] of files){
  const before=base.get(name);
  missing.delete(name);
  if(removed.has(name)){
   // The IDE recreated a deleted path, even if its bytes match the initial
   // input. Do not assume the worker's copy is still present or unchanged.
   conflicts.push(name);
   files.delete(name);
  }else if(equalContent(data,before))files.delete(name);
 }
 if(files.size){
  const local=!r.pid&&(r.context?.workPoint||r.context?.localPoint)?savedFiles(r,base):undefined;
  const taken=new Set(r.result?.manifest_sha256?sealedArtifacts(r).map(item=>alias(item.file)):[]);
  if(local)for(const name of local.keys())if(!base.has(name))taken.add(alias(name));
  for(const [name,data] of files){
   const prior=base.get(name),key=alias(name);
   const conflict=existing.has(key)&&existing.get(key)!==name||taken.has(key)&&!prior||
    prior&&(r.pid?![2,3].includes(r.context?.toolRuntime?.workspaceSync):
     local?!equalContent(local.get(name),prior)&&!equalContent(local.get(name),data):taken.has(key));
   const change=data.length-(prior?.length??0);
   if(conflict){conflicts.push(name);files.delete(name);continue}
   if(!prior&&count>=capacity.files||bytes+change>capacity.total_mib*MiB){
    limited++;files.delete(name);continue;
   }
   if(prior)refresh.push([name,contentHash(prior)]);
   else count++;
   // A live refresh may conflict, and a sensitive file may be declined.
   // Do not spend bytes released by a shrink until it is guaranteed.
   bytes+=r.pid||reviewed.has(name)?Math.max(0,change):change;
  }
 }
 // The local writer needs every missing path. Cap only the panel preview.
 return {conflicts,refresh,limited,missing:missing.size,missingNames:[...missing]};
}

// Publish accepted host versions with the layer. An older write receipt or
// inherited comparison must never outrank a later confirmed refresh.
function advanceBases(s:Store,next:RecordJob,files:Files){
 const advance=(bases:Bases)=>{
  let changed=false;
  for(const pair of bases){
   const data=files.get(pair[0]);
   if(!data)continue;
   pair[1]=contentHash(data);
   changed=true;
  }
  return changed;
 };
 const receiptKey='collection:'+next.id;
 const receipt=getLocal<{confirmed:Bases,base_layers?:number}>(s,receiptKey);
 if(receipt){
  const changed=advance(receipt.confirmed);
  // A previous installation may have synced without updating the receipt.
  // Never certify those older layers just because this one was delivered.
  const previous=next.context?.workspaceLayers?.length??0;
  if(receipt.base_layers===previous){
   receipt.base_layers=previous+1;
   setLocal(s,receiptKey,receipt);
  }else if(changed)setLocal(s,receiptKey,receipt);
 }
 const inherited=next.context?.inheritance;
 if(inherited){
  advance(inherited.bases);
  // Exact matches only. A differently cased alias must not lift a hold.
  if(inherited.unverified)inherited.unverified=inherited.unverified.filter((name:string)=>!files.has(name));
 }
}
function publish(s:Store,r:RecordJob,item:Sync,accepted?:{layer:WorkspaceLayer,files:Files}){
 const next=structuredClone(r),c=next.context!;
 const layer=accepted?.layer;
 if(accepted){
  if(next.result?.manifest_sha256)next.result.input_layers??=answerInputLayers(r)??c.workspaceLayers?.length??0;
  advanceBases(s,next,accepted.files);
  c.workspaceLayers=[...(c.workspaceLayers??[]),accepted.layer];
  rebindProgress(r,next);
  // A stale local approval cannot start a draft with newly added files.
  if(r.status==='awaiting_confirmation')next.revision++;
 }
 const {operation,added,skipped,conflicts,warnings}=item;
 const now=Date.now();
 const interrupted=item.state==='failed';
 next.activity=[...next.activity.slice(-11),(interrupted?'同步中断':'工作区同步')+' · 新增 '+added+' · 刷新 '+(item.refreshed??0)+' · 冲突 '+conflicts.length+' · 跳过 '+skipped];
 const entry=put(s,next,r.event!,now);
 const event=append(s,r.id,interrupted?'workspace.sync_failed':'workspace.synced',
  {added,refreshed:item.refreshed,skipped,conflicts:conflicts.length,unknown:pendingNames(item).length,unsent:item.unsent},now);
 writeFact(s,r.id,event,r.generation??0,{kind:'approval',data:{action:'workspace_sync',operation,
  hash:layer?.hash,added,skipped,conflicts:conflicts.length,warnings}});
 saveCheckpoint(s,entry,event,'workspace_sync');
 const result:Sync={...item,state:item.state==='failed'?'failed':'done',layer:item.state==='failed'?item.layer:undefined};
 setLocal(s,key(r.id),result);
 if(item.layer)remember(s,r.id,result);
 return entry;
}

// MCP can refresh an explicitly automatic whole-project grant. No supplied
// paths, no permission changes and no host filenames in the response.
export function workspaceSyncSummary(r:RecordJob){
 const info=workspaceSyncInfo(r);
 if(!info)return;
 const w=r.job.bundle&&lookupWorkspace(r.job.bundle);
 return {available:!!(info.available&&w&&!('revoked' in w)&&w.mode==='auto'),operation:info.operation,state:info.state,
  added:info.added,refreshed:info.refreshed,skipped:info.skipped,warnings:info.warnings,conflicts:info.conflicts?.length??0,
  unknown:info.unknown,unsent:info.unsent,review_required:info.review_required,missing_count:info.missing_count};
}
export function syncAuthorizedProject(r:RecordJob,operation:string,expected:number){
 const prior=operationResult(store(),r.id,operation,['project.sync',expected]);
 if(prior)return replay(r.id,prior,true);
 if(r.event!==expected)fail('任务版本冲突，请刷新');
 if(authorize(r,r.revision).mode!=='auto')fail('仅自动开始的工作区允许主端同步，请在工作台点击「同步工作区」');
 // The operation ID inside the snapshot is a generated UUID. Never use
 // an external identifier to select a file or a workspace.
 return syncWorkspace({job_id:r.id,revision:r.revision,operation_id:randomUUID()},{operation,expected});
}

// The job selects the saved folder, never a submitted path. Seal just the
// delta in a separate immutable file.
export function syncWorkspace(input:unknown,agent?:{operation:string,expected:number,automatic?:boolean,mid?:string}){
 const review=agent?{request:input,choice:undefined}:splitReview(input);
 const q=request.parse(review.request),id=q.job_id,operation=q.operation_id;
 const payload=agent?['project.sync',agent.expected]:['workspace_sync',q.revision,...q.review_skipped?[true]:[]];
 const onceId=agent?.operation??operation;
 const prior=operationResult(store(),id,onceId,payload);
 if(prior)return replay(id,prior,!!agent);
 const r=read(id),w=authorize(r,q.revision);
 if(agent&&(w.mode!=='auto'||agent.expected!==r.event))fail('任务或工作区已变化，请刷新后再试');
 const before=saved(id);
 if(before&&active(before)&&sameOwner(r,before))fail('本任务已有同步请求');
 const base=snapshot(r,{lazy:true});
 const {files,skipped,rules_sha256}=readProjectSource(w.folder,{...projectSourceOptions(w),excludePrivate:false,baseHashes:base});
 // The host sees the same write whether the next sync is requested from
 // the panel, MCP, a live tool boundary or an already sleeping task.
 const receipt=getLocal<{
  manifest:string,reply:number,confirmed:Bases,base_layers?:number,writtenAt?:[string,number][],resolved?:[string,string,string][]
 }>(store(),'collection:'+id);
 // Relay moves the completed result to previous as the next turn starts.
 // Match both the reply and manifest so a stale receipt cannot hide edits.
 const lastManifest=r.result?.manifest_sha256??(r.previous?.reply===r.reply?r.previous?.result?.manifest_sha256:undefined);
 let confirmed:Bases|undefined;
 if(receipt?.reply===(r.reply??0)&&(receipt.base_layers??0)===(r.context?.workspaceLayers?.length??0)&&
    (receipt.manifest.startsWith('command:')||receipt.manifest===lastManifest)){
  // Undo removes the write timestamp. A three-way resolution keeps the
  // pre-conflict baseline, which cannot certify the file now on disk.
  const written=new Set(receipt.writtenAt?.map(([name])=>name));
  for(const [name] of receipt.resolved??[])written.delete(name);
  confirmed=receipt.confirmed.filter(([name])=>written.has(name));
 }
 const own=confirmed?.length?new Map(confirmed):undefined;
 retainMaskedBase(w,base,files,own);
 // A v2 PTY would treat a verify-only entry as a normal replacement.
 // Keep its ordinary refreshes, but never enqueue our own bytes for it.
 const canVerify=!agent?.automatic&&!!r.pid&&r.context?.toolRuntime?.workspaceSync===3;
 if(own&&!canVerify){
  for(const [name,hash] of own){
   const original=base.get(name),now=files.get(name);
   if(original&&now&&contentHash(now)===hash)files.set(name,original);
  }
 }
 const delta=workspaceDelta(r,base,files,w.capacity,confirmed),{conflicts}=delta;
 // A local refusal can suppress another prompt for exactly this version.
 // No positive disclosure decision is stored or reused.
 const skippedBefore=new Set(getLocal<string[]>(store(),skipKey(id))??[]);
 const refused:string[]=[];
 const candidates=new Map<string,string>();
 for(const {file} of reviewItems(files)){
  const bytes=files.get(file);
  if(!bytes)continue;
  const digest=skipDigest(id,w.version,w.identity,r.provider,rules_sha256,file,contentHash(bytes));
  if(!q.review_skipped&&skippedBefore.has(digest)){
   files.delete(file);refused.push(digest);skipped.unsafe++;
  }else candidates.set(file,digest);
 }
 const rememberMasks:string[]=[];
 let pending=0;
 if(agent){
  // A task-local refusal takes precedence over remembered masks. Reuse
  // only a locally approved projection, never delegate a new decision here.
  const reused=candidates.size&&w.rules_sha256===rules_sha256&&applyRemembered(w,files).size;
  for(const {file} of reviewItems(files))if(files.delete(file))pending++;
  skipped.unsafe+=pending;
  if(reused)verifyMaskedCapacity(files,w.capacity,base);
 }else{
  const count=files.size;
  const dialog=reviewCopy(files,['sync',q,w.version,w.identity,r.provider,r.staged,r.context?.workspaceLayers,rules_sha256],review.choice,true,false,!w.lock_manifest&&w,
   w.rules_sha256&&w.rules_sha256===rules_sha256&&!w.file_scope&&!w.lock_manifest&&!w.pins?rememberMasks:undefined);
  if(dialog)return dialog;
  if(review.choice?.protect?.length)verifyMaskedCapacity(files,w.capacity,base);
  for(const [name,digest] of candidates)if(!files.has(name))refused.push(digest);
  skipped.unsafe+=count-files.size;
 }
 const refresh=delta.refresh.filter(([name])=>files.has(name));
 // An explicit sync may advance the baseline for our own installed bytes,
 // but must never send them back over a later edit (even a revert to base).
 const verifyOnly=canVerify&&own?refresh.filter(([name])=>own.has(name)&&own.get(name)===contentHash(files.get(name)!)).map(([name])=>name):[];
 if(agent?.automatic&&!before?.missing_count&&!files.size&&!conflicts.length&&!skipped.limit&&!skipped.oversize&&!skipped.unsafe&&!delta.limited&&!delta.missing)return;
 const temp=path.join(dir(id),'.sync-'+randomUUID());
 try{
  const hash=files.size?writeSnapshot(temp,id,files,store().vault,true):undefined;
  const layer=hash?{operation,hash,...(refresh.length?{refresh}:{})}:undefined;
  return mutate(id,s=>once(s,id,onceId,payload,()=>{
   const job=current(s,id),grant=authorize(job,q.revision);
   if(grant.version!==w.version||job.pid!==r.pid||job.staged!==r.staged||job.reply!==r.reply||
     saved(id,s)?.operation!==before?.operation||!job.pid&&job.event!==r.event||
     !job.pid&&s.db.prepare('SELECT 1 FROM leases WHERE job=?').get(id))fail('任务或工作区已变化，请重新同步');
   if(!agent){
    rememberMasked(s,grant,files,rememberMasks);
     if(refused.length)setLocal(s,skipKey(id),refused);
    else if(skippedBefore.size)s.db.prepare('DELETE FROM meta WHERE key=?').run(skipKey(id));
   }
   if(hash){
    const target=path.join(dir(id),'sync-'+hash+'.json');
    if(!fs.existsSync(target))fs.renameSync(temp,target);
    else workspaceLayer(id,layer!,{lazy:true});
   }
   const queued=!!job.pid&&!!layer;
   const orphan=before&&active(before)?detached(s,id,before):undefined;
   if(orphan)remember(s,id,orphan);
   const unverified=pendingNames(orphan??before,job).filter(name=>queued||!files.has(name));
   const item:Sync={mid:agent?.mid,operation,revision:job.revision,owner:job.pid,version:grant.version,state:queued?'queued':'done',
    ...(unverified.length?{unverified}:{}),
    added:queued?0:files.size-refresh.length,refreshed:queued?0:refresh.length,conflicts,
    ...(pending?{review_required:pending}:{}),
    ...(delta.missing?{missing:delta.missingNames,missing_count:delta.missing}:{}),
    skipped:skipped.limit+skipped.oversize+skipped.unsafe+delta.limited+delta.missing,
    warnings:files.copy_report?.warnings.filter(hit=>files.has(hit.file)).length??0};
   if(queued){
    setLocal(s,key(id),{...item,layer,unsent:files.size,...(verifyOnly.length?{verify_only:verifyOnly}:{})});
    append(s,id,'workspace.queued',{count:files.size});
   }else if(job.pid){
    setLocal(s,key(id),item);
    append(s,id,'workspace.synced',{added:0,skipped:item.skipped,conflicts:conflicts.length});
   }else publish(s,job,item,layer?{layer,files}:undefined);
   const counts={...(unverified.length?{unknown:unverified.length}:{}),...(queued?{unsent:files.size}:{})};
   if(agent)return {ok:true,job_id:id,operation_id:agent.operation,operation,state:item.state,...counts,
    ...(pending?{review_required:pending}:{}),...(delta.missing?{missing_count:delta.missing}:{}),
    added:item.added,refreshed:item.refreshed,skipped:item.skipped,conflicts:conflicts.length};
   return {ok:true,operation,state:item.state,...counts,added:item.added,refreshed:item.refreshed,skipped:item.skipped,conflicts};
  }));
 }finally{fs.rmSync(temp,{force:true})}
}

// Match exact byte runs in a bounded window. Copy offsets always increase
// in both files. If matching runs out of budget, send the tail literally.
function separatedChanges(before:Buffer,after:Buffer,singleSaved:number){
 const copies:number[][]=[],literals:Buffer[]=[];
 let src=0,dst=0,saved=0,probes=0;
 const anchor=128;
 for(let i=0;i+anchor<=after.length&&probes<192&&copies.length<64;){
  const key=after.subarray(i,i+anchor);
  const aligned=src+(i-dst);
  probes++;
  let pos=aligned;
  if(!before.subarray(pos,pos+anchor).equals(key)){
   const hit=before.subarray(src,src+32768).indexOf(key);
   if(hit<0){i+=anchor;continue}
   pos=src+hit;
  }
  let end=i+anchor;
  while(end<after.length&&before[pos+end-i]===after[end])end++;
  while(i>dst&&pos>src&&before[pos-1]===after[i-1]){i--;pos--}
  const count=end-i;
  literals.push(after.subarray(dst,i));
  copies.push([pos,i,count]);
  src=pos+count;dst=end;saved+=count;i=end;
 }
 // The additional ranges must pay for their entire JSON representation.
 if(saved-singleSaved<=128+32*copies.length)return;
 literals.push(after.subarray(dst));
 return {size:after.length,copies,data:Buffer.concat(literals).toString('base64')};
}

// Copy the common ends of a known base. A full put is cheaper for unrelated
// files. The bridge independently checks both hashes before publishing.
function changedSpan(before:Buffer,after:Buffer,ranges:boolean){
 const limit=Math.min(before.length,after.length);
 let prefix_bytes=0,suffix_bytes=0;
 while(prefix_bytes<limit&&before[prefix_bytes]===after[prefix_bytes])prefix_bytes++;
 while(suffix_bytes<limit-prefix_bytes&&before[before.length-1-suffix_bytes]===after[after.length-1-suffix_bytes])suffix_bytes++;
 const saved=prefix_bytes+suffix_bytes;
 if(ranges&&after.length-saved>=512){
  const parts=separatedChanges(before,after,saved);
  if(parts)return parts;
 }
 if(saved<128)return;
 return {size:after.length,prefix_bytes,suffix_bytes,
  data:after.subarray(prefix_bytes,after.length-suffix_bytes).toString('base64')};
}

const compressDelta=promisify(deflate);
// Sparse edits between equal-length files can leave too few long copy runs.
// Stop on dense replacements. Only send a compressed mask if it wins.
async function sparseChange(before:Buffer,after:Buffer,span:ReturnType<typeof changedSpan>){
 const size=after.length;
 if(size!==before.length||size<4096||span&&span.data.length<size/16)return span;
 const mask=Buffer.allocUnsafe(size);
 let changes=0;
 for(let i=0;i<size;i++){
  mask[i]=before[i]^after[i];
  if(mask[i]&&++changes>size/8)return span;
 }
 try{
  const packed=await compressDelta(mask,{level:1});
  const cost=4*Math.ceil(packed.length/3);
  if(cost+128<(span?.data.length??4*Math.ceil(size/3)))
   return {size,xor_zlib:1,data:packed.toString('base64')};
 }catch{/* This optimization is optional. Fall back before the first send. */}
 return span;
}

export async function sendWorkspaceLayer(id:string,layer:WorkspaceLayer,checkpoint:string,send:Pipe,delta=false,base?:Files,ranges=false,sparse=false){
 // Pending additions can wait behind a command. Check the exact queued
 // snapshot, live grant and directory rules in the file worker before
 // sending the first byte. This also keeps tree scans off the PTY loop.
 const job=read(id),item=saved(id);
 if(!item?.layer||item.state!=='applying'||!sameOwner(job,item)||item.layer.hash!==layer.hash||
    item.operation!==layer.operation||layer.omit)fail('本次同步状态已变化');
 const w=authorize(job,item.revision);
 if(w.version!==item.version)fail('项目设置已变化，请重新同步');
 const files=workspaceLayer(id,layer,{lazy:true}),conflicts:string[]=[];
 const guard=projectOutput(w,job.job);
 for(const file of files.keys())guard.allowInheritance(file);
 const expected=new Map(layer.refresh),verifyOnly=new Set(item.verify_only);
 for(const [name,b] of files){
  if(verifyOnly.has(name)){
   await send({op:'digest',name,size:b.length,sha256:contentHash(b)});
   continue;
  }
  const final={sha256:contentHash(b),checkpoint_id:checkpoint,...(expected.has(name)?{previous_sha256:expected.get(name)}:{})};
  let reply;
  if(b.length<=blockBytes){
   const bytes=smallContent(b);
   let span;
   if(delta&&final.previous_sha256&&bytes.length>=128&&bytes.length<=MiB){
    base??=snapshot(job,{lazy:true});
    const before=base.get(name);
     if(before&&before.length<=MiB&&contentHash(before)===final.previous_sha256){
      const original=smallContent(before);
      const regular=changedSpan(original,bytes,ranges);
      span=sparse?await sparseChange(original,bytes,regular):regular;
     }
   }
   reply=await send(span?{op:'sync_delta',name,...span,...final}:
    {op:'sync_put',name,data:bytes.toString('base64'),...final});
  }else{
   let offset=0;
   for(const chunk of blocks(b)){
    const end=offset+chunk.length;
    reply=await send({op:'sync_block',name,offset,size:b.length,data:chunk.toString('base64'),
     ...(end===b.length?final:{})});
    if(reply.next!==end)fail('同步文件偏移不一致');
    offset=end;
   }
  }
  if(reply?.conflict===true)conflicts.push(name);
  else if(!reply?.ok||reply.next!==b.length||!reply.added&&!reply.identical&&!reply.refreshed)fail('未收到同步文件回执');
 }
 return conflicts;
}

// Called by the PTY owner only, at a tool boundary. An unsuccessful refresh
// is a local notification. It never aborts a model request or consumes FIFO.
export async function applyWorkspaceSync(r:RecordJob,base:Files,box:Box){
 const id=r.id;
 const item=saved(id);
 if(!item?.layer||item.state!=='queued'||!sameOwner(r,item))return;
 // Only a final block can publish a file. Mark it before asking the
 // bridge, then commit the confirmed subset even if a later RPC fails.
 const layer=item.layer,confirmed=new Set<string>(),uncertain=new Set(item.unverified);
 const progress:Sync={...item,state:'applying',conflicts:[...item.conflicts]};
 let failure=false;
 // The immutable layer can describe thousands of files. Journal only a
 // small cursor per final block, independently of the size of the layer.
 const cursor=():Cursor=>({operation:item.operation,inflight:progress.inflight,added:progress.added,
  refreshed:progress.refreshed,unsent:progress.unsent});
 const record=()=>transaction(s=>{
  if(getLocal<Cursor>(s,cursorKey(id))?.operation!==item.operation)fail('同步操作已变化');
  setLocal(s,cursorKey(id),cursor());
 });
 try{
  if(authorize(r,item.revision).version!==item.version)fail('项目设置已变化，请重新同步');
  mutate(id,s=>{
   if(saved(id,s)?.operation!==item.operation)fail('已收到另一项同步请求');
   setLocal(s,key(id),progress);
   setLocal(s,cursorKey(id),cursor());
   append(s,id,'workspace.syncing',{});
  });
  const check=()=>{
   requireActive(r,'workspace');
   if(cancelled(id))fail('任务已结束');
  };
  const pipe:Pipe=async q=>{
   check();
   if(!q.sha256)return box.ask(q);
   const name=String(q.name),size=Number(q.size??Buffer.byteLength(String(q.data),'base64'));
   if(q.op==='digest'){
    // No write is in flight. A different or missing copy simply stays
    // on its previous base. Never retry the check as a put.
    const proof=await box.ask({op:'digest',name,size});
    if(proof?.sha256===q.sha256){
     confirmed.add(name);
     uncertain.delete(name);
     progress.refreshed=(progress.refreshed??0)+1;
    }
    progress.unsent=Math.max(0,(progress.unsent??1)-1);
    record();
    return;
   }
   progress.inflight=name;
   progress.unsent=Math.max(0,(progress.unsent??1)-1);
   record();
   let reply;
   try{
    reply=await box.ask(q);
    if(reply?.conflict!==true&&(!reply?.ok||reply.next!==size||!reply.added&&!reply.identical&&!reply.refreshed))
     fail('未收到同步文件回执');
   }catch(error){
    // A lost acknowledgement does not imply failure. Never replay a
    // possibly completed write to determine what happened.
    check();
    const proof=await box.ask({op:'digest',name,size}).catch(()=>undefined);
    if(proof?.sha256!==q.sha256)throw error;
    reply={ok:true,identical:true,next:size};
   }
   if(reply.conflict===true)progress.conflicts.push(name);
   else{
    confirmed.add(name);
    uncertain.delete(name);
    if(q.previous_sha256)progress.refreshed=(progress.refreshed??0)+1;
    else progress.added++;
   }
   delete progress.inflight;
   record();
   return reply;
  };
  const work={op:'sync' as const,id,layer,checkpoint:box.syncCheckpoint,delta:box.syncDelta===true,
   ranges:box.syncRanges===true,sparse:box.syncSparse===true};
  if(hasDeskIO())await deskIO<string[]>(work,pipe);
  else await sendWorkspaceLayer(id,layer,work.checkpoint,pipe,work.delta,base,work.ranges,work.sparse);
 }catch{
  failure=true;
  if(progress.inflight)uncertain.add(progress.inflight);
  progress.message='同步中断，已确认的文件会保留，请核对副本后重新同步';
 }
 delete progress.inflight;
 delete progress.verify_only;
 progress.unverified=[...uncertain];
 progress.state=failure?'failed':'done';
 let published=false;
 try{
  const inputs=workspaceLayer(id,layer,{lazy:true}),omit:string[]=[];
  for(const name of inputs.keys())if(!confirmed.has(name)){omit.push(name);inputs.delete(name)}
  if(inputs.size!==confirmed.size)fail('同步文件清单已变化');
  const next=mutate(id,s=>{
   const cursor=head(s,id);
   if(cursor.write>(r.event??0)||saved(id,s)?.operation!==item.operation||
     authorize(r,item.revision).version!==item.version)fail('本次同步状态已变化');
   return publish(s,{...r,event:cursor.seq},progress,inputs.size?{layer:{...layer,omit},files:inputs}:undefined);
  });
  published=true;
  Object.assign(r,next);
  if(inputs.size){
   for(const [name,data] of inputs)base.set(name,data);
   box.addInputs(inputs,base);
  }
 }catch{
  // Once the snapshot is committed, a local bookkeeping problem must
  // never replace it with the original empty queued receipt.
  mutate(id,s=>{
   if(saved(id,s)?.operation!==item.operation)return;
   const writes=new Set(confirmed);
   for(const name of item.verify_only??[])writes.delete(name);
   const result:Sync={...progress,state:'failed',
    unverified:published?progress.unverified:[...new Set([...uncertain,...writes,...(item.unverified??[])])],
    message:published?'快照已更新，终端基线更新失败，请重新核对副本':'同步状态未发布，请重新同步核对副本'};
   setLocal(s,key(id),result);
   remember(s,id,result);
   append(s,id,'workspace.sync_failed',{});
  });
 }
}

// Automatic refreshes run in the file worker. Re-read the grant and cursor
// there so unrelated streaming events do not invalidate the queued message.
export function refreshForMessage(id:string,revision:number,mid?:string){
 const r=read(id);
 if(r.revision!==revision||!workspaceSyncSummary(r)?.available)return;
 const operation=randomUUID();
 syncWorkspace({job_id:id,revision,operation_id:operation},{operation,expected:r.event!,automatic:true,mid});
}

export function messageSyncResult(id:string,mid?:string){
 const item=saved(id);
 if(!item||item.mid!==mid)return;
 const {added,skipped,warnings}=item;
 const state=active(item)&&!sameOwner(read(id),item)?'failed':item.state;
 return {state,added,refreshed:item.refreshed,skipped,warnings,conflicts:item.conflicts.length,
  unknown:pendingNames(state!==item.state?detached(store(),id,item):item).length,unsent:item.unsent,
  ...(item.missing_count?{missing_count:item.missing_count}:{}),
  ...(item.review_required?{review_required:item.review_required,message:'部分变更待核对，请在工作台点击「同步工作区」'}:{}),
  ...(state==='failed'?{message:'同步中断，请核对已收到的文件并重新同步'}:{})};
}

export async function refreshBeforeTurn(r:RecordJob,mid?:string){
 if(!workspaceSyncSummary(r)?.available)return;
 try{
  if(hasDeskIO())await deskIO({op:'sync-authorized',id:r.id,revision:r.revision,mid});
  else refreshForMessage(r.id,r.revision,mid);
  return messageSyncResult(r.id,mid);
 }catch{
  // Leave the sealed copy usable if the local drive is unavailable. Never
  // include a host path or a file name in the remote MCP receipt.
  const message='工作区扫描失败，未提交本次同步';
  mutate(r.id,s=>{
   const item=saved(r.id,s);
   if(active(item)&&sameOwner(current(s,r.id),item!))return;
   const orphan=item&&active(item)?detached(s,r.id,item):undefined;
   if(orphan)remember(s,r.id,orphan);
   setLocal(s,key(r.id),{mid,operation:randomUUID(),revision:r.revision,version:r.context!.workspaceVersion!,unverified:pendingNames(orphan??item,r),
    owner:r.pid,state:'failed',added:0,skipped:0,conflicts:[],message} satisfies Sync);
   append(s,r.id,'workspace.sync_failed',{});
  });
  return {state:'failed',message};
 }
}

// Gate the existing FIFO consumer, not the MCP request. A message remains
// durable and editable while directories are scanned and the PTY installs
// new files. Retrying delivery must not scan the same project on every tick.
export function messageSyncGate(){
 type Pending={mid:string,revision:number,busy:boolean,expires:number};
 const requests=new Map<string,Pending>();
 return (r:RecordJob,mid:string)=>{
  const now=Date.now();
  for(const [id,v] of requests)if(!v.busy&&v.expires<now)requests.delete(id);
  const prior=requests.get(r.id);
  if(prior?.busy)return false;
  const item=saved(r.id);
  if(item&&active(item)&&sameOwner(r,item))return false;
  if(!workspaceSyncSummary(r)?.available)return true;
  if(item?.mid===mid&&item.revision===r.revision&&!active(item))return true;
  if(prior?.mid===mid&&prior.revision===r.revision&&!(item?.mid===mid&&active(item)))return true;
  const ticket:Pending={mid,revision:r.revision,busy:true,expires:0};
  requests.set(r.id,ticket);
  void refreshBeforeTurn(r,mid).catch(()=>process.emitWarning('工作区同步回执未保存')).finally(()=>{
   ticket.busy=false;
   ticket.expires=Date.now()+300000;
  });
  return false;
 };
}
