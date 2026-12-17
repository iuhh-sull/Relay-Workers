import {addWarning} from '../permissions/copy-report.js';
import {checkStoredContent} from '../permissions/bundle.js';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {checkText,config,fail,jobInput,safeName,validate} from '../policy.js';
import {cancelled,dir,lease,messages,read,readCheckpoint,snapshot,type RecordJob} from '../state.js';
import {requireActive} from '../permissions/active.js';
import {bindingFingerprint} from '../runtime/idle.js';
import {thawWork} from '../runtime/progress.js';
import {handoffText,canRollover} from '../context/index.js';
import {append,head,mutate} from '../sessions/events.js';
import {put} from '../sessions/records.js';
import {writeFact} from '../sessions/facts.js';
import {saveCheckpoint} from '../sessions/checkpoints.js';
import {once,operationResult,store} from '../storage/database.js';
import {inputManifest} from './scope.js';

const preview=z.strictObject({id:z.uuid(),revision:z.int().positive(),expected_version:z.int().positive()});
const confirm=preview.extend({operation_id:z.uuid(),proof:z.string().regex(/^[0-9a-f]{64}$/)});
type Receipt={ok:true,id:string,operation_id:string,version:number};
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');

export function rebuildBlock(r:RecordJob){
 const c=r.context;
 if(!c?.workPoint||r.pid||r.status!=='interrupted')return;
 if(c.workPoint.excluded)return '有未回收文件，只能取回已保存的副本';
 if(r.job.max_turns&&r.meter.turns>=r.job.max_turns)return '原任务轮数已用完';
 if(r.job.token_budget&&r.meter.used>=r.job.token_budget)return '原任务 Token 预算已用完';
 if(c.deadline&&Date.now()>=c.deadline)return '原任务已超过时限';
 if(r.retry&&r.retry.nextAt>Date.now())return '请先等待原站冷却结束';
 if(!canRollover(r))return '仍有未核对的操作或已达到连续恢复上限';
}

// Only explicit local confirmation can re-create a lost PTY. Do not replay
// an old HTTP body, terminal input, tool call or message from the FIFO.
function check(r:RecordJob,q:z.infer<typeof preview>){
 const c=r.context;
 if(!c?.workPoint||r.event!==q.expected_version||r.revision!==q.revision||r.pid||r.status!=='interrupted'||
    r.backend!=='codex'||config.providers[r.provider]?.backend!=='codex'||c.binding!==bindingFingerprint(r)||
    r.from||r.handoff||r.limit||c.awaitingInput||r.result?.partial||rebuildBlock(r)||cancelled(q.id)||
    ['pause','retry','finish'].some(name=>fs.existsSync(path.join(dir(q.id),name)))||
    messages(q.id).some(m=>m.delivery_id))
  fail('当前检查点无法安全恢复，请核对任务、执行结果、等待时间与消息队列');
 validate(jobInput.parse(r.job));
 requireActive(r);
}
function plan(q:z.infer<typeof preview>){
 const r=read(q.id);
 check(r,q);
 const checkpoint=readCheckpoint(q.id);
 if(!checkpoint?.record.context?.workPoint||checkpoint.record.status!=='interrupted'||checkpoint.record.pid||
    digest(checkpoint.record.context?.workPoint)!==digest(r.context!.workPoint)||
    digest(checkpoint.record.meter)!==digest(r.meter))fail('未找到与工作副本对应的离线检查点');
 const {files,point,evidence}=thawWork(r,snapshot(r));
 for(const [name,data] of files){
  safeName(name);
  addWarning(files,checkStoredContent(data,name));
 }
 const manifest=inputManifest(files);
 // Do not include the transport error, headers, partial stream, raw tool
 // output or unreconciled inputs in the new model conversation.
 const steps=evidence.map(({tool,state,code,result_sha256})=>({tool,state,code,result_sha256}));
 const evidenceText='\n以下是已核对的本地执行记录，仅作参考，不要重做。\n'+JSON.stringify(steps)+
   '\n原工作副本中的文件\n'+JSON.stringify(manifest.map(item=>item.file));
 const prompt=checkText(handoffText({...r,activity:[],result:undefined,previous:undefined,summary:undefined},
  Buffer.byteLength(evidenceText))+evidenceText);
 const detail={id:q.id,revision:r.revision,version:r.event,generation:r.generation??0,
  checkpoint:checkpoint.id,at:point.at,provider:r.provider,model:r.model,effort:r.job.effort??'default',
  usage:r.meter,files:manifest,copy_report:files.copy_report,changed:point.changed,steps,prompt};
 return {r,files,prompt,evidence,detail:{...detail,proof:digest(detail)}};
}
export function previewRebuild(input:unknown){return plan(preview.parse(input)).detail}

const fingerprint=(q:z.infer<typeof confirm>)=>['rebuild',q.expected_version,q.revision,q.proof];
export function rebuildReceipt(input:unknown){
 const q=confirm.parse(input);
 return operationResult<Receipt>(store(),q.id,q.operation_id,fingerprint(q))??
  {id:q.id,operation_id:q.operation_id,state:'unknown'};
}
export function approveRebuild(input:unknown){
 const q=confirm.parse(input);
 const payload=fingerprint(q);
 const prior=()=>operationResult<Receipt>(store(),q.id,q.operation_id,payload);
 const existing=prior();
 if(existing)return {receipt:existing};
 const {r,detail,files,prompt,evidence}=plan(q);
 if(q.proof!==detail.proof)fail('检查点或恢复内容已变化，请重新预览');
 const release=lease(q.id);
 try{
  const receipt=mutate(q.id,s=>once<Receipt>(s,q.id,q.operation_id,payload,()=>{
   head(s,q.id,q.expected_version);
   check(r,q);
   const now=Date.now();
   r.status='running';r.pid=process.pid;r.retry=undefined;r.error=undefined;r.preview_text=undefined;
   const next=put(s,r,q.expected_version,now);
   const version=append(s,q.id,'task.rebuilding',{checkpoint:detail.checkpoint},now);
   writeFact(s,q.id,version,r.generation??0,{kind:'approval',data:{
    action:'rebuild',operation:q.operation_id,checkpoint:detail.checkpoint,provider:r.provider,proof:q.proof}});
   saveCheckpoint(s,next,version,'rebuild');
   Object.assign(r,next);
   return {ok:true,id:q.id,operation_id:q.operation_id,version};
  }));
  return {receipt,launch:{r,files,prompt,evidence,release}};
 }catch(error){release();throw error}
}
