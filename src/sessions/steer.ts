import {fail} from '../core/errors.js';
import {recordInteractions} from '../context/index.js';
import {current,put} from './records.js';
import {head,mutate} from './events.js';
import {inputRecorded,recordFacts} from './facts.js';
import {settle} from './queue.js';
import {saveCheckpoint} from './checkpoints.js';

// The receipt and the new requirement must survive a restart together. An
// unresolved claim is safer than dropping the text between two transactions.
export function acceptSteer(id:string,delivery:string,expected:number,generation:number,manual=false){
 return mutate(id,s=>{
  const cursor=head(s,id,expected);
  const prior=current(s,id);
  const row=s.db.prepare(`SELECT m.id,m.body,d.generation,d.state FROM messages m JOIN deliveries d
    ON m.job=d.job AND m.id=d.message_id
    WHERE m.job=? AND d.id=?`).get(id,delivery);
  if(!row||(prior.generation??0)!==generation||row.state!==(manual?'uncertain':'claimed')||
    !manual&&prior.status!=='running')
   fail('插话回执和当前任务不符，请核对投递状态');
  const text=s.vault.open<string>('message:'+id+':'+row.id,row.body);
  if(manual){
   // At most one delivery is active per task. A PTY or restored CLI may
   // already have persisted the input just before its acknowledgement was lost.
   const claim=s.db.prepare("SELECT seq,body FROM events WHERE job=? AND kind='message.claimed' ORDER BY seq DESC LIMIT 1").get(id);
   if(!claim||s.vault.open<{delivery_id:string}>('event:'+id+':'+claim.seq,claim.body).delivery_id!==delivery)
    fail('找不到对应的投递记录，请保留队列');
   if(inputRecorded(s,id,Number(claim.seq),text))return settle(s,id,delivery,'accepted');
  }
  if(Number(row.generation)!==generation)fail('待核对的消息来自旧世代，请保留原记录');
  const changed=structuredClone(prior);
  recordInteractions(changed,[{role:'user',content:text}],[],'steer');
  const next=put(s,changed,cursor.seq,Date.now());
  const event=settle(s,id,delivery,'accepted');
  if(next.event!==event)fail('插话回执序号不一致');
  recordFacts(s,prior,next,[]);
  saveCheckpoint(s,next,event,'steer');
  return event;
 });
}
