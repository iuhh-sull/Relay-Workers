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
import {canRetainWriteback} from '../permissions/writeback.js';
import {access as jobAccess} from '../permissions/task.js';
import {accessLevels,allWorkspaces,fileScopeIssue,inboxBundles,projectAlias,projectOptions,projectTools,lookupWorkspace,
 workspace,workspaceSchema,writeWorkspace,workspaceIssue,workspaceDomain as domain,type Workspace} from '../permissions/workspaces.js';
import {enforceCeiling} from '../permissions/assistant.js';
import {queueAutoStart} from '../permissions/auto-start.js';
import {readProjectSource} from '../permissions/project-source.js';
import {reviewInherited} from '../permissions/bundle.js';
import {emptyStats} from '../permissions/scan-index.js';
import {inheritedFiles,markInheritance,workspaceWriteback} from './collection.js';
import {once,operationResult,store,transaction,type Store} from '../storage/database.js';
import {read,prepareJob} from '../state.js';
import {commitSubmission} from './submissions.js';
import {canBindDraft,commitDraft} from './draft-bundle.js';
import {jobRetry,pendingProposal,projectJob,projectRequest} from './project-intent.js';
import {pickFolder} from './storage.js';
import {verifyMaskedCapacity,splitReview,reviewCopy,skipKey,skipDigest} from './copy-review.js';
import {contentHash} from '../permissions/file-content.js';
import {setLocal} from '../permissions/live-tools.js';
import {applyRemembered,rememberMasked,canDelegateMask,grantMaskedReview} from './review-delegation.js';
import {reviewItems} from '../permissions/copy-report.js';

const source={
 folder:workspaceSchema.shape.folder,bundle:projectId.optional(),
 file_scope:workspaceSchema.shape.file_scope.nullable(),
 include:projectOptions.include,notes:projectOptions.notes,ignore:projectOptions.ignore,capacity:projectOptions.capacity,
 include_skills:projectOptions.include_skills,trust_instructions:projectOptions.trust_instructions
};
const change={expected_version:z.int().nonnegative(),operation_id:z.uuid()};
const start={persistent:jobInput.shape.persistent,retry_mode:projectRequest.retry_mode,model:jobInput.shape.model,effort:jobInput.shape.effort,
 role:jobInput.shape.role,timeout:jobInput.shape.timeout,max_turns:jobInput.shape.max_turns,
 token_reservation:jobInput.shape.token_reservation,token_budget:jobInput.shape.token_budget.optional(),task:jobInput.shape.task.optional(),draft:z.strictObject({
 job_id:z.uuid(),revision:z.int().positive(),expected_version:z.int().positive()
}).optional()};
const request=z.discriminatedUnion('op',[
 z.strictObject({op:z.literal('list')}),z.strictObject({op:z.literal('pick')}),
 z.strictObject({op:z.literal('preview'),...source,workspace_cli:z.boolean().optional(),mode:projectOptions.mode.optional()}),
 z.strictObject({op:z.literal('resolve'),folder:source.folder,bundle:source.bundle}),
 z.strictObject({op:z.literal('revoke'),bundle:projectId,...change}),
 z.strictObject({op:z.literal('use'),bundle:projectId,...change,...start}),
 z.strictObject({op:z.literal('save'),...source,...projectOptions,...change,...start,delegate_mask:z.boolean().optional(),
  writeback:z.union([
   z.strictObject({when:z.enum(['review','answer','command']),expected_version:z.int().nonnegative().optional()}),
   z.strictObject({expected_version:z.int().nonnegative()})
  ]).optional(),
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
 const parsed=splitReview(input);
 const q=request.parse(parsed.request);
 if(run&&q.op==='save'&&q.writeback)fail('仅可在本机选择写回方式');
 if(q.op==='list')return {items:allWorkspaces().map(w=>({...w,files_only:!!w.file_scope,...(canDelegateMask(w)?{delegate_mask:true}:{})})),bundles:inboxBundles(),sites:sites(),can_pick:process.platform==='win32'};
 if(q.op==='pick')return pickFolder(false);
 if(q.op==='resolve'){
  const bundle=alias(q),record=lookupWorkspace(bundle);
  return {bundle,version:record?.version??0,revoked:!!record&&'revoked' in record,active:!!record&&!('revoked' in record)};
 }
 if(q.op==='preview'){
  const bundle=alias(q),prior=lookupWorkspace(bundle),version=prior?.version??0;
  const scope=q.file_scope===undefined&&prior&&!('revoked' in prior)?prior.file_scope:q.file_scope;
  const {files,bytes,skipped,restricted,warnings,warning_count,identity,notes,note_count,ignore,stats,empty_folder}=readProjectSource(q.folder,
   {...q,excludePrivate:false,selected:scope?.map(file=>({file})),preview:true});
  const flagged=new Set(reviewItems(files).map(hit=>hit.file));
  for(const n of notes)if(flagged.has(n.file))n.text='';
  const manifest=manifestOf(files);
  return {bundle,version,identity,...(empty_folder?{empty_folder}:{}),manifest,preview_sha256:previewHash(manifest),count:files.size,bytes,skipped,restricted,warnings,warning_count,notes,note_count,suggestions:ignore,files:[...files.keys()],scan:stats};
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
 const limited=draft&&draft.context?.reviewWorkspace;
 if(limited&&(q.op!=='use'||limited.version!==expected_version||limited.bundle!==bundle))
  fail('待核对任务需沿用原工作区授权，请重新派单');
 // Choosing an existing grant is not approval to upgrade an explicit draft.
 // A fresh local save has its own visible access selector.
 const requested=draft&&q.op==='use'?jobAccess(draft.job):'';
 const effectiveAccess=limited?.access??(requested&&accessLevels.indexOf(requested)<accessLevels.indexOf(access)?requested:access);
 if(draft&&draft.job.role==='reviewer'&&effectiveAccess!=='read')fail('审查员仅可只读');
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
 let selected_files=proposed??file_scope?.map(file=>({file}));
 const conflict=fileScopeIssue(scope,selected_files);
 if(conflict)fail(conflict);
 const include=source.include??retained?.include;
 const lock_manifest=source.lock_manifest??retained?.lock_manifest;
 const chosen=source.compute??retained?.compute;
 const compute=chosen&&commandProfile(chosen,access==='exec'&&mode!=='commands');
 const workspace_cli=access==='exec'&&mode!=='commands'&&!!compute?.workspace_cli;
 const inherit=limited?.inherit;
 function inheritedSource(){
  if(!draft||q.op!=='use')fail('请沿用继承任务的工作区和副本');
  const grant=existing(bundle,expected_version),parent=read(inherit.id);
  if(parent.reply!==inherit.reply||parent.result?.manifest_sha256!==inherit.manifest)
   fail('继承来源已变化，请重新派单');
  const job=jobInput.parse({...draft.job,bundle,selected_files,classification:'approved-copy'});
  const files=inheritedFiles(inherit.id,job);
  if(previewHash(manifestOf(files))!==inherit.digest)fail('继承副本已变化，请重新派单');
  reviewInherited(files);
  return {files,identity:grant.identity,rules_sha256:grant.rules_sha256,stats:emptyStats(),
   skipped:{ignored:0,oversize:0,limit:0,unsafe:0},bytes:[...files.values()].reduce((sum,data)=>sum+data.length,0)};
 }
 const readResult=inherit?inheritedSource():readProjectSource(folder,
  {include,workspace_cli,rules_sha256:q.op==='use'&&'rules_sha256' in source?source.rules_sha256:undefined,excludePrivate:false,expectedIdentity:source.identity,notes,ignore,capacity,include_skills,trust_instructions,selected:selected_files});
 const {files,identity,skipped,rules_sha256}=readResult;
 let {bytes}=readResult;
 if(!files.size){
  // Only a writable directory grant can bootstrap the first file. Losing
  // every input of an existing project is still a failed refresh.
  if(!('empty_folder' in readResult&&readResult.empty_folder)||lock_manifest||effectiveAccess==='read'||
     q.role==='reviewer'||q.op==='use'&&(!('count' in source)||source.count!==0))
   fail('没有可导入的文件，请检查忽略规则或选择其他目录');
 }
 let manifest=lock_manifest||q.op==='save'&&q.preview_sha256?manifestOf(files):undefined;
 if(q.op==='save'&&q.preview_sha256&&previewHash(manifest!)!==q.preview_sha256)
  fail('文件与预览不一致，请重新预览后导入');
 if(q.op==='use'&&'pins' in source)verifyPins(source.pins,files,!!proposed);
 if(run&&reviewItems(files).length)return {review_required:reviewItems(files).length};
 const reusable=!!rules_sha256&&!selected_files&&!lock_manifest&&!inherit&&!proposed;
 const remember:string[]=[];
 if(reusable&&q.op==='use'&&'version' in source&&applyRemembered(source,files).size){
  verifyMaskedCapacity(files,capacity);
  bytes=[...files.values()].reduce((sum,data)=>sum+data.length,0);
 }
 const declined=new Map<string,string>();
 if(!run){
  if(parsed.choice)for(const {file} of reviewItems(files)){
   const data=files.get(file);
   if(data)declined.set(file,contentHash(data));
  }
  const count=files.size;
  const context:unknown[]=['workspace',q,identity,rules_sha256,target,provider];
  if(inherit)context.push({inherit,job:draft!.job,access:effectiveAccess,search:limited.search});
  const review=reviewCopy(files,context,parsed.choice,false,!!selected_files||!!lock_manifest,!lock_manifest&&!inherit&&!proposed&&{identity,bundle,provider,destination:target,assistant_id},reusable?remember:undefined);
  if(review)return review;
  if(parsed.choice?.protect?.length)verifyMaskedCapacity(files,capacity);
  if(count!==files.size||parsed.choice?.protect?.length){
   if(count!==files.size&&(selected_files||lock_manifest))fail('指定文件或锁定清单不能部分导入，请重新核对范围');
   skipped.unsafe+=count-files.size;
   if(manifest)manifest=manifestOf(files);
   bytes=[...files.values()].reduce((sum,data)=>sum+data.length,0);
  }
 }
 if(lock_manifest)file_scope=[...files.keys()];
 const version=expected_version+Number(q.op==='save');
 function saveSkips(s:Store,id:string){
  const ignored=[...declined].filter(([file])=>!files.has(file))
   .map(([file,hash])=>skipDigest(id,version,identity,provider,rules_sha256,file,hash));
  if(ignored.length)setLocal(s,skipKey(id),ignored);
 }
 const w=workspaceSchema.parse({folder:path.resolve(folder),bundle,assistant_id,provider,destination:target,file_scope,include:include||undefined,
  rules_sha256:file_scope?undefined:rules_sha256,lock_manifest,pins:lock_manifest?manifest:undefined,
  identity,access,mode,compute,persistent_default:access==='exec'&&mode==='auto'?(source.persistent_default??retained?.persistent_default):false,public_search:source.public_search??(retained?.assistant_id===assistant_id&&retained?.provider===provider&&
   retained?.destination===target&&retained?.public_search===true),notes,ignore,capacity,include_skills,trust_instructions,
  version,updated:Date.now(),count:files.size,bytes});
 const receipt={ok:true,bundle,version,manifest_sha256:manifest?previewHash(manifest):undefined,count:files.size,bytes,skipped,warning_count:files.copy_report?.warning_count??0,scan:readResult.stats};
 const approval=(s:Store)=>{
  // A site may have been edited while the scan ran on the disk worker.
  syncRegisteredSites();
  requireSite(w);
  if(q.op==='save'){
   const old=retained&&workspaceWriteback(s,retained);
   if(old&&q.writeback&&q.writeback.expected_version!==old.version)fail('回收设置已变化，请刷新后再试');
   writeWorkspace(s,w,expected_version);
   const choice=q.writeback&&'when' in q.writeback?q.writeback:undefined;
   if(choice||old?.mode==='merge'){
    // Rebind only a proven non-expansion. Even when a stale policy would
    // still match an older job, it cannot authorize a broader workspace.
    const keep=!choice&&!run&&retained&&canRetainWriteback(retained,w);
    const next=workspaceWriteback(s,w,choice??{
     when:keep?(old?.after_command?'command':'answer'):'review',expected_version:old?.version
    });
    const paused=[];
    if(old?.mode==='merge'&&next.mode!=='merge')paused.push('answer');
    if(old?.after_command&&!next.after_command)paused.push('command');
    if(old?.delete_files&&!next.delete_files)paused.push('delete');
    if(paused.length)Object.assign(receipt,{writeback_paused:paused});
   }
  }else existing(bundle,version);
  if(q.op==='save'&&q.delegate_mask){
   if(run||!reusable)fail('仅可在本机为未锁定的动态目录授权主端代脱敏');
   grantMaskedReview(s,w);
  }
  rememberMasked(s,w,files,remember);
 };
 const operation=run??{domain,operation_id,payload:q};
 if(draft&&q.draft){
  if(draft.job.fallback||draft.job.approved_providers.length!==1)
   fail('工作区仅支持单站点任务');
  const tools=projectTools(effectiveAccess,mode,limited?limited.search:w.public_search===true);
  const keepReview=!(q.op==='save'&&mode==='auto')&&draft.job.command_review;
  const taskProfile=limited?draft.job.compute:w.compute;
  const job=jobInput.parse({...draft.job,...jobRetry(q,draft.job.continuity),...tools,
   persistent:limited?draft.job.persistent:draft.job.persistent??(effectiveAccess==='exec'&&mode==='auto'&&w.persistent_default||undefined),
   compute:taskProfile&&commandProfile(taskProfile,effectiveAccess==='exec'&&mode!=='commands'&&!keepReview),
   bundle,classification:'approved-copy',provider,selected_files,
   command_review:effectiveAccess==='exec'&&(keepReview||tools.command_review)||undefined});
  validate(job);
  const issue=workspaceIssue(w,job,config.providers[provider]);
  if(issue)fail(issue);
  const result=commitDraft(draft,q.draft,job,files,operation,(s,next)=>{
   approval(s);
   if(inherit)markInheritance(next,inherit.id,files);
   saveSkips(s,next.id);
   return {...receipt,operation_id,job_id:next.id,revision:next.revision,event:next.event,auto_start_requested:queueAutoStart(s,next,files)};
  },version);
  return result;
 }
 const job=projectJob(w,{selected_files,task:q.task??'检查项目权限',persistent:q.persistent,retry_mode:q.retry_mode,model:q.model,effort:q.effort,
  role:q.role,timeout:q.timeout,max_turns:q.max_turns,token_reservation:q.token_reservation,token_budget:q.token_budget});
 enforceCeiling(job,provider);
 if(!q.task)return transaction(s=>once(s,domain,operation_id,q,()=>{
  approval(s);
  return receipt;
 }));
 const entry=prepareJob(randomUUID(),job,provider,files,undefined,undefined,version);
 return commitSubmission(entry,files,operation,(s,created)=>({...receipt,operation_id:operation.operation_id,job_id:entry.id,
  revision:entry.revision,event:1,auto_start_requested:queueAutoStart(s,created,files),
  ...(run?{project_configured:true,project_proposed:false}:{})}),s=>{approval(s);saveSkips(s,entry.id)});
}
