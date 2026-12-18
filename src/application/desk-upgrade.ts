import {canRollover} from '../context/index.js';
import {fail} from '../core/errors.js';
import {rehearsal} from '../core/variant.js';
import {checkLease,CapacityBusy,running} from '../orchestration/leases.js';
import {paused} from '../orchestration/scheduler.js';
import {getLocal,setLocal} from '../permissions/live-tools.js';
import {requested,setRequest} from '../runtime/process-settings.js';
import {append,cancelled} from '../sessions/events.js';
import {parkDraft,queue,restoreDraft} from '../sessions/queue.js';
import {withdrawAutoInput} from '../sessions/automatic-input.js';
import {current} from '../sessions/records.js';
import type {RecordJob} from '../state.js';
import {store,transaction,type Store} from '../storage/database.js';
import {recordState} from '../storage/history.js';

const prefix='upgrade:send:';
type Switch={
 instance:string,mid:string,delivery:string,event:number,grant:number|null,
 pid:number,lease:string,generation:number,revision:number,reply:number,requestedAt?:number
};
export function canUpgrade(r:RecordJob){
 const c=r.context,t=c?.terminal,i=c?.toolRuntime;
 return !rehearsal&&!!r.pid&&r.backend==='codex'&&!r.from&&!r.handoff&&
  !!c?.processControl&&i?.terminal==='desk'&&i.protocol===1&&!r.retry&&!r.limit&&
  !t?.controlled&&!t?.dirty&&!t?.switching&&!t?.halted&&!t?.approval&&!c.approval&&!c.paused&&
  !cancelled(r.id)&&!paused(r.id)&&(r.status==='running'||r.status==='answered'&&!!c.restorable&&
   !r.result?.excluded&&!r.result?.partial&&!!r.result?.answer&&canRollover(r));
}
const lease=(s:Store,id:string)=>s.db.prepare('SELECT pid,ticket FROM leases WHERE job=?').get(id);
export function reserveUpgrade(s:Store,r:RecordJob,instance:string,grant:number|null,
 draft:{message_id:string,delivery_id:string,version:number}){
 const id=r.id,owner=lease(s,id);
 if(!canUpgrade(r)||!r.pid||!owner||owner.pid!==r.pid||requested(r,s)||recordState(s,id).bucket!=='main'||
    s.db.prepare('SELECT 1 FROM meta WHERE key=?').get(prefix+id))
  fail('旧终端正在接管、等待核对或应用设置，请稍后在原任务继续');
 const ticket:Switch={instance,grant,mid:draft.message_id,delivery:draft.delivery_id,event:draft.version,
  pid:r.pid,lease:String(owner.ticket),revision:r.revision,generation:r.generation??0,
  reply:(r.reply??0)+Number(r.status==='running')};
 parkDraft(s,id,ticket.mid);
 setLocal(s,prefix+id,ticket);
}

// Only the old process can verify its live copy and release its own lease.
// Protocols 30–37 support the restart barrier through a settings request.
// Reusing the exact timeout triggers that barrier without resetting the
// deadline or changing any preference. Newer owners recognize upgrade too.
function advance(s:Store,r:RecordJob,t:Switch){
 const id=r.id,owner=lease(s,id),pending=requested(r,s);
 if((r.generation??0)!==t.generation||paused(id)||r.context?.deadline&&Date.now()>=r.context.deadline||
    pending&&pending.operation!==t.delivery||recordState(s,id).bucket!=='main'||cancelled(id))return;
 if(r.pid){
  if(!canUpgrade(r)||r.pid!==t.pid||!running(r.pid)||owner?.ticket!==t.lease||owner.pid!==r.pid||
     r.revision!==t.revision)return;
  if(r.status==='running')return !t.requestedAt&&(r.reply??0)+1===t.reply?'wait':undefined;
  if(r.reply!==t.reply)return;
  if(t.requestedAt)return pending&&Date.now()-t.requestedAt<120000?'wait':undefined;
  setRequest(s,id,{operation:t.delivery,revision:r.revision,provider:r.provider,
   changes:{timeout:r.job.timeout},upgrade:true});
  setLocal(s,prefix+id,{...t,requestedAt:Date.now()});
  return 'wait';
 }
 const saved=t.requestedAt&&r.revision===t.revision+1&&r.context?.processSettings?.operation===t.delivery;
 const idle=r.revision===t.revision&&!t.requestedAt;
 if(r.status!=='sleeping'||!r.context?.restorable||r.reply!==t.reply||!saved&&!idle)return;
 if(owner)return owner.ticket===t.lease&&running(t.pid)?'wait':undefined;
 try{checkLease(s,r.provider,{id})}catch(e){if(e instanceof CapacityBusy)return 'wait';throw e}
 return 'ready';
}

export function takeUpgrades(instance:string,authorize:(s:Store,r:RecordJob,grant:number|null)=>boolean,
 deliver:(item:{r:RecordJob,mid:string,text:string,delivery:string,grant:number|null})=>void){
 for(const row of store().db.prepare("SELECT key FROM meta WHERE key GLOB 'upgrade:send:*'").all()){
  const key=String(row.key),id=key.slice(prefix.length);
  const item=transaction(s=>{
   const ticket=getLocal<Switch>(s,key);
   if(!ticket)return;
   if(!s.db.prepare('SELECT 1 FROM tasks WHERE id=?').get(id)){
    s.db.prepare('DELETE FROM meta WHERE key IN (?,?)').run(key,'upgrade:draft:'+id);
    return;
   }
   const r=current(s,id),first=queue(s,id)[0];
   let state;
   try{
    if(ticket.instance===instance&&first?.upgrading&&first.id===ticket.mid&&
       !s.db.prepare("SELECT 1 FROM events WHERE job=? AND seq>? AND kind GLOB 'message.*' LIMIT 1").get(id,ticket.event)&&
       authorize(s,r,ticket.grant))state=advance(s,r,ticket);
   }catch{/* A changed grant or runtime leaves an ordinary draft. */}
   if(state==='wait')return;
   s.db.prepare('DELETE FROM meta WHERE key=?').run(key);
   if(requested(r,s)?.operation===ticket.delivery)setRequest(s,id);
   if(restoreDraft(s,id)!==ticket.mid)return;
   if(state!=='ready'){
    withdrawAutoInput(s,id,ticket.mid);
    append(s,id,'message.deferred',{message_id:ticket.mid});
    return;
   }
   return {r:current(s,id),mid:first.id,text:first.message,delivery:ticket.delivery,grant:ticket.grant};
  });
  if(item)deliver(item);
 }
}
