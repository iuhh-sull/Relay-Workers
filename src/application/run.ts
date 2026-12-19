import {largeCapacity} from '../../shared/project-capacity.js';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {z} from 'zod';
import {checkText,fail,inputs,jobInput,validate,config} from '../task-policy.js';
import {destination} from '../config/site-access.js';
import {enforceCeiling} from '../permissions/assistant.js';
import {pendingAutoStart,requestAutoStart} from '../permissions/auto-start.js';
import {projectAlias,workspace} from '../permissions/workspaces.js';
import {copyProgress} from '../permissions/copy-progress.js';
import {store,operationResult} from '../storage/database.js';
import {read,prepareJob} from '../state.js';
import {jobRetry,projectIntent,projectRequest} from './project-intent.js';
import {commitSubmission} from './submissions.js';
import {inheritedFiles,markInheritance} from './collection.js';
import {localWorkspace as saveWorkspace} from './workspaces.js';

const selected=jobInput.shape.selected_files.unwrap().element;
export const runSchema=z.strictObject({
 ...projectRequest,
 selected_files:z.array(z.union([selected,z.string().min(1).max(200)])).min(1).max(20000).optional(),
 inherit_from:z.uuid().optional(),classification:z.enum(['sanitized','public','approved-copy']).optional(),
 operation_id:z.string().trim().min(1).max(128).optional(),expected_version:z.literal(0).optional(),
 wait_ms:z.int().min(0).max(30000).default(3500)
});
const domain='intent:run';
type Receipt={job_id:string,operation_id:string,project_proposed?:boolean,auto_start_requested?:boolean,
 project_configured?:boolean,duplicate?:boolean};
export function prepareRun(input:unknown){
 const {operation_id=randomUUID(),expected_version,wait_ms,...payload}=runSchema.parse(input);
 const lookup=()=>operationResult<Receipt>(store(),domain,operation_id,payload);
 const prior=lookup();
 if(prior)return {...prior,duplicate:true};
 const {inherit_from,classification,...rawValues}=payload;
 const bundleHint=rawValues.bundle??(rawValues.folder?projectAlias(path.resolve(rawValues.folder)):undefined);
 const known=bundleHint?workspace(bundleHint):undefined;
 const sites=Object.keys(config.providers).filter(name=>config.providers[name].backend==='codex');
 if(rawValues.folder&&!known&&!rawValues.provider&&!rawValues.approved_providers?.length&&sites.length>1)
  fail('有多个交互站点，请主端根据授权指定 provider');
 const values=rawValues.folder&&!rawValues.provider?
  {...rawValues,provider:known?.provider??rawValues.approved_providers?.[0]??sites[0]}:
  rawValues;
 const project=!!(values.folder||values.bundle||inherit_from);
 function newTask(){
  if(project){
   if(classification&&classification!=='approved-copy')fail('项目任务请省略 classification 或使用 approved-copy');
   if(inherit_from&&values.folder)fail('继承副本时请省略 folder');
   const bundle=values.bundle??(inherit_from?read(inherit_from).job.bundle:undefined);
   const selected_files=values.selected_files?.map(v=>typeof v==='string'?{file:v}:v);
   return projectIntent({...values,bundle,selected_files});
  }
  if(!values.provider||!classification||classification==='approved-copy')
   fail('请传 bundle、inherit_from 或 folder 与 provider。纯文本需 provider 和 classification=public 或 sanitized');
  if(values.preset||values.access||values.selected_files||values.mode||values.public_search||values.network==='public-search'||values.capacity||values.persistent||values.include||values.ignore||values.lock_manifest)
   fail('文件权限、持久任务及搜索请使用已授权项目');
  const {provider,approved_providers=[provider],expected_destination,...fields}=values;
  const cfg=config.providers[provider];
  if(!cfg||cfg.backend!=='codex'||approved_providers.length!==1||approved_providers[0]!==provider||
    expected_destination&&expected_destination!==destination(cfg))fail('请使用已授权的单个交互站点');
  const {task,assistant_id,model,effort,role,timeout,max_turns,token_budget}=fields;
  const job=jobInput.parse({...jobRetry(fields),provider,approved_providers,compute:fields.compute,task,assistant_id,model,effort,role,timeout,max_turns,token_budget,classification});
  validate(job);
  return {job,proposal:undefined};
 }
 const {job,proposal}=newTask();
 if(proposal){
  const provider=job.provider,cfg=config.providers[provider];
  if(!cfg||cfg.backend!=='codex')fail('没有已配置的交互站点，请先登记模型站点');
  copyProgress('scan');
  const saved:any=saveWorkspace({
   op:'save',folder:values.folder,bundle:proposal.bundle,provider,assistant_id:job.assistant_id??'default',
   access:proposal.access,mode:values.mode??proposal.mode,
   compute:proposal.compute,persistent_default:values.preset==='all_allow'&&job.persistent!==false||undefined,public_search:proposal.public_search,capacity:proposal.capacity??largeCapacity,file_scope:proposal.selected_files?.map(item=>item.file),
   include_skills:true,trust_instructions:true,notes:[],include:proposal.include,lock_manifest:proposal.lock_manifest,ignore:proposal.ignore??'',destination:destination(cfg),
   task:values.task,persistent:job.persistent,retry_mode:values.retry_mode,model:values.model,effort:values.effort,
   role:values.role,timeout:values.timeout,max_turns:values.max_turns,token_budget:values.token_budget,
   expected_version:0,operation_id:randomUUID()
  },{domain,operation_id,payload,selected:proposal.selected_files});
  if(typeof saved.job_id!=='string')fail('项目已配置，但任务尚未创建，请继续使用同一项目名称');
  copyProgress('snapshot',saved.count,saved.bytes);
  return {...saved,operation_id,project_configured:true,project_proposed:false,
   auto_start_requested:saved.auto_start_requested??(saved.job_id?pendingAutoStart(saved.job_id):false),duplicate:false};
 }
 checkText(job.task);
 enforceCeiling(job,job.provider);
 const job_id=randomUUID(),receipt:Receipt={job_id,operation_id};
 const before=job.bundle?workspace(job.bundle):undefined;
 copyProgress('scan');
 const files=inherit_from?inheritedFiles(inherit_from,job):inputs(job);
 const entry=prepareJob(job_id,job,job.provider,files);
 if(inherit_from)markInheritance(entry,inherit_from,files);
 try{
  commitSubmission(entry,files,{domain,operation_id,payload},()=>receipt,s=>{
    if(before&&workspace(before.bundle,s)?.version!==before.version)fail('准备副本期间项目设置发生变化，请按最新权限重试');
    if(inherit_from){
     const original=read(inherit_from),proof=entry.context!.inheritance;
     if(original.reply!==proof.source_reply||original.result?.manifest_sha256!==proof.source_manifest||
        !['answered','sleeping','completed'].includes(original.status))fail('继承来源已变化，请核对最新答复');
    }
  });
 }catch(e){
  const duplicate=lookup();
  if(duplicate)return {...duplicate,duplicate:true};
  throw e;
 }
 const auto_start_requested=requestAutoStart(read(job_id),files);
 copyProgress('start',files.size,[...files.values()].reduce((t,b)=>t+b.length,0));
 return {...receipt,auto_start_requested,duplicate:false};
}
