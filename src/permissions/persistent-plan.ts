import type {Job} from '../task-policy.js';

export function planFor(job:Job){
 const plan=typeof job.persistent==='object'?job.persistent:undefined;
 const stages=plan?.stages??[];
 return {stages,limit:plan?.max_advances??Math.max(20,stages.length)};
}

// The worker can report progress, but cannot author the next instruction,
// grant tools, raise spending limits or change the project or the provider.
export function persistentInstruction(job:Job,english:boolean){
 if(!job.persistent)return '';
 const {stages}=planFor(job);
 return english?
  'Persistent development. Finish the current goal, verify it and report progress. '+
  'End with a separate line [RELAY_DONE] when this stage is complete, [RELAY_CONTINUE] if more autonomous work remains, or [RELAY_BLOCKED] if an owner decision is needed.'+
  (stages.length?' Additional approved stages will arrive separately.':''):
  '持久开发任务。完成当前目标、验证并记录进展。最后单独一行写 [RELAY_DONE] 表示本阶段完成，仍可自主推进时写 [RELAY_CONTINUE]，需要本人决定时写 [RELAY_BLOCKED]。'+
  (stages.length?'后续已批准阶段会单独发来。':'');
}
