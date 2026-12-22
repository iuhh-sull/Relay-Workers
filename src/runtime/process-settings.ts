import type {Compute} from '../../shared/compute.js';
import {taskCompute} from '../application/sandbox.js';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {RecordJob} from '../state.js';
import {settings} from '../context/continuity.js';
import {requireActive} from '../permissions/active.js';
import {binding,getLocal,policyKey,setLocal,type ToolPolicy} from '../permissions/live-tools.js';
import {config,fail,jobInput,validate} from '../policy.js';
import {retryPlan,type RetryMode} from '../transport/retry-policy.js';
import {store,type Store} from '../storage/database.js';
import {append,head,mutate} from '../sessions/events.js';
import {current,put} from '../sessions/records.js';
import {saveCheckpoint} from '../sessions/checkpoints.js';
import {writeFact} from '../sessions/facts.js';
import type {profileFor} from '../extensions/instruction-profile.js';
import {bindingFingerprint} from './idle.js';
import {rebindProgress} from './progress.js';

export type Values={
 compute?:Compute,
 model:string,effort:string|null,timeout:number,max_turns:number,token_budget:number,
 retry_mode:RetryMode,retry_limit:number,
 idle:boolean,idle_minutes:number,profile:NonNullable<ReturnType<typeof profileFor>>|null
};
type Changes=Partial<Values>;
type Request={operation:string,revision:number,provider:string,changes:Changes,upgrade?:true};
const key=(id:string)=>'process:pending:'+id;
export function requested(r:RecordJob,s=store()){
 return getLocal<Request>(s,key(r.id));
}
export function setRequest(s:Store,id:string,request?:Request){
 if(request)setLocal(s,key(id),request);
 else s.db.prepare('DELETE FROM meta WHERE key=?').run(key(id));
}
export function activeSettings(r:RecordJob):Values{
 const {timeout,max_turns,token_budget,effort}=r.job;
 const idle=settings(r);
 const gateway=!!config.providers[r.provider]?.upstream_gateway;
 const retry=retryPlan(idle,gateway);
 return {compute:r.compute??taskCompute(),model:r.model,effort:effort??null,timeout,max_turns,token_budget,
  retry_mode:retry.mode,retry_limit:retry.limit||(gateway?1:5),
  idle:idle.idle!==false,idle_minutes:idle.idle_minutes??10,profile:r.context?.instructionProfile??null};
}
export function differences(before:Values,desired:Values):Changes{
 return Object.fromEntries(Object.entries(desired).filter(([key,value])=>!isDeepStrictEqual(before[key as keyof Values],value)));
}
// An advancing token counter shouldn't invalidate an open settings form.
// Compare the actual settings and any newer edit instead.
export function settingsToken(r:RecordJob,pending?:Request){
 return createHash('sha256').update(JSON.stringify([r.id,r.revision,r.provider,r.context?.destination,
  r.staged,activeSettings(r),pending?.operation])).digest('hex');
}
export function needsRestart(changes:Changes){
 return ['model','effort','profile','compute'].some(k=>Object.hasOwn(changes,k));
}
// Settings never change the provider, workspace, assistant or allowed tools.
// Carry the exact current grant across the revision inside the same commit,
// leaving expired grants and one-shot terminal commands behind.
export function preserveTools(s:Store,previous:RecordJob,next:RecordJob){
 const k=policyKey(previous),policy=getLocal<ToolPolicy>(s,k);
 if(!policy||policy.binding!==binding(previous))return;
 delete policy.reload;
 delete policy.stop;
 setLocal(s,k,{...policy,binding:binding(next)});
}
export function revised(r:RecordJob,changes:Changes,operation:string,live=false){
 const next=structuredClone(r),c=next.context??={},snapshot=c.configSnapshot??={};
 const prior=activeSettings(r);
 const {model,effort,timeout,max_turns,token_budget,idle,idle_minutes,profile,retry_mode,retry_limit}={...prior,...changes};
 if(c.binding&&c.binding!==bindingFingerprint(r))fail('原任务模型或站点绑定已变化，请重新核对');
 if(model!==prior.model&&r.context?.autoRoute)fail('自动切站任务需沿用已授权的模型');
 if(model!==prior.model){
  next.model=next.job.model=snapshot.model=model;
  c.capacity=snapshot.cli?.model_context_window;
  delete c.limitHandled;
  snapshot.sources={...snapshot.sources,model:'session'};
 }
 if(effort!==prior.effort){
  next.job.effort=snapshot.effort=effort??undefined;
  snapshot.sources={...snapshot.sources,model_reasoning_effort:'session'};
 }
 if(timeout!==prior.timeout){
  next.job.timeout=timeout;
  if(live&&timeout)c.deadline=Date.now()+timeout*1000;
  else delete c.deadline;
 }
 if(changes.compute){
  next.job.compute=next.compute=changes.compute;
  delete c.appliedCompute;
  delete c.oom;
 }
 next.job.max_turns=max_turns;
 if(token_budget!==prior.token_budget)next.job.token_reservation??=prior.token_budget;
 next.job.token_budget=token_budget;
 if(idle!==prior.idle||idle_minutes!==prior.idle_minutes){
  next.job.continuity={...next.job.continuity,idle,idle_minutes};
  snapshot.continuity={...settings(r),idle,idle_minutes};
 }
 if(retry_mode!==prior.retry_mode||retry_limit!==prior.retry_limit){
  const policy={retry_mode,retry_limit,retries:retry_mode!=='off'};
  next.job.continuity={...next.job.continuity,...policy};
  snapshot.continuity={...settings(r),...snapshot.continuity,...policy};
  if(c.autoRoute)c.autoRoute=c.autoRoute.map((route:object)=>({...route,...policy}));
 }
 if(profile)c.instructionProfile=profile;
 else delete c.instructionProfile;
 if(!live){
  next.revision++;
  // A restart follows any hot-applied reminder change. Rebase the
  // absolute reminder on wake, even if only the model remains pending.
  delete c.deadline;
 }
 delete c.prepared;
 if(c.binding)c.binding=bindingFingerprint(next);
 c.processSettings={operation,fields:Object.keys(changes),at:Date.now()};
 validate(jobInput.parse(next.job));
 requireActive(next);
 rebindProgress(r,next);
 return next;
}
export function commitSettings(s:Store,r:RecordJob){
 const now=Date.now();
 const next=put(s,r,r.event!,now);
 const event=append(s,r.id,'task.updated',{checkpoint:'settings',fields:r.context!.processSettings.fields},now);
 writeFact(s,r.id,event,r.generation??0,{kind:'approval',data:{action:'process_settings',...r.context!.processSettings}});
 saveCheckpoint(s,next,event,'settings');
 return next;
}

// Only the owner enters here between requests. Never touch a request already
// on the wire, its retry fingerprint, or an unacknowledged terminal input.
export function applyLiveSettings(r:RecordJob,request:Request){
 if(request.upgrade)return;
 const {timeout,max_turns,token_budget,idle,idle_minutes,retry_mode,retry_limit}=request.changes;
 const hot=Object.fromEntries(Object.entries({timeout,max_turns,token_budget,idle,idle_minutes,retry_mode,retry_limit}).filter(([,v])=>v!==undefined));
 if(!Object.keys(hot).length)return;
 const next=mutate(r.id,s=>{
  const cursor=head(s,r.id),latest=current(s,r.id);
  if(requested(r,s)?.operation!==request.operation||cursor.write>(r.event??0)||latest.pid!==process.pid||
     request.revision!==r.revision||request.provider!==r.provider||latest.status!==r.status)
   fail('本次设置已变化，请刷新核对');
  const updated=revised({...r,event:cursor.seq},hot,request.operation,true);
  const rest={...request.changes};
  for(const key of Object.keys(hot))delete rest[key as keyof Changes];
  setRequest(s,r.id,needsRestart(rest)?{...request,changes:rest}:undefined);
  updated.activity=[...updated.activity.slice(-11),'本次设置已更新，保留累计用量'];
  return commitSettings(s,updated);
 });
 Object.assign(r,next);
}
export function prepareRestart(request:Request){
 return (s:Store,r:RecordJob)=>{
  if(r.pid!==process.pid||!r.context?.restorable||request.revision!==r.revision||request.provider!==r.provider||
    requested(r,s)?.operation!==request.operation)fail('本次设置已变化，请刷新核对');
  const next=revised(r,request.changes,request.operation);
  preserveTools(s,r,next);
  if(next.context?.toolRuntime)next.context.toolRuntime.connected=false;
  next.activity=[...next.activity.slice(-11),request.upgrade?'已保存现场，等待新版工作台接续':'已保存本次设置与现场，下次发送时使用新配置'];
  setRequest(s,r.id);
  return next;
 };
}
