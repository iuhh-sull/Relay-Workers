import type {ExecutionPhase,Phase,ResponsePhase} from '../../shared/execution-phase.js';
import {store} from '../storage/database.js';
import type {RecordJob} from '../state.js';

const sessions=new Map<string,ExecutionSignals>();
const count=(n:unknown)=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0?n:undefined;

// One entry per live terminal. The panel runs in the same process. In other
// processes use the last durable facts only, never infer activity from logs.
// Incoming fragments do not advance the task version, timeouts or idle clock.
export class ExecutionSignals {
 private requests=new Map<symbol,{kind:ResponsePhase,at:number}>();
 private lastPoll?:number;
 private stalled=false;
 stage:Phase='starting';
 queued=false;
 constructor(readonly job:RecordJob,private clock=Date.now){sessions.set(job.id,this)}
 close(){if(sessions.get(this.job.id)===this)sessions.delete(this.job.id)}
 poll=(signal:'timeout'|'data')=>{
  this.stalled=signal==='timeout';
  if(!this.stalled)this.lastPoll=this.clock();
 };
 request(){
  const id=Symbol();
  return {
   signal:(kind:ResponsePhase)=>this.requests.set(id,{kind,at:this.clock()}),
   finish:()=>this.requests.delete(id)
  };
 }
 snapshot(){
  const pending=[...this.requests.values()];
  const latest=pending.sort((a,b)=>b.at-a.at)[0];
  // A local PTY poll is short even during a long command or a slow model
  // response. Only warn about an actual unanswered poll. A quiet stream is
  // not evidence that the worker has stopped responding.
  return {kind:latest?.kind,signal_at:this.stalled?this.lastPoll:latest?.at??this.lastPoll,
    unresponsive:this.stalled||undefined};
 }
}

export function executionPhase(r:RecordJob):ExecutionPhase {
 const c=r.context,m=r.meter;
 const totalTokens=m.used>0||r.timing?.reported||m.input===0&&m.output===0?count(m.used):undefined;
 const cachedTokens=count(m.cached),inputTokens=count(m.input);
 const result:ExecutionPhase={
  context_tokens:count(c?.tokens),context_limit:count(c?.capacity)||undefined,
  total_tokens:totalTokens,
  non_cached_tokens:totalTokens!==undefined&&cachedTokens!==undefined?Math.max(0,totalTokens-cachedTokens):undefined,
  cache_hit_ratio:inputTokens&&cachedTokens!==undefined?Number((cachedTokens/inputTokens).toFixed(4)):undefined,
  charges:r.timing?.charges
 };
 const current=sessions.get(r.id);
 const signal=current&&current.job.revision===r.revision&&current.job.pid===r.pid&&
  current.job.generation===r.generation?current:undefined;
 const live=signal?.snapshot();
 const phase=():Phase|undefined=>{
  if(r.status==='awaiting_confirmation'||r.status==='awaiting_approval')return 'approval';
  // Enqueuing for a sleeping terminal sets answered before it is woken.
  // Check only queue metadata. A claimed or uncertain delivery needs its receipt.
  if(r.status==='answered'&&!r.pid&&c?.restorable&&r.result?.answer&&!r.result.partial&&!r.retry&&
   store().db.prepare(`SELECT 1 FROM messages WHERE job=? AND NOT EXISTS
    (SELECT 1 FROM deliveries WHERE job=? AND state IN ('claimed','uncertain')) LIMIT 1`).get(r.id,r.id))return 'waking';
  if(r.status==='queued'||signal?.queued&&['answered','interrupted'].includes(r.status))return 'queued';
  if(r.status==='interrupted'){
   if(c?.awaitingInput&&r.pid)return 'input';
   if(c?.terminal?.halted||c?.recoveryCause==='disconnected'||c?.terminal?.pollTimeout)return 'offline';
  }
  if(r.status!=='running')return;
  if(c?.approval?.decision==='prompt')return 'approval';
  if(c?.terminal?.switching)return 'handoff';
  if(signal?.stage==='collecting')return 'collecting';
  if(c?.toolRuntime?.running||c?.terminal?.executing)return 'tools';
  if(r.retry){
   if(!r.retry.in_flight)return 'retry';
   return live?.kind&&live.kind!=='retry'?live.kind:'network';
  }
  if(live?.kind)return live.kind;
  if(c?.agents?.active)return 'network';
  if(c?.agents?.queued||signal?.queued)return 'queued';
  if(c?.terminal?.pending?.length)return 'receipts';
  if(!signal&&r.summary&&!r.result)return 'collecting';
  if(r.preview_text)return 'responding';
  return signal?.stage??'waiting';
 };
 result.kind=phase();
 if(result.kind==='retry'&&r.retry&&!r.retry.in_flight){
  const scope='scope' in r.retry?r.retry.scope:undefined;
  const cause='cause' in r.retry?r.retry.cause:undefined;
  if(scope==='request'||scope==='site'||scope==='model')result.retry_scope=scope;
  if(cause==='backoff'||cause==='retry_after'||cause==='cooldown'||cause==='probe'||cause==='window')
   result.retry_cause=cause;
  const at=count(r.retry.nextAt);
  if(cause!=='probe'&&at&&at<=8640000000000000)result.next_retry_at=at;
 }
 if(r.status==='running'&&live){
  result.signal_at=live.signal_at;
  result.unresponsive=live.unresponsive;
 }
 if(r.status==='interrupted'&&c?.terminal?.pollTimeout){
  result.signal_at=count(c.terminal.pollTimeout.at);
  result.unresponsive=true;
 }
 return result;
}
