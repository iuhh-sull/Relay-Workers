import type {ExecutionPhase,Phase,ResponsePhase} from '../../shared/execution-phase.js';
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
 const result:ExecutionPhase={
  context_tokens:count(c?.tokens),context_limit:count(c?.capacity)||undefined,
  total_tokens:m.used>0||r.timing?.reported||m.input===0&&m.output===0?count(m.used):undefined,
  charges:r.timing?.charges
 };
 const current=sessions.get(r.id);
 const signal=current&&current.job.revision===r.revision&&current.job.pid===r.pid&&
  current.job.generation===r.generation?current:undefined;
 const live=signal?.snapshot();
 const phase=():Phase|undefined=>{
  if(r.status==='awaiting_confirmation'||r.status==='awaiting_approval')return 'approval';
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
  if(r.retry)return 'retry';
  if(live?.kind)return live.kind;
  if(c?.agents?.active)return 'network';
  if(c?.agents?.queued||signal?.queued)return 'queued';
  if(c?.terminal?.pending?.length)return 'receipts';
  if(r.preview_text)return 'responding';
  return signal?.stage??'waiting';
 };
 result.kind=phase();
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
