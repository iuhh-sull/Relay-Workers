import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {checkText,fail} from '../policy.js';
import {once,operationResult,store,type Store} from '../storage/database.js';
import {inputRecorded,wakeInputRecorded,writeFact} from './facts.js';
import {current,put} from './records.js';
import {requireActive} from '../permissions/active.js';
import {append,cancelled,dir,head,mutate,UUID} from './events.js';
import {finishAutoInput,implicitOperation,withdrawAutoInput} from './automatic-input.js';

type Outcome='accepted'|'rejected'|'uncertain';
export type Message={id:string,message:string,delivery_id?:string,delivery_state?:'claimed'|'uncertain',upgrading?:true};
// Older terminals refuse to checkpoint with a non-empty FIFO. Reserve the
// same message and receipt outside that FIFO until its owner has let go.
const parkedKey=(id:string)=>'upgrade:draft:'+id;
function parked(s:Store,id:string){
 const key=parkedKey(id),row=s.db.prepare('SELECT value FROM meta WHERE key=?').get(key);
 return row?s.vault.open<{id:string,body:string}>(key,row.value):undefined;
}
export function parkDraft(s:Store,id:string,mid:string){
 const key=parkedKey(id);
 const row=s.db.prepare('DELETE FROM messages WHERE job=? AND id=? RETURNING id,body').get(id,mid);
 if(!row)fail('待切换的消息不存在');
 s.db.prepare('INSERT INTO meta VALUES(?,?)').run(key,s.vault.seal(key,row));
}
// An edit or a second submission cancels automatic delivery. Move the
// reserved message back first so ordinary queue edits remain atomic.
export function restoreDraft(s:Store,id:string){
 const row=parked(s,id);
 if(!row)return;
 s.db.prepare('DELETE FROM meta WHERE key=?').run(parkedKey(id));
 s.db.prepare('INSERT INTO messages SELECT ?,?,coalesce(max(position),0)+1,? FROM messages WHERE job=?')
  .run(id,row.id,row.body,id);
 const task=head(s,id);
 if(task.phase==='sleeping'){
  put(s,{...current(s,id),status:'answered'},task.seq,Date.now());
  append(s,id,'message.ready',{message_id:row.id});
 }
 return row.id;
}
const pending="state IN ('claimed','uncertain')";
function unlocked(s:Store,id:string,mid?:string){
 const item=s.db.prepare('SELECT message_id FROM deliveries WHERE job=? AND '+pending).get(id);
 if(item&&(!mid||mid===item.message_id))fail('队首消息投递中或结果待核对');
}
export function queue(s:Store,id:string,limit=-1):Message[]{
 const entries:Message[]=s.db.prepare(`SELECT m.id,m.body,d.id AS delivery,d.state FROM messages m
  LEFT JOIN deliveries d ON d.job=m.job AND d.message_id=m.id AND d.${pending}
  WHERE m.job=? ORDER BY m.position LIMIT ?`).all(id,limit)
  .map(row=>({id:String(row.id),message:s.vault.open<string>('message:'+id+':'+row.id,row.body),
   ...(row.delivery?{delivery_id:String(row.delivery),delivery_state:row.state as 'claimed'|'uncertain'}:{})}));
 if(limit>=0&&entries.length>=limit)return entries;
 const held=parked(s,id);
 if(held)entries.push({id:held.id,message:s.vault.open<string>('message:'+id+':'+held.id,held.body),upgrading:true});
 return entries;
}
export function messages(id:string){
 const s=store();
 head(s,id);
 return queue(s,id);
}
function valid(text:string){
 if(typeof text!=='string'||!text.trim()||text.length>16000||text.includes('\0'))fail('队列消息无效');
 return checkText(text);
}
type Binding={kind:'message.enqueue'|'message.draft'|'message.steer'|'message.auto',message_id:string,version:number,delivery_id?:string};
function insert(s:Store,id:string,message:string,task:ReturnType<typeof head>):Binding {
  if(restoreDraft(s,id))task=head(s,id);
  if(['cancelled','closed','completed','failed'].includes(task.phase)||cancelled(id))fail('任务已结束');
  if(current(s,id).backend==='sdk')fail('自动任务没有交互终端，请等完成后在原站续作');
  const mid=randomUUID();
  const row=s.db.prepare('SELECT count(*) AS n,max(position) AS last FROM messages WHERE job=?').get(id)!;
  if(Number(row.n)>=1000)fail('任务消息队列已满');
  s.db.prepare('INSERT INTO messages VALUES(?,?,?,?)')
   .run(id,mid,Number(row.last)+1,s.vault.seal('message:'+id+':'+mid,message));
  const now=Date.now(),woke=task.phase==='sleeping';
  if(woke)put(s,{...current(s,id),status:'answered'},task.seq,now);
  const version=append(s,id,'message.queued',{message_id:mid,woke},now);
  return {kind:'message.enqueue',message_id:mid,version};
}
export function enqueue(id:string,message:string,operationId?:string,expectedEvent?:number):string {
 valid(message);
 const binding=mutate(id,s=>once<Binding|string>(s,id,operationId,['enqueue',message],()=>
  insert(s,id,message,head(s,id,expectedEvent))));
 // Early 2.0 databases stored only the message id for an enqueue.
 return typeof binding==='string'?binding:binding.message_id;
}

export type DraftRequest={text:string,messageId?:string,operation_id:string,expected_version?:number,after_reply?:boolean,steer_now?:boolean};
const draftPayload=(q:DraftRequest)=>[q.steer_now===true?'draft.steer':q.after_reply===true?'draft.after_reply':'draft',q.messageId??null,q.text];

// Reserve the operation before handing input to the terminal or waking a job.
// When recovering from a lost response, a repeated request only reads its receipt.
export function prepareDraft(id:string,q:DraftRequest,onPrepared?:(s:Store,r:ReturnType<typeof current>,entry:Binding&{delivery_id:string})=>void){
 valid(q.text);
 if(typeof q.operation_id!=='string'||!q.operation_id.trim()||q.operation_id.length>128)fail('操作编号无效');
 if(q.messageId!==undefined&&(typeof q.messageId!=='string'||!UUID.test(q.messageId)))fail('消息编号无效');
 let fresh=false;
 const binding=mutate(id,s=>once<Binding>(s,id,q.operation_id,draftPayload(q),()=>{
  const task=head(s,id,q.expected_version);
  const r=current(s,id);
  requireActive(r);
  if(parked(s,id))fail('消息正在等待切换到新版，请先核对队列');
  const first=s.db.prepare('SELECT id,body FROM messages WHERE job=? ORDER BY position LIMIT 1').get(id);
  if(first&&!q.messageId)fail('请先处理队列中的消息');
  if(q.messageId&&(first?.id!==q.messageId||s.vault.open<string>('message:'+id+':'+q.messageId,first.body)!==q.text))
   fail('请核对队首消息');
  unlocked(s,id);
  fresh=true;
  const entry=q.messageId?{message_id:q.messageId,version:task.seq}:insert(s,id,q.text,task);
  const draft={...entry,kind:'message.draft' as const,delivery_id:randomUUID()};
  onPrepared?.(s,r,draft);
  return draft;
 }));
 return {...binding,fresh};
}

// A follow-up may wait behind a live claim. Reserve the operation, FIFO
// entry and its authorization together, including for concurrent MCP calls.
export function prepareAutoDraft(id:string,text:string,operation:string|undefined,expected:number|undefined,
  prepare:(s:Store,r:ReturnType<typeof current>,draft:Binding&{delivery_id:string},operation:string)=>void){
 valid(text);
 if(operation!==undefined&&(typeof operation!=='string'||!operation.trim()||operation.length>128))fail('操作编号无效');
 return mutate(id,s=>{
  const op=operation??implicitOperation(s,id,text)??randomUUID();
  let fresh=false;
  const binding=once<Binding>(s,id,op,draftPayload({text,operation_id:op}),()=>{
   const task=head(s,id,expected),r=current(s,id);
   if(parked(s,id))fail('消息正在等待切换到新版，请先核对队列');
   const draft={...insert(s,id,text,task),kind:'message.auto' as const,delivery_id:randomUUID()};
   prepare(s,r,draft,op);
   fresh=true;
   return draft;
  });
  return {...binding,fresh,operation_id:op};
 });
}

// Bind a single turn steer to both its FIFO entry and its first delivery.
// The insert owns the idempotency key before crossing the runtime boundary.
const steerPayload=(turn:string,text:string)=>['steer',turn,text];
export function priorSteer(id:string,turn:string,text:string,operation:string){
 if(typeof operation!=='string'||!operation.trim()||operation.length>128)fail('插话操作编号无效');
 return operationResult<Binding>(store(),id,operation,steerPayload(turn,text));
}
export function prepareSteer(id:string,turn:string,text:string,operation:string,expected:number){
 valid(text);
 let fresh=false;
 const binding=mutate(id,s=>once<Binding>(s,id,operation,steerPayload(turn,text),()=>{
  const task=head(s,id,expected);
  const r=current(s,id);
  requireActive(r);
  fresh=true;
  return {...insert(s,id,text,task),kind:'message.steer',delivery_id:randomUUID()};
 }));
 return {...binding,fresh};
}

// Archive the encrypted input with this task's operation history so a
// missing receipt cannot stall later turns or authorize another delivery.
// This internal operation key exceeds the public message key length.
const archiveKey=(mid:string)=>'message.archive.'.padEnd(129,'-')+mid;
type Archived={message_id:string,delivery_id:string,version:number};
export function archiveUnconfirmed(id:string,canResume:(r:ReturnType<typeof current>)=>boolean){
 return mutate(id,s=>{
  const r=current(s,id);
  if(r.status!=='interrupted'||r.pid||!canResume(r))return;
  const first=queue(s,id,1)[0],delivery=first?.delivery_id;
  if(!first||!delivery)return;
  if(first.delivery_state==='claimed')settle(s,id,delivery,'uncertain');
  if(reconcilePending(s,id)!=='uncertain')return;
  const mid=first.id;
  return once(s,id,archiveKey(mid),[delivery],()=>{
   const version=append(s,id,'message.archived',{message_id:mid,delivery_id:delivery,replayed:false});
   const archived={message_id:mid,delivery_id:delivery,version};
   s.db.prepare("DELETE FROM deliveries WHERE job=? AND id=? AND state='uncertain'").run(id,delivery);
   s.db.prepare('DELETE FROM messages WHERE job=? AND id=?').run(id,mid);
   finishAutoInput(s,id,mid,'archived');
   return {...archived,text:first.message};
  });
 });
}

export function messageReceipt(id:string,operation:string,draft?:DraftRequest){
 const s=store(),task=head(s,id);
 const binding=operationResult<Binding|string>(s,id,operation,draft?draftPayload(draft):undefined);
 const base={job_id:id,operation_id:operation,version:task.seq};
 const unknown={...base,state:'unknown',queued:false,delivered:false};
 if(!binding)return unknown;
 const legacy=typeof binding==='string';
 if(!legacy&&binding.kind!=='message.enqueue'&&binding.kind!=='message.draft'&&binding.kind!=='message.steer'&&binding.kind!=='message.auto')return unknown;
 const mid=legacy?binding:binding.message_id;
 if(!UUID.test(mid))return unknown;
 // An enqueue or automatic send follows the message across attempts.
 // A manual send follows only the exact reserved delivery id.
 const automatic=!legacy&&binding.kind==='message.auto';
 const attempt=!legacy&&binding.kind!=='message.enqueue'&&!automatic;
 const delivery=attempt?binding.delivery_id:undefined;
 // Both locations must be read in one snapshot. During the switch the
 // draft moves atomically and must never appear to have been withdrawn.
 const row=s.db.prepare(`SELECT t.seq,d.id,d.state,(SELECT value FROM meta WHERE key=?) AS held,
  (SELECT value FROM meta WHERE key=?) AS tickets,
  EXISTS(SELECT 1 FROM messages WHERE job=t.id AND id=?) AS queued
  FROM tasks t LEFT JOIN deliveries d ON d.job=t.id AND d.message_id=? AND d.seq>? AND (? IS NULL OR d.id=?)
  WHERE t.id=? ORDER BY d.seq ${attempt?'ASC':'DESC'} LIMIT 1`)
  .get(parkedKey(id),automatic?'auto:message:'+id:null,mid,mid,legacy?0:binding.version,delivery??null,delivery??null,id)!;
 const upgrading=!!row.held&&s.vault.open<{id:string}>(parkedKey(id),row.held).id===mid;
 const queued=!!row.queued||upgrading;
 if(!queued&&row.state!=='accepted'){
  const archived=operationResult<Archived>(s,id,archiveKey(mid));
  if(archived&&(!delivery||archived.delivery_id===delivery))
   return {...base,version:Number(row.seq),message_id:mid,messageId:mid,delivery_id:archived.delivery_id,
    state:'uncertain',archived:true,queued:false,delivered:false};
 }
 if(legacy&&!queued&&!row.id)return unknown;
 const active=!!(automatic&&queued&&row.tickets&&
  s.vault.open<{items?:{mid:string}[]}>('auto:message:'+id,row.tickets).items?.some(item=>item.mid===mid));
 // Edited drafts keep their FIFO identity for the UI. Sending replacement
 // text must never turn the original operation into an accepted receipt.
 if(automatic&&!active){
  const changes=s.db.prepare("SELECT seq,body FROM events WHERE job=? AND kind='message.edited' AND seq>? AND seq<=?");
  for(const change of changes.iterate(id,binding.version,row.seq)){
   if(s.vault.open<{message_id:string}>('event:'+id+':'+change.seq,change.body).message_id===mid)
    return {...base,version:Number(row.seq),message_id:mid,messageId:mid,state:'removed',queued:false,delivered:false};
  }
 }
 const state=active&&row.state==='rejected'?'queued':attempt&&row.state?String(row.state):
   queued?String(row.state??'queued'):row.state==='accepted'?'accepted':'removed';
 return {...base,version:Number(row.seq),state,queued,delivered:state==='accepted',message_id:mid,
         messageId:mid,delivery_id:row.id??undefined,...(upgrading?{upgrade_pending:true}:{}),
         ...(automatic&&queued?{automatic:active}:{})};
}
export function removeMessage(id:string,messageId:string,expectedEvent?:number,operationId?:string):void {
 mutate(id,s=>once(s,id,operationId,['remove',messageId],()=>{
  head(s,id,expectedEvent);
  unlocked(s,id,messageId);
  if(parked(s,id)?.id===messageId)restoreDraft(s,id);
  withdrawAutoInput(s,id,messageId);
  if(s.db.prepare('DELETE FROM messages WHERE job=? AND id=?').run(id,messageId).changes)
   append(s,id,'message.removed',{message_id:messageId});
  return true;
 }));
}
export function editMessage(id:string,messageId:string,message:string,expectedEvent?:number,operationId?:string):void {
 valid(message);
 mutate(id,s=>once(s,id,operationId,['edit',messageId,message],()=>{
  head(s,id,expectedEvent);
  unlocked(s,id,messageId);
  restoreDraft(s,id);
  withdrawAutoInput(s,id,messageId);
  const body=s.vault.seal('message:'+id+':'+messageId,message);
  if(!s.db.prepare('UPDATE messages SET body=? WHERE job=? AND id=?').run(body,id,messageId).changes)
   fail('队列消息不存在');
  append(s,id,'message.edited',{message_id:messageId});
  return true;
 }));
}
export function reorderMessages(id:string,ids:string[],expectedEvent?:number,operationId?:string):void {
 if(!Array.isArray(ids)||ids.length>1000||new Set(ids).size!==ids.length)fail('队列顺序无效');
 mutate(id,s=>once(s,id,operationId,['reorder',ids],()=>{
  head(s,id,expectedEvent);
  unlocked(s,id);
  restoreDraft(s,id);
  if(s.db.prepare('SELECT count(*) AS n FROM messages WHERE job=?').get(id)?.n!==ids.length)
   fail('队列已变化，请刷新');
  const move=s.db.prepare('UPDATE messages SET position=? WHERE job=? AND id=?');
  ids.forEach((mid,i)=>{if(!move.run(i+1,id,mid).changes)fail('队列消息不存在')});
  append(s,id,'message.reordered');
  return true;
 }));
}

// Claim before crossing the runtime boundary. The queue head stays visible and immutable
// until a receipt proves acceptance or non-delivery. A timeout is never a negative receipt.
export function claimMessage(id:string,generation:number,expectedEvent?:number,reservedDelivery?:string,steerLive=false,permitted?:()=>boolean){
 return mutate(id,s=>{
  const task=head(s,id,expectedEvent);
  if(permitted&&!permitted())fail('自动追问授权已变化，消息已保留在队列中');
  const message=s.db.prepare('SELECT id,body FROM messages WHERE job=? ORDER BY position LIMIT 1').get(id);
  if(!message||s.db.prepare('SELECT 1 FROM deliveries WHERE job=? AND '+pending).get(id))return;
  const r=current(s,id),terminal=r.context?.terminal;
  requireActive(r);
  if(generation!==(r.generation??0))fail('消息投递世代过期');
  // Only the active PTY owner may send user text alongside a running
  // tool. This does not settle the tool or grant permission to retry it.
  const live=steerLive&&task.phase==='running'&&r.pid===process.pid&&r.context?.toolRuntime?.terminal==='desk'&&
   !terminal?.halted&&!terminal?.controlled&&!terminal?.switching&&!r.context?.approval;
  if(['running','uncertain'].includes(r.context?.compact?.state)||(!['answered','running'].includes(task.phase)&&!(task.phase==='interrupted'&&r.context?.awaitingInput))||r.retry||r.result?.partial||
    (!live&&(terminal?.uncertain||terminal?.pending?.length))||terminal?.retryable||cancelled(id)||
    ['pause','finish'].some(name=>fs.existsSync(path.join(dir(id),name))))fail('当前任务不可投递消息');
  if(reservedDelivery!==undefined&&!UUID.test(reservedDelivery))fail('投递编号无效');
  const delivery_id=reservedDelivery??randomUUID(),mid=String(message.id);
  const text=s.vault.open<string>('message:'+id+':'+mid,message.body);
  const event=append(s,id,'message.claimed',{message_id:mid,delivery_id,generation});
  s.db.prepare("INSERT INTO deliveries VALUES(?,?,?,?,?,?,'claimed')")
   .run(delivery_id,id,mid,generation,process.pid,event);
  return {id:mid,message:text,delivery_id,generation};
 });
}

export function settle(s:Store,id:string,deliveryId:string,outcome:Outcome){
 if(!['accepted','rejected','uncertain'].includes(outcome))fail('无效投递结果');
 const d=s.db.prepare('SELECT * FROM deliveries WHERE job=? AND id=?').get(id,deliveryId);
 if(!d)fail('消息投递编号无效');
 if(d.state===outcome)return Number(d.seq);
 if(d.state!=='claimed'&&d.state!=='uncertain')fail('消息已确认，回执冲突');
 const event=append(s,id,'message.'+outcome,{message_id:d.message_id,delivery_id:deliveryId,generation:d.generation});
 if(outcome==='accepted'){
  const msg=s.db.prepare('DELETE FROM messages WHERE job=? AND id=? RETURNING body').get(id,d.message_id);
  if(!msg)fail('待确认消息缺失');
  const text=s.vault.open<string>('message:'+id+':'+d.message_id,msg.body);
  writeFact(s,id,event,Number(d.generation),{kind:'message',data:{message_id:d.message_id,text}});
 }
 s.db.prepare('UPDATE deliveries SET state=?,seq=? WHERE job=? AND id=?').run(outcome,event,id,deliveryId);
 finishAutoInput(s,id,String(d.message_id),outcome);
 return event;
}
export function settleMessage(id:string,deliveryId:string,outcome:Outcome){
 return mutate(id,s=>settle(s,id,deliveryId,outcome));
}

// A transition to uncertain advances deliveries.seq. Use the authenticated
// original claim cursor and generation, not the time of the disconnect.
export function reconcileMessage(id:string):'none'|'accepted'|'claimed'|'uncertain'{
 const prior=pendingDelivery(store(),id);
 if(!prior)return 'none';
 if(prior.state==='claimed')return 'claimed';
 return mutate(id,s=>reconcilePending(s,id));
}
const pendingDelivery=(s:Store,id:string)=>s.db.prepare('SELECT * FROM deliveries WHERE job=? AND '+pending).get(id);
function reconcilePending(s:Store,id:string):'none'|'accepted'|'claimed'|'uncertain'{
  const d=pendingDelivery(s,id);
  if(!d)return 'none';
  if(d.state==='claimed')return 'claimed';
  const claim=s.db.prepare("SELECT seq,body FROM events WHERE job=? AND kind='message.claimed' ORDER BY seq DESC LIMIT 1").get(id);
  if(!claim||Number(claim.seq)>=Number(d.seq))return 'uncertain';
  const proof=s.vault.open<{delivery_id:string,message_id:string,generation:number}>('event:'+id+':'+claim.seq,claim.body);
  const first=queue(s,id,1)[0];
  if(proof.delivery_id!==d.id||proof.message_id!==d.message_id||proof.generation!==d.generation||
      first?.delivery_id!==d.id||first.id!==proof.message_id)return 'uncertain';
  if(!inputRecorded(s,id,Number(claim.seq),first.message,proof.generation,Number(d.seq))&&
     !wakeInputRecorded(s,id,Number(claim.seq),first.message,proof.generation,Number(d.seq)))return 'uncertain';
  settle(s,id,proof.delivery_id,'accepted');
  return 'accepted';
}

// A PTY replays its entire history. A matching line alone could belong to
// an earlier turn. Require an input fact committed after this exact claim.
export function acknowledgeInput(id:string,delivery:string,text:string){
 return mutate(id,s=>{
  const claim=s.db.prepare("SELECT generation,seq FROM deliveries WHERE job=? AND id=? AND state='claimed'")
    .get(id,delivery);
  if(!claim||claim.generation!==(current(s,id).generation??0)||
     !inputRecorded(s,id,Number(claim.seq),text,Number(claim.generation)))return false;
  settle(s,id,delivery,'accepted');
  return true;
 });
}

export function clearMessages(id:string,expectedEvent:number,operationId:string){
 return mutate(id,s=>once(s,id,operationId,['clear'],()=>{
  head(s,id,expectedEvent);
  unlocked(s,id);
  restoreDraft(s,id);
  withdrawAutoInput(s,id);
  const {changes}=s.db.prepare('DELETE FROM messages WHERE job=?').run(id);
  const version=append(s,id,'message.cleared',{count:changes});
  return {version,deleted:Number(changes)};
 }));
}

// A separate terminal has no desk-owned input channel. Remember the head when
// typing starts. Only the owner of this generation can link a fresh user fact.
export function manualHead(id:string){
 const s=store(),after=head(s,id).seq,first=queue(s,id)[0];
 if(first&&!first.delivery_id)return {after,mid:first.id,text:first.message};
}
export function acceptManual(id:string,generation:number,started:ReturnType<typeof manualHead>){
 if(!started)return false;
 return mutate(id,s=>{
  const r=current(s,id),first=queue(s,id)[0];
  if(r.pid!==process.pid||r.context?.toolRuntime?.terminal!=='standalone'||generation!==(r.generation??0)||
    !first||first.id!==started.mid||first.message!==started.text||first.delivery_id||
    !inputRecorded(s,id,started.after,started.text,generation))return false;
  const delivery=randomUUID();
  const event=append(s,id,'message.claimed',{message_id:first.id,delivery_id:delivery,generation,manual:true});
  s.db.prepare("INSERT INTO deliveries VALUES(?,?,?,?,?,?,'claimed')")
    .run(delivery,id,first.id,generation,process.pid,event);
  settle(s,id,delivery,'accepted');
  return true;
 });
}
