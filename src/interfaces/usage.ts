import {siteFlags} from '../config/site-access.js';
import {config} from '../task-policy.js';
import {displayedUsage} from '../transport/accounting.js';
import {shared} from '../transport/circuit.js';
import {knownCategory} from '../transport/categories.js';
import {rehearsal} from '../core/variant.js';
import {metric} from '../gateway.js';
import {store} from '../storage/database.js';
import type {RecordJob} from '../state.js';
import {queueWait} from '../orchestration/scheduler.js';

function count(value:unknown){
 return typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:null;
}

// A rolling window, a process counter and a shared cooldown have separate
// scopes. A busy or damaged cooldown store must not hide saved task usage.
function sharedState(r:RecordJob,now:number){
 if(rehearsal)return;
 try{return shared.inspect(r.provider,r.model,now)}catch{return}
}
export function channelStats(r:RecordJob,now=Date.now()){
 const seen=metric(r.provider),success=count(seen.success),errors=count(seen.errors);
 const outcomes=success===null||errors===null?null:success+errors;
 return {scope:'provider_current_process',success,errors,error_rate:outcomes?errors!/outcomes:null,
  attempts:count(seen.attempts),retries:count(seen.retries),last_failure:knownCategory(seen.lastFailure)??null,
  last_success_ms:success&&Number.isFinite(seen.ms)&&seen.ms>=0?seen.ms:null,
  cooldown_until:seen.cooldown||null,last_requests_remaining:count(seen.requestsRemaining),shared:sharedState(r,now)};
}

// Only committed attempt facts have a local timestamp. A missing or combined
// attempt fact makes the rolling count ambiguous, so leave that field unknown.
function recentAttempts(r:RecordJob,now:number){
 if(!r.meter.attempts||!r.event)return null;
 const {db}=store();
 const row=db.prepare(`SELECT count(*) AS total,
  sum(CASE WHEN e.at>? AND e.at<=? THEN 1 ELSE 0 END) AS recent
  FROM facts f JOIN events e ON e.job=f.job AND e.seq=f.seq
  WHERE f.job=? AND f.kind='attempt' AND f.seq<=?`).get(now-60000,now,r.id,r.event);
 return row?.total===r.meter.attempts?count(row.recent):null;
}

export function routeDetails(r:RecordJob){
 const flags=siteFlags(r.context?.configSnapshot??config.providers[r.provider]);
 return {...flags,...(flags.upstream_gateway?{usage_scope:'仅统计 Relay 与网关之间的请求，底层重试和实际账单以上游网关为准。'}:{})};
}
export function usageDetails(r:RecordJob,now=Date.now()){
 const m=r.meter,c=r.context;
 const user=count(c?.userCount),assistant=count(c?.assistantCount),tools=count(c?.toolCount);
 const complete=r.interactions!==undefined&&r.interactions===(user??0)+(assistant??0)+(tools??0);
 const input=count(m.input),output=count(m.output),cached=count(m.cached);
 // An explicit zero is meaningful even after its sample leaves the recent list.
 const total=m.used>0||input===0&&output===0||r.timing?.reported?count(m.used):null;
 const non_cached=total!==null&&cached!==null?Math.max(0,total-cached):null;
 const cache_hit_ratio=input&&cached!==null?Number((cached/input).toFixed(4)):null;
 return {...routeDetails(r),
  local:{user_messages:user??(complete?0:null),assistant_messages:assistant??(complete?0:null),
   tool_calls:m.tools,interaction_tools:tools??(complete?0:null),interactions:count(r.interactions),
   current_window:count(c?.window),logical_turns:m.turns,auxiliary_turns:count(m.titles),
   attempts:count(m.attempts),attempts_last_60s:recentAttempts(r,now),retries:count(m.retries),
   compactions:count(m.compactions),handoffs:count(m.handoffs),queue_wait_ms:queueWait(r,now),
   first_response_ms:r.timing?.latest?.headers_ms??null,first_event_ms:r.timing?.latest?.first_event_ms??null,
   full_response_ms:r.timing?.latest?.duration_ms??null,tool_duration_ms:r.timing?.tools?r.timing.tool_ms:null,
   timed_tools:r.timing?.tools??null,measured_attempts:r.timing?.attempts??null,
   retry_and_window_wait_ms:r.timing?.attempts?r.timing.wait_ms:null},
  recent_attempts:r.timing?.recent,
  token_policy:r.backend==='sdk'?'reported_usage_limit':'reminder',
  tokens:{source:'accumulated_usage',input,output,cached,non_cached,cache_hit_ratio,total,budget:r.job.token_budget||null,
   reservation:r.job.token_reservation??r.job.token_budget,mode:r.backend==='sdk'?'limit':'reminder',
   remaining_budget:r.job.token_budget&&total!==null?Math.max(0,r.job.token_budget-total):null},
  channel:channelStats(r,now),rolling:displayedUsage(r.provider,now),
  billing:{source:r.timing?.charges?.length?'reported':'unavailable',balance:null,group_balance:null,
    estimated_cost:null,currency:null,basis:null,...(r.timing?.charges?.length?{reported_charges:r.timing.charges}:{})}
 };
}
