import {inventory,liveTools} from '../permissions/live-tools.js';
import {z} from 'zod';
import {append,head,mutate} from '../sessions/events.js';
import {once} from '../storage/database.js';
import {fail} from '../policy.js';
import {access,read} from '../state.js';
import {requireActive} from '../permissions/active.js';
import {paused} from '../orchestration/scheduler.js';
import {rememberPrefix,reviewScope,type Choice} from '../runtime/command-review.js';

const answer=z.strictObject({job_id:z.uuid(),expected_version:z.int().positive(),operation_id:z.uuid(),
 execution_id:z.string().regex(/^[0-9a-f]{32}$/),digest:z.string().regex(/^[0-9a-f]{64}$/),allow:z.boolean(),prefix_length:z.int().min(1).max(256).optional()});

// Only the authenticated local desk can issue this approval. Use the same
// operation table as other commands, with one immutable choice per request.
export function reviewCommand(input:unknown){
 const q=answer.parse(input),id=q.job_id;
 return mutate(id,s=>once(s,'desk:command',q.operation_id,q,()=>{
  head(s,id,q.expected_version);
  const r=read(id),pending=r.context?.approval;
  const active=inventory(r)?liveTools(r):undefined;
  if(!r.pid||r.status!=='running'||(active?
     active.available.run!=='confirm'||pending?.policy_version!==active.version:access(r.job)!=='exec'||!r.job.command_review)||
     pending?.expires&&Date.now()>=pending.expires||
     pending?.kind!=='command'||pending.decision!=='prompt'||pending.execution_id!==q.execution_id||pending.digest!==q.digest)
   fail('该命令已处理或已失效，请核对最新任务');
  if(q.prefix_length){
   if(!q.allow)fail('拒绝命令时不能保存放行规则');
   try{rememberPrefix(r.context?.commandRules,pending,q.prefix_length)}
   catch{fail('请核对前缀长度和本单规则。规则不能覆盖明确要求询问的命令，也不能超过 32 KiB。')}
  }
  if(q.allow){
   requireActive(r);
   if(paused(id)||r.context?.deadline&&Date.now()>=r.context.deadline)fail('当前任务已暂停或超时，不能批准执行');
  }
  return once<Choice>(s,reviewScope(id),q.digest,q,()=>{
   const remembered=q.prefix_length?{prefix_length:q.prefix_length}:{};
   const version=append(s,id,'command.reviewed',{execution_id:q.execution_id,allow:q.allow,...remembered});
   return {execution_id:q.execution_id,allow:q.allow,version,operation_id:q.operation_id,...remembered};
  });
 }));
}
