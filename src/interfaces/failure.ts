import {z} from 'zod';
import {fieldIssues,reason,WorkerError} from '../core/errors.js';
import {read,UUID} from '../state.js';
import {sitePolicy} from '../config/site-access.js';
import {config,JobPolicyError} from '../task-policy.js';

export function toolFailure(stage:string,args:any,error:unknown,full=true){
 const message=reason(error),bad=error instanceof z.ZodError,policy=error instanceof JobPolicyError;
 const issues=policy?error.issues:bad?fieldIssues(error):undefined;
 const version=/版本|expected_version|任务已变化/.test(message)||issues?.some(i=>i.path.includes('expected_version'));
 const code=version?'VERSION':policy?'INVALID_TASK_POLICY':bad?'INVALID_ARGUMENTS':error instanceof WorkerError?'TASK_ERROR':'INTERNAL';
 const data:Record<string,unknown>={code,stage,message,issues,retry_hint:version?'核对当前任务和回执，用最新版本提交新的操作。':
   policy?'按 issues.fields 确认冲突字段，并按 issues.allowed 选择合法组合。':
   bad?'按 issues 中的路径和约束更正参数，未知执行结果先查回执。':full?'核对 worker_status、worker_diagnostics 或 worker_health。操作结果未知时不要重复提交。':'使用 worker_inspect 查看 status 或 diagnostics，或用 worker_discover 查看 health。未知结果先核对回执。'};
 if(version&&typeof args?.job_id==='string'&&UUID.test(args.job_id)){
  try{const r=read(args.job_id);data.current_event=r.event;data.status=r.status}catch{/* no available task */}
 }
 if(['worker_spawn','worker_project','worker_batch','worker_health','worker_enqueue','worker_discover'].includes(stage)){
  const jobs=Array.isArray(args?.jobs)?args.jobs.slice(0,10):[args?.job??args];
  if(jobs.some((j:any)=>[j?.provider,...(Array.isArray(j?.approved_providers)?j.approved_providers:[])]
   .some(k=>typeof k==='string'&&k!=='auto'&&!Object.hasOwn(config.providers,k))))
   {
    data.available_providers=Object.keys(config.providers);
    data.retry_hint=Object.keys(config.providers).length?'请从 available_providers 选择本人已授权的站点，核对 provider 和 approved_providers，不自动切换站点。':'尚未配置站点。请本人在工作台登记站点和模型。';
   }
 }
 if(stage==='worker_spawn'||stage==='worker_project'||stage==='worker_batch'||stage==='worker_enqueue'&&args?.job){
  data.roles=Object.keys(config.roles);
  const jobs=Array.isArray(args?.jobs)?args.jobs.slice(0,10):[args?.job??args];
  data.providers=Object.entries(config.providers).filter(([k])=>jobs.some((j:any)=>
   j?.provider===k||Array.isArray(j?.approved_providers)&&j.approved_providers.includes(k))).map(([id,p])=>{
   try{const s=sitePolicy(id);return {id,default_model:p.model,allowed_models:s?.models,paused:!!s?.paused}}
   catch{return {id,unavailable:true}}
  });
 }
 return {isError:true,content:[{type:'text' as const,text:JSON.stringify(data)}]};
}
