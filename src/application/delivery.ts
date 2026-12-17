import {randomUUID} from 'node:crypto';
import {checkText,fail} from '../policy.js';
import {claimMessage,settleMessage,read} from '../state.js';
import {acknowledgeInput,messageReceipt,prepareDraft} from '../sessions/queue.js';
import type {View} from '../attend.js';
import {LiveScreen} from '../terminal/live-screen.js';
import {ControlLease} from '../terminal/index.js';
import type {EffortChoice} from '../runtime/effort.js';
import {validEffort} from '../providers/effort.js';

export class DeskSession implements View {
 rows=34;cols=102;
 readonly lease=new ControlLease();
 readonly screen=new LiveScreen();
 keys?:View['keys'];
 private pending?:{id:string,message:string};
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
  if((r.status!=='answered'&&!(r.status==='interrupted'&&r.context?.awaitingInput))||r.revision!==this.revision)fail('请先确认当前答复及状态');
  const {message_id:mid,version,fresh,delivery_id}=prepareDraft(this.id,{...q,expected_version:q.expected_version??r.event});
  if(!fresh)return receipt();
  const claim=claimMessage(this.id,r.generation??0,version,delivery_id);
  if(!claim||claim.id!==mid||claim.message!==msg){
   if(claim)settleMessage(this.id,claim.delivery_id,'rejected');
   fail('队列发生变化或仍在等待回执');
  }
  this.pending={id:claim.delivery_id,message:msg};
  try{this.keys(Buffer.from('\x1b[200~'+msg+'\x1b[201~\r'))}
  catch(e){this.finish('rejected');throw e}
  return receipt();
 }
 // A successful write to the PTY buffer is not an acknowledgement from the client.
 received=(input:any[])=>{
  if(!this.pending)return;
  // Persistent can append a developer item after the user's message. The
  // queue still requires a fresh recorded user fact since the claim.
  const item=input.findLast(x=>x?.role!=='developer');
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
