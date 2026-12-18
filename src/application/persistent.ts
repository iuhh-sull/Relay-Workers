import fs from 'node:fs';
import path from 'node:path';
import {reason} from '../core/errors.js';
import {dir,cancelled,read,type RecordJob} from '../state.js';
import {append,mutate} from '../sessions/events.js';
import {current} from '../sessions/records.js';
import {store} from '../storage/database.js';
import {recordState} from '../storage/history.js';
import {messageReceipt,queue} from '../sessions/queue.js';
import {activeIssue} from '../permissions/active.js';
import {getLocal,setLocal} from '../permissions/live-tools.js';
import {planFor} from '../permissions/persistent-plan.js';
import {requestAgentMessage} from './agent-message.js';

type PlanState={stage:number,advances:number,state:'working'|'complete'|'attention'|'limit'|'stopped',reply:number,reason?:string};
type Ticket={reply:number,at:number};
const record=(id:string)=>'persistent:'+id;
const key=(id:string)=>'persistent:active:'+id;
const initial=():PlanState=>({stage:0,advances:0,state:'working',reply:0});
export function persistentInfo(r:RecordJob){
 if(!r.job.persistent)return;
 const {limit,stages}=planFor(r.job),s=store();
 const value=getLocal<PlanState>(s,record(r.id))??initial();
 const due=getLocal<Ticket>(s,key(r.id));
 const stopped=['cancelled','closed','failed','completed'].includes(r.status);
 return {...value,stages:stages.length+1,stage:value.stage+1,limit,
  ...(stopped&&value.state!=='complete'?{state:'stopped'}:{}),next_at:due?.at};
}
function processReply(id:string,ticket:Ticket,instance:string){
 const s=store(),r=read(id),now=Date.now(),{reply}=ticket;
 const {limit,stages}=planFor(r.job);
 const prior=getLocal<PlanState>(s,record(id))??initial();
 const finish=(state:PlanState['state'],note?:string,move=0,advance=false)=>{
  mutate(id,db=>{
   if(getLocal<Ticket>(db,key(id))?.reply!==reply)return;
   db.db.prepare('DELETE FROM meta WHERE key=?').run(key(id));
   if(prior.reply>=reply||!current(db,id).job.persistent)return;
   const value:PlanState={reply,stage:prior.stage+move,advances:prior.advances+Number(advance),state,reason:note};
   setLocal(db,record(id),value);
   append(db,id,'persistent.'+state,value);
  });
 };
 if(!r.job.persistent||r.reply!==reply||prior.reply>=reply||!['answered','sleeping'].includes(r.status)||
  recordState(s,id).bucket!=='main'||cancelled(id)||fs.existsSync(path.join(dir(id),'finish')))return finish('stopped');
 if(r.pid&&r.pid!==process.pid||fs.existsSync(path.join(dir(id),'pause'))||r.context?.terminal?.controlled)return;
 const operation='stage-'+id+'-'+reply;
 const previous=messageReceipt(id,operation);
 const answer=String(r.result?.answer??'').trim();
 const marker=answer.split(/\r?\n/).at(-1)?.trim();
 const done=marker==='[RELAY_DONE]';
 const next=done?stages[prior.stage]:undefined;
 if(previous.state!=='unknown'){
  return ['accepted','queued','claimed'].includes(previous.state)?
   finish('working',undefined,Number(!!next),true):finish('attention','delivery');
 }
 if(queue(s,id,1).length)return; // Human and agent follow-ups take priority.
 if(r.result?.partial||!answer||r.result?.excluded||r.result?.export_error||r.error||r.context?.toolRuntime?.running||
  r.context?.approval||r.context?.terminal?.pending?.length||r.context?.terminal?.uncertain)return finish('attention','review');
 if(done&&!next)return finish('complete');
 if(!done&&marker!=='[RELAY_CONTINUE]')return finish('attention',marker==='[RELAY_BLOCKED]'?'decision':'progress');
 if(r.limit||r.retry||r.context?.deadline&&now>=r.context.deadline||
   r.job.max_turns&&r.meter.turns>=r.job.max_turns||r.job.token_budget&&r.meter.used>=r.job.token_budget||
   prior.advances>=limit)return finish('limit','budget');
 if(activeIssue(r,'workspace'))return finish('attention','permission');
 const zh=/[\u4e00-\u9fff]/.test(r.job.task);
 const prompt=next?(zh?'继续执行下一阶段。\n':'Continue with the next approved stage.\n')+next:
  zh?'继续完成原任务。核对进度后处理剩余工作，避免重复操作。':'Verify progress and finish the remaining work without repeating completed steps.';
 const suffix=zh?'完成本阶段、仍能推进、需本人决定时分别在最后单独一行写 [RELAY_DONE]、[RELAY_CONTINUE]、[RELAY_BLOCKED]。':
  'End with [RELAY_DONE], [RELAY_CONTINUE] or [RELAY_BLOCKED] on a separate line for done, more work or a decision.';
 try{
  requestAgentMessage(r,prompt+'\n'+suffix,operation,r.event,instance);
  finish('working',undefined,Number(!!next),true);
 }catch(error){
  if(read(id).event!==r.event)return; // Re-evaluate the new queue and control state.
  finish('attention',reason(error));
 }
}
export function takePersistent(instance:string){
 const s=store();
 for(const row of s.db.prepare("SELECT key,value FROM meta WHERE key GLOB 'persistent:active:*'").all()){
  const k=String(row.key),ticket=s.vault.open<Ticket>(k,row.value);
  if(ticket.at>Date.now())continue;
  try{processReply(k.slice('persistent:active:'.length),ticket,instance)}
  catch{process.emitWarning('持久任务状态待核对')}
 }
}
