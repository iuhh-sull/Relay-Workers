import {z} from 'zod';
import {repairShape} from './mcp.js';
import {fieldIssues,reason,WorkerError} from '../core/errors.js';
import {read,UUID} from '../state.js';
import {sitePolicy} from '../config/site-access.js';
import {config,JobPolicyError} from '../task-policy.js';

type Input=Record<string,any>;
const exampleId='00000000-0000-4000-8000-000000000000';
const selectors=['op','action','area','view'];

// Build examples from the registered route, not its failing payload.
// Only selectors that match literal schema choices can influence a value.
// Identifiers, paths, operation keys and free text are always placeholders.
function template(stage:string,args:Input,full:boolean,version?:number){
 const route=repairShape(stage,args,full);
 if(!route)return;
 const {name}=route;
 const schema=z.toJSONSchema(route.schema,{target:'draft-7',io:'input'}) as Input;
 const replace:string[]=[];
 function sample(field:Input,raw:Input,key:string,nested:string):unknown{
  const options=field.oneOf??field.anyOf;
  if(options){
   const branch=options.find((row:Input)=>selectors.some(k=>{
    const selector=row.properties?.[k];
    return selector&&(selector.const!==undefined&&selector.const===raw?.[k]||selector.enum?.includes(raw?.[k]));
   }))??options[0];
   return sample(branch,raw,key,nested);
  }
  if(field.const!==undefined)return field.const;
  if(field.enum)return selectors.includes(key)&&field.enum.includes(raw)?raw:field.enum[0];
  if(field.type==='object'){
   const result:Input={},props=field.properties??{};
   const needed=new Set<string>(field.required??[]);
   for(const tag of selectors)if(props[tag])needed.add(tag);
   function add(...keys:string[]){for(const k of keys)if(props[k])needed.add(k)}
   const op=props.op?.const??(props.op?.enum?.includes(raw?.op)?raw.op:props.op?.default);
   if(props.delivery&&raw?.delivery==='auto')add('delivery');
   if(props.inherit_from||op==='project'){
    if(raw?.inherit_from&&props.inherit_from)add('inherit_from');
    else if(raw?.folder)add('folder','provider');
    else if(props.inherit_from&&raw?.provider&&!raw?.bundle&&['public','sanitized'].includes(raw.classification))
     add('classification','provider');
    else add('bundle');
   }
   if(props.selected_files&&raw?.selected_files)add('selected_files');
   if(props.file_access&&(raw?.file_access||raw?.bundle||raw?.selected_files))
    add('bundle','workspace','tools','file_access');
   if(props.job){
    if(raw?.job_id||raw?.message)add('job_id','message');
    else add('job');
   }
   if(props.message_id&&props.ids&&op!=='jobs'){
    add('job_id');
    if(op==='receipt')add('operation_id');
    if(['edit','remove','clear','reorder'].includes(op))add('operation_id','expected_version');
    if(op==='edit'||op==='remove')add('message_id');
    if(op==='edit')add('message');
    if(op==='reorder')add('ids');
   }
   if(props.values&&props.unset)add('values');
   if(props.temporary)add('job_id');
   if(props.event&&op==='get')add('event');
   if(props.event&&op==='record')add('operation_id','expected_version');
   if(props.action&&props.packages){
    if(raw?.action==='register')add('name','packages','commands');
    if(raw?.action==='install')add('name');
   }
   if(name==='worker_continue'&&raw?.message)add('message');
   for(const k of needed){
    const path=nested?nested+'.'+k:k;
    if(k==='delivery'){result[k]='auto';continue}
    if(k==='workspace'){result[k]='isolated-copy';continue}
    if(k==='classification'){
     result[k]=needed.has('bundle')?'approved-copy':'sanitized';
     continue;
    }
    if(k==='tools'){result[k]=['filesystem'];continue}
    if(k==='values'){result[k]={model:'EXAMPLE_MODEL'};replace.push(path);continue}
    result[k]=sample(props[k],raw?.[k],k,path);
   }
   return result;
  }
  if(field.type==='array')return [sample(field.items,raw?.[0],key,nested+'[0]')];
  replace.push(nested);
  if(field.type==='integer'||field.type==='number')
   return key==='expected_version'?version??0:Math.max(1,field.minimum??0);
  if(field.type==='boolean')return false;
  if(/^(?:job_ids?|ids?|message_id|inherit_from)$/.test(key)&&field.pattern&&field.pattern.includes('[0-9a-f]'))return exampleId;
  if(field.format==='uuid')return exampleId;
  if(key==='provider'||key==='approved_providers')return 'approved_provider';
  if(key==='sha256'||key==='digest')return '0'.repeat(64);
  if(key==='version')return '1.0.0';
  if(key==='name'||key==='commands'||key==='packages')return 'example';
  if(key==='bundle')return 'approved_bundle';
  if(key==='file')return 'example.txt';
  return 'EXAMPLE_'+key.toUpperCase();
 }
 const example=sample(schema,route.input,'','');
 return {name,arguments:example,replace_fields:replace};
}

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
 if(['worker_spawn','worker_project','worker_run','worker_batch','worker_health','worker_enqueue','worker_discover'].includes(stage)){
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
 if(bad||policy||version||error instanceof WorkerError&&
    /bundle|folder|approved_providers|public_search|provider|classification|文件权限|调度参数|操作编号|参数不|任务与消息|需提供组件/.test(message)){
  try{
   const correction=template(stage,args,full,typeof data.current_event==='number'?data.current_event:undefined);
   if(correction){
    data.correction=correction;
    data.retry_hint+=' correction 为调用示例。填写 replace_fields 中的占位项，保留原有文件范围，执行前核对回执。';
   }
  }catch{/* Preserve the original failure if a future route cannot be represented. */}
 }
 return {isError:true,content:[{type:'text' as const,text:JSON.stringify(data)}]};
}
