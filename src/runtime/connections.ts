import fs from 'node:fs';
import path from 'node:path';
import {checkText,fail} from '../policy.js';
import {dir,read,messages,enqueue,claimMessage,settleMessage,lease,type RecordJob} from '../state.js';
import {CapacityBusy,tryTurn} from '../orchestration/leases.js';
import {canRollover,shouldRollover,handoffText} from '../context/index.js';
import {compactJob} from '../context/coordinator.js';
import {acceptSteer} from '../sessions/steer.js';
import {prepareSteer,priorSteer,messageReceipt} from '../sessions/queue.js';
import {MagpieAdapter,selectCompactor,type MagpieBinding} from '../providers/magpie.js';
import {AppServer,protocolId,type AppConnection,type CompactOptions} from './app-server.js';
import {activeIssue} from '../permissions/active.js';

// A runtime owner passes the already initialized transport directly. Never accept a
// URL, an asserted capability from the browser, or a serialized connection.
export type TurnBoundary={turnId:string,generation:number,toolsSaved:boolean,usageSaved:boolean};
export type HandoffRequest={
 jobId:string,threadId:string,provider:string,model:string,effort?:string,generation:number,
 operation:string,checkpoint:string,prompt:string,allowed:()=>boolean
};
export interface AuthorizedRuntime {
 connection:AppConnection;
 magpie?:MagpieBinding;
 threadId:string;
 generation:number;
 revision:number;
 authorized:(job:RecordJob)=>boolean;
 methods:readonly string[];
 currentTurn:()=>string|undefined;
 verify?:CompactOptions['verify'];
 // The host owns the ordinary turn. Its storage barrier must resolve before we read the counters.
 afterTurn?:(turnId:string,signal:AbortSignal)=>Promise<TurnBoundary>;
 onHandoff?:(request:Readonly<HandoffRequest>,signal:AbortSignal)=>Promise<void>;
 onRecovery?:(status:'blocked'|'handoff'|'compacted'|'error'|'idle',turnId:string)=>void;
}
type Binding=AuthorizedRuntime&{server:AppServer,adapter:MagpieAdapter,abort:AbortController,busy:boolean,provider:string,model:string,effort?:string,stopped?:string};
const bound=new Map<string,Binding>();

function allowed(job:RecordJob,b:Binding,stopping=false){
 const c=job.context;
 return (stopping||!activeIssue(job))&&(!c?.deadline||Date.now()<c.deadline)&&
  job.provider===b.provider&&job.model===b.model&&job.job.effort===b.effort&&
  !['started','uncertain'].includes(c?.sdkExecution?.state)&&!job.result?.partial&&
  !b.abort.signal.aborted&&job.backend==='codex'&&job.job.approved_providers.includes(job.provider)&&
  (job.generation??0)===b.generation&&job.revision===b.revision&&
  ['answered','running'].includes(job.status)&&!job.retry&&!c?.paused&&!c?.revoked&&
  !c?.terminal?.controlled&&!c?.terminal?.uncertain&&!c?.terminal?.pending?.length&&!c?.terminal?.retryable&&
  !c?.approval&&!c?.terminal?.approval&&!job.result?.export_error&&
  !['pause','finish','cancel'].some(k=>fs.existsSync(path.join(dir(job.id),k)))&&b.authorized(job)===true;
}
function reserved(job:RecordJob){
 return ['running','uncertain'].includes(job.context?.compact?.state)
}
export function bindAppServer(id:string,options:AuthorizedRuntime){
 const job=read(id);
 if(bound.has(id)||reserved(job)||!protocolId(options?.threadId)||!Array.isArray(options.methods)||
    typeof options.authorized!=='function'||typeof options.currentTurn!=='function'||
    typeof options.connection?.subscribe!=='function'||typeof options.connection.request!=='function')
  fail('无法绑定此任务的 App Server 连接');
 const b:Binding={...options,provider:job.provider,model:job.model,effort:job.job.effort,methods:[...options.methods],server:new AppServer(options.connection),
  adapter:new MagpieAdapter(options.magpie?.generation===options.generation&&options.magpie.threadId===options.threadId?options.magpie:undefined),abort:new AbortController(),busy:false};
 if(!allowed(job,b))fail('无法绑定此任务的 App Server 连接');
 let off:(()=>void)|undefined;
 const dispose=()=>{
  if(b.abort.signal.aborted)return;
  if(bound.get(id)===b)bound.delete(id);
  b.abort.abort();b.adapter.dispose();off?.()
 };
 let turn=b.currentTurn();
 off=b.connection.subscribe(({method,params:p})=>{
  if(!b.afterTurn||b.busy||bound.get(id)!==b||p?.threadId!==b.threadId||
     p.generation!==undefined&&p.generation!==b.generation||!protocolId(p.turn?.id))return;
  if(method==='turn/started'){
   if(b.currentTurn()===p.turn.id)turn=p.turn.id;
   return
  }
  if(method!=='turn/completed'||!turn||turn!==p.turn.id)return;
  const ended=turn;
  turn=undefined;
  if(p.turn.status!=='completed'||b.stopped===ended)return;
  b.busy=true;
  void autoCompact(id,b,ended).catch(()=>'error' as const).then(status=>{
   b.busy=false;
   if(bound.get(id)===b)b.onRecovery?.(status,ended)
  }).catch(()=>process.emitWarning('运行时回调失败，请核对恢复记录'))
 },dispose);
 if(b.abort.signal.aborted){off();fail('App Server 已断开')}
 bound.set(id,b);
 return dispose
}
export function runtimeCapabilities(id:string):{steer:boolean,interrupt:boolean,compact:boolean,turnId?:string}{
 const b=bound.get(id),none={steer:false,interrupt:false,compact:false};
 if(!b||b.busy)return none;
 try{
  const r=read(id);
  if(!allowed(r,b,true)||reserved(r))return none;
  const turnId=b.currentTurn();
  if(turnId){
   if(!protocolId(turnId)||r.status!=='running'||b.stopped===turnId)return none;
   const steer=b.methods.includes('turn/steer')&&!activeIssue(r),interrupt=b.methods.includes('turn/interrupt');
   return steer||interrupt?{...none,steer,interrupt,turnId}:none
  }
  const boundary=[r.generation??0,r.interactions??0].join('/');
  return {...none,compact:!activeIssue(r)&&canCompact(r,b)&&r.context?.compact?.boundary!==boundary};
 }catch{return none}
}
export async function steerJob(id:string,expectedTurnId:string,text:string,signal:AbortSignal,
 operation?:string,expectedVersion?:number){
 const replay=(messageId:string)=>{
  const receipt=messageReceipt(id,operation!);
  if(!receipt.delivered)fail('插话已有记录，请核对消息回执和原队列');
  return {turnId:expectedTurnId,messageId};
 };
 if(operation!==undefined){
  const prior=priorSteer(id,expectedTurnId,text,operation);
  if(prior)return replay(prior.message_id);
 }
 const b=bound.get(id);
 if(!b||!expectedTurnId||typeof text!=='string'||!text.trim()||text.length>16000||text.includes('\0'))
  fail('当前连接或插话内容无效');
 checkText(text);
 const record=read(id);
 if(!allowed(record,b)||reserved(record)||!b.methods.includes('turn/steer'))fail('没有获准的插话连接');
 const staged=operation===undefined?undefined:prepareSteer(id,expectedTurnId,text,operation,expectedVersion??record.event!);
 if(staged&&!staged.fresh)return replay(staged.message_id);
 const messageId=staged?.message_id??enqueue(id,text,undefined,record.event);
 const cap=runtimeCapabilities(id);
 if(!cap.steer||cap.turnId!==expectedTurnId||messages(id)[0]?.id!==messageId)
  fail('当前轮次已变化或已有待发消息，插话内容已排队');
 const claim=claimMessage(id,record.generation??0,staged?.version??read(id).event,staged?.delivery_id);
 if(!claim)fail('消息已排队，当前有其他消息等待处理');
 if(claim.id!==messageId||claim.message!==text||!allowed(read(id),b)||b.currentTurn()!==expectedTurnId||signal.aborted){
  settleMessage(id,claim.delivery_id,'rejected');
  fail('任务或轮次已变化，已保留消息')
 }
 b.busy=true;
 try{
  const active=AbortSignal.any([signal,b.abort.signal,AbortSignal.timeout(30000)]);
  const receipt=await b.server.steer(b.threadId,expectedTurnId,text,active,b.generation);
  const live=read(id);
  if(active.aborted||!allowed(live,b)||reserved(live)||b.currentTurn()!==expectedTurnId)
   fail('插话回执已过期，需核对投递状态');
  acceptSteer(id,claim.delivery_id,live.event!,b.generation);
  return {...receipt,messageId}
 }catch(e){
  settleMessage(id,claim.delivery_id,'uncertain');
  throw e
 }finally{b.busy=false}
}
export async function interruptJob(id:string,expectedTurnId:string,signal:AbortSignal){
 const b=bound.get(id),cap=runtimeCapabilities(id);
 if(!b||!cap.interrupt||cap.turnId!==expectedTurnId)fail('当前轮次已变化或不支持停止');
 b.busy=true;
 try{
  const valid=()=>{
   const job=read(id),turn=b.currentTurn();
   return allowed(job,b,true)&&!reserved(job)&&(!turn||turn===expectedTurnId)
  };
  if(!valid()||b.currentTurn()!==expectedTurnId)fail('当前轮已变化');
  const active=AbortSignal.any([signal,b.abort.signal,AbortSignal.timeout(15000)]);
  const receipt=await b.server.interrupt(b.threadId,expectedTurnId,b.generation,active,valid);
  b.stopped=expectedTurnId;
  return receipt
 }finally{b.busy=false}
}
function canCompact(job:RecordJob,b:Binding){
 return !b.currentTurn()&&!!b.verify&&(b.adapter.available||b.methods.includes('thread/compact/start'))&&
  canRollover(job)&&!messages(job.id).some(m=>m.delivery_id)
}
async function runCompaction(job:RecordJob,b:Binding,signal:AbortSignal){
 // A connected client may have kept an idle PTY or have no PTY at all.
 // Acquire before publishing a checkpoint, so a busy site consumes no turn.
 let release:(()=>void)|undefined;
 if(job.status==='answered'){
  try{release=job.pid?tryTurn(job.id):lease(job.id)}
  catch(error){if(error instanceof CapacityBusy)return 'blocked' as const;throw error}
  if(!release)return 'blocked' as const;
 }
 try{return await compactAndHandoff(job,b,signal)}
 finally{release?.()}
}
async function compactAndHandoff(job:RecordJob,b:Binding,signal:AbortSignal){
 const active=AbortSignal.any([signal,b.abort.signal]);
 const result=await compactJob(job,{threadId:b.threadId,...selectCompactor(b.server,b.adapter),verify:b.verify!,
  signal:active,allowed:()=>allowed(read(job.id),b)});
 if(result!=='handoff'||!b.onHandoff)return result;
 const compact=job.context?.compact;
 const valid=()=>{
  const live=read(job.id);
  return !active.aborted&&allowed(live,b)&&!b.currentTurn()&&canRollover(live)&&
   live.interactions===job.interactions&&live.context?.compact?.op===compact?.op&&
   live.context?.compact?.state==='failed'&&!messages(job.id).some(m=>m.delivery_id)
 };
 if(!compact?.op||!compact.checkpoint||!valid())return 'blocked' as const;
 await b.onHandoff(Object.freeze({jobId:job.id,threadId:b.threadId,provider:b.provider,model:b.model,
  effort:b.effort,generation:b.generation,operation:compact.op,checkpoint:compact.checkpoint,
  prompt:handoffText(job),allowed:valid}),active);
 return result
}
async function autoCompact(id:string,b:Binding,turnId:string){
 const signal=AbortSignal.any([b.abort.signal,AbortSignal.timeout(150000)]);
 const prior=read(id);
 if(!allowed(prior,b)||reserved(prior))return 'blocked' as const;
 const proof=await b.afterTurn!(turnId,signal);
 const job=read(id);
 if(signal.aborted||proof?.turnId!==turnId||proof.generation!==b.generation||
    proof.toolsSaved!==true||proof.usageSaved!==true||!allowed(job,b)||!canCompact(job,b))
  return 'blocked' as const;
 if(!shouldRollover(job))return 'idle' as const;
 return runCompaction(job,b,signal)
}
export async function compactConnected(id:string,signal:AbortSignal,expectedVersion?:number){
 const b=bound.get(id);
 if(!b?.verify||!runtimeCapabilities(id).compact)fail('当前运行时无法核验压缩结果');
 b.busy=true;
 try{
  const job=read(id);
  if(expectedVersion!==undefined&&job.event!==expectedVersion)fail('版本已变化，请先核对任务');
  return await runCompaction(job,b,signal)
 }finally{b.busy=false}
}
