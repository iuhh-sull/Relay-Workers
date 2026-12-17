import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {canRollover} from '../context/index.js';
import {reason} from '../core/errors.js';
import {rehearsal} from '../core/variant.js';
import {requireActive} from '../permissions/active.js';
import {config,fail,jobInput,validate} from '../policy.js';
import {bindingFingerprint,verifiedCopy} from '../runtime/idle.js';
import {readCheckpoint,saveCheckpoint} from '../sessions/checkpoints.js';
import {append,cancelled,dir,head,mutate} from '../sessions/events.js';
import {writeFact} from '../sessions/facts.js';
import {current,put} from '../sessions/records.js';
import type {RecordJob} from '../state.js';
import {once,operationResult,store,type Store} from '../storage/database.js';
import {recordState} from '../storage/history.js';

const request=z.strictObject({job_id:z.uuid(),expected_version:z.int().positive(),revision:z.int().positive(),operation_id:z.uuid()});
type Receipt={ok:true,job_id:string,operation_id:string};

// Closing a 2.1.2 terminal cleared restorable, even on a fully exported answer.
// Authenticate the completed record itself. Queue-only events advance the
// cursor and timestamp independently of that record.
function provenance(r:RecordJob){
 const {event,updated,preview_text,...saved}=r;
 return saved;
}
const exhausted={
 timeout:'原任务时限已到',
 max_turns:'原任务轮数已用完',
 token_budget:'原任务 Token 预算已用完'
};
type Limit=keyof typeof exhausted;
type ReopenInfo={can_reopen:boolean,reopen_blocked?:string,reopen_limits?:Limit[]};
export function usedLimit(r:RecordJob,key:Limit){
 return Math.max(r.job[key],key==='max_turns'?r.meter.turns:key==='token_budget'?r.meter.used:0);
}
function check(s:Store,r:RecordJob){
 const {id,context:c}=r,t=c?.terminal;
 if(rehearsal||r.status!=='completed'||r.backend!=='codex'||recordState(s,id).bucket!=='main'||cancelled(id))
  fail('请在主列表选择已完成的 Codex 任务');
 if(r.pid||s.db.prepare('SELECT 1 FROM leases WHERE job=?').get(id))
  fail('正在释放终端，请稍后刷新');
 if(r.from||r.handoff)fail('接力任务请在接手的会话中继续');
 if(!r.reply||!r.result?.answer||r.result.partial||r.result.excluded||r.result.export_error)
  fail('缺少完整答复或副本，请先核对成果');
 if(!c?.binding||c.binding!==bindingFingerprint(r)||config.providers[r.provider]?.backend!=='codex'||
    !r.job.approved_providers.includes(r.provider))fail('原任务模型或站点绑定已变化，请重新核对');
 if(s.db.prepare("SELECT 1 FROM deliveries WHERE job=? AND state IN ('claimed','uncertain')").get(id))
  fail('请先核对队首投递结果');
 const limits:Limit[]=[];
 if(c.deadline&&Date.now()>=c.deadline)limits.push('timeout');
 if(r.job.max_turns&&r.meter.turns>=r.job.max_turns)limits.push('max_turns');
 if(r.job.token_budget&&r.meter.used>=r.job.token_budget)limits.push('token_budget');
 // For the edit affordance, test whether the exhausted limits are the only
 // blocker. Never commit this projection or use it to launch a session.
 const job=limits.length?{...r.job,max_turns:0,token_budget:0}:r.job;
 if(r.limit||r.retry||c.awaitingInput||t?.dirty||t?.switching||t?.halted||c.toolRuntime?.running||
    !canRollover({...r,job,status:'answered',context:{...c,stalls:0}})||
    ['pause','retry','finish','compact'].some(name=>fs.existsSync(path.join(dir(id),name))))
  fail('原任务仍有待核对的操作或接续受限');
 validate(jobInput.parse(r.job));
 requireActive(r);
 const cp=readCheckpoint(id);
 if(!cp||!isDeepStrictEqual(provenance(cp.record),provenance(r)))fail('未找到与已保存答复对应的完整检查点');
 return {checkpoint:cp.id,limits};
}

// Keep large workspace reads off the detail refresh path.
export function reopenInfo(r:RecordJob):ReopenInfo{
 if(rehearsal||r.status!=='completed'||r.backend!=='codex')return {can_reopen:false};
 try{
  const {limits}=check(store(),r);
  if(limits.some(key=>!jobInput.shape[key].safeParse(usedLimit(r,key)+1).success))
   return {can_reopen:false,reopen_blocked:'已达到可设置的最高限额，请新建任务'};
  return limits.length?{can_reopen:false,reopen_blocked:exhausted[limits[0]],reopen_limits:limits}:{can_reopen:true};
 }catch(e){return {can_reopen:false,reopen_blocked:reason(e)}}
}
export function canReopen(r:RecordJob){return reopenInfo(r).can_reopen}
export function localReopen(input:unknown){
 const q=request.parse(input),id=q.job_id,operation=q.operation_id;
 const payload=['local_reopen',q.expected_version,q.revision];
 const prior=operationResult<Receipt>(store(),id,operation,payload);
 if(prior)return prior;
 const checked=(s:Store)=>{
  head(s,id,q.expected_version);
  const r=current(s,id);
  if(r.revision!==q.revision)fail('任务版本冲突，请刷新');
  const {checkpoint,limits}=check(s,r);
  if(limits.length)fail(exhausted[limits[0]]);
  return {r,checkpoint};
 };
 const plan=checked(store());
 verifiedCopy(plan.r);
 // The normal wake path verifies the copy again at send time. Only publish
 // the local state here, without a lease, keyboard input or queue delivery.
 return mutate(id,s=>once<Receipt>(s,id,operation,payload,()=>{
  const {r,checkpoint}=checked(s);
  if(checkpoint!==plan.checkpoint)fail('检查点已变化，请刷新');
  const queued=!!s.db.prepare('SELECT 1 FROM messages WHERE job=? LIMIT 1').get(id);
  const now=Date.now();
  const next=put(s,{...r,status:queued?'answered':'sleeping',context:{...r.context,restorable:true},
   activity:[...r.activity.slice(-11),'已恢复原任务，等待发送下一条消息']},q.expected_version,now);
  const event=append(s,id,'task.reopened',{checkpoint},now);
  writeFact(s,id,event,r.generation??0,{kind:'approval',data:{action:'reopen',operation,checkpoint}});
  saveCheckpoint(s,next,event,'reopen');
  return {ok:true,job_id:id,operation_id:operation};
 }));
}
