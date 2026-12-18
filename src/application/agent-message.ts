import {randomUUID} from 'node:crypto';
import {rehearsal} from '../core/variant.js';
import {fail} from '../core/errors.js';
import {projectAccess,requireActive} from '../permissions/active.js';
import {messageWorkspace} from '../permissions/workspaces.js';
import {advanceAutoStart} from '../permissions/auto-start.js';
import {append,cancelled,head} from '../sessions/events.js';
import {autoInputs,implicitOperation,saveAutoInputs,type AutoInput} from '../sessions/automatic-input.js';
import {messageReceipt,prepareAutoDraft,prepareDraft,queue,reconcileMessage} from '../sessions/queue.js';
import {current} from '../sessions/records.js';
import {store,transaction,type Store} from '../storage/database.js';
import {recordState} from '../storage/history.js';
import {read,type RecordJob} from '../state.js';
import {localReopen} from './reopen.js';
import {reserveUpgrade,takeUpgrades} from './desk-upgrade.js';
import {requestRecovery} from './recovery-auto.js';
import {recoveryPolicy} from './recovery-policy.js';

const prefix='auto:message:';
export type AgentInput={r:RecordJob,mid:string,text:string,delivery:string,permitted?:()=>boolean};

// Attaching a message to an authorized copy and injecting input into a live
// terminal have separate preconditions. A busy PTY must not lose a request.
function authorize(s:Store,r:RecordJob){
 const c=r.context,j=r.job;
 if(rehearsal||!j.bundle||!c?.workspaceVersion||!/^([a-f0-9]{64})$/.test(r.staged)||
    j.workspace!=='isolated-copy'||j.classification!=='approved-copy'||j.fallback||
    j.approved_providers.length!==1||j.approved_providers[0]!==r.provider||
    r.backend!=='codex'||r.from||r.handoff||cancelled(r.id)||recordState(s,r.id).bucket!=='main')
  fail('此任务没有可继续的已授权项目副本，请在工作台核对');
 requireActive(r,'copy');
 if(r.status==='awaiting_confirmation'){
  const project=messageWorkspace(j.bundle,c.workspaceVersion,s);
  if(!project||project.mode==='confirm')fail('此草稿等待确认，可先在原任务补充要求');
 }
 if(r.limit||!['awaiting_confirmation','running','answered','sleeping','completed','interrupted','paused'].includes(r.status)||
    r.pid&&c.toolRuntime?.terminal==='standalone')fail('当前任务无法自动追问，请先核对原终端或恢复状态');
 // Follow-ups stay inside the sealed copy and the permissions accepted for
 // that task. Editing or revoking the current workspace grant cannot erase
 // the user's saved conversation. It also cannot add files or widen access.
 return c.workspaceVersion;
}

function ready(r:RecordJob){
 const c=r.context,t=c?.terminal;
 return !r.retry&&!r.result?.partial&&!c?.approval&&!t?.controlled&&!t?.halted&&!t?.switching&&!t?.dirty&&
  (!t?.uncertain||r.status==='running')&&(['running','answered'].includes(r.status)||r.status==='interrupted'&&c?.awaitingInput===true)&&
  (r.pid?r.pid===process.pid&&c?.toolRuntime?.terminal==='desk':r.status==='answered'&&!!c?.restorable);
}

export function previousAgentMessage(id:string,text:string,operation?:string){
 const op=operation??implicitOperation(store(),id,text);
 if(!op)return;
 const prior=messageReceipt(id,op,{text,operation_id:op});
 if(prior.state!=='unknown')return {...prior,auto_delivery_requested:false,deduplicated:true};
}

// The live receipt survives lost MCP responses, later event versions and
// failures between storing user input and acknowledging the PTY delivery.
export function requestAgentMessage(r:RecordJob,text:string,operation:string|undefined,expected:number|undefined,
 instance:string,upgrade?:'agent'|'user'){
 if(typeof text!=='string'||!text.trim()||text.length>8000||/[\x00-\x08\x0b-\x1f\x7f]/.test(text)||/^\s*[!/]/.test(text))
  fail('自动追问只接受普通文本。请在本人接管的终端中使用快捷命令');
 const id=r.id,prior=previousAgentMessage(id,text,operation);
 if(prior)return {...prior,workspace_notice:projectAccess(r).notice};
 const grant=upgrade==='user'?null:authorize(store(),r);
 if(expected!==undefined&&(!Number.isSafeInteger(expected)||expected!==r.event))fail('任务版本冲突，请刷新');
 if(r.status==='completed'){
  if(queue(store(),id).length)fail('请先核对已保存的队列');
  localReopen({job_id:id,revision:r.revision,expected_version:r.event,operation_id:randomUUID()});
  r=read(id);
  if(r.status!=='sleeping')fail('任务状态已变化，请核对原任务');
  expected=r.event;
 }
 if(upgrade==='user'){
  if(!operation||expected===undefined)fail('请核对切换前的任务版本');
  const q={text,operation_id:operation,expected_version:expected};
  const entry=prepareDraft(id,q,(s,job,draft)=>reserveUpgrade(s,job,instance,null,draft));
  return {...messageReceipt(id,operation,q),auto_delivery_requested:entry.fresh,workspace_notice:projectAccess(r).notice};
 }
 const entry=prepareAutoDraft(id,text,operation,expected,(s,job,draft,op)=>{
  if(grant===null||authorize(s,job)!==grant||job.revision!==r.revision)fail('项目授权或任务已变化，请刷新');
  if(upgrade){
   if(queue(s,id).length!==1)fail('请先处理旧版终端的消息队列');
   reserveUpgrade(s,job,instance,grant,draft);
  }
  const ticket:AutoInput={mid:draft.message_id,delivery:draft.delivery_id,operation:op,implicit:!operation,
   revision:job.revision,hash:s.vault.digest(text),grant,attempts:0};
  saveAutoInputs(s,id,[...autoInputs(s,id),ticket]);
  advanceAutoStart(s,job,draft.version);
 });
 return {...messageReceipt(id,entry.operation_id),auto_delivery_requested:entry.fresh,deduplicated:!entry.fresh,
  workspace_notice:projectAccess(r).notice};
}

function stillAllowed(s:Store,r:RecordJob,ticket:AutoInput){
 try{return r.revision===ticket.revision&&authorize(s,r)===ticket.grant}catch{return false}
}
function automaticHead(s:Store,id:string){
 const tickets=autoInputs(s,id);
 if(!tickets.length||!s.db.prepare('SELECT 1 FROM tasks WHERE id=?').get(id)){
  saveAutoInputs(s,id,[]);
  return;
 }
 const first=queue(s,id,1)[0];
 if(first?.upgrading)return;
 if(first?.delivery_state==='uncertain'&&first.delivery_id){
  const policy=recoveryPolicy(s);
  if(policy.mode!=='manual'&&policy.reconcile&&tickets[0].checked!==first.delivery_id)
   return {check:first.delivery_id};
  return;
 }
 const ticket=tickets.find(v=>v.mid===first?.id);
 if(!first||!ticket)return;
 const r=current(s,id);
 if(s.vault.digest(first.message)!==ticket.hash||!stillAllowed(s,r,ticket)||
    ticket.attempts>0&&recoveryPolicy(s).mode==='manual'){
  saveAutoInputs(s,id,tickets.filter(v=>v!==ticket));
  append(s,id,'message.deferred',{message_id:ticket.mid});
  return;
 }
 if(first.delivery_id||ticket.after&&Date.now()<ticket.after)return;
 if(r.status==='interrupted'&&!r.pid){
  const mark=head(s,id).write+'-'+recoveryPolicy(s).version;
  if(ticket.recovery!==mark)return {recover:mark,mid:ticket.mid};
  return;
 }
 if(!ready(r))return;
 const permitted=()=>{
  const active=store();
  // Recheck the live grant after any asynchronous copy preparation and
  // again inside the claim transaction. A withdrawal revokes the ticket.
  return stillAllowed(active,current(active,id),ticket)&&
   autoInputs(active,id).some(v=>v.mid===ticket.mid&&v.delivery===ticket.delivery);
 };
 return {r,mid:first.id,text:first.message,delivery:ticket.delivery,permitted};
}

// Persist the check *after* it ran. A crash between these operations can
// only cause another idempotent check, never a second send.
function markCheck(id:string,mid:string|undefined,patch:Pick<AutoInput,'recovery'|'checked'>){
 transaction(s=>{
  const tickets=autoInputs(s,id),ticket=mid?tickets.find(t=>t.mid===mid):tickets[0];
  if(!ticket)return;
  Object.assign(ticket,patch);
  saveAutoInputs(s,id,tickets);
 });
}

// A sleeping copy can spend seconds on a lease or file verification before
// taking its first claim. Back off only if a wake was actually started. A
// claim, edit or negative receipt wins over this preparation timer.
function deferWake(id:string,mid:string,delivery:string){
 transaction(s=>{
  const tickets=autoInputs(s,id),ticket=tickets.find(v=>v.mid===mid&&v.delivery===delivery);
  if(!ticket||s.db.prepare('SELECT 1 FROM deliveries WHERE id=?').get(delivery))return;
  const attempts=ticket.wakeAttempts??0;
  ticket.after=Date.now()+Math.min(30000,1000*2**Math.min(5,attempts));
  ticket.wakeAttempts=attempts+1;
  saveAutoInputs(s,id,tickets);
 });
}

// The durable claim, not a desk-local dequeue, is the ownership boundary.
// A missing PTY, an unready session or a reboot leaves the exact FIFO entry
// armed. A confirmed receipt or a user edit disarms it in that transaction.
export function takeAgentMessages(instance:string,deliver:(item:AgentInput)=>boolean|void){
 takeUpgrades(instance,(s,r,grant)=>{
  if(grant!==null)return authorize(s,r)===grant;
  requireActive(r);
  return true;
 },({grant,...item})=>{
  if(grant!==null){
   transaction(s=>{
    const tickets=autoInputs(s,item.r.id),ticket=tickets.find(v=>v.mid===item.mid);
    if(ticket){ticket.revision=item.r.revision;saveAutoInputs(s,item.r.id,tickets)}
   });
   // The durable FIFO pass below handles the first delivery after upgrade.
   return;
  }
  try{deliver(item)}catch{/* The FIFO and its receipt survive. */}
 });
 const rows=store().db.prepare("SELECT key FROM meta WHERE key GLOB 'auto:message:*'").all();
 for(const row of rows){
  const id=String(row.key).slice(prefix.length);
  try{
   const item=transaction(s=>automaticHead(s,id));
   if(!item)continue;
   if('check' in item){
    if(reconcileMessage(id)==='uncertain')markCheck(id,undefined,{checked:item.check});
   }else if('recover' in item){
    const status=requestRecovery(id);
    if(status.state!=='idle')markCheck(id,item.mid,{recovery:item.recover});
   }else if(deliver(item)===true&&!item.r.pid)deferWake(id,item.mid,item.delivery);
  }catch{/* An unavailable terminal or busy lease must not block the other tasks. */}
 }
}
