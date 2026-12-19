import fs from 'node:fs';
import path from 'node:path';
import {fail} from '../policy.js';
import {dir,read,status,terminal,type RecordJob} from '../state.js';
import {append,head,mutate} from '../sessions/events.js';
import {runtimeCapabilities} from '../runtime/connections.js';
import {retryMarker} from '../runtime/retry-control.js';
import {put} from '../sessions/records.js';
import {saveCheckpoint} from '../sessions/checkpoints.js';
import {once} from '../storage/database.js';
import {paused} from './scheduler.js';
import {reserveTurn} from './leases.js';
import {activeIssue} from '../permissions/active.js';

export function capabilities(r:RecordJob){
 const stopped=paused(r.id),runtime=runtimeCapabilities(r.id),term=r.context?.terminal;
 const live=r.backend==='codex'&&['queued','running','interrupted','answered','paused'].includes(r.status);
 return {
  pause:live&&!stopped,resume:live&&stopped,
  stop_retry:!!(live&&r.pid&&r.retry?.retry_id&&retryMarker(dir(r.id),r.retry.retry_id)),
  retry:live&&!stopped&&r.status==='interrupted'&&r.limit?.kind!=='quota'&&!!r.pid&&
   r.context?.terminal?.retryable===true&&r.context?.terminal?.uncertain===false&&
   !activeIssue(r)&&!fs.existsSync(path.join(dir(r.id),'retry')),
  ...runtime,compact:runtime.compact||!!(live&&r.pid&&r.status==='answered'&&!stopped&&term?.compactable&&
   !term.controlled&&!term.uncertain&&!term.pending?.length&&!activeIssue(r)&&!fs.existsSync(path.join(dir(r.id),'compact'))),
  control:'local_only'
 };
}
export function requestRetryStop(id:string,operation?:string,expected?:number){
 return mutate(id,s=>once(s,id,operation,['stop_retry',expected],()=>{
  const {seq}=head(s,id,expected);
  const r=read(id),file=retryMarker(dir(id),r.retry?.retry_id);
  if(!file||!r.pid||r.backend!=='codex'||terminal.includes(r.status))
   return {job_id:id,op:'stop_retry',version:seq,requested:false};
  if(!fs.existsSync(file))fs.writeFileSync(file,'',{flag:'wx',mode:0o600});
  const version=append(s,id,'control.requested',{op:'stop_retry'});
  return {job_id:id,op:'stop_retry',version,requested:true,in_flight:!!r.retry?.in_flight};
 }));
}
export function request(id:string,op:'pause'|'resume'|'retry'|'compact',operation:string,expected:number){
 return mutate(id,s=>once(s,id,operation,[op,expected],()=>{
  head(s,id,expected);
  const r=read(id);
  if(!capabilities(r)[op])fail('当前状态不支持此操作，请核对运行时和暂停状态');
  const marker=path.join(dir(id),op==='retry'||op==='compact'?op:'pause');
  if(op==='resume')fs.unlinkSync(marker);
  else fs.writeFileSync(marker,'',{flag:'wx',mode:0o600});
  const version=append(s,id,'control.requested',{op});
  return {job_id:id,version,requested:true,op};
 }));
}

// Recheck the version at the marker write, even for a previously reserved
// legacy operation. A stale close must never stop a newly resumed turn.
export function requestStop(id:string,op:'finish'|'cancel',expected?:number){
 const result=mutate(id,s=>{
  const {seq}=head(s,id,expected);
  const r=read(id);
  if(terminal.includes(r.status))return r;
  if(op==='finish'&&!['answered','interrupted','sleeping'].includes(r.status))fail('等待答复后才能关闭');
  // A just-slept terminal has committed its checkpoint and left its polling
  // loop. A finish marker would never be consumed during process teardown.
  if(op==='finish'&&!r.pid&&(r.status==='sleeping'||!s.db.prepare('SELECT 1 FROM leases WHERE job=?').get(id))){
   // An offline task has no event loop to consume a finish marker. Keep
   // unfinished work recoverable and never turn an interruption into success.
   const c=r.context,t=c?.terminal;
   if(c?.approval||t?.approval||t?.controlled||t?.uncertain||t?.pending?.length||
      ['started','uncertain'].includes(c?.sdkExecution?.state)||
      ['running','uncertain'].includes(c?.compact?.state)||r.result?.export_error||
      s.db.prepare('SELECT 1 FROM messages WHERE job=? LIMIT 1').get(id))
    fail('尚有待核对的执行、消息或保存结果，暂不能关闭');
   const complete=['answered','sleeping'].includes(r.status)&&r.result?.answer&&!r.result.partial;
   const now=Date.now(),next=put(s,{...r,status:complete?'completed':'closed'},seq,now);
   append(s,id,'task.updated',{checkpoint:'status',op,offline:true},now);
   saveCheckpoint(s,next,next.event,'status');
   return next;
  }
  const file=path.join(dir(id),op);
  if(fs.existsSync(file))return r;
  const now=Date.now();
  if(op==='cancel'){
   // An in-flight request owns the slot through shutdown. Cancelling an
   // idle PTY must not acquire a slot that another job is already using.
   if(r.status==='running'){
    const lease=s.db.prepare('SELECT ticket FROM leases WHERE job=?').get(id);
    if(lease)reserveTurn(s,id,String(lease.ticket));
   }
   const next=put(s,{...r,status:'cancelled'},seq,now);
   append(s,id,'task.updated',{checkpoint:'status',op},now);
   saveCheckpoint(s,next,next.event,'status');
   Object.assign(r,next);
  }else r.event=append(s,id,'control.requested',{op},now);
  fs.writeFileSync(file,'',{flag:'wx',mode:0o600});
  return r;
 });
 return status(result);
}
