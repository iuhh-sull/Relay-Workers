import {persistentInfo} from '../application/persistent.js';
import {z} from 'zod';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {panel,followProject} from '../panel.js';
import {read,status,messages} from '../state.js';
import {checkText,fail,reason} from '../policy.js';
import {deskIO,hasDeskIO,storageChanging} from '../runtime/desk-io.js';
import {request,capabilities} from '../orchestration/control.js';
import {previousAgentMessage} from '../application/agent-message.js';
import {paused} from '../orchestration/scheduler.js';
import {pendingAutoStart} from '../permissions/auto-start.js';
import {prepareRun,runSchema} from '../application/run.js';
import {collectionSummary,collectResult,collectSchema,inspectSummary} from '../application/collection.js';
import {recoveryInfo,requestRecovery} from '../application/recovery-auto.js';
import {messageSyncResult,refreshBeforeTurn,workspaceSyncSummary} from '../runtime/workspace-sync.js';
import {optionalVersion} from './legacy.js';
import type {CopyProgress} from '../permissions/copy-progress.js';

export {runSchema,collectSchema};
export const continueSchema=z.strictObject({
 job_id:z.uuid(),message:z.string().trim().min(1).max(8000).optional(),...optionalVersion,
 wait_ms:z.int().min(0).max(30000).default(30000)
});
// Keep historical receipts and next unchanged. The workbench shows undone
// files separately from pending files, which still include conflicts.
function collectionHint(s:ReturnType<typeof collectionSummary>){
 if(!s.conflicts&&!s.undone)return {};
 const conflicts=s.conflicts?'在工作台「变更」逐项核对冲突。送达待核对时，先查看「同步详情」。':'';
 const undone=s.undone?'已撤销的版本保留在副本中。需要恢复时，请先在本机核对，仅在「重新应用」可用时逐项确认。':'';
 return {pending_excluding_undone:Math.max(0,s.pending-(s.undone??0)),review_hint:conflicts+undone};
}
export function workflowStatus(r:ReturnType<typeof read>){
 const last=r.activity.at(-1);
 const starting=r.status==='awaiting_confirmation'&&pendingAutoStart(r.id);
 const collection=collectionSummary(r);
 const isPaused=paused(r.id);
 const stuck=r.context?.stuck;
 const stuckBlocker=stuck&&['running','interrupted','paused'].includes(r.status)||isPaused&&stuck?stuck.hint:undefined;
 return {collection:{...collection,...collectionHint(collection)},recovery:r.status==='interrupted'?recoveryInfo(r):undefined,
  workspace_sync:workspaceSyncSummary(r),
  scope:{access:r.job.file_access??(r.job.tools.includes('shell')?'exec':r.job.tools.includes('filesystem')?'read':'text'),
   files:r.job.selected_files?.length??(r.job.bundle?'project':0),public_search:r.job.network==='public-search'},
  next:r.status==='awaiting_confirmation'?(starting?'wait':'workbench'):isPaused&&stuck?.level==='pause'?'worker_continue':
   r.status==='interrupted'?'inspect_recovery':
   ['cancelled','failed','closed'].includes(r.status)?'worker_inspect':r.status==='running'?'wait':
   r.result?.manifest_sha256?'worker_collect':r.status==='completed'?'worker_inspect':'worker_continue',
  blocker:stuckBlocker??(r.status==='running'&&last?.startsWith('同一工具连续三次')?last:undefined),
  inherited_from:r.context?.inheritance?.source_id,connection:r.context?.toolRuntime?.terminal,
  persistent:persistentInfo(r)};
}
export async function runTask(q:z.infer<typeof runSchema>,signal:AbortSignal,notify:(p:CopyProgress)=>void){
 const at=Date.now();
 let last:CopyProgress|undefined;
 signal.throwIfAborted();
 const receipt=hasDeskIO()?await deskIO<ReturnType<typeof prepareRun>>({op:'run',q},async part=>{
  const progress=part.progress as CopyProgress|undefined;
  if(!progress)return;
  if(progress.phase==='snapshot'||!last)last=progress;
  notify(progress);
 }):prepareRun(q);
 const id=receipt.job_id,created=Date.now();
 let url:string|undefined,warning:string|undefined;
 try{url=await panel(id)}catch(e){warning=reason(e)}
 const requested='auto_start_requested' in receipt?!!receipt.auto_start_requested:pendingAutoStart(id);
 let r=read(id);
 const until=Date.now()+q.wait_ms;
 while(!signal.aborted&&!warning&&requested&&r.status==='awaiting_confirmation'&&!r.error&&Date.now()<until){
  await delay(Math.min(150,until-Date.now()));
  r=read(id);
 }
 const proposed=r.status==='awaiting_confirmation'&&!r.job.bundle&&!!r.context?.projectProposal;
 return {...receipt,...status(r),...workflowStatus(r),project_proposed:proposed,
  review_required:proposed&&'review_required' in receipt?receipt.review_required:undefined,auto_start_requested:requested,
  panel:url,warning,connected:!!r.pid&&r.context?.toolRuntime?.terminal==='desk',
  confirmation_hint:r.status!=='awaiting_confirmation'?undefined:proposed&&'review_required' in receipt&&receipt.review_required?
   '请在本机工作台核对敏感行后导入。任务尚未启动，请勿重复派单。':proposed?
   '目录已预填，在工作台选择「导入并开始」。确认前不读取文件。':requested&&!r.error&&!warning?
   '后台正在启动，无需再次派单。':'请在工作台核对任务后确认开始。',
  timing:{prepare_ms:created-at,total_ms:Date.now()-at},copy_progress:last};
}

function followStatus<T extends {job_id:string,version:number}>(receipt:T){
 const r=read(receipt.job_id);
 return {...receipt,event:receipt.version,status:r.status,...workflowStatus(r)};
}

export async function continueTask(q:z.infer<typeof continueSchema>,signal:AbortSignal){
 const {job_id:id,message,operation_id,expected_version}=q;
 if(message)checkText(message);
 let r=read(id);
 const terminal=()=>['cancelled','closed','failed'].includes(r.status);
 if(terminal()&&!(message&&operation_id&&previousAgentMessage(id,message,operation_id)))
  fail('此任务无法原地继续，请先核对结果');
 const url=await panel(id);
 r=read(id);
 if(message&&operation_id){
  const existing=previousAgentMessage(id,message,operation_id);
  if(existing)return followStatus({...existing,panel:url,
   project_sync:'message_id' in existing?messageSyncResult(id,existing.message_id):undefined});
 }
 if(terminal())fail('此任务无法原地继续，请先核对结果');
 if(expected_version!==undefined&&r.event!==expected_version)fail('任务版本冲突');
 // Messages refresh in the desk FIFO immediately before their claim.
 // A bare recovery may rebuild directly, without queuing any new message.
 let project_sync:unknown,archived_messages:unknown;
 if(!message&&r.status==='interrupted'&&!r.pid){
  project_sync=await refreshBeforeTurn(r,randomUUID());
  r=read(id);
 }
 const wasStuckPause=r.context?.stuck?.level==='pause';
 if(paused(id)){
  request(id,'resume',randomUUID(),r.event!);
  r=read(id);
 }
 const interrupted=r.status==='interrupted';
 if(interrupted&&!r.pid&&!message){
  const recover=requestRecovery(id,true);
  if('archived_messages' in recover)archived_messages=recover.archived_messages;
  if(recover.state!=='pending')
   return {...status(read(id)),...workflowStatus(read(id)),panel:url,project_sync,archived_messages,action:'review',delivered:false,reason:recover.reason};
 }else if(interrupted&&!message&&!wasStuckPause&&capabilities(r).retry){
  request(id,'retry',randomUUID(),r.event!);
 }
 if(message){
  const result=await followProject(id,message,operation_id,undefined,q.wait_ms);
  return followStatus(result);
 }
 if(interrupted&&!(r.pid&&r.context?.awaitingInput)){
  const until=Date.now()+q.wait_ms;
  while(!signal.aborted&&Date.now()<until&&r.status==='interrupted'){
   if(!r.pid&&!recoveryInfo(r).next_at)break;
   await delay(Math.min(200,until-Date.now()));
   r=read(id);
  }
  return {...status(r),...workflowStatus(r),panel:url,project_sync,archived_messages,action:r.status!=='interrupted'?'resumed':
   recoveryInfo(r).next_at?'recovering':'review'};
 }
 if(['sleeping','answered','completed'].includes(r.status)||interrupted&&r.context?.awaitingInput){
  if(!messages(id).length){
   const prompt=/[\u4e00-\u9fff]/.test(r.job.task)?'继续完成原任务，先核对已保存的进度。已完成的步骤不要重复执行。':
    'Continue the original task from saved progress. Verify completed steps and avoid repeating them.';
   return followStatus(await followProject(id,prompt,operation_id,undefined,q.wait_ms));
  }
 }
 return {...status(r),...workflowStatus(r),panel:url,action:r.status==='awaiting_confirmation'?
  (pendingAutoStart(id)?'starting':'confirm'):r.status==='running'?'running':'queued'};
}

export async function collectTask(q:z.infer<typeof collectSchema>){
 // Keep elapsed times out of the persisted idempotency receipt.
 const start=Math.floor(performance.now());
 const threaded=hasDeskIO();
 const summary=threaded&&!storageChanging()&&q.op==='inspect'&&!q.operation_id?inspectSummary(q):undefined;
 const {result,dispatched,entered,started,finished}=threaded&&!summary?
  await deskIO<{result:ReturnType<typeof collectResult>,dispatched:number,entered:number,started:number,finished:number}>({op:'collect',q,timed:true}):
  {result:summary??collectResult(q),dispatched:start,entered:start,started:start,finished:Math.floor(performance.now())};
 const r=read(q.job_id);
 const timing=()=>({queue:dispatched-start,worker:entered-dispatched,sync:started-entered,
  collect:finished-started,total:Math.floor(performance.now())-start});
 if((r.reply??0)!==result.reply||r.result?.manifest_sha256!==result.manifest)
  return {...result,newer_result:true,timing_ms:timing()};
 return {...result,...collectionHint(result),answer:r.result?.answer??r.summary,partial:!!r.result?.partial,verified_exit_zero:r.result?.verified_exit_zero,
  export_error:r.result?.export_error,panel:result.conflicts||result.pending?await panel(r.id).catch(()=>undefined):undefined,
  timing_ms:timing()};
}
