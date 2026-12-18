import {persistentInfo} from '../application/persistent.js';
import {z} from 'zod';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {panel,followProject} from '../panel.js';
import {read,status,messages} from '../state.js';
import {checkText,fail,reason} from '../policy.js';
import {deskIO,hasDeskIO} from '../runtime/desk-io.js';
import {request,capabilities} from '../orchestration/control.js';
import {messageReceipt} from '../sessions/queue.js';
import {paused} from '../orchestration/scheduler.js';
import {pendingAutoStart} from '../permissions/auto-start.js';
import {prepareRun,runSchema} from '../application/run.js';
import {collectionSummary,collectResult,collectSchema} from '../application/collection.js';
import {recoveryInfo,requestRecovery} from '../application/recovery-auto.js';
import {refreshBeforeTurn} from '../runtime/workspace-sync.js';
import {optionalVersion} from './legacy.js';
import type {CopyProgress} from '../permissions/copy-progress.js';

export {runSchema,collectSchema};
export const continueSchema=z.strictObject({
 job_id:z.uuid(),message:z.string().trim().min(1).max(8000).optional(),...optionalVersion,
 wait_ms:z.int().min(0).max(30000).default(30000)
});
export function workflowStatus(r:ReturnType<typeof read>){
 return {collection:collectionSummary(r),recovery:r.status==='interrupted'?recoveryInfo(r):undefined,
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
 return {...receipt,...status(r),...workflowStatus(r),auto_start_requested:requested,
  panel:url,warning,connected:!!r.pid&&r.context?.toolRuntime?.terminal==='desk',
  confirmation_hint:r.status!=='awaiting_confirmation'?undefined:receipt.project_proposed?
   '目录已预填，在工作台选择「导入并开始」。确认前不读取文件。':requested&&!r.error&&!warning?
   '后台正在启动，无需再次派单。':'请在工作台核对任务后确认开始。',
  timing:{prepare_ms:created-at,total_ms:Date.now()-at},copy_progress:last};
}

export async function continueTask(q:z.infer<typeof continueSchema>,signal:AbortSignal){
 const {job_id:id,message,operation_id,expected_version}=q;
 if(message)checkText(message);
 let r=read(id);
 if(['cancelled','closed','failed'].includes(r.status))fail('此任务无法原地继续，请先核对结果');
 const url=await panel(id);
 r=read(id);
 if(message&&operation_id){
  const existing=messageReceipt(id,operation_id,{text:message,operation_id});
  if(existing.state!=='unknown')return {...existing,panel:url,deduplicated:true};
 }
 if(expected_version!==undefined&&r.event!==expected_version)fail('任务版本冲突');
 // Messages refresh in the desk FIFO immediately before their claim.
 // A bare recovery may rebuild directly, without queuing any new message.
 let project_sync:unknown,archived_messages:unknown;
 if(!message&&r.status==='interrupted'&&!r.pid){
  project_sync=await refreshBeforeTurn(r,randomUUID());
  r=read(id);
 }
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
 }else if(interrupted&&capabilities(r).retry){
  request(id,'retry',randomUUID(),r.event!);
 }
 if(message){
  const result=await followProject(id,message,operation_id,undefined,q.wait_ms);
  const latest=read(id);
  return {...result,status:latest.status,...workflowStatus(latest)};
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
   return {...await followProject(id,prompt,operation_id,undefined,q.wait_ms),...workflowStatus(read(id))};
  }
 }
 return {...status(r),...workflowStatus(r),panel:url,action:r.status==='awaiting_confirmation'?
  (pendingAutoStart(id)?'starting':'confirm'):r.status==='running'?'running':'queued'};
}

export async function collectTask(q:z.infer<typeof collectSchema>){
 const result=hasDeskIO()?await deskIO<ReturnType<typeof collectResult>>({op:'collect',q}):collectResult(q);
 const r=read(q.job_id);
 if((r.reply??0)!==result.reply||r.result?.manifest_sha256!==result.manifest)
  return {...result,newer_result:true};
 return {...result,answer:r.result?.answer??r.summary,partial:!!r.result?.partial,verified_exit_zero:r.result?.verified_exit_zero,
  export_error:r.result?.export_error,panel:result.conflicts||result.pending?await panel(r.id).catch(()=>undefined):undefined};
}
