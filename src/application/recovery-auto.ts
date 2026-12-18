import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {config,fail,reason} from '../policy.js';
import {cancelled,dir,persist,read,type RecordJob} from '../state.js';
import {archiveUnconfirmed,reconcileMessage} from '../sessions/queue.js';
import {append,head,mutate} from '../sessions/events.js';
import {current} from '../sessions/records.js';
import {recordState} from '../storage/history.js';
import {store,type Store} from '../storage/database.js';
import {CapacityBusy} from '../orchestration/leases.js';
import {activeIssue} from '../permissions/active.js';
import {deskIO,hasDeskIO} from '../runtime/desk-io.js';
import {bindingFingerprint} from '../runtime/idle.js';
import {approveRebuild,previewRebuild,rebuildBlock} from './rebuild.js';
import {recoverySource} from './recovery-source.js';
import {automaticRecovery,recoveryPolicy,type RecoveryPolicy} from './recovery-policy.js';

// Jobs are enrolled on an actual disconnect, orphan cleanup or explicit
// continuation. Opening the workbench must never start historical tasks.
type Ticket={id:string,write:number,at:number,waits:number,manual:boolean};
const key=(id:string)=>'auto:recover:'+id;
function ticket(s:Store,id:string){
 const row=s.db.prepare('SELECT value FROM meta WHERE key=?').get(key(id));
 return row?s.vault.open<Ticket>(key(id),row.value):undefined;
}
function save(s:Store,t:Ticket){
 const k=key(t.id);
 s.db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)').run(k,s.vault.seal(k,t));
}
const maxAttempts=(policy:RecoveryPolicy)=>policy.mode==='autonomous'?5:2;
function explicitBlock(r:RecordJob){
 const c=r.context,terminal=c?.terminal,info=recoverySource(r);
 if(r.status!=='interrupted'||r.pid||r.backend!=='codex'||r.from||r.handoff||cancelled(r.id)||
    recordState(store(),r.id).bucket!=='main'||!info||!c)return '没有可恢复的工作副本';
 if(info.excluded)return '有未回收文件，只能取回已保存的副本';
 if(terminal?.dirty||terminal?.switching||terminal?.controlled||c.recoveryCause==='controlled'||
    c.toolRuntime?.running||c.approval||terminal?.approval||
    ['started','uncertain'].includes(c.sdkExecution?.state))return '终端仍有未结束的交互操作';
 if(c.binding!==bindingFingerprint(r)||config.providers[r.provider]?.backend!=='codex'||
    !r.job.approved_providers.includes(r.provider))return '原站点或模型绑定已变化';
 if(r.limit||r.job.max_turns&&r.meter.turns>=r.job.max_turns||
    r.job.token_budget&&r.meter.used>=r.job.token_budget||c.deadline&&Date.now()>=c.deadline)
  return '任务用量或时限已达上限';
 if(['pause','retry','finish','compact'].some(name=>fs.existsSync(path.join(dir(r.id),name))))return '任务正在暂停或整理';
 return activeIssue(r);
}
export const canExplicitRecovery=(r:RecordJob)=>!explicitBlock(r);
type ArchivedInput={message_id:string,delivery_id:string};
function settleUncertainForResume(id:string):ArchivedInput[]|undefined{
 if(!pendingMessages(id))return;
 const archived=archiveUnconfirmed(id,canExplicitRecovery);
 if(archived)return [{message_id:archived.message_id,delivery_id:archived.delivery_id}];
}
function lastFailure(id:string){
 const s=store(),key='recovery:review:'+id;
 const row=s.db.prepare('SELECT value FROM meta WHERE key=?').get(key);
 if(!row)return;
 const prior=s.vault.open<{write:number,reason:string}>(key,row.value);
 if(prior.write===head(s,id).write)return prior.reason;
}
function pendingMessages(id:string){
 return Number(store().db.prepare("SELECT count(*) n FROM deliveries WHERE job=? AND state IN ('claimed','uncertain')").get(id)?.n??0);
}

// The partial export may be used only if the owner attested that it was
// taken after a clean tool boundary. Legacy exports still require review.
function block(r:RecordJob,wait=false,explicit=false){
 const info=recoverySource(r),c=r.context,t=c?.terminal;
 if(!info||!c||cancelled(r.id)||recordState(store(),r.id).bucket!=='main')return '没有可直接恢复的同站检查点';
 if(!explicit&&info.uncertain||c.toolRuntime?.running||c.approval||t?.approval||
    ['started','uncertain'].includes(c.sdkExecution?.state))return '有操作可能已经执行，请先核对工具回执';
 if(t?.dirty||t?.switching||t?.controlled||c.recoveryCause==='controlled')return '上次有未确认的终端输入或接管，请先核对';
 if(!explicit&&(c.awaitingInput||(c.stalls??0)>=2||c.lastHandoff&&c.lastHandoff.generation===r.generation&&c.lastHandoff.at===(r.interactions??0)))
  return '自动接续没有新进展，发送继续可从保存的副本恢复';
 if(!explicit&&c.recoveryCause==='review')return '上次执行已暂停，请先核对终端状态';
 if(!explicit&&info.review&&!(c.recoveryCause==='disconnected'&&(
   info.source==='partial'&&r.result?.manifest_sha256&&c.savedInterruption===r.result.manifest_sha256||
   info.source==='checkpoint'&&c.savedInterruption===c.workPoint?.sha256)))return '工作副本可能不完整，请先核对已保存的文件';
 if(config.providers[r.provider]?.backend!=='codex'||!r.job.approved_providers.includes(r.provider)||
    c.binding!==bindingFingerprint(r))return '原站点或模型绑定已变化，请先核对';
 if(['pause','retry','finish','compact'].some(n=>fs.existsSync(path.join(dir(r.id),n))))return '已有暂停或终端操作，请先核对';
 return activeIssue(r)??rebuildBlock(wait?{...r,retry:undefined}:r);
}
export function recoveryInfo(r:RecordJob){
 const policy=recoveryPolicy(),info=recoverySource(r),t=r.context?.terminal;
 const due=ticket(store(),r.id);
 const blocked=block(r);
 return {mode:policy.mode,saved:!!info&&info.source!=='input'&&!info.excluded&&!r.result?.export_error,
  pending:t?.pending?.length??0,uncertain:!!(info?.uncertain||t?.uncertain||r.context?.toolRuntime?.running),
  messages:pendingMessages(r.id),can_recover:!blocked,blocked,previous_error:lastFailure(r.id),
  can_owner_resume:canExplicitRecovery(r),
  attempts:r.context?.recoveryAttempts??0,next_at:due?.at};
}

function canSchedule(r:RecordJob,policy:RecoveryPolicy){
 if(!automaticRecovery(policy))return '自动恢复已关闭';
 if((r.context?.recoveryAttempts??0)>=maxAttempts(policy))return '已达到自动恢复次数，保留原副本供核对';
 return lastFailure(r.id)??block(r,true);
}
type RecoveryRequest={archived_messages?:ArchivedInput[],state:'pending'|'idle'|'review'|'disabled',reason?:string};
export function requestRecovery(id:string,manual=false):RecoveryRequest{
 const r=read(id);
 if(r.status!=='interrupted'||r.pid||r.backend!=='codex')return {state:'idle'};
 const policy=recoveryPolicy();
 const archived_messages=manual?settleUncertainForResume(id):undefined;
 if(!manual&&policy.mode!=='manual'&&policy.reconcile)reconcileMessage(id);
 if(!manual&&!automaticRecovery(policy))return {state:'disabled'};
 // The delivery scheduler may revisit an interrupted FIFO every few hundred
 // milliseconds. Do not issue a write transaction per poll during cooldown.
 if(!manual){
  const s=store(),pending=ticket(s,id);
  if(pending?.write===head(s,id).write)return {state:'pending'};
  const why=canSchedule(r,policy);
  if(why)return {state:'review',reason:why};
 }
 return mutate(id,s=>{
  const task=current(s,id),why=manual?block(task,true,true):canSchedule(task,recoveryPolicy(s));
  if(why)return {state:'review',reason:why,archived_messages};
  const {write}=head(s,id);
  const pending=ticket(s,id);
  if(pending?.write!==write||manual&&!pending.manual){
   const tries=manual?0:task.context?.recoveryAttempts??0;
   const delay=tries?Math.min(60000,2000*2**(tries-1)):0;
   const at=Math.max(Date.now()+delay,task.retry?.nextAt??0);
   save(s,{id,write,at,waits:0,manual});
   append(s,id,'recovery.pending',{at,attempt:tries+1});
  }
  return {state:'pending',archived_messages};
 });
}

// Expensive file verification runs off the request thread. Re-check the
// proof, policy and write cursor under the same transaction as the lease
// transition. Never issue keys or synthesize a positive tool receipt.
export async function recoverSameSite(id:string,manual=true){
 const policy=recoveryPolicy();
 if(manual)settleUncertainForResume(id);
 else if(policy.mode!=='manual'&&policy.reconcile)reconcileMessage(id);
 const r=read(id),q={id,revision:r.revision,expected_version:r.event!};
 const check=(task:RecordJob)=>{
  if(!manual){
   const live=recoveryPolicy();
   if(live.version!==policy.version)fail('恢复策略已变化，请按最新设置继续');
   const why=canSchedule(task,live);
   if(why)fail(why);
  }
  const why=block(task,false,manual);
  if(why)fail(why);
 };
 check(r);
 const {proof,copy_report}=hasDeskIO()?
  await deskIO<ReturnType<typeof previewRebuild>>({op:'action',q:{action:'local_rebuild_preview',...q}}):previewRebuild(q);
 return approveRebuild({...q,proof,operation_id:randomUUID(),...(manual&&proof?{reviewed:true as const}:{})},{proof,copy_report},
  {mode:manual?'manual':policy.mode,check});
}

const processing=new Set<string>();
type Prepared=Awaited<ReturnType<typeof recoverSameSite>>;
async function prepare(t:Ticket,isBusy:(id:string)=>boolean,launch:(prepared:Prepared)=>void){
 const {id}=t;
 processing.add(id);
 let seq:number|undefined;
 try{
  const s=store(),start=head(s,id);
  seq=start.seq;
  if(start.phase!=='interrupted'||start.write!==t.write){
   if(ticket(s,id)?.write===t.write)s.db.prepare('DELETE FROM meta WHERE key=?').run(key(id));
   return;
  }
  const prepared=await recoverSameSite(id,t.manual);
  try{launch(prepared)}catch(e){
   try{
    const r=read(id);
    if(r.pid===process.pid&&r.status==='running'&&r.context?.lastRecovery?.operation===prepared.receipt.operation_id){
     r.pid=undefined;r.status='interrupted';r.error=reason(e);
     r.context!.recoveryCause='review';
     persist(r,r.event);
    }
   }finally{prepared.launch?.release()}
   throw e;
  }
 }catch(e){
  mutate(id,s=>{
   const pending=ticket(s,id);
   if(!pending||pending.write!==t.write)return;
   const task=head(s,id);
   if(task.phase==='interrupted'&&task.write===t.write&&(t.manual||automaticRecovery(recoveryPolicy(s)))&&
      (e instanceof CapacityBusy||isBusy(id)||seq!==undefined&&task.seq!==seq)){
    const waits=t.waits+1,at=Date.now()+Math.min(30000,500*2**Math.min(6,waits));
    save(s,{...t,at,waits});
    return;
   }
   s.db.prepare('DELETE FROM meta WHERE key=?').run(key(id));
   if(task.phase==='interrupted'&&task.write===t.write){
    const k='recovery:review:'+id,detail={write:t.write,reason:reason(e)};
    s.db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)').run(k,s.vault.seal(k,detail));
    append(s,id,'recovery.review',detail);
   }
  });
 }finally{processing.delete(id)}
}
export async function takeRecoveries(isBusy:(id:string)=>boolean,launch:(prepared:Prepared)=>void){
 const s=store();
 const batch:Promise<void>[]=[];
 for(const row of s.db.prepare("SELECT key,value FROM meta WHERE key GLOB 'auto:recover:*'").all()){
  if(processing.size>=2)break;
  const t=s.vault.open<Ticket>(String(row.key),row.value);
  if(t.at>Date.now()||processing.has(t.id)||isBusy(t.id))continue;
  batch.push(prepare(t,isBusy,launch));
 }
 await Promise.all(batch);
}
