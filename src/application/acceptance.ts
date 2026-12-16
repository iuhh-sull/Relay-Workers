import {z} from 'zod';
import {fail} from '../core/errors.js';
import {read} from '../state.js';
import {head,mutate,append,cancelled} from '../sessions/events.js';
import {once,operationResult,store} from '../storage/database.js';
import {answerKey,checkFor,decisionFor} from '../artifacts/outcome.js';
import {readReview} from '../artifacts/receipt.js';
import {review,sha256} from '../artifacts/review.js';

const job={job_id:z.uuid()};
const stamp={...job,expected_version:z.int().positive(),reply:z.int().nonnegative()};
const query=z.discriminatedUnion('op',[
 z.strictObject({op:z.literal('preview'),...stamp}),
 z.strictObject({op:z.literal('decide'),...stamp,operation_id:z.uuid(),proof:z.string().regex(/^[a-f0-9]{64}$/),
  decision:z.enum(['accepted','changes_requested'])}),
 z.strictObject({op:z.literal('receipt'),...job,operation_id:z.uuid()})
]);
type Query=z.infer<typeof query>;
type Receipt={job_id:string,reply:number,operation_id:string,version:number,decision:string,proof:string,applied:false};

function preview(q:Exclude<Query,{op:'receipt'}>){
 const r=read(q.job_id),key=answerKey(r);
 if(!key||q.expected_version!==r.event||q.reply!==(r.reply??0))fail('答复尚未完成或已更新，请重新核对');
 const saved=checkFor(r);
 const checked=saved?readReview(r.id,saved.event):undefined;
 if(saved&&saved.digest!==checked?.digest)fail('核验记录与本轮不符，请重新核对');
 // Reopen the sealed files and re-evaluate current conflicts. Neither an old
 // test receipt nor a personal decision can substitute for this inspection.
 const report=review(r,checked?.commands,checked?.scope);
 const proof=sha256(JSON.stringify([r.event,key,saved?.event,report]));
 return {job_id:r.id,reply:q.reply,version:r.event,answer_key:key,proof,previous:decisionFor(r)?.decision,
  files:report.changes.length,answered:report.answered,executed:report.executed,verified:report.verified,
  tests_passed:report.tests_passed,check:saved?.event,commands:report.commands,scope:report.scope,
  comparison:report.comparison,unverified:report.unverified,conflicts:report.conflicts,applied:false};
}

// Only the local workbench can call this. A decision never mutates the
// returned files, dispatches a follow-up, or grants any new permissions.
export function localAcceptance(input:unknown){
 const q=query.parse(input);
 if(q.op==='preview')return preview(q);
 const domain='local-acceptance:'+q.job_id;
 if(q.op==='receipt')return operationResult<Receipt>(store(),domain,q.operation_id)??
   {job_id:q.job_id,operation_id:q.operation_id,state:'unknown'};
 const previous=operationResult<Receipt>(store(),domain,q.operation_id,q);
 if(previous)return previous;
 const p=preview(q);
 if(p.proof!==q.proof)fail('答复或核验依据已变化，请重新预览');
 return mutate(q.job_id,s=>once<Receipt>(s,domain,q.operation_id,q,()=>{
  head(s,q.job_id,q.expected_version);
  if(cancelled(q.job_id))fail('任务已取消');
  const version=append(s,q.job_id,'artifact.decision',{reply:q.reply,answer_key:p.answer_key,
   decision:q.decision,proof:p.proof,source_event:p.version,check:p.check,verified:p.verified,
   user_accepted:q.decision==='accepted',applied:false});
  return {job_id:q.job_id,reply:q.reply,operation_id:q.operation_id,version,decision:q.decision,proof:p.proof,applied:false};
 }));
}
