import {ceilings} from '../permissions/assistant.js';
import {z} from 'zod';
import {isDeepStrictEqual} from 'node:util';
import {fail} from '../task-policy.js';
import {catalog,cliVersion,runtimeKeys,validated} from './catalog.js';
import {base,assistantId,change,current,records} from './records.js';
import {defaults,merge,projectConfig,projectKey,type Layers,type Values} from './snapshot.js';
import {projectId} from './fields.js';

const input=z.strictObject({...base,
 op:z.enum(['list','create','catalog','get','preview','set','history','diff','export','import','copy','rollback','projects']).default('get'),
 layer:z.enum(['template','local','project','assistant']).default('assistant'),
 values:z.record(z.string(),z.unknown()).optional(),unset:z.array(z.string()).optional(),
 version:z.int().nonnegative().optional(),fromVersion:z.int().nonnegative().optional(),
 project_id:projectId.optional(),project_version:z.int().nonnegative().optional(),
 expectedProjectVersion:z.int().nonnegative().optional(),
 from:assistantId.optional(),cliVersion:z.string().optional(),
 detail:z.enum(['summary','full']).optional(),only_active:z.boolean().optional(),
 query:z.string().min(1).max(128).optional(),offset:z.int().nonnegative().optional(),limit:z.int().min(1).max(200).optional()
});
function diff(left:Values,right:Values){
 return [...new Set([...Object.keys(left),...Object.keys(right)])].filter(k=>!isDeepStrictEqual(left[k],right[k]))
  .map(key=>({key,before:left[key]??null,after:right[key]??null,
   effect:runtimeKeys.includes(key)?'新任务读取，已有任务不变':'仅保存，没有运行时装配'}));
}
function projection(assistant_id:string,version:number,data:Layers,project?:Values){
 const {safe,legacy}=defaults(data);
 const merged=merge({...safe,project});
 const unavailable=Object.keys(merged.values).filter(k=>!runtimeKeys.includes(k));
 const runtime=Object.fromEntries(Object.entries(merged.values).filter(([k])=>runtimeKeys.includes(k)));
 return {assistant_id,version,...(legacy?{legacy_project:true}:{}),...merged,runtime,unavailable,
  reason:unavailable.length?'未接入项只保存预览，CLI 专属项不传入 SDK，渠道与权限由启动策略单独约束':undefined,
  effort:{configured:runtime.model_reasoning_effort??null,cli:null,sent:null,reported:null,status:'等待任务回执'}};
}

// Projects have their own revision chain. Neither copying nor rolling back
// the assistant can bring another project's choices into this scope.
function scopedConfig(v:z.infer<typeof input>,local:boolean){
 const {assistant_id,project_id:id,op}=v;
 if(!id)fail('请指定本地项目编号，项目配置仅用于该编号');
 const project_id=id,owner=projectKey(assistant_id,id);
 if(!local&&op!=='get')fail('项目配置需要在本机工作台管理');
 const base=(version?:number)=>{
  const r=current<Layers>('config',assistant_id,{},version);
  if(!r.version&&assistant_id!=='default')fail('助手尚未创建');
  return r;
 };
 const read=(version?:number)=>projectConfig(assistant_id,project_id,version);
 const view=(r:ReturnType<typeof base>,data:Values,project_version:number)=>({
  ...projection(assistant_id,r.version,r.data,data),project_id,project_version,project_values:data
 });
 if(op==='get'){
  const r=base(v.version),project=read(v.project_version);
  const setting=view(r,project.data,project.version);
  if(local)return setting;
  return {assistant_id,version:r.version,project_id,project_version:project.version,runtime:setting.runtime};
 }
 if(op==='history'){
  return {assistant_id,project_id,history:records<Values>('project_config',owner).map(({at,version,op})=>({at,version,op}))};
 }
 if(v.layer!=='project'||!['preview','set','rollback'].includes(op))fail('请使用项目层单独操作项目配置');
 const next=(prior:Values)=>{
  if(v.project_version!==undefined){
   if(op!=='rollback'&&op!=='preview'||v.values||v.unset)fail('请单独选择项目回滚版本');
   return validated(read(v.project_version).data);
  }
  if(op==='rollback'||!v.values&&!v.unset)fail('缺少项目配置或项目历史版本');
  const data={...prior,...v.values};
  for(const key of v.unset??[])delete data[key];
  return validated(data);
 };
 if(op==='preview'){
  const r=base(),prior=read(),data=next(prior.data);
  const before=view(r,prior.data,prior.version),after=view(r,data,prior.version);
  return {...after,changes:diff(before.values,after.values),layer_changes:diff(prior.data,data)};
 }
 if(v.expectedVersion===undefined||v.expectedProjectVersion===undefined)fail('请预览后核对助手版本和项目版本');
 const request={...v,baseVersion:v.expectedVersion,assistant_id:owner,expectedVersion:v.expectedProjectVersion};
 return change<Values,ReturnType<typeof view>>('project_config',request,{},true,prior=>{
  const r=base();
  if(r.version!==v.expectedVersion)fail('助手配置版本已变化，请重新预览');
  const data=next(prior.data);
  return {data,result:view(r,data,prior.version+1)};
 });
}
function service(request:unknown,local:boolean){
 const v=input.parse(request),{op,assistant_id,layer}=v;
 if(v.project_id||layer==='project'||v.project_version!==undefined||v.expectedProjectVersion!==undefined)return scopedConfig(v,local);
 if(op==='projects'){
  if(!local)fail('项目清单仅在本机工作台可用');
  const prefix=assistant_id+'/';
  const projects=records<Values>('project_config').filter(r=>r.assistant_id.startsWith(prefix))
   .map(r=>({project_id:r.assistant_id.slice(prefix.length),project_version:r.version,at:r.at,fields:Object.keys(r.data).length}));
  const r=current<Layers>('config',assistant_id,{});
  return {assistant_id,version:r.version,projects,legacy_values:defaults(r.data).legacy?r.data.project:undefined};
 }
 if(op==='catalog')return catalog(local?undefined:{
  detail:v.detail,only_active:v.only_active,query:v.query,offset:v.offset,limit:v.limit
 });
 if(op==='list'){
  const assistants=records<Layers>('config').map(({assistant_id,version,at,data})=>{
   const {model,model_reasoning_effort:effort}=merge(defaults(data).safe).values;
   return {assistant_id,version,at,model,effort};
  });
  if(!assistants.some(a=>a.assistant_id==='default'))assistants.unshift({assistant_id:'default',version:0,at:0,model:undefined,effort:undefined});
  const caps=ceilings();
  return {assistants:assistants.map(a=>({...a,ceiling:caps.get(a.assistant_id)}))};
 }
 if(op==='history')return {assistant_id,history:records<Layers>('config',assistant_id).map(({version,at,op})=>({version,at,op}))};
 const read=(version?:number)=>current<Layers>('config',assistant_id,{},version);
 if(['get','export','diff'].includes(op)){
  const {data,version}=read(v.version);
  const view=projection(assistant_id,version,data);
  if(op==='diff')return {assistant_id,version,changes:diff(merge(defaults(read(v.fromVersion??Math.max(0,version-1)).data).safe).values,view.values)};
  if(op==='export'){
   // Only portable scalar settings may leave the encrypted store.
   const portable=[...runtimeKeys,'model_context_window','model_auto_compact_token_limit','model_reasoning_summary',
    'model_verbosity','plan_mode_reasoning_effort','project_doc_max_bytes','tool_output_token_limit'];
   const values=Object.fromEntries(Object.entries(view.values).filter(([k])=>portable.includes(k)));
   return {cliVersion,values,omitted:Object.keys(view.values).filter(k=>!portable.includes(k))};
  }
  return view;
 }
 if(layer!=='assistant'&&!local)fail('本机与项目来源需要在本机批准');
 function next(data:Layers):Layers{
  if(op==='rollback'){
   if(v.version===undefined)fail('请选择回滚版本');
   const prior=read(v.version).data;
   return local?prior:{...data,assistant:prior.assistant??{}};
  }
  if(op==='copy'){
   if(!v.from)fail('请选择来源助手');
   const source=current<Layers>('config',v.from,{},v.version);
   if(!source.version)fail('来源助手不存在');
   return {...data,assistant:validated(merge(defaults(source.data).safe).values)};
  }
  if(op==='import'&&v.cliVersion!==undefined&&v.cliVersion!==cliVersion)fail('请先核对 CLI 规范差异');
  if(!v.values&&!v.unset&&op!=='create')fail('缺少配置项');
  const values={...(op==='import'?{}:data[layer]),...v.values};
  for(const key of v.unset??[])delete values[key];
  return {...data,[layer]:validated(values)};
 }
 if(op==='preview'){
  const {data,version}=read(),after=projection(assistant_id,version,next(data));
  return {...after,changes:diff(merge(defaults(data).safe).values,after.values)};
 }
 return change<Layers,ReturnType<typeof projection>>('config',v,{},local,prior=>{
  if(op==='create'&&prior.version)fail('助手已存在');
  const data=next(prior.data);
  return {data,result:projection(assistant_id,prior.version+1,data)};
 });
}
export const configAction=(request:unknown)=>service(request,false);
export const localConfigAction=(request:unknown)=>service(request,true);

// Reuse the service's field validators when describing public MCP operations.
export {input as configInput};
