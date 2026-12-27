import {localProjectBoard} from './project-board.js';
import {persistentInfo} from './persistent.js';
import {recoveryInfo} from './recovery-auto.js';
import {requestRecovery} from './recovery-auto.js';
import {requestAgentMessage} from './agent-message.js';
import {localRecoveryPolicy} from './recovery-policy.js';
import {localCollection,collectionSummary} from './collection.js';
import {workspaceSyncInfo,syncWorkspace} from '../runtime/workspace-sync.js';
import {currentChanges} from '../runtime/change-preview.js';
import {outcome} from '../sessions/tool-outcomes.js';
import type {Interaction} from '../context/index.js';
import {reopenInfo,localReopen} from './reopen.js';
import {localWorkspace} from './workspaces.js';
import {pendingProposal} from './project-intent.js';
import {allWorkspaces,publicWorkspace} from '../permissions/workspaces.js';
import {localInstructionProfile} from './instruction-profile.js';
import {localProcessSettings,processSummary} from './process-settings.js';
import {automaticDestinations} from '../runtime/direct-route.js';
import {siteFlags} from '../config/site-access.js';
import {registryHash} from '../config/registered.js';
import {health} from '../gateway.js';
import {z as validator} from 'zod';
import {taskTools} from './tools.js';
import {allowedTools} from '../permissions/live-tools.js';
import {scopedJob} from '../permissions/toolset.js';
import {dependencySummary} from '../orchestration/dependencies.js';
import {readBudgetAt} from '../config/budget.js';
import {state,dataRoot,storageSettings} from '../config/paths.js';
import {instructionIssue,projectAccess,projectOf,siteIssue} from '../permissions/active.js';
import {scopeConflict} from '../permissions/assistant.js';
import {localEnvironment} from './environment.js';
import {localMonitor} from '../diagnostics/monitor.js';
import {builtinCatalog,localTools} from './local-tools.js';
import {localAcceptance} from './acceptance.js';
import {localCompare} from './compare.js';
import {localPeerReview,localNextStage,peerLinks} from './peer-review.js';
import {decisionFor,checkFor} from '../artifacts/outcome.js';
import {artifactFolder,sealedArtifacts} from '../artifacts/review.js';
import {localAssistantCeiling} from './ceiling.js';
import {submissionReceipt} from './submissions.js';
import {recoverySource} from './recovery-source.js';
import {previewRebuild,rebuildBlock,rebuildReceipt} from './rebuild.js';
import {recoveryFiles,recoveryFilesInfo} from './recovery-files.js';
import {localSites} from './sites.js';
import {retryMagpie} from './magpie-start.js';
import {localTransfer} from './transfer.js';
import {inputManifest,localScope} from './scope.js';
import {canBindDraft} from './draft-bundle.js';
import {localRetentionAction} from '../memory/retention.js';
import {localMemoryAction} from '../memory/index.js';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {clean,config,checkText,fail,profileIssue,localExtensionAction,localPermissionAction,localConfigAction} from '../policy.js';
import {action} from '../interfaces/actions.js';
import {notifications} from '../interfaces/wait.js';
import {messages,settleMessage,read,status,dir,readTerminalSnapshot,access,snapshot,instructions,factsSince,cancelled,enqueue,UUID,type RecordJob} from '../state.js';
import {deskRecords} from '../sessions/tasks.js';
import {recordState} from '../storage/history.js';
import {historyDelta,localHistory,pendingCleanup} from './history.js';
import {backupSite,transferPreview} from '../handoff.js';
import {capabilities,request as controlRequest} from '../orchestration/control.js';
import {paused} from '../orchestration/scheduler.js';
import {windowCount,threshold} from '../context/index.js';
import {interruptJob,runtimeCapabilities,steerJob} from '../runtime/connections.js';
import {store} from '../storage/database.js';
import {acceptSteer} from '../sessions/steer.js';
import {messageReceipt} from '../sessions/queue.js';
import {setTimeout as delay} from 'node:timers/promises';
import {reviewCommand} from './command-review.js';
import {commandReview,liveKey} from './live-detail.js';
import {effectiveContinuity} from '../config/runtime.js';
import {rehearsal} from '../core/variant.js';
import {cliEffortNotice} from '../providers/effort.js';
import {localImages} from './images.js';
import {renderAction} from './render.js';
import {computeUsage} from '../orchestration/compute.js';
import {localSandbox,sandboxSettings} from './sandbox.js';
import {diskUsage,pruneSchema,pruneStorage} from './disk.js';
import {doctorReport} from './doctor.js';
import {computeWarnings} from '../runtime/task-resources.js';

export function listJobs(offset=0,limit=60,view:unknown='main',after?:number){
 if(!Number.isSafeInteger(limit)||limit<1||limit>200)fail('分页数量无效');
 const bucket=validator.enum(['main','archive','trash']).parse(view);
 const delta=historyDelta(after);
 const rows=deskRecords(limit+1,offset,bucket),budget=readBudgetAt(state),sites=budget?.sites;
 const jobs=rows.slice(0,limit).map(r=>{
  const non_cached=typeof r.meter.used==='number'&&typeof r.meter.cached==='number'?Math.max(0,r.meter.used-r.meter.cached):undefined;
  const cache_hit_ratio=typeof r.meter.input==='number'&&r.meter.input>0&&typeof r.meter.cached==='number'?Number((r.meter.cached/r.meter.input).toFixed(3)):undefined;
  const changed=typeof r.result?.count==='number'&&r.result.count>0?r.result.count:undefined;
  return {id:r.id,project:projectOf(r),assistant_id:r.assistant_id,from:r.from,handoff:r.handoff,
   event:r.event,bucket:r.bucket,record_version:r.record_version,
   title:clean(r.job.task).slice(0,110),provider:r.provider,model:r.model,role:r.job.role,effort:r.job.effort,
   awaiting_input:r.status==='interrupted'&&!!r.pid&&r.context?.awaitingInput===true&&!cancelled(r.id),
   paused:paused(r.id),stuck:r.context?.stuck?.level==='pause'||undefined,
   status:cancelled(r.id)?'cancelled':r.status,updated:r.updated,created:r.created,tokens:r.meter.used,non_cached,cache_hit_ratio,changed,reply:r.reply??0};
 });
 const defaults=rehearsal?undefined:sandboxSettings();
 return {demo:rehearsal,compute_defaults:defaults?{memory_gib:defaults.memory_gib,cpu_percent:defaults.cpu_percent??200,cpu_auto:!!defaults.cpu_auto}:undefined,workspaces:rehearsal?undefined:allWorkspaces().map(publicWorkspace),storage:rehearsal?undefined:{folder:dataRoot,fallback:storageSettings().fallback},profile_issue:profileIssue,jobs,bucket,...delta,cleanup:bucket==='trash'?pendingCleanup():undefined,
  hasMore:rows.length>limit,roles:Object.keys(config.roles),finite_token_pool:budget?.tokens!==undefined,
  providers:Object.entries(config.providers).filter(([,p])=>p.backend==='codex').map(([id,p])=>({id,...siteFlags(p),model:p.model,paused:sites?.[id]?.paused,models:sites?.[id]?.models,
   effective_continuity:effectiveContinuity(id,p.relay_default,sites?.[id]?.continuity,undefined,p.upstream_gateway),
   host:rehearsal?undefined:new URL(p.baseURL).host}))};
}

function verifiedPatch(r:RecordJob){
 if(!r.result?.patch_sha256)return;
 const file=path.join(artifactFolder(r),'changes.patch');
 try{
  const st=fs.lstatSync(file);
  if(!st.isFile()||st.nlink!==1||st.size>1600000||fs.realpathSync.native(file)!==path.resolve(file))return;
  const bytes=fs.readFileSync(file);
  if(createHash('sha256').update(bytes).digest('hex')===r.result.patch_sha256)return clean(bytes.toString());
 }catch{return}
}

export function describe(id:string,live:boolean,r=read(id),includeInputs=false){
 const runtime=runtimeCapabilities(id);
 const recovery=!live&&recoverySource(r);
 const effective=!rehearsal&&r.backend==='codex'?scopedJob(r.job,allowedTools(r)):r.job;
 const staged=includeInputs||['awaiting_confirmation','queued'].includes(r.status)?snapshot(r,{lazy:true}):undefined;
 const notesIssue=instructionIssue(r);
 let files=r.result?.artifacts,export_error=r.result?.export_error;
 if(r.result?.count>50){
  try{files=sealedArtifacts(r)}
  catch{files=undefined;export_error='无法核对完整成果清单，请检查本地存储'}
 }
 const safe=<T>(fn:()=>T):T|undefined=>{try{return fn()}catch{return undefined}};
 const rejected_reason=r.timing?.recent?.slice().reverse().find(s=>s.reason_code)?.reason_code;
 return {...status(r),recovery:r.status==='interrupted'?safe(()=>recoveryInfo(r)):undefined,collection:safe(()=>collectionSummary(r)),persistent:safe(()=>persistentInfo(r)),...recordState(store(),id),live_key:liveKey(r,live),demo:rehearsal,command:undefined,assistant_id:r.assistant_id,task:r.job.task,role:r.job.role,tools:effective.tools,network:effective.network,
  ...(live?{can_reopen:false}:safe(()=>reopenInfo(r))),workspace_sync:safe(()=>workspaceSyncInfo(r)),process_settings:safe(()=>processSummary(r)),copy_report:r.context?.copyReport,
  stuck:r.context?.stuck,compute_warnings:safe(()=>computeWarnings(r)),rejected_reason,
  project:projectOf(r),bundle:r.job.bundle,project_proposal:pendingProposal(r),can_bind:!rehearsal&&!live&&canBindDraft(r)&&staged?.size===0,dependencies:safe(()=>dependencySummary(r)),instruction_files:r.context?.extensions?.resources,instruction_issue:notesIssue,
  scope_conflict:staged||r.pid||r.context?.restorable||recovery?siteIssue(r)??projectAccess(r).issue??scopeConflict(r.job,r.provider)??notesIssue:undefined,
  recovery_files:!live?safe(()=>recoveryFilesInfo(r)):undefined,
  rebuild:recovery?{...recovery,blocked:(()=>{try{return rebuildBlock(r)}catch{return '无法核对恢复条件，请刷新'}})()}:undefined,
  command_review:commandReview(r,effective.command_review,!!staged),
  sandbox:!rehearsal&&staged?{...sandboxSettings(),...r.compute}:undefined,
  changes:safe(()=>currentChanges(r)),
  inputs:staged?inputManifest(staged):undefined,revision:r.revision,scope:r.job.classification,level:access(effective),live,restorable:!!r.context?.restorable&&!r.pid,queue:messages(id),paused:paused(id),capabilities:capabilities(r),turnId:runtime.turnId,
  window:windowCount(r),threshold:threshold(r),reminder:r.context?.reminder,
  terminal_snapshot:live?undefined:readTerminalSnapshot(id),partial_text:r.partial_text,
  answer:r.result?.answer??r.summary??r.previous?.result.answer,showing_previous:!r.result?.answer&&!r.summary&&!!r.previous,
  history:r.activity,files,patch:verifiedPatch(r),patch_sha256:r.result?.patch_sha256,patch_skipped:r.result?.patchSkipped,tests:r.result?.evidence??r.result?.tests,
  decision:decisionFor(r),recorded_check:checkFor(r),...peerLinks(r),
  manifest:r.result?.manifest_sha256,partial_manifest:r.result?.partial?r.result?.manifest_sha256:undefined,excluded:r.result?.excluded,
  artifacts_enabled:r.job.output.includes('artifacts'),exit_ok:r.result?.verified_exit_zero,
  export_error,...siteFlags(r.context?.configSnapshot??config.providers[r.provider]),site:rehearsal?'本机演练':config.providers[r.provider]?new URL(config.providers[r.provider].baseURL).host:'已移除',
  auto_destinations:automaticDestinations(r),backup:backupSite(r),preview:r.status==='awaiting_confirmation'&&!notesIssue?rehearsal?
   ['本地演练 · '+(['exec','write'].includes(access(r.job))?'统计文字与数字，生成 summary.md':'统计文字与数字'),'仅在本机运行，不联网、不执行输入的命令。',r.job.task].join('\n'):(()=>{const files=staged!;return [cliEffortNotice(r.job.effort),instructions({...r,job:effective},files),transferPreview(r,files)].filter(Boolean).join('\n\n')})():undefined};
}

export async function deskAction(q:any){
 const {action:name,...args}=q;
 if(name==='local_resume_stuck'){
  const input=validator.strictObject({job_id:validator.string().regex(UUID),
   message:validator.string().trim().min(1).max(8000),operation_id:validator.string().regex(UUID),
   expected_version:validator.number().int().nonnegative()}).parse(args);
  const prior=read(input.job_id);
  if(prior.backend==='sdk'||rehearsal)fail('当前任务不支持插话解除软暂停');
  if(cancelled(prior.id)||['cancelled','closed','failed','awaiting_confirmation'].includes(prior.status))
   fail('当前状态无法继续');
  if(input.expected_version!==prior.event)fail('任务版本冲突，请刷新');
  checkText(input.message);
  const message_id=enqueue(prior.id,input.message,input.operation_id,input.expected_version);
  const afterEnqueue=read(prior.id);
  if(paused(prior.id))controlRequest(prior.id,'resume',randomUUID(),afterEnqueue.event!);
  const latest=read(prior.id);
  if(latest.status==='interrupted'&&!latest.pid)requestRecovery(prior.id,true);
  const final=read(prior.id);
  return {ok:true,job_id:prior.id,message_id,resumed:true,status:final.status,event:final.event};
 }
 if(name==='local_continue'){
  const input=validator.strictObject({job_id:validator.string().regex(UUID),
   message:validator.string().trim().min(1).max(8000),operation_id:validator.string().regex(UUID).optional(),
   expected_version:validator.number().int().nonnegative().optional(),wait_ms:validator.number().int().min(0).max(30000).default(30000)}).parse(args);
  const prior=read(input.job_id);
  if(input.expected_version!==undefined&&input.expected_version!==prior.event)fail('任务版本冲突，请刷新');
  const queued=requestAgentMessage(prior,input.message,input.operation_id,input.expected_version,randomUUID());
  const recovery=prior.status==='interrupted'?requestRecovery(prior.id,true):undefined;
  let result=messageReceipt(prior.id,queued.operation_id);
  const until=Date.now()+input.wait_ms;
  while(recovery?.state!=='review'&&Date.now()<until&&(result.state==='queued'||result.state==='claimed')){
   await delay(Math.min(200,until-Date.now()));
   result=messageReceipt(prior.id,queued.operation_id);
  }
  return {...result,status:read(prior.id).status,workspace_notice:queued.workspace_notice,archived_messages:recovery?.archived_messages,
   ...(recovery?.state==='review'?{action:'review',reason:recovery.reason}:{})};
 }
 if(name==='local_site_catalog'){
  const q=validator.strictObject({provider:validator.string(),confirmed:validator.literal(true),expected_hash:validator.string()}).parse(args);
  if(q.expected_hash!==registryHash()||!Object.hasOwn(config.providers,q.provider))fail('站点已变化，请重新核对');
  return health(q.provider,AbortSignal.timeout(15000));
 }
 if(name==='local_recovery_policy')return localRecoveryPolicy(args);
 if(name==='local_collection')return localCollection(args);
 if(name==='local_reopen')return localReopen(args);
 if(name==='local_workspace_sync')return syncWorkspace(args);
 if(name==='local_project_board')return localProjectBoard(args);
 if(name==='local_workspace')return localWorkspace(args);
 if(name==='local_instruction_profile')return localInstructionProfile(args);
 if(name==='local_process_settings')return localProcessSettings(args);
 if(name==='local_task_tools')return taskTools(args);
 if(name==='local_history')return localHistory(args);
 if(name==='local_command')return reviewCommand(args);
 if(name==='local_notifications')return notifications(args.job_id,args.after_event??0);
 if(name==='local_environment')return localEnvironment(args);
 if(name==='local_images')return localImages(args);
 if(name==='local_render')return renderAction(args);
 if(name==='local_resources'&&!rehearsal)return computeUsage();
 if(name==='local_sandbox')return localSandbox(args);
 if(name==='local_monitor')return localMonitor(args,Object.keys(config.providers));
 if(name==='local_acceptance')return localAcceptance(args);
 if(name==='local_compare')return localCompare(args);
 if(name==='local_next_stage')return localNextStage(args);
 if(name==='local_peer_review')return localPeerReview(args);
 if(name==='local_rebuild_preview')return previewRebuild(args);
 if(name==='local_rebuild_receipt')return rebuildReceipt(args);
 if(name==='local_recovery_files')return recoveryFiles(args);
 if(name==='local_submission_receipt')return submissionReceipt(args);
 if(name==='local_assistant_ceiling')return localAssistantCeiling(args);
 if(name==='local_sites')return localSites(args);
 if(name==='local_magpie')return retryMagpie(args);
 if(name==='local_transfer')return localTransfer(args);
 if(name==='local_task_scope')return localScope(args);
 if(name==='local_message_receipt')return messageReceipt(args.job_id,args.operation_id);
 if(name==='local_interrupt'){
  const receipt=await interruptJob(args.job_id,args.expectedTurnId,AbortSignal.timeout(15000));
  return {ok:true,turnId:receipt.turnId,status:receipt.status};
 }
 if(name==='local_steer'){
  const {job_id,operation_id,expected_version,expectedTurnId,text}=args;
  if(operation_id!==undefined&&(!Number.isSafeInteger(expected_version)||expected_version<1))
   fail('请核对插话的原任务版本');
  const receipt=await steerJob(job_id,expectedTurnId,text,AbortSignal.timeout(12000),operation_id,expected_version);
  return {ok:true,turnId:receipt.turnId,...(operation_id===undefined?{}:messageReceipt(job_id,operation_id))};
 }
 if(name==='local_delivery'){
  const {job_id:id,delivery_id,outcome}=args;
  const head=messages(id)[0];
  if(head?.delivery_state!=='uncertain'||head.delivery_id!==delivery_id||!['accepted','rejected'].includes(outcome))fail('请重新核对投递状态');
  const job=read(id);
  const version=outcome==='accepted'?acceptSteer(id,delivery_id,job.event!,job.generation??0,true):
   settleMessage(id,delivery_id,outcome);
  return {version,queue:messages(id)};
 }
 if(name==='local_retention')return localRetentionAction(args);
 if(name==='local_memory')return localMemoryAction(args);
 if(name==='local_permissions')return localPermissionAction(args);
 if(name==='local_tools')return localTools(args);
 if(name==='local_extensions'){
  const value=localExtensionAction(args);
  return 'items' in value?{...value,builtins:builtinCatalog()}:value;
 }
 if(name==='local_config')return localConfigAction(args);
 if(name==='local_disk'){
  if(rehearsal)fail('本地演练模式不提供本机磁盘清理');
  const op=validator.enum(['usage','prune']).parse(args?.op??'usage');
  if(op==='usage'){
   validator.strictObject({op:validator.literal('usage').optional()}).parse(args??{});
   return diskUsage();
  }
  const {op:_,params,...top}=args??{};
  if(params!==undefined&&Object.keys(top).length)fail('参数不能同时放在 params 和顶层字段');
  return pruneStorage(pruneSchema.parse(params!==undefined?params:top));
 }
 if(name==='local_doctor'){
  const parsed=validator.strictObject({sandbox:validator.boolean().optional()}).parse(args??{});
  if(rehearsal)return {healthy:true,version:'2.6.0',demo:true,runtime:{node:process.versions.node,node_ok:true,platform:process.platform}};
  return doctorReport({sandbox:parsed.sandbox});
 }
 if(name==='conversation'){
  const through=args.through_event;
  if(through!==undefined&&(!Number.isSafeInteger(through)||through<0))fail('历史版本无效');
  const rows=factsSince(args.job_id,args.after??0,'interaction');
  // Detail and history are separate reads. Keep later facts behind the
  // current cursor until the client has the matching task controls.
  const boundary=through===undefined?-1:rows.findIndex(row=>row.event>through);
  const visible=boundary<0?rows:rows.slice(0,boundary);
  const s=store();
  return {items:visible.map(({cursor,data,generation})=>{
   const item=data as Interaction;
   const result=item.kind==='tool'&&item.call_id?outcome(s,args.job_id,item.call_id):undefined;
   if(!result)return {cursor,generation,...item};
   const {resolved,...status}=result;
   return {cursor,generation,...item,preview:resolved??item.preview,outcome:status};
  }),more:visible.length===80,...(boundary<0?{}:{newer:true})};
 }
 return action(name,q);
}

// SQLite provides a global ordered change cursor across MCP and panel processes.
// Push only opaque ids and job versions. Reconnecting clients reconcile snapshots.
export function changedJobs(after?:number){
 const db=store().db;
 if(after===undefined)return {cursor:Number(db.prepare('SELECT max(rowid) AS n FROM events').get()?.n??0),jobs:[]};
 const changes=db.prepare('SELECT rowid AS cursor,job,seq FROM events WHERE rowid>? ORDER BY rowid LIMIT 256').all(after);
 const byJob=new Map<string,number>();
 for(const row of changes)byJob.set(String(row.job),Number(row.seq));
 return {cursor:Number(changes.at(-1)?.cursor??after),jobs:Array.from(byJob,([id,event])=>({id,event}))};
}
