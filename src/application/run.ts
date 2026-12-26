import {largeCapacity} from '../../shared/project-capacity.js';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {z} from 'zod';
import {checkText,fail,inputs,jobInput,validate,config} from '../task-policy.js';
import {destination} from '../config/site-access.js';
import {enforceCeiling} from '../permissions/assistant.js';
import {pendingAutoStart,queueAutoStart} from '../permissions/auto-start.js';
import {projectAlias,workspace,projectFiles,type Workspace} from '../permissions/workspaces.js';
import {reviewItems} from '../permissions/copy-report.js';
import {applyRemembered} from './review-delegation.js';
import {verifyMaskedCapacity} from './copy-review.js';
import {reviewInherited} from '../permissions/bundle.js';
import {manifestOf,previewHash} from '../permissions/copy-filter.js';
import {access} from '../permissions/task.js';
import {copyProgress} from '../permissions/copy-progress.js';
import {store,operationResult} from '../storage/database.js';
import {read,prepareJob} from '../state.js';
import {jobRetry,projectIntent,projectRequest,type Proposal} from './project-intent.js';
import {commitSubmission} from './submissions.js';
import {inheritedFiles,inheritanceProof,markInheritance,validateInheritance} from './collection.js';
import {localWorkspace as saveWorkspace} from './workspaces.js';

const selected=jobInput.shape.selected_files.unwrap().element;
export const runSchema=z.strictObject({
 ...projectRequest,
 mask_sensitive:z.literal(true).optional().describe('按本机授权对动态目录的可识别凭据脱敏，无法处理时仍需本人核对'),
 selected_files:z.array(z.union([selected,z.string().min(1).max(200)])).min(1).max(20000).optional(),
 inherit_from:z.uuid().optional(),classification:z.enum(['sanitized','public','approved-copy']).optional(),
 operation_id:z.string().trim().min(1).max(128).optional(),expected_version:z.literal(0).optional(),
 wait_ms:z.int().min(0).max(30000).default(3500)
});
const domain='intent:run';
type Receipt={job_id:string,operation_id:string,project_proposed?:boolean,auto_start_requested?:boolean,
 project_configured?:boolean,duplicate?:boolean,review_required?:number};
export function prepareRun(input:unknown){
 const {operation_id=randomUUID(),expected_version,wait_ms,...payload}=runSchema.parse(input);
 const lookup=()=>operationResult<Receipt>(store(),domain,operation_id,payload);
 const prior=lookup();
 function replay(receipt:Receipt){
  const current=read(receipt.job_id);
  const proposed=current.status==='awaiting_confirmation'&&!current.job.bundle&&!!current.context?.projectProposal;
  return {...receipt,duplicate:true,project_proposed:proposed,
   review_required:proposed?receipt.review_required:undefined,
   auto_start_requested:current.status==='awaiting_confirmation'&&pendingAutoStart(current.id)};
 }
 if(prior)return replay(prior);
 const {inherit_from,classification,mask_sensitive,...rawValues}=payload;
 if(mask_sensitive&&(!rawValues.bundle||inherit_from||rawValues.selected_files||rawValues.folder))fail('主端代脱敏仅支持已有动态目录的 bundle');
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
   const source=inherit_from?read(inherit_from).job:undefined;
   const bundle=values.bundle??source?.bundle;
   const selected_files=values.selected_files?.map(v=>typeof v==='string'?{file:v}:v);
   if(source){
    const level=access(source);
    if(!level)fail('来源任务没有可继承的项目权限');
    return projectIntent({...values,bundle,selected_files,access:values.access??level,
     ...(!values.preset&&values.compute===undefined&&source.compute?{compute:source.compute}:{}),
     ...(values.network===undefined&&values.public_search===undefined?{public_search:source.network==='public-search'}:{})});
   }
   return projectIntent({...values,bundle,selected_files});
  }
  if(!values.provider||!classification||classification==='approved-copy')
   fail('请传 bundle、inherit_from 或 folder 与 provider。纯文本需 provider 和 classification=public 或 sanitized');
  if(values.preset||values.access||values.selected_files||values.mode||values.public_search||values.network==='public-search'||values.capacity||values.persistent||values.include||values.ignore||values.lock_manifest||values.trust_instructions!==undefined)
   fail('文件权限、持久任务及搜索请使用已授权项目');
  const {provider,approved_providers=[provider],expected_destination,...fields}=values;
  const cfg=config.providers[provider];
  if(!cfg||cfg.backend!=='codex'||approved_providers.length!==1||approved_providers[0]!==provider||
    expected_destination&&expected_destination!==destination(cfg))fail('请使用已授权的单个交互站点');
  const {task,assistant_id,model,effort,role,timeout,max_turns,token_budget}=fields;
  const job=jobInput.parse({...jobRetry(fields),provider,approved_providers,compute:fields.compute,task,assistant_id,model,effort,role,timeout,max_turns,token_reservation:fields.token_reservation,token_budget,classification});
  validate(job);
  return {job,proposal:undefined};
 }
 const {job,proposal}=newTask();
 function waitForReview(suggestion:Proposal,count:number,prior?:Workspace,inherit?:{id:string,reply:number,manifest:string,digest:string}){
  const draft=jobInput.parse({...job,bundle:undefined,selected_files:undefined,project_id:suggestion.bundle});
  enforceCeiling(job,job.provider);
  checkText(draft.task);
  const empty=new Map(),entry=prepareJob(randomUUID(),draft,draft.provider,empty);
  // Publish the unbound proposal only. No file contents, ticket or lease.
  entry.context!.projectProposal=suggestion;
  if(prior)entry.context!.reviewWorkspace={bundle:prior.bundle,version:prior.version,
   access:access(job),search:job.network==='public-search',inherit};
  return commitSubmission<Receipt>(entry,empty,{domain,operation_id,payload},()=>({
   job_id:entry.id,operation_id,project_proposed:true,review_required:count,auto_start_requested:false
  }));
 }
 if(proposal){
  const provider=job.provider,cfg=config.providers[provider];
  if(!cfg||cfg.backend!=='codex')fail('没有已配置的交互站点，请先登记模型站点');
  copyProgress('scan');
  const saved:any=saveWorkspace({
   op:'save',folder:values.folder,bundle:proposal.bundle,provider,assistant_id:job.assistant_id??'default',
   access:proposal.access,mode:values.mode??proposal.mode,
   compute:proposal.compute,persistent_default:values.preset==='all_allow'&&job.persistent!==false||undefined,public_search:proposal.public_search,capacity:proposal.capacity??largeCapacity,file_scope:proposal.selected_files?.map(item=>item.file),
   include_skills:true,trust_instructions:proposal.trust_instructions??true,notes:[],include:proposal.include,lock_manifest:proposal.lock_manifest,ignore:proposal.ignore??'',destination:destination(cfg),
   task:values.task,persistent:job.persistent,retry_mode:values.retry_mode,model:values.model,effort:values.effort,
   role:values.role,timeout:values.timeout,max_turns:values.max_turns,token_reservation:values.token_reservation,token_budget:values.token_budget,
   expected_version:0,operation_id:randomUUID()
  },{domain,operation_id,payload,selected:proposal.selected_files});
  if(saved.review_required)return waitForReview({...proposal,trust_instructions:proposal.trust_instructions??true},saved.review_required);
  if(typeof saved.job_id!=='string')fail('项目已配置，但任务尚未创建，请继续使用同一项目名称');
  copyProgress('snapshot',saved.count,saved.bytes);
  return {...saved,operation_id,project_configured:true,project_proposed:false,
   auto_start_requested:saved.auto_start_requested??(saved.job_id?pendingAutoStart(saved.job_id):false),duplicate:false};
 }
 checkText(job.task);
 enforceCeiling(job,job.provider);
 const job_id=randomUUID();
 const before=job.bundle?workspace(job.bundle):undefined;
 copyProgress('scan');
 const files=inherit_from?inheritedFiles(inherit_from,job):before?projectFiles(before,job,config.providers[job.provider],true):inputs(job);
 if(inherit_from)reviewInherited(files);
 else if(before&&!job.selected_files&&applyRemembered(before,files,mask_sensitive).size)verifyMaskedCapacity(files,before.capacity);
 if(before&&reviewItems(files).length){
  const proof=inherit_from?inheritanceProof(files):undefined;
  const inherit=proof?{id:proof.source_id,reply:proof.source_reply,manifest:proof.source_manifest,
   digest:previewHash(manifestOf(files))}:undefined;
  const {folder,bundle,access,mode,capacity,include,ignore,lock_manifest,compute,public_search,trust_instructions}=before;
  return waitForReview({folder,bundle,access,mode,capacity,include,ignore,lock_manifest,compute,public_search,trust_instructions,
   selected_files:job.selected_files??(proof?.scope?[...files.keys()].map(file=>({file})):undefined)},reviewItems(files).length,before,inherit);
 }
 const entry=prepareJob(job_id,job,job.provider,files);
 if(inherit_from)markInheritance(entry,inherit_from,files);
 try{
  const receipt=commitSubmission(entry,files,{domain,operation_id,payload},(s,created)=>({
   job_id:created.id,operation_id,auto_start_requested:queueAutoStart(s,created,files)
  }),s=>{
    if(before&&workspace(before.bundle,s)?.version!==before.version)fail('准备副本期间项目设置发生变化，请按最新权限重试');
    if(inherit_from)validateInheritance(entry,inherit_from);
  });
  copyProgress('start',files.size,[...files.values()].reduce((t,b)=>t+b.length,0));
  return {...receipt,duplicate:receipt.job_id!==job_id};
 }catch(e){
  const duplicate=lookup();
  if(duplicate)return replay(duplicate);
  throw e;
 }
}
