import {destination,siteFlags,sitePolicy,siteRestriction} from '../config/site-access.js';
import {effectiveContinuity} from '../config/runtime.js';
import {activeIssue} from '../permissions/active.js';
import {config,fail} from '../task-policy.js';
import {persist} from '../sessions/tasks.js';
import type {RecordJob} from '../state.js';
import {bindingFingerprint} from './idle.js';
import {Failure} from '../limits.js';
import type {RetryMode} from '../transport/retry-policy.js';

type Route={id:string,destination:string,retry_limit:number,retries:boolean,retry_mode?:RetryMode};

// This extra grant exists only on a locally reviewed submission. Legacy
// fallback jobs, MCP proposals and manual transfers never acquire it.
export function directRoutes(r:RecordJob):Route[]{
 if(!r.job.fallback||r.job.approved_providers.length<2||r.from)fail('请选择直接接收本次任务的候选站点');
 return r.job.approved_providers.map(id=>{
  const p=config.providers[id],policy=sitePolicy(id);
  if(!p||p.backend!=='codex'||p.strict_destination||p.upstream_gateway)
   fail('自动切站仅限未开启严格去向的直连交互站点');
  if(siteRestriction(policy,r.model))fail('自动切站候选已暂停或未允许本次模型，请核对候选列表');
  const {retry_limit,retries,retry_mode}=effectiveContinuity(id,p.relay_default,policy?.continuity,r.job.continuity);
  return {id,destination:destination(p),retry_limit,retries,...(retry_mode?{retry_mode}:{})};
 });
}

export function automaticDestinations(r:RecordJob):string[]|undefined{
 const routes:Route[]|undefined=r.context?.autoRoute;
 if(!routes||!r.job.fallback)return;
 return routes.map(item=>item.id);
}

export function transientCatalog(error:unknown){
 // The SDK wraps errors from its fetch implementation.
 const e=error instanceof Error&&error.cause instanceof Failure?error.cause:error;
 return e instanceof Failure&&e.transient&&!e.forbidden;
}

// Change ownership of the seat and the task body in the same write. A failed
// admission leaves both bound to the previous station. No network traffic
// occurs until the destination, assistant ceiling and tool policy are valid.
export function advanceRoute(r:RecordJob,attempted:Set<string>){
 const routes:Route[]|undefined=r.context?.autoRoute;
 if(!routes||!r.job.fallback||r.from||r.handoff||activeIssue(r)||r.context?.extensions?.receipts?.length)return false;
 attempted.add(r.provider);
 for(const next of routes){
  const p=config.providers[next.id],old=r.provider;
  if(attempted.has(next.id)||!r.job.approved_providers.includes(next.id)||!p||p.strict_destination||
     p.upstream_gateway||p.backend!=='codex'||next.destination!==destination(p))continue;
  const snapshot=r.context!.configSnapshot;
  const continuity={...snapshot.continuity,retry_limit:next.retry_limit,retries:next.retries,retry_mode:next.retry_mode};
  const switched:RecordJob={...r,provider:next.id,job:{...r.job,provider:next.id},
   context:{...r.context,destination:next.destination,configSnapshot:{...snapshot,provider:next.id,...siteFlags(p),continuity}},
   preview_text:undefined,retry:undefined,
   activity:[...r.activity.slice(-11),'按本单授权自动切站 · '+old+' → '+next.id+' · 保留原模型 '+r.model]};
  if(activeIssue(switched))continue;
  switched.context!.binding=bindingFingerprint(switched);
  try{
   persist(switched,undefined,[{kind:'recovery',data:{reason:'approved_fallback',from:old,to:next.id,model:r.model}}]);
  }catch{
   // A full or unavailable candidate does not invalidate another approved choice.
   continue;
  }
  Object.assign(r,switched);
  return true;
 }
 return false;
}
