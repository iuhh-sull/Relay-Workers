import {randomUUID} from 'node:crypto';
import {checkText,fail} from '../policy.js';
import {claimMessage,settleMessage,read,messages} from '../state.js';
import {acknowledgeInput,messageReceipt,prepareDraft,type Message} from '../sessions/queue.js';
import type {View} from '../attend.js';
import type {AgentInput} from './agent-message.js';
import {LiveScreen} from '../terminal/live-screen.js';
import {ControlLease} from '../terminal/index.js';
import {Viewports} from '../terminal/viewport.js';
import type {EffortChoice} from '../runtime/effort.js';
import {validEffort} from '../providers/effort.js';

export class DeskSession implements View {
 readonly viewports=new Viewports();
 get rows(){return this.viewports.current(this.controlled()).rows}
 get cols(){return this.viewports.current(this.controlled()).cols}
 readonly lease=new ControlLease();
 readonly screen=new LiveScreen();
 keys?:View['keys'];
 canSteer?:View['canSteer'];
 private pending?:{id:string,message:string};
 private scheduled?:{id:string,message:string,delivery:string,generation:number,permitted?:()=>boolean};
 private choice?:EffortChoice&{owner:string,leaseGeneration:number};
 constructor(readonly id:string,readonly revision:number){}
 write=(b:Buffer,grid={rows:this.rows,cols:this.cols},replay=false)=>this.screen.present(b,grid,replay);
 controlled=()=>this.lease.controlled();
 assert(owner:string,generation:number){
  try{this.lease.assert(owner,generation)}catch{fail('控制权已过期，请重新接管')}
 }
 chooseEffort(q:any){
  this.assert(q.owner,q.generation);
  const r=read(this.id);
  if(!this.keys||this.pending||r.revision!==this.revision||r.event!==q.expected_version||
     r.status!=='answered'||r.retry||r.result?.partial||!validEffort(q.effort)||q.effort==='disabled'||
     typeof q.operation_id!=='string'||!/^[a-zA-Z0-9_-]{1,80}$/.test(q.operation_id))
   fail('请在答复完成后接管并核对档位');
  this.choice={owner:q.owner,leaseGeneration:q.generation,effort:q.effort,operation:q.operation_id,
   revision:r.revision,generation:r.generation??0};
  return {ok:true,pending:q.effort};
 }
 consumeEffort=():EffortChoice|undefined=>{
  const choice=this.choice;
  this.choice=undefined;
  if(!choice)return;
  try{this.lease.assert(choice.owner,choice.leaseGeneration)}catch{return}
  return choice;
 };
 // Only this live workbench may act on the original user submission.
 // On restart the ordinary FIFO survives, but no send is rearmed.
 get deliverNext(){return this.scheduled?this.sendScheduled:undefined}
 deliverAgent({r,mid,text,delivery,permitted}:AgentInput){
  if(this.controlled()||!this.keys||this.pending||this.scheduled||this.revision!==r.revision||
     r.pid!==process.pid||r.id!==this.id||(!['running','answered'].includes(r.status)&&
      !(r.status==='interrupted'&&r.context?.awaitingInput)))return false;
  const generation=r.generation??0;
  if(r.status==='running'&&!this.canSteer?.()){
   this.scheduled={id:mid,message:text,delivery,generation,permitted};
   return true;
  }
  this.submit(mid,text,generation,r.event!,delivery,r.status==='running',permitted);
  return true;
 }
 afterReplyId(queue?:Message[]){
  const next=this.scheduled;
  if(next&&queue&&(queue[0]?.id!==next.id||queue[0].message!==next.message||queue[0].delivery_id))
   this.scheduled=undefined;
  return this.scheduled?.id??null;
 }
 private sendScheduled=()=>{
  const next=this.scheduled;
  if(!next||this.controlled()||this.pending||!this.keys)return false;
  this.scheduled=undefined;
  try{
   const r=read(this.id),head=messages(this.id)[0];
   if((r.status!=='answered'&&!(r.status==='interrupted'&&r.context?.awaitingInput))||
      r.revision!==this.revision||(r.generation??0)!==next.generation||
      !head||head.id!==next.id||head.message!==next.message||head.delivery_id)return false;
   // The version check in claimMessage also protects against concurrent
   // edits, withdrawals and process changes between read and claim.
   this.submit(next.id,next.message,next.generation,r.event!,next.delivery,false,next.permitted);
   return true;
  }catch{
   // A stale or rejected send stays available for inspection. Never loop
   // or inject a replacement message into the user's running terminal.
   return false;
  }
 };
 deliver(q:any){
  q={...q,operation_id:q.operation_id??randomUUID()};
  const receipt=()=>({ok:true,...messageReceipt(this.id,q.operation_id,q)});
  const previous=receipt();
  if(previous.state!=='unknown')return previous;
  if(this.controlled()||q.owner!==undefined)this.assert(q.owner,q.generation);
  const msg=q.text;
  if(!this.keys||this.pending||typeof msg!=='string'||!msg.trim()||msg.length>8000||/[\x00-\x08\x0b-\x1f\x7f]/.test(msg))fail('当前不能继续发送');
  checkText(msg);
  const r=read(this.id);
  if(r.revision!==this.revision)fail('请先确认当前答复及状态');
  if(q.after_reply===true||q.steer_now===true){
   const steer=q.steer_now===true;
   const scoped=q.session===(r.generation??0)&&q.reply===(r.reply??0);
   if(q.messageId!==undefined||q.owner!==undefined||this.controlled()||r.status!=='running'||r.backend!=='codex'||
      r.pid!==process.pid||r.retry||r.context?.terminal?.halted||q.revision!==r.revision||
      !Number.isSafeInteger(q.expected_version)||/^\s*[!/]/.test(msg)||
      (steer||q.session!==undefined||q.reply!==undefined)&&!scoped||
      steer&&(q.after_reply===true||!this.canSteer?.()))
    fail('请核对当前终端，或只将消息加入队列');
   // Streaming activity advances the event counter independently of user
   // input. Recheck generation and reply above, then claim at this cursor.
   const entry=prepareDraft(this.id,scoped?{...q,expected_version:r.event}:q);
   if(entry.fresh){
    if(steer)this.submit(entry.message_id,msg,r.generation??0,entry.version,entry.delivery_id,true);
    else this.scheduled={id:entry.message_id,message:msg,delivery:entry.delivery_id!,generation:r.generation??0};
   }
   return receipt();
  }
  if(r.status!=='answered'&&!(r.status==='interrupted'&&r.context?.awaitingInput))fail('请先确认当前答复及状态');
  const {message_id:mid,version,fresh,delivery_id}=prepareDraft(this.id,{...q,expected_version:q.expected_version??r.event});
  if(!fresh)return receipt();
  this.scheduled=undefined;
  this.submit(mid,msg,r.generation??0,version,delivery_id);
  return receipt();
 }
 private submit(mid:string,msg:string,generation:number,version:number,delivery_id?:string,steer=false,permitted?:()=>boolean){
  if(!this.keys)fail('终端未连接');
  const claim=claimMessage(this.id,generation,version,delivery_id,steer,permitted);
  if(!claim||claim.id!==mid||claim.message!==msg){
   if(claim)settleMessage(this.id,claim.delivery_id,'rejected');
   fail('队列发生变化或仍在等待回执');
  }
  this.pending={id:claim.delivery_id,message:msg};
  try{this.keys(Buffer.from('\x1b[200~'+msg+'\x1b[201~\r'))}
  catch(e){this.finish('rejected');throw e}
 }
 // A successful write to the PTY buffer is not an acknowledgement from the client.
 received=(input:any[])=>{
  if(!this.pending)return;
  // Persistent can append a developer item after the user's message. The
  // queue still requires a fresh recorded user fact since the claim.
  const item=input.findLast(x=>x?.role==='user');
  if(item?.role!=='user')return;
  const text=typeof item.content==='string'?item.content:item.content?.map((x:any)=>x?.text??'').join('');
  if(text===this.pending.message&&acknowledgeInput(this.id,this.pending.id,text))this.pending=undefined;
 };
 finish(outcome:'accepted'|'rejected'|'uncertain'){
  if(!this.pending)return;
  settleMessage(this.id,this.pending.id,outcome);
  this.pending=undefined;
 }
}
