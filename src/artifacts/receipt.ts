import {checkText,fail} from '../policy.js';
import {read} from '../state.js';
import {head,mutate,append} from '../sessions/events.js';
import {once,store} from '../storage/database.js';
import {review,sha256} from './review.js';
import {answerKey} from './outcome.js';

export function recordReview(id:string,kind:string,commands:string[],scope:string[]|undefined,operation:string,expected:number){
 // Keep file I/O outside the writer lock. Reject a changed task cursor at commit.
 const r=read(id);
 const report=r.event===expected?review(r,commands,scope):undefined;
 return mutate(id,s=>once(s,id,operation,[kind,expected,commands,scope],()=>{
  head(s,id,expected);
  if(!report)fail('核验版本已变化');
  commands.forEach(checkText);
  const {tests,changes,...summary}=report;
  // Missing, old, or incomplete evidence is inconclusive. Only count an
  // explicit failing test summary from the last matching execution.
  const tests_failed=[...new Set(commands)].filter(command=>{
   const last=tests.findLast(t=>t.command===command);
   return last?.matched&&last.finished&&!last.stale&&last.timeout===false&&last.summary==='failed';
  }).length;
  const digest=sha256(JSON.stringify(report));
  const version=append(s,id,kind,{source_event:expected,digest,files:changes.length,reply:r.reply??0,answer_key:answerKey(r),
   tests:tests.length,verified:report.verified,tests_passed:report.tests_passed,tests_failed,user_accepted:report.user_accepted});
  const label='review:'+id+':'+version;
  s.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(label,s.vault.seal(label,report));
  return {job_id:id,version,digest,...summary,recorded:true};
 }));
}

export function readReview(id:string,event:number){
 const s=store(),label='review:'+id+':'+event;
 const row=s.db.prepare('SELECT value FROM meta WHERE key=?').get(label);
 if(!row)fail('未找到该核验记录');
 const report=s.vault.open<ReturnType<typeof review>>(label,row.value);
 return {job_id:id,version:event,digest:sha256(JSON.stringify(report)),...report,recorded:true};
}
