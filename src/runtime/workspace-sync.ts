import {z} from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {config,fail,reason,type Files} from '../policy.js';
import {cancelled,dir,read,snapshot,workspaceLayer,type RecordJob,type WorkspaceLayer} from '../state.js';
import {current,put} from '../sessions/records.js';
import {append,head,mutate} from '../sessions/events.js';
import {writeFact} from '../sessions/facts.js';
import {saveCheckpoint} from '../sessions/checkpoints.js';
import {once,operationResult,store,type Store} from '../storage/database.js';
import {getLocal,setLocal} from '../permissions/live-tools.js';
import {projectIssue,requireActive} from '../permissions/active.js';
import {lookupWorkspace,projectSourceOptions,workspace} from '../permissions/workspaces.js';
import {writeSnapshot} from '../permissions/input-snapshot.js';
import {readProjectSource} from '../permissions/project-source.js';
import {projectOutput} from '../permissions/project-output.js';
import {blocks,contentHash,smallContent,blockBytes} from '../permissions/file-content.js';
import {rebindProgress,savedFiles} from './progress.js';
import {sealedArtifacts} from '../artifacts/review.js';
import {deskIO,hasDeskIO,type Pipe} from './desk-io.js';
import {rehearsal} from '../core/variant.js';
import {canReopen} from '../application/reopen.js';
import type {Box} from '../box.js';

const request=z.strictObject({job_id:z.uuid(),revision:z.int().positive(),operation_id:z.uuid()});
type Sync={mid?:string,operation:string,state:'queued'|'applying'|'done'|'failed',added:number,skipped:number,conflicts:string[],
 message?:string,layer?:WorkspaceLayer,revision:number,owner?:number,version:number,warnings?:number};
const key=(id:string)=>'workspace:sync:'+id;
const saved=(id:string,s=store())=>getLocal<Sync>(s,key(id));
const active=(sync?:Sync)=>sync?.state==='queued'||sync?.state==='applying';
const eligible=(r:RecordJob)=>!rehearsal&&r.backend==='codex'&&r.job.bundle&&r.context?.workspaceVersion&&
 !r.job.selected_files&&!r.context?.included&&!r.context?.inheritance?.scope&&!r.handoff&&!r.from&&!r.limit&&!cancelled(r.id)&&
 (!r.pid?['interrupted','sleeping','answered','awaiting_confirmation'].includes(r.status)||canReopen(r):
 ['running','answered','interrupted'].includes(r.status)&&!r.context?.terminal?.halted&&r.context?.toolRuntime?.workspaceSync===1);
const sameOwner=(r:RecordJob,item:Sync)=>r.pid===item.owner&&item.revision===r.revision;
export function workspaceSyncInfo(r:RecordJob){
 if(!r.context?.workspaceVersion)return;
 const available=!!eligible(r)&&!projectIssue(r),item=saved(r.id);
 if(!item)return available?{available}:undefined;
 const {operation,state,added,skipped,conflicts,message,warnings}=item;
 if(active(item)&&!sameOwner(r,item))return {available,operation,state:'failed',message:'原终端已离线，请重新同步'};
 return {available,operation,state,added,skipped,conflicts,message,warnings};
}

function authorize(r:RecordJob,revision:number){
 if(!eligible(r)||r.revision!==revision||!r.job.bundle)fail('请在已授权的整份工作区任务中同步，或刷新任务状态');
 requireActive(r,'workspace');
 const w=workspace(r.job.bundle);
 if(!w||!config.providers[r.provider])fail('项目授权已变化');
 if(w.file_scope||w.lock_manifest||w.pins)fail('已锁定文件清单的工作区不导入新增文件');
 return w;
}
const alias=(name:string)=>name.normalize('NFC').toLowerCase();
function reservedNames(r:RecordJob,base:Files){
 const taken=new Set<string>();
 // Never import a host path which is an output from an earlier turn.
 if(r.result?.manifest_sha256)for(const item of sealedArtifacts(r))taken.add(alias(item.file));
 if(!r.pid&&(r.context?.workPoint||r.context?.localPoint))
  for(const name of savedFiles(r,base).keys())if(!base.has(name))taken.add(alias(name));
 return taken;
}

function publish(s:Store,r:RecordJob,item:Sync,layer?:WorkspaceLayer){
 const next=structuredClone(r),c=next.context!;
 if(layer){
  c.workspaceLayers=[...(c.workspaceLayers??[]),layer];
  rebindProgress(r,next);
  // A stale local approval cannot start a draft with newly added files.
  if(r.status==='awaiting_confirmation')next.revision++;
 }
 const {operation,added,skipped,conflicts,warnings}=item;
 const now=Date.now();
 next.activity=[...next.activity.slice(-11),'工作区同步 · 新增 '+added+' · 冲突 '+conflicts.length+' · 跳过 '+skipped];
 const entry=put(s,next,r.event!,now);
 const event=append(s,r.id,'workspace.synced',{added,skipped,conflicts:conflicts.length},now);
 writeFact(s,r.id,event,r.generation??0,{kind:'approval',data:{action:'workspace_sync',operation,
  hash:layer?.hash,added,skipped,conflicts:conflicts.length,warnings}});
 saveCheckpoint(s,entry,event,'workspace_sync');
 setLocal(s,key(r.id),{...item,state:'done',layer:undefined});
 return entry;
}

// MCP can refresh an explicitly automatic whole-project grant. No supplied
// paths, no permission changes and no host filenames in the response.
export function workspaceSyncSummary(r:RecordJob){
 const info=workspaceSyncInfo(r);
 if(!info)return;
 const w=r.job.bundle&&lookupWorkspace(r.job.bundle);
 return {available:!!(info.available&&w&&!('revoked' in w)&&w.mode==='auto'),operation:info.operation,state:info.state,
  added:info.added,skipped:info.skipped,warnings:info.warnings,conflicts:info.conflicts?.length??0};
}
export function syncAuthorizedProject(r:RecordJob,operation:string,expected:number){
 const prior=operationResult(store(),r.id,operation,['project.sync',expected]);
 if(prior)return prior;
 if(r.event!==expected)fail('任务版本冲突，请刷新');
 if(authorize(r,r.revision).mode!=='auto')fail('仅自动开始的工作区允许主端同步，请在工作台点击同步文件');
 // The operation ID inside the snapshot is a generated UUID. Never use
 // an external identifier to select a file or a workspace.
 return syncWorkspace({job_id:r.id,revision:r.revision,operation_id:randomUUID()},{operation,expected});
}

// The job selects the saved folder, never a submitted path. Seal just the
// additions in a separate immutable file.
export function syncWorkspace(input:unknown,agent?:{operation:string,expected:number,automatic?:boolean,mid?:string}){
 const q=request.parse(input),id=q.job_id,operation=q.operation_id;
 const payload=agent?['project.sync',agent.expected]:['workspace_sync',q.revision];
 const onceId=agent?.operation??operation;
 const prior=operationResult(store(),id,onceId,payload);
 if(prior)return prior;
 const r=read(id),w=authorize(r,q.revision);
 if(agent&&(w.mode!=='auto'||agent.expected!==r.event))fail('任务或工作区已变化，请刷新后再试');
 const before=saved(id);
 if(before&&active(before)&&sameOwner(r,before))fail('本任务已有同步请求');
 const base=snapshot(r,{lazy:true});
 const {files,skipped,warning_count}=readProjectSource(w.folder,{...projectSourceOptions(w),additionalTo:base,...(agent?.automatic?{excludePrivate:true}:{})});
 // A turn with no new files must not mutate the task or read saved outputs.
 if(agent?.automatic&&!files.size&&!skipped.limit&&!skipped.oversize&&!skipped.unsafe)return;
 const occupied=files.size?reservedNames(r,base):new Set<string>(),conflicts:string[]=[];
 for(const name of files.keys())if(occupied.has(alias(name))){conflicts.push(name);files.delete(name)}
 const temp=path.join(dir(id),'.sync-'+randomUUID());
 try{
  const hash=files.size?writeSnapshot(temp,id,files,store().vault,true):undefined;
  const layer=hash?{operation,hash}:undefined;
  return mutate(id,s=>once(s,id,onceId,payload,()=>{
   const job=current(s,id),grant=authorize(job,q.revision);
   if(grant.version!==w.version||job.pid!==r.pid||job.staged!==r.staged||job.reply!==r.reply||
     saved(id,s)?.operation!==before?.operation||!job.pid&&job.event!==r.event||
     !job.pid&&s.db.prepare('SELECT 1 FROM leases WHERE job=?').get(id))fail('任务或工作区已变化，请重新同步');
   if(hash){
    const target=path.join(dir(id),'sync-'+hash+'.json');
    if(!fs.existsSync(target))fs.renameSync(temp,target);
    else workspaceLayer(id,layer!,{lazy:true});
   }
   const queued=!!job.pid&&!!layer;
   const item:Sync={mid:agent?.mid,operation,revision:job.revision,owner:job.pid,version:grant.version,state:queued?'queued':'done',
    added:queued?0:files.size,conflicts,skipped:skipped.limit+skipped.oversize+skipped.unsafe,warnings:warning_count};
   if(queued){
    setLocal(s,key(id),{...item,layer});
    append(s,id,'workspace.queued',{count:files.size});
   }else if(job.pid){
    setLocal(s,key(id),item);
    append(s,id,'workspace.synced',{added:0,skipped:item.skipped,conflicts:conflicts.length});
   }else publish(s,job,item,layer);
   if(agent)return {ok:true,job_id:id,operation_id:agent.operation,operation,state:item.state,
    added:item.added,skipped:item.skipped,conflicts:conflicts.length};
   return {ok:true,operation,state:item.state,added:item.added,skipped:item.skipped,conflicts};
  }));
 }finally{fs.rmSync(temp,{force:true})}
}

export async function sendWorkspaceLayer(id:string,layer:WorkspaceLayer,checkpoint:string,send:Pipe){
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
 for(const [name,b] of files){
  const final={sha256:contentHash(b),checkpoint_id:checkpoint};
  let reply;
  if(b.length<=blockBytes){
   reply=await send({op:'sync_put',name,data:smallContent(b).toString('base64'),...final});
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
  else if(!reply?.ok||reply.next!==b.length||!reply.added&&!reply.identical)fail('未收到新增文件回执');
 }
 return conflicts;
}

// Called by the PTY owner only, at a tool boundary. An unsuccessful refresh
// is a local notification. It never aborts a model request or consumes FIFO.
export async function applyWorkspaceSync(r:RecordJob,base:Files,box:Box){
 const id=r.id;
 const item=saved(id);
 if(!item?.layer||item.state!=='queued'||!sameOwner(r,item))return;
 try{
  if(authorize(r,item.revision).version!==item.version)fail('项目设置已变化，请重新同步');
  mutate(id,s=>{
   if(saved(id,s)?.operation!==item.operation)fail('已收到另一项同步请求');
   setLocal(s,key(id),{...item,state:'applying'});
   append(s,id,'workspace.syncing',{});
  });
  const pipe:Pipe=q=>{requireActive(r,'workspace');if(cancelled(id))fail('任务已结束');return box.ask(q)};
  const work={op:'sync' as const,id,layer:item.layer,checkpoint:box.syncCheckpoint};
  const conflicts=hasDeskIO()?await deskIO<string[]>(work,pipe):await sendWorkspaceLayer(id,item.layer,work.checkpoint,pipe);
  const layer={...item.layer,omit:conflicts},inputs=workspaceLayer(id,layer,{lazy:true});
  const done={...item,added:inputs.size,conflicts:[...item.conflicts,...conflicts]};
  const next=mutate(id,s=>{
   const cursor=head(s,id);
   if(cursor.write>(r.event??0)||saved(id,s)?.operation!==item.operation||
     authorize(r,item.revision).version!==item.version)fail('本次同步状态已变化');
   return publish(s,{...r,event:cursor.seq},done,inputs.size?layer:undefined);
  });
  Object.assign(r,next);
  box.addInputs(inputs,base);
  for(const [name,data] of inputs)base.set(name,data);
 }catch(e){
  mutate(id,s=>{
   if(saved(id,s)?.operation!==item.operation)return;
   setLocal(s,key(id),{...item,state:'failed',message:reason(e),layer:undefined});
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
 const {state,added,skipped,warnings}=item;
 return {state,added,skipped,warnings,conflicts:item.conflicts.length,
  ...(state==='failed'?{message:'新增文件同步失败，继续使用原副本'}:{})};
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
  const message='新增文件同步失败，继续使用原副本';
  mutate(r.id,s=>{
   const item=saved(r.id,s);
   if(active(item)&&sameOwner(current(s,r.id),item!))return;
   setLocal(s,key(r.id),{mid,operation:randomUUID(),revision:r.revision,version:r.context!.workspaceVersion!,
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
