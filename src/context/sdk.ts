import {automaticHandoff} from './continuity.js';
import {createHash} from 'node:crypto';
import {fail} from '../core/errors.js';
import {checkExtensions,persist,type RecordJob} from '../state.js';
import {canRollover,completeRollover,handoffText,recordInteractions,shouldRollover} from './index.js';
import {handoffPrompt} from '../runtime/execution.js';

const hash=(data:unknown)=>createHash('sha256').update(JSON.stringify(data)).digest('hex');

// Runner owns the full SDK history. Only project its verified suffix onto the
// stateless Responses request. On retries the transport reuses the frozen body.
export function sdkContext(r:RecordJob){
 let cut=0,prefix='',prompt='',pending:string[]=[];
 return {
  prepare(payload:any){
   checkExtensions(r);
   if(payload.model!==r.model||r.job.effort&&payload.reasoning?.effort!==r.job.effort)
    fail('SDK 请求和确认的模型或推理强度不一致');
   if(payload.store!==false||payload.previous_response_id||payload.conversation||payload.background||
     !Array.isArray(payload.input))fail('SDK 请求必须携带独立历史');
   if(r.job.max_turns&&r.meter.turns>=r.job.max_turns)fail('达到任务轮次预算');
   const items:any[]=payload.input;
   if(cut&&(items.length<cut||hash(items.slice(0,cut))!==prefix))fail('SDK 历史边界已变化，保留检查点');
   const completed=items.slice(cut).filter(x=>x?.type==='function_call_output'&&pending.includes(x.call_id));
   if(pending.length!==completed.length||pending.some(id=>completed.filter(x=>x.call_id===id&&x.output!=null).length!==1))
    fail('SDK 工具回执缺失或重复，禁止重放');
   if(pending.length){
    recordInteractions(r,completed,[]);
    persist(r,undefined,completed.map(x=>({kind:'execution',data:{call_id:x.call_id,result_sha256:hash(x.output)}})));
    pending=[];
   }
   if(shouldRollover(r)&&automaticHandoff(r)){
    if(!canRollover(r)||r.context?.sdkExecution?.state==='started'||r.context?.sdkExecution?.state==='uncertain')
     fail('尚无安全的 SDK 交接边界');
    const handoff=handoffPrompt(n=>handoffText(r,n),[],completed);
    const next=structuredClone(r);
    completeRollover(next,handoff);
    cut=items.length;prefix=hash(items);prompt=handoff;
    next.context!.sdkBoundary={cut,prefix};
    persist(next,undefined,[{kind:'recovery',data:{engine:'sdk',action:'handoff',cut,prefix}}]);
    Object.assign(r,next);
   }
   if(cut)payload.input=[{role:'user',content:prompt},...items.slice(cut)];
  },
  committed(output:any[],usage?:any,effort?:string){
   checkExtensions(r);
   pending=output.filter(x=>x.type==='function_call').map(x=>x.call_id);
   const size=usage?.total_tokens??(usage?.input_tokens+usage?.output_tokens);
   if(Number.isSafeInteger(size)&&size>0)(r.context??={}).tokens=size;
   r.meter.effort=effort;
   recordInteractions(r,[],output);
   r.preview_text=undefined;
   persist(r);
  }
 };
}
