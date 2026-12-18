import {addWarning,type CopyReport} from '../permissions/copy-report.js';
import {checkStoredContent} from '../permissions/bundle.js';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {checkText,config,fail,jobInput,safeName,validate} from '../policy.js';
import {cancelled,dir,lease,messages,read,readCheckpoint,snapshot,type RecordJob} from '../state.js';
import {requireActive} from '../permissions/active.js';
import {bindingFingerprint} from '../runtime/idle.js';
import {recoverySource,openRecovery} from './recovery-source.js';
import {handoffText,canRollover} from '../context/index.js';
import {append,head,mutate} from '../sessions/events.js';
import {put} from '../sessions/records.js';
import {writeFact} from '../sessions/facts.js';
import {saveCheckpoint} from '../sessions/checkpoints.js';
import {once,operationResult,store} from '../storage/database.js';
import {inputManifest} from './scope.js';

const preview=z.strictObject({id:z.uuid(),revision:z.int().positive(),expected_version:z.int().positive()});
const confirm=preview.extend({reviewed:z.literal(true).optional(),operation_id:z.uuid(),proof:z.string().regex(/^[0-9a-f]{64}$/)});
type Receipt={ok:true,id:string,operation_id:string,version:number};
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');

// Project only the state of a *new* session. Nothing here mutates a live
// guard, acknowledges an old tool, or makes an ordinary retry eligible.
// Automatic rollover guards apply within a run. A deliberate offline
// restart gets a fresh attempt while retaining the history and usage ledger.
function restartContext(r:RecordJob){
 const c:NonNullable<RecordJob['context']>={...r.context!,stalls:0};
 delete c.lastHandoff;
 delete c.recoveryId;
 delete c.awaitingInput;
 return c;
}
function freshContext(r:RecordJob){
 const c=restartContext(r);
 return {...c,terminal:{...c.terminal,pending:[],uncertain:false,retryable:false,halted:false,dirty:false}};
}
export function rebuildBlock(r:RecordJob){
 const c=r.context,info=recoverySource(r);
 if(!c||!info)return;
 if(info.excluded)return '有未回收文件，只能取回已保存的副本';
 if(r.job.max_turns&&r.meter.turns>=r.job.max_turns)return '原任务轮数已用完';
 if(r.job.token_budget&&r.meter.used>=r.job.token_budget)return '原任务 Token 预算已用完';
 if(c.deadline&&Date.now()>=c.deadline)return '原任务已超过时限';
 if(r.retry&&r.retry.nextAt>Date.now())return '请先等待原站冷却结束';

 if(messages(r.id).some(m=>m.delivery_id))return '请先核对队首投递结果';
 if(!canRollover({...r,context:info.review?freshContext(r):restartContext(r)}))return '仍有未核对的操作或已达到连续恢复上限';
}

// Both the reviewed and automatic flows validate the exact local checkpoint.
// Never replay an old HTTP body, terminal input, tool call or FIFO message.
function check(r:RecordJob,q:z.infer<typeof preview>){
 const c=r.context;
 const info=recoverySource(r);
 if(!info||!c||r.event!==q.expected_version||r.revision!==q.revision||r.pid||r.status!=='interrupted'||
    r.backend!=='codex'||config.providers[r.provider]?.backend!=='codex'||c.binding!==bindingFingerprint(r)||
    !r.job.approved_providers.includes(r.provider)||rebuildBlock(r)||cancelled(q.id)||
    ['pause','retry','finish'].some(name=>fs.existsSync(path.join(dir(q.id),name))))
  fail('当前检查点无法安全恢复，请核对任务、执行结果、等待时间与消息队列');
 validate(jobInput.parse(r.job));
 requireActive(r);
 return info;
}
type Checked={proof:string,copy_report?:CopyReport};
function plan(q:z.infer<typeof preview>,checked?:Checked){
 const r=read(q.id);
 const info=check(r,q);
 const checkpoint=readCheckpoint(q.id);
 // 2.1.2 could write the last status checkpoint just before clearing pid.
 // Only the current record may grant a lease. Match the saved provenance
 // independently of that retired pid or subsequent queue-only events.
 const scope=(job:RecordJob)=>digest([job.id,job.revision,job.generation,job.provider,job.model,job.staged,job.job,
   job.meter,job.reply,job.interactions,job.context?.binding,job.context?.included,job.context?.workspaceLayers,
   job.context?.workPoint,job.context?.localPoint,job.result?.manifest_sha256]);
 if(!checkpoint||checkpoint.record.status!=='interrupted'||scope(checkpoint.record)!==scope(r))
  fail('未找到与工作副本对应的离线检查点');
 const {files,evidence}=openRecovery(r,snapshot(r,{lazy:true}),info);
 // The worker authenticated every block and computed the proof. Reopen
 // the index and delta here, rechecking the cursor and proof before lease.
 if(checked)files.copy_report=checked.copy_report;
 else for(const [name,data] of files){
  safeName(name);
  addWarning(files,checkStoredContent(data,name));
 }
 const manifest=inputManifest(files);
 // Do not include the transport error, headers, partial stream, raw tool
 // output or unreconciled inputs in the new model conversation.
 const steps=evidence.map(({tool,state,code,result_sha256})=>({tool,state,code,result_sha256}));
 const names=JSON.stringify(manifest.map(item=>item.file));
 const caution=info.review?'先只读核对已保存的文件，可能缺少中断前的变更。未收到回执的操作结果未知，不得重放原命令或推定成功。仅继续尚未执行的步骤。\n':'';
 const brief=caution+'本地执行记录仅供核对，不要重做。\n'+JSON.stringify(steps);
 // Keep the full authenticated manifest in the local review. A 3,000-file
 // listing alone would otherwise exceed the model handoff budget.
 const inventory=Buffer.byteLength(names)<=4096?'原工作副本中的文件\n'+names:
  '已恢复 '+manifest.length+' 个文件。需要时在当前副本中列出相关目录。';
 const evidenceText='\n'+brief+'\n'+inventory;
 const prompt=checkText(handoffText({...r,context:{...r.context,terminal:undefined},
  activity:[],result:undefined,previous:undefined,summary:undefined},Buffer.byteLength(evidenceText))+evidenceText);
 const detail={id:q.id,revision:r.revision,version:r.event,generation:r.generation??0,
  checkpoint:checkpoint.id,...info,provider:r.provider,model:r.model,effort:r.job.effort??'default',
  usage:r.meter,files:manifest,copy_report:files.copy_report,steps,prompt};
 return {r,files,prompt,evidence,detail:{...detail,proof:digest(detail)}};
}
export function previewRebuild(input:unknown){return plan(preview.parse(input)).detail}

const fingerprint=(q:z.infer<typeof confirm>)=>['rebuild',q.expected_version,q.revision,q.proof,...(q.reviewed?['reviewed']:[])];
export function rebuildReceipt(input:unknown){
 const q=confirm.parse(input);
 return operationResult<Receipt>(store(),q.id,q.operation_id,fingerprint(q))??
  {id:q.id,operation_id:q.operation_id,state:'unknown'};
}
export function checkRebuildFiles(input:unknown):Checked|undefined{
 const q=confirm.parse(input);
 if(operationResult<Receipt>(store(),q.id,q.operation_id,fingerprint(q)))return;
 const {proof,copy_report,review}=plan(q).detail;
 if(review&&!q.reviewed)fail('请先核对工具执行与副本，确认不重放旧命令');
 if(proof!==q.proof)fail('检查点或恢复内容已变化，请重新预览');
 return {proof,copy_report};
}
// This control is never parsed from an HTTP body. The automatic caller must
// still prove the same site, copy, queue and consent under the writer lock.
type RecoveryControl={mode:'manual'|'safe'|'autonomous',check:(r:RecordJob)=>void};
export function approveRebuild(input:unknown,checked?:Checked,recovery?:RecoveryControl){
 const q=confirm.parse(input);
 const payload=fingerprint(q);
 const prior=()=>operationResult<Receipt>(store(),q.id,q.operation_id,payload);
 const existing=prior();
 if(existing)return {receipt:existing};
 if(checked&&checked.proof!==q.proof)fail('检查点或恢复内容已变化，请重新预览');
 const {r,detail,files,prompt,evidence}=plan(q,checked);
 if(q.proof!==detail.proof)fail('检查点或恢复内容已变化，请重新预览');
 if(detail.review&&!q.reviewed&&(!recovery||detail.uncertain||!['partial','checkpoint'].includes(detail.source)))
  fail('请先核对工具执行与副本，确认不重放旧命令');
 const release=lease(q.id);
 try{
  const receipt=mutate(q.id,s=>once<Receipt>(s,q.id,q.operation_id,payload,()=>{
   head(s,q.id,q.expected_version);
   check(r,q);
   recovery?.check(r);
   const now=Date.now();
   r.context=restartContext(r);
   if(detail.review){
    const c=r.context!;
    const review={at:now,checkpoint:detail.checkpoint,source:detail.source,pending:c.terminal?.pending??[],
     uncertain:detail.uncertain,operation:q.operation_id,replayed:false};
    r.context={...freshContext(r),...(!recovery?{recoveryReview:review}:{})};
    if(r.result?.partial&&r.result?.manifest_sha256)
     r.context.exportOffset=(r.result.storageTurn??((r.reply??0)+1))-(r.reply??0);
   }
   if(recovery){
    const c=r.context!;
    c.recoveryAttempts=recovery.mode==='manual'?0:(c.recoveryAttempts??0)+1;
    c.lastRecovery={mode:recovery.mode,attempt:c.recoveryAttempts,at:now,operation:q.operation_id,
     checkpoint:detail.checkpoint,source:detail.source,provider:r.provider,replayed:false};
   }
   s.db.prepare("DELETE FROM meta WHERE key IN (?,?)").run('auto:recover:'+r.id,'recovery:review:'+r.id);
   r.status='running';r.pid=process.pid;r.retry=undefined;r.error=undefined;r.preview_text=undefined;
   const next=put(s,r,q.expected_version,now);
   const version=append(s,q.id,'task.rebuilding',{checkpoint:detail.checkpoint,reviewed:!!q.reviewed,
    source:detail.source,mode:recovery?.mode},now);
   if(recovery||detail.review)writeFact(s,q.id,version,r.generation??0,
    {kind:'recovery',data:recovery?r.context!.lastRecovery:r.context!.recoveryReview});
   if(!recovery||recovery.mode==='manual')writeFact(s,q.id,version,r.generation??0,{kind:'approval',data:{
     action:'rebuild',operation:q.operation_id,checkpoint:detail.checkpoint,provider:r.provider,proof:q.proof}});
   saveCheckpoint(s,next,version,'rebuild');
   Object.assign(r,next);
   return {ok:true,id:q.id,operation_id:q.operation_id,version};
  }));
  return {receipt,launch:{r,files,prompt,evidence:detail.review&&!recovery?[]:evidence,release}};
 }catch(error){release();throw error}
}
