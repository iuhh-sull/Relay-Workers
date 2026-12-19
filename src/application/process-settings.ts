import {computeSchema,computeProfile} from '../config/compute.js';
import {recoverySource} from './recovery-source.js';
import {reopenInfo,usedLimit} from './reopen.js';
import {z} from 'zod';
import {randomUUID} from 'node:crypto';
import {effortSchema,modelSchema} from '../config/fields.js';
import {retryFields} from '../config/runtime.js';
import {sitePolicy} from '../config/site-access.js';
import {rehearsal} from '../core/variant.js';
import {fail} from '../core/errors.js';
import {config,jobInput} from '../policy.js';
import {read,type RecordJob} from '../state.js';
import {append,cancelled,head,mutate} from '../sessions/events.js';
import {writeFact} from '../sessions/facts.js';
import {once} from '../storage/database.js';
import {portableSchema,profileFor,selectProfile} from '../extensions/instruction-profile.js';
import {activeSettings,commitSettings,differences,needsRestart,preserveTools,requested,revised,setRequest,settingsToken} from '../runtime/process-settings.js';

const write={job_id:z.uuid(),operation_id:z.uuid(),revision:z.int().positive(),expected_version:z.int().positive(),
 settings_token:z.string().regex(/^[a-f0-9]{64}$/)};
const schema=z.discriminatedUnion('op',[
 z.strictObject({op:z.literal('get'),job_id:z.uuid()}),
 z.strictObject({op:z.literal('retry_mode'),job_id:z.uuid(),...retryFields,
  expected_version:z.int().nonnegative().optional(),operation_id:z.string().trim().min(1).max(128).default(randomUUID)}),
 z.strictObject({...write,op:z.literal('raise_limits'),limits:z.strictObject({
  timeout:z.int().positive().optional(),max_turns:z.int().positive().optional(),token_budget:z.int().positive().optional()
 })}),
 z.strictObject({...write,op:z.literal('discard')}),
 z.strictObject({...write,op:z.literal('set'),compute:computeSchema.optional(),model:modelSchema,effort:effortSchema.nullable(),
  timeout:jobInput.shape.timeout,max_turns:jobInput.shape.max_turns,token_budget:jobInput.shape.token_budget,
  ...retryFields,retry_mode:retryFields.retry_mode.optional(),
  idle:z.boolean(),idle_minutes:z.int().min(1).max(10000),
  instructions:z.union([z.literal('keep'),z.literal('off'),portableSchema,
    z.strictObject({assistant_version:z.int().nonnegative()})]).default('keep')})
]);
function editable(r:RecordJob){
 if(rehearsal||r.backend!=='codex'||r.from||r.handoff||cancelled(r.id))return false;
 if(r.pid)return !!r.context?.processControl&&['running','answered','interrupted'].includes(r.status);
 return ['awaiting_confirmation','queued'].includes(r.status)||
  (['answered','sleeping'].includes(r.status)&&!!r.context?.restorable)||
  !!recoverySource(r);
}
export function processSummary(r:RecordJob){
 if(!editable(r))return;
 const pending=requested(r);
 return {pending:Object.keys(pending?.changes??{}),restart:!!pending&&(!!pending.upgrade||needsRestart(pending.changes))};
}
function form(r:RecordJob){
 if(r.status==='completed'){
  const info=reopenInfo(r);
  if(!info.reopen_limits)fail(info.reopen_blocked??'请刷新任务状态');
  return {job_id:r.id,revision:r.revision,event:r.event,settings_token:settingsToken(r,requested(r)),
   reopen_limits:info.reopen_limits,turns:r.meter.turns,used:r.meter.used,
   current:{timeout:r.job.timeout,max_turns:r.job.max_turns,token_budget:r.job.token_budget}};
 }
 if(!editable(r))fail('此任务无法直接修改。可以基于此单配置再建一单');
 const pending=requested(r),values=activeSettings(r);
 const assistant=profileFor(r);
 return {job_id:r.id,revision:r.revision,event:r.event,settings_token:settingsToken(r,pending),
  current:values,desired:{...values,...pending?.changes},pending:Object.keys(pending?.changes??{}),
  assistant,can_instruct:!r.job.fallback,provider:r.provider,live:!!r.pid,change_model:!r.context?.autoRoute,
  models:sitePolicy(r.provider)?.models??[config.providers[r.provider]?.model].filter(Boolean),
  used:r.meter.used,turns:r.meter.turns};
}
export function localProcessSettings(input:unknown){
 const q=schema.parse(input),id=q.job_id;
 if(q.op==='get')return form(read(id));
 return mutate(id,s=>once(s,id,q.operation_id,['process_settings',q],()=>{
  const r=read(id),pending=requested(r,s);
  if(q.op==='retry_mode'){
   head(s,id,q.expected_version);
   if(pending?.upgrade)fail('正在切换工作台版本，请稍后再调整重试方式');
   if(q.retry_mode!=='limited'&&q.retry_limit!==undefined)fail('仅有限重试可指定 retry_limit');
  }else if(r.revision!==q.revision||q.settings_token!==settingsToken(r,pending))
   fail('本次设置或任务已变化，请刷新核对');
  if(q.op==='raise_limits'){
   head(s,id,q.expected_version);
   const {reopen_limits:limits,reopen_blocked:blocked}=reopenInfo(r);
   if(!limits)fail(blocked??'请刷新任务状态');
   if(Object.keys(q.limits).length!==limits.length||
      limits.some(key=>(q.limits[key]??0)<=usedLimit(r,key)))
    fail('请将每项限额调高到已用量以上');
   const updated=revised(r,q.limits,q.operation_id);
   preserveTools(s,r,updated);
   const result=commitSettings(s,updated);
   return {ok:true,operation_id:q.operation_id,version:result.event,state:'saved'};
  }
  if(!editable(r))fail('本次设置或任务已变化，请刷新核对');
  if(!r.pid){
   head(s,id,q.expected_version);
   if(s.db.prepare('SELECT 1 FROM leases WHERE job=?').get(id))fail('正在启动或释放终端，请稍后刷新');
   if(s.db.prepare("SELECT 1 FROM deliveries WHERE job=? AND state IN ('claimed','uncertain')").get(id))
    fail('请先核对队首投递结果');
  }
  const discard=()=>{
   if(!pending)fail('没有待生效的修改');
   setRequest(s,id);
   const version=append(s,id,'settings.discarded',{});
   return {ok:true,operation_id:q.operation_id,version,state:'discarded'};
  };
  if(q.op==='discard')return discard();
  const before=activeSettings(r);
  // A narrow command-line edit must preserve all unrelated pending edits.
  const {model,effort,timeout,max_turns,token_budget,idle,idle_minutes,instructions}=q.op==='retry_mode'?
   {...before,...pending?.changes,instructions:'keep' as const}:q;
  if(q.op!=='retry_mode'&&effort==='disabled')fail('请选择推理档位或跟随客户端');
  let profile=Object.hasOwn(pending?.changes??{},'profile')?pending!.changes.profile??null:before.profile;
  if(instructions==='off')profile=null;
  else if(instructions!=='keep'){
   if(r.job.fallback)fail('请在单站任务中使用本次说明和技能');
   if('assistant_version' in instructions){
    const selected=profileFor(r);
    if(!selected||selected.version!==instructions.assistant_version)fail('助手说明或可用站点已变化，请刷新核对');
    profile=selected;
   }else profile=selectProfile(instructions,0)??null;
  }
  const compute=q.op==='set'&&q.compute?computeProfile(q.compute):pending?.changes.compute??before.compute;
  const retry_mode=q.retry_mode??pending?.changes.retry_mode??before.retry_mode;
  const retry_limit=q.retry_limit??pending?.changes.retry_limit??before.retry_limit;
  const changes=differences(before,{compute,model,effort,timeout,max_turns,token_budget,idle,idle_minutes,profile,retry_mode,retry_limit});
  if(!Object.keys(changes).length){
   if(pending)return discard();
   return {ok:true,operation_id:q.operation_id,version:r.event,state:'unchanged'};
  }
  const updated=revised(r,changes,q.operation_id);
  if(!r.pid){
   setRequest(s,id);
   preserveTools(s,r,updated);
   const result=commitSettings(s,updated);
   return {ok:true,operation_id:q.operation_id,version:result.event,state:'saved'};
  }
  // A live owner may be in the middle of streaming or saving an answer.
  // Signal separately and let the terminal apply changes at its own barrier.
  setRequest(s,id,{revision:r.revision,provider:r.provider,operation:q.operation_id,changes});
  const detail={action:'process_settings',operation:q.operation_id,fields:Object.keys(changes)};
  const version=append(s,id,'settings.requested',detail);
  writeFact(s,id,version,r.generation??0,{kind:'approval',data:detail});
  return {ok:true,operation_id:q.operation_id,version,state:needsRestart(changes)?'restart':'pending'};
 }));
}
