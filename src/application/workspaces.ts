import {commandProfile} from '../../shared/compute.js';
import {manifestOf,previewHash,verifyPins} from '../permissions/copy-filter.js';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {config,fail,jobInput,safeName,validate} from '../task-policy.js';
import {projectId} from '../config/fields.js';
import {destination} from '../config/site-access.js';
import {syncRegisteredSites} from '../config/registered.js';
import {current} from '../config/records.js';
import {rehearsal} from '../core/variant.js';
import {allWorkspaces,fileScopeIssue,inboxBundles,projectAlias,projectOptions,projectTools,lookupWorkspace,
 workspace,workspaceSchema,writeWorkspace,workspaceIssue,workspaceDomain as domain,type Workspace} from '../permissions/workspaces.js';
import {enforceCeiling} from '../permissions/assistant.js';
import {pendingAutoStart,requestAutoStart} from '../permissions/auto-start.js';
import {readProjectSource} from '../permissions/project-source.js';
import {once,operationResult,store,transaction,type Store} from '../storage/database.js';
import {read,prepareJob} from '../state.js';
import {commitSubmission} from './submissions.js';
import {canBindDraft,commitDraft} from './draft-bundle.js';
import {jobRetry,pendingProposal,projectJob,projectRequest} from './project-intent.js';
import {pickFolder} from './storage.js';

const source={
 folder:workspaceSchema.shape.folder,bundle:projectId.optional(),
 file_scope:workspaceSchema.shape.file_scope.nullable(),
 include:projectOptions.include,notes:projectOptions.notes,ignore:projectOptions.ignore,capacity:projectOptions.capacity,
 include_skills:projectOptions.include_skills,trust_instructions:projectOptions.trust_instructions
};
const change={expected_version:z.int().nonnegative(),operation_id:z.uuid()};
const start={persistent:jobInput.shape.persistent,retry_mode:projectRequest.retry_mode,model:jobInput.shape.model,effort:jobInput.shape.effort,
 role:jobInput.shape.role,timeout:jobInput.shape.timeout,max_turns:jobInput.shape.max_turns,
 token_budget:jobInput.shape.token_budget.optional(),task:jobInput.shape.task.optional(),draft:z.strictObject({
 job_id:z.uuid(),revision:z.int().positive(),expected_version:z.int().positive()
}).optional()};
const request=z.discriminatedUnion('op',[
 z.strictObject({op:z.literal('list')}),z.strictObject({op:z.literal('pick')}),
 z.strictObject({op:z.literal('preview'),...source,workspace_cli:z.boolean().optional(),mode:projectOptions.mode.optional()}),
 z.strictObject({op:z.literal('resolve'),folder:source.folder,bundle:source.bundle}),
 z.strictObject({op:z.literal('revoke'),bundle:projectId,...change}),
 z.strictObject({op:z.literal('use'),bundle:projectId,...change,...start}),
 z.strictObject({op:z.literal('save'),...source,...projectOptions,...change,...start,
  preview_sha256:z.string().regex(/^[0-9a-f]{64}$/).optional(),destination:workspaceSchema.shape.destination,identity:workspaceSchema.shape.identity.optional()})
]);
const alias=(q:{bundle?:string,folder:string})=>safeName(q.bundle??projectAlias(path.resolve(q.folder)));
function sites(){
 return Object.entries(config.providers).filter(([,p])=>p.backend==='codex')
  .map(([provider,p])=>({provider,host:new URL(p.baseURL).host,destination:destination(p)}));
}
function requireSite(w:Pick<Workspace,'provider'|'destination'|'assistant_id'>){
 if(!sites().some(p=>p.provider===w.provider&&p.destination===w.destination))fail('站点绑定已变化，请重新核对项目设置');
 if(w.assistant_id!=='default'&&!current('config',w.assistant_id,{}).version)fail('未找到助手');
}
function existing(bundle:string,version:number){
 const w=workspace(bundle);
 if(!w||w.version!==version)fail('项目设置已变化，请刷新后再试');
 return w;
}
export function localWorkspace(input:unknown,run?:{domain:string,operation_id:string,payload:unknown,selected?:Array<{file:string,sha256?:string}>}){
 if(rehearsal)fail('本机演练不导入项目目录');
 const q=request.parse(input);
 if(q.op==='list')return {items:allWorkspaces().map(w=>({...w,files_only:!!w.file_scope})),bundles:inboxBundles(),sites:sites(),can_pick:process.platform==='win32'};
 if(q.op==='pick')return pickFolder(false);
 if(q.op==='resolve'){
  const bundle=alias(q),record=lookupWorkspace(bundle);
  return {bundle,version:record?.version??0,revoked:!!record&&'revoked' in record,active:!!record&&!('revoked' in record)};
 }
 if(q.op==='preview'){
  const bundle=alias(q),prior=lookupWorkspace(bundle),version=prior?.version??0;
  const scope=q.file_scope===undefined&&prior&&!('revoked' in prior)?prior.file_scope:q.file_scope;
  const {files,bytes,skipped,restricted,warnings,warning_count,identity,notes,note_count,ignore}=readProjectSource(q.folder,
   {...q,excludePrivate:q.mode!==undefined&&q.mode!=='confirm',selected:scope?.map(file=>({file})),preview:true});
  const manifest=manifestOf(files);
  return {bundle,version,identity,manifest,preview_sha256:previewHash(manifest),count:files.size,bytes,skipped,restricted,warnings,warning_count,notes,note_count,suggestions:ignore,files:[...files.keys()]};
 }
 const {operation_id,expected_version}=q;
 const previous=operationResult(store(),domain,operation_id,q);
 if(previous)return previous;
 if(q.op==='revoke')return transaction(s=>once(s,domain,operation_id,q,()=>{
  const {bundle}=existing(q.bundle,expected_version),version=expected_version+1;
  writeWorkspace(s,{bundle,version,revoked:true},expected_version);
  return {ok:true,bundle,version};
 }));
 if(q.task&&q.draft||q.op==='use'&&!q.task&&!q.draft)fail('请填写新任务，或选择一份未绑定的草稿');
 const source=q.op==='save'?q:existing(q.bundle,expected_version);
 requireSite(source);
 const {folder,assistant_id,provider,access,mode,ignore,capacity,destination:target}=source;
 const trust_instructions=source.trust_instructions===true;
 const notes=trust_instructions?[]:source.notes;
 const bundle=alias(source);
 const draft=q.draft&&read(q.draft.job_id);
 if(draft&&(!canBindDraft(draft)||draft.provider!==provider||(draft.assistant_id??'default')!==assistant_id||
    draft.context?.destination!==target||draft.job.project_id&&draft.job.project_id!==bundle))
  fail('草稿与项目、助手或站点不匹配，请重新核对');
 // Older grants did not include hidden project skill directories.
 const prior=q.op==='save'?lookupWorkspace(bundle):undefined;
 if(q.op==='save'&&(prior?.version??0)!==expected_version)fail('项目设置已变化，请刷新后再试');
 const retained=prior&&!('revoked' in prior)&&prior.version===expected_version?prior:undefined;
 const include_skills=source.include_skills??retained?.include_skills??(q.op==='save'&&!expected_version);
 // Only a local settings change can remove an existing scope. A proposal's
 // hashes pin the first import, while subsequent jobs read the saved names.
 const proposed=run?.selected??(draft&&pendingProposal(draft)?.selected_files);
 const scope=source.file_scope===undefined?retained?.file_scope:source.file_scope??undefined;
 let file_scope=q.op==='save'&&proposed?proposed.map(item=>item.file):scope;
 const selected_files=proposed??file_scope?.map(file=>({file}));
 const conflict=fileScopeIssue(scope,selected_files);
 if(conflict)fail(conflict);
 const include=source.include??retained?.include;
 const lock_manifest=source.lock_manifest??retained?.lock_manifest;
 const chosen=source.compute??retained?.compute;
 const compute=chosen&&commandProfile(chosen,access==='exec'&&mode!=='commands');
 const workspace_cli=access==='exec'&&mode!=='commands'&&!!compute?.workspace_cli;
 const {files,identity,bytes,skipped,rules_sha256}=readProjectSource(folder,
  {include,workspace_cli,rules_sha256:q.op==='use'&&'rules_sha256' in source?source.rules_sha256:undefined,excludePrivate:!!run||mode!=='confirm',expectedIdentity:source.identity,notes,ignore,capacity,include_skills,trust_instructions,selected:selected_files});
 if(!files.size)fail('没有可导入的文件，请检查忽略规则或选择其他目录');
 const manifest=lock_manifest||q.op==='save'&&q.preview_sha256?manifestOf(files):undefined;
 if(q.op==='save'&&q.preview_sha256&&previewHash(manifest!)!==q.preview_sha256)
  fail('文件与预览不一致，请重新预览后导入');
 if(q.op==='use'&&'pins' in source)verifyPins(source.pins,files,!!proposed);
 if(lock_manifest)file_scope=[...files.keys()];
 const version=expected_version+Number(q.op==='save');
 const w=workspaceSchema.parse({folder:path.resolve(folder),bundle,assistant_id,provider,destination:target,file_scope,include:include||undefined,
  rules_sha256:file_scope?undefined:rules_sha256,lock_manifest,pins:lock_manifest?manifest:undefined,
  identity,access,mode,compute,persistent_default:access==='exec'&&mode==='auto'?(source.persistent_default??retained?.persistent_default):false,public_search:source.public_search??(retained?.assistant_id===assistant_id&&retained?.provider===provider&&
   retained?.destination===target&&retained?.public_search===true),notes,ignore,capacity,include_skills,trust_instructions,
  version,updated:Date.now(),count:files.size,bytes});
 const receipt={ok:true,bundle,version,manifest_sha256:manifest?previewHash(manifest):undefined,count:files.size,bytes,skipped,warning_count:files.copy_report?.warning_count??0};
 const approval=(s:Store)=>{
  // A site may have been edited while the scan ran on the disk worker.
  syncRegisteredSites();
  requireSite(w);
  if(q.op==='save')writeWorkspace(s,w,expected_version);
  else existing(bundle,version);
 };
 const operation=run??{domain,operation_id,payload:q};
 if(draft&&q.draft){
  if(draft.job.role==='reviewer'&&access!=='read')fail('审查员仅可只读');
  if(draft.job.fallback||draft.job.approved_providers.length!==1)
   fail('工作区仅支持单站点任务');
  const tools=projectTools(access,mode,w.public_search===true);
  const keepReview=!(q.op==='save'&&mode==='auto')&&draft.job.command_review;
  const job=jobInput.parse({...draft.job,...jobRetry(q,draft.job.continuity),...tools,persistent:draft.job.persistent??(access==='exec'&&mode==='auto'&&w.persistent_default||undefined),compute:w.compute,bundle,classification:'approved-copy',provider,selected_files,
   command_review:access==='exec'&&(keepReview||tools.command_review)||undefined});
  validate(job);
  const issue=workspaceIssue(w,job,config.providers[provider]);
  if(issue)fail(issue);
  const result=commitDraft(draft,q.draft,job,files,operation,(s,next)=>{
   approval(s);
   return {...receipt,operation_id,job_id:next.id,revision:next.revision,event:next.event};
  },version);
  const auto_start_requested=requestAutoStart(read(draft.id),files)||pendingAutoStart(draft.id);
  return {...result,auto_start_requested};
 }
 const job=projectJob(w,{selected_files,task:q.task??'检查项目权限',persistent:q.persistent,retry_mode:q.retry_mode,model:q.model,effort:q.effort,
  role:q.role,timeout:q.timeout,max_turns:q.max_turns,token_budget:q.token_budget});
 enforceCeiling(job,provider);
 if(!q.task)return transaction(s=>once(s,domain,operation_id,q,()=>{
  approval(s);
  return receipt;
 }));
 const entry=prepareJob(randomUUID(),job,provider,files,undefined,undefined,version);
 const result=commitSubmission(entry,files,operation,()=>({...receipt,operation_id:operation.operation_id,job_id:entry.id,revision:entry.revision,event:1,...(run?{project_configured:true,project_proposed:false}:{})}),approval);
 const auto_start_requested=result.job_id===entry.id&&requestAutoStart(read(entry.id),files)||pendingAutoStart(result.job_id);
 return {...result,auto_start_requested};
}
