import {siteFlags,sitePolicy,siteMessages} from './site-access.js';
import {enforceCeiling} from '../permissions/assistant.js';
import {config,fail,validate,type Job} from '../task-policy.js';
import {cliOptions,cliSettings,applyNative,effectiveContinuity} from './runtime.js';
import {current} from './records.js';
import {checkText} from '../permissions/material.js';
import {effortSchema,modelSchema} from './fields.js';

export type Values=Record<string,unknown>;
export type Layers=Partial<Record<'template'|'local'|'project'|'assistant',Values>>;
// Pre-binding releases stored an unlabelled project layer in the assistant
// record. Its owner cannot be inferred, even if there is only one project.
export function defaults(data:Layers){
 const {project,...safe}=data;
 return {safe,legacy:!!project&&Object.keys(project).length>0};
}
export function projectKey(assistant:string,id:string){
 // Both identifiers exclude '/', so their ordered pair has a unique key.
 return checkText(assistant)+'/'+checkText(id);
}
export function projectConfig(assistant:string,id:string,version?:number){
 return current<Values>('project_config',projectKey(assistant,id),{},version);
}
export function requireCurrentConfig(assistant:string,snapshot:{version:number,project_id?:string,project_version?:number}){
 if(current<Layers>('config',assistant,{}).version!==snapshot.version)fail('助手配置已变化，请重新预览');
 if(snapshot.project_id&&projectConfig(assistant,snapshot.project_id).version!==snapshot.project_version)
  fail('项目配置已变化，请重新预览');
}
export function merge(layers:Layers,task:Values={},session:Values={}){
 const values:Values={},sources:Record<string,string>={},conflicts:{key:string,from:string,to:string}[]=[];
 for(const [layer,entries] of Object.entries({template:layers.template,local:layers.local,project:layers.project,assistant:layers.assistant,task,session})){
  for(const [key,value] of Object.entries(entries??{})){
   if(value===undefined)continue;
   if(Object.hasOwn(sources,key)&&JSON.stringify(values[key])!==JSON.stringify(value))
    conflicts.push({key,from:sources[key],to:layer});
   sources[key]=layer;
   if(value===null)delete values[key];
   else values[key]=structuredClone(value);
  }
 }
 return {values,sources,conflicts};
}
export function resolveJobConfig(job:Job,provider:string){
 const assistant_id=job.assistant_id??'default';
 const {data,version}=current<Layers>('config',assistant_id,{});
 if(!version&&assistant_id!=='default')fail('助手尚未创建');
 if(job.config_version!==undefined&&job.config_version!==version)fail('助手配置版本已变化，请重新核对任务');
 const project_id=job.project_id??job.bundle;
 const project=project_id?projectConfig(assistant_id,project_id):undefined;
 if(job.project_version!==undefined&&job.project_version!==project?.version)fail('项目配置版本已变化，请重新核对任务');
 const {safe,legacy}=defaults(data);
 if(!Object.hasOwn(config.providers,provider)||!job.approved_providers.includes(provider)||
    (job.provider!=='auto'&&job.provider!==provider))fail('未授权供应商');
 const cfg=config.providers[provider];
 const overrides=cliOptions.parse(job.cli??{});
 if(cfg.backend!=='codex'&&Object.keys(overrides).length)fail('当前 SDK 不支持任务指定的 CLI 设置');
 const {values,sources,conflicts}=merge({...safe,project:project?.data},{...overrides,model:job.model,model_reasoning_effort:job.effort});
 const model=modelSchema.parse(values.model??cfg.model);
 const policy=sitePolicy(provider),allowed=policy?.models;
 if(allowed&&!allowed.includes(model))fail(siteMessages.site_model);
 const effort=effortSchema.optional().parse(values.model_reasoning_effort??cfg.effort);
 if(values.model===undefined)sources.model='provider';
 if(values.model_reasoning_effort===undefined)sources.model_reasoning_effort=effort?'provider':'client';
 if(cfg.backend==='sdk'&&effort&&!['none','minimal','low','medium','high','xhigh','max'].includes(effort))
  fail('SDK 不支持指定的 CLI 推理强度，请重新确认');
 // The version check belongs to this submission. A later follow-up has its own review.
 const {config_version:_,project_version:__,...submitted}=job;
 const resolved={...submitted,model,effort};
 validate(resolved);
 const ceiling=enforceCeiling(resolved,provider);
 const options=cliSettings(values);
 const cli:typeof options=cfg.backend==='codex'?options:{};
 const task={...(job.persistent?{enabled:true,periodic:true}:{}),...job.continuity};
 if(!task.native&&overrides.model_auto_compact_token_limit){
  task.native='custom';task.native_tokens=overrides.model_auto_compact_token_limit;
 }
 if(overrides.model_auto_compact_token_limit_scope)task.native_scope??=overrides.model_auto_compact_token_limit_scope;
 if(overrides.model_post_turn_compact_threshold_percent!==undefined)
  task.native_post_turn_percent??=overrides.model_post_turn_compact_threshold_percent;
 const continuity=effectiveContinuity(provider,cfg.relay_default,policy?.continuity,task,cfg.upstream_gateway);
 if(cfg.backend==='codex'){
  applyNative(cli,sources,continuity,policy?.continuity,task);
 }else if(job.continuity?.native||job.continuity?.native_scope||job.continuity?.native_post_turn_percent!==undefined)
  fail('当前 SDK 不支持 Codex 原生压缩设置');
 const ignored=Object.keys(values).filter(k=>!['model','model_reasoning_effort'].includes(k)&&!Object.hasOwn(cli,k));
 const snapshot={schema:2,version,...siteFlags(cfg),...(legacy?{legacy_project:true}:{}),...(project?{project_id,project_version:project.version}:{}),
  ...(ceiling.version?{ceiling}:{}),provider,backend:cfg.backend,model,effort,cli,ignored,sources,conflicts,
  continuity};
 return {job:resolved,assistant_id,version,snapshot,capacity:cli.model_context_window};
}
