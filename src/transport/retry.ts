import {observeAttempt} from './observe.js';
import {setTimeout as delay} from 'node:timers/promises';
import {accounting,type Attempt} from './accounting.js';
import {Failure,httpFailure,withRetryHeaders,ProviderLimit} from '../limits.js';
import {WorkerError,config} from '../policy.js';
import {CircuitRequest,shared,modelCircuit,type CircuitStore} from './circuit.js';
import {KeyPoolRequest,keyPoolFault,sharedKeyPool,type KeyPoolStore,type KeyPoolStrategy,type KeySlotConfig} from './key-pool.js';
import {knownCategory,type Category} from './categories.js';
import {attemptUsage,elapsed,type Observer,type RejectReason,type RetryDecision,type Sample} from './timing.js';
import {retriesPerRound,retryPlan,retryPosition,type RetrySettings} from './retry-policy.js';
export type {RetrySettings} from './retry-policy.js';

export type Runtime={
 now:()=>number,random:()=>number,sleep:(ms:number,signal:AbortSignal)=>Promise<void>,
 circuits:CircuitStore,keyPool?:KeyPoolStore,accounting?:typeof accounting
};
export const runtime:Runtime={now:()=>Date.now(),random:()=>Math.random(),sleep:(ms,signal)=>delay(ms,undefined,{signal}),circuits:shared,keyPool:sharedKeyPool,accounting};
type WaitDetails={cause:'backoff'|'retry_after'|'cooldown'|'probe'|'window',
 scope:'request'|'site'|'model',window?:string[],category?:Category};
export type RetryNotice=WaitDetails&{attempt:number,nextAt:number,reason:string,
 since:number,kind?:Attempt['kind'],retry_index:number,retry_limit:number,
 retry_mode?:'continuous'|'limited',retry_round?:number,retry_id?:string,in_flight?:boolean};
type KeyPoolOption={
 slots:readonly KeySlotConfig[],strategy?:KeyPoolStrategy,store?:KeyPoolStore
};
type Options={
 retry?:RetrySettings,stopRetry?:AbortSignal,
 id:string,model?:string,signal:AbortSignal,clock?:Runtime,deadline?:number,traffic?:Attempt,
 keyPool?:KeyPoolOption,
 timing?:(sample:Sample)=>void,
 check?:()=>void,onAttempt?:(n:number)=>void,onWait?:(notice:RetryNotice)=>void,
 onFailure?:(f:Failure,until:number)=>void,canReplay?:()=>boolean
};
const backoff=[2000,4000,8000,16000,30000];
// Static sanitized codes only — never echo raw response text, URLs or secrets.
function classifyRejection(e:unknown):RejectReason{
 if(e&&typeof e==='object'&&(e as {name?:unknown}).name==='CapabilityDenied')
  return (e as {reason?:unknown}).reason==='changed'?'policy_changed':'capability_denied';
 if(e instanceof WorkerError){
  const m=e.message;
  if(/时限/.test(m))return 'deadline_exceeded';
  if(/响应数据过大|响应事件过多/.test(m))return 'response_too_large';
  if(/未提供可用正文|仅返回空白|重复输出项|重复.*工具调用/.test(m))return 'empty_or_duplicate_output';
  if(/模型目录|模型名称|未允许本次模型/.test(m))return 'model_unavailable';
  if(/推理强度|推理档位/.test(m))return 'effort_conflict';
  if(/未授权公开检索|未批准的服务端能力|未授权/.test(m))return 'capability_denied';
  if(/权限|配置或会话已变化|确认范围/.test(m))return 'policy_changed';
  if(/工具|命名空间|角色|输出|参数|call_id|重复/.test(m))return 'invalid_output_schema';
 }
 return 'rejected_unknown';
}

export async function recover<T>(opts:Options,attempt:(report:(usage:unknown)=>void,observer:Observer,slotId?:string)=>Promise<T>):Promise<T>{
 const {signal,clock=runtime}=opts,logical={};
 const gateway=!!config.providers[opts.id]?.upstream_gateway;
 const {mode,limit}=retryPlan(opts.retry,gateway);
 // Background title generation and discovery must never occupy the main
 // terminal indefinitely. Only interactive Responses requests opt in.
 const continuous=mode==='continuous'&&(!opts.traffic||opts.traffic.kind==='responses');
 const maxRetries=continuous?retriesPerRound:mode==='off'?0:limit;
 const waitSignal=opts.stopRetry?AbortSignal.any([signal,opts.stopRetry]):signal;
 if(!Number.isSafeInteger(maxRetries)||maxRetries<0||maxRetries>100)throw new WorkerError('自动重试次数无效');
 const circuit=new CircuitRequest(clock.circuits,opts.id,opts.traffic?.kind);
 // A failed catalog request has no model, so isolate it in its own bucket.
 const target=opts.model||(gateway?'@catalog':undefined);
 const model=target?new CircuitRequest(clock.circuits,modelCircuit(opts.id,target),opts.traffic?.kind):undefined;
 const circuits=model?[circuit,model]:[circuit];
 const poolSlots=opts.keyPool&&opts.keyPool.slots.length>1?opts.keyPool.slots:undefined;
 const pool=poolSlots?new KeyPoolRequest(opts.keyPool!.store??clock.keyPool??sharedKeyPool,opts.id,poolSlots,opts.keyPool!.strategy??'priority'):undefined;
 const triedInWave=new Set<string>();
 let waveRotations=0,rotatedNext=false,backoffAttempts=0,lastPoolFailure:Failure|undefined;
 let lastWait:RetryNotice|undefined,waiting=0,waitSince:number|undefined;
 function check(){
  signal.throwIfAborted();
  opts.stopRetry?.throwIfAborted();
  if(opts.deadline&&clock.now()>=opts.deadline)throw new WorkerError('达到任务时限');
  opts.check?.();
  opts.stopRetry?.throwIfAborted();
 }
 async function wait(nextAt:number,n:number,reason:string,details:WaitDetails){
  // A revoked request must not wait behind somebody else's cooldown.
  // The reservation still rechecks the policy before any network attempt.
  const checkSite=()=>{if(opts.traffic)clock.accounting?.requirePolicy(opts.id,opts.traffic,opts.model)};
  checkSite();
  if(opts.deadline&&nextAt>=opts.deadline)throw new WorkerError('重试等待超过任务时限');
  const {window}=details;
  waitSince??=clock.now();
  // A probe's nextAt is a local recheck, not a new provider instruction.
  // Keep polling and checking permissions without writing a checkpoint and
  // notifying the user twice per second while the same probe is in flight.
  const repeated=lastWait?.attempt===n&&lastWait.cause===details.cause&&
   lastWait.scope===details.scope&&lastWait.category===details.category&&lastWait.reason===reason&&
   (details.cause==='probe'||details.cause==='window'&&lastWait.nextAt===nextAt);
  if(!repeated){
   const notice:RetryNotice={attempt:n,nextAt,reason,...details,since:waitSince,kind:opts.traffic?.kind,
    retry_index:n-1,retry_limit:maxRetries,
    ...(continuous?{retry_mode:'continuous' as const,...retryPosition(n)}:{})};
   opts.onWait?.(notice);
   lastWait=notice;
  }
  // Bound timers even when using a test transport with no local policy.
  const interval=window||(clock.accounting&&opts.traffic)?5000:2147483647;
  check();
  while(nextAt>clock.now()){
   // Recheck local revocation during long server-directed waits without
   // shortening Retry-After, emitting extra notices or sending probes.
   const before=clock.now();
   try{await clock.sleep(Math.min(interval,Math.max(1,nextAt-before)),waitSignal)}
   catch(e){signal.throwIfAborted();opts.stopRetry?.throwIfAborted();throw e}
   waiting+=elapsed(before,clock.now());
   if(window||nextAt<=clock.now())break;
   // Let the terminal mark this attempt as suspended before a local
   // policy rejection would turn it into a non-resumable error.
   check();checkSite();
  }
 }
 try{
  for(let n=1;;n++){
   check();
   let ticket:string|undefined;
   let slotId:string|undefined;
   for(;;){
    const channelUntil=circuit.enter(clock.now());
    const until=channelUntil||model?.enter(clock.now());
    if(!until){
     if(pool){
      let acq=pool.acquire(clock.now(),triedInWave.size?triedInWave:undefined);
      if(!acq.ok&&triedInWave.size){
       triedInWave.clear();waveRotations=0;rotatedNext=false;
       acq=pool.acquire(clock.now());
      }
      if(!acq.ok){
       for(const scope of circuits){scope.finish(clock.now(),'aborted');scope.release()}
       if(acq.reason==='exhausted'){
        if(lastPoolFailure)throw lastPoolFailure;
        const cat=acq.category??'quota';
        throw new Failure(cat,false,Math.max(0,(acq.until??clock.now())-clock.now()));
       }
       await wait(acq.until??clock.now()+500,n,acq.reason==='probe'?'等待同站密钥恢复探测':'同站密钥池冷却',
        {scope:'site',cause:acq.reason==='probe'?'probe':'cooldown',category:acq.category});
       check();continue;
      }
      slotId=acq.slotId;
     }
     if(!clock.accounting||!opts.traffic)break;
     const slot=clock.accounting.reserve(opts.id,opts.traffic,clock.now(),opts.model);
     if(slot.ok){ticket=slot.ticket;break}
     // Don't hold a circuit's half-open probe while a site window is full.
     pool?.finish(clock.now(),'aborted');pool?.release();slotId=undefined;
     for(const scope of circuits){scope.finish(clock.now(),'aborted');scope.release()}
     if(slot.nextAt===null)throw new ProviderLimit('rate',0,'本次输入估算超过站点整个 Token 窗口，请核对材料或调整站点限额');
     const label=slot.reasons.map(r=>r==='requests'?'请求次数':'Token 用量').join('和');
     await wait(slot.nextAt,n,'等待本站'+label+'滚动窗口释放',{scope:'site',cause:'window',window:slot.reasons});
     check();continue
    }
    if(!channelUntil)circuit.finish(clock.now(),'aborted');
    const pending=channelUntil?circuit.waiting:model?.waiting;
    await wait(until,n,pending?.cause==='probe'?'等待同站恢复请求':channelUntil?'渠道共享冷却':gateway?(opts.model?'当前模型冷却':'目录请求冷却'):'模型容量冷却',
     {scope:channelUntil?'site':'model',cause:pending?.cause??'cooldown',category:pending?.category});
    check()
   }
   const heartbeat=setInterval(()=>{try{for(const scope of circuits)scope.renew(clock.now());pool?.renew(clock.now())}catch{/* lease expires if storage stays unavailable */}},15000);
   let failure:Failure,started=false,usage:unknown,sample:Sample|undefined,decision:RetryDecision;
   let observed:ReturnType<typeof observeAttempt>;
   let hotSwap=false;
   try{
    check();opts.onAttempt?.(n);
    signal.throwIfAborted();
    started=true;
    if(opts.traffic)observed=observeAttempt(opts.id,logical);
    if((opts.timing||observed)&&opts.traffic)sample={kind:opts.traffic.kind,at:clock.now(),attempt:n,wait_ms:waiting,
     duration_ms:0,outcome:'rejected',...(slotId?{slot_id:slotId}:{}),...(rotatedNext?{key_rotated:true}:{})};
    waiting=0;waitSince=undefined;lastWait=undefined;
    const result=await attempt(value=>{if(value!=null)usage=value},{
     headers(res){if(sample){sample.status=res.status;sample.headers_ms=elapsed(sample.at,clock.now())}},
     first(){if(sample)sample.first_event_ms??=elapsed(sample.at,clock.now())},
     warning(issue){if(sample&&(sample.stream_warnings?.length??0)<8)(sample.stream_warnings??=[]).push(issue)}
    },slotId);
    signal.throwIfAborted();
    if(opts.deadline&&clock.now()>=opts.deadline)throw new WorkerError('达到任务时限');
    if(sample)sample.outcome='complete';
    pool?.finish(clock.now(),'success');
    for(const scope of circuits)scope.finish(clock.now(),'success');
    return result
   }catch(e){
    const fault=pool&&e instanceof Failure?keyPoolFault(e.category):null;
    const canSwap=!!(pool&&poolSlots&&slotId&&fault&&e instanceof Failure&&!e.forbidden&&!signal.aborted&&!opts.stopRetry?.aborted&&
     waveRotations<poolSlots.length-1&&pool.hasAlternative(clock.now(),new Set([...triedInWave,slotId])));
    // One replay decision drives both the diagnostic and the actual retry.
    // Eligibility remains subject to the live task budget and authorization.
    if(signal.aborted)decision='aborted';
    else if(!(e instanceof Failure))decision='rejected';
    else if(e.forbidden)decision='forbidden';
    else if(canSwap){
     try{decision=opts.canReplay?.()===false?'unsafe':'eligible'}
     catch{decision='unsafe'}
     if(decision==='eligible')hotSwap=true;
    }else if(!e.transient)decision='permanent';
    else if(opts.stopRetry?.aborted)decision='aborted';
    else if(!continuous&&backoffAttempts>=maxRetries)decision='exhausted';
    else{
     try{decision=opts.canReplay?.()===false?'unsafe':'eligible'}
     catch{decision='unsafe'} // Uncertain replay must still settle the attempt and its cooldown.
    }
    if(sample){
     sample.retry_decision=decision;sample.retryable=decision==='eligible';
     if(signal.aborted)sample.outcome='aborted';
     else if(e instanceof Failure){
      sample.outcome='failure';sample.category=knownCategory(e.category)??'unknown';
      if(e.status)sample.status??=e.status;
      if(e.retryMs)sample.retry_after_ms=e.retryMs;
      if(e.forbidden)sample.forbidden=true;
     }else if(decision==='rejected'){
      sample.reason_code=classifyRejection(e);
     }
    }
    if(signal.aborted||!(e instanceof Failure)){
     pool?.finish(clock.now(),'aborted');
     for(const scope of circuits)scope.finish(clock.now(),'aborted');
     signal.throwIfAborted();throw e
    }
    failure=e
   }finally{
    clearInterval(heartbeat);
    if(sample){
     sample.duration_ms=elapsed(sample.at,clock.now());
     try{observed?.(sample)}catch{/* Optional diagnostics must never affect settlement. */}
     // Measurements cannot change a retry decision or skip settlement.
     try{opts.timing?.({...sample,...attemptUsage(usage,opts.traffic?.estimate??null)})}
     catch{/* keep the request and its receipt authoritative */}
    }
    if(ticket){
     if(started)clock.accounting!.settle(ticket,usage,clock.now());
     else clock.accounting!.withdraw(ticket)
    }
   }
   const now=clock.now();
   const category=knownCategory(failure.category)??'unknown';
   const fault=pool?keyPoolFault(failure.category):null;
   if(pool&&slotId&&fault){
    pool.finish(now,fault,{retryMs:failure.retryMs,category,jitterRatio:clock.random()});
    // Slot-scoped auth/quota/rate must not poison the shared site or model circuit.
    for(const scope of circuits)scope.finish(now,'aborted');
    lastPoolFailure=failure;
    if(hotSwap){
     triedInWave.add(slotId);
     waveRotations++;
     rotatedNext=true;
     opts.stopRetry?.throwIfAborted();
     check();
     continue;
    }
    triedInWave.clear();
    waveRotations=0;
    rotatedNext=false;
    opts.stopRetry?.throwIfAborted();
    if(decision!=='eligible'){
     opts.onFailure?.(failure,0);
     throw failure;
    }
    backoffAttempts++;
    check();
    const earliest=pool.nextCooldownUntil(clock.now());
    opts.onFailure?.(failure,earliest);
    const reason=new Failure(category,true,Math.max(0,earliest-clock.now()),false,failure.status).message;
    await wait(earliest,n+1,reason,{cause:'cooldown',scope:'site',category});
    continue;
   }
   pool?.finish(now,'aborted');
   triedInWave.clear();
   waveRotations=0;
   rotatedNext=false;
   backoffAttempts++;
   const modelOnly=!!model&&(failure.category==='capacity'||gateway&&failure.category!=='network');
   const outcome=failure.transient?'temporary':'permanent';
   // Keep actual request numbers monotonic. Restart the visible index and
   // local backoff each round, with a longer gap before the next round.
   const step=continuous?(backoffAttempts-1)%retriesPerRound:Math.min(backoffAttempts,backoff.length)-1;
   const betweenRounds=continuous&&backoffAttempts>1&&step===0;
   const jitter=decision==='eligible'?Math.round((betweenRounds?30000:backoff[step])*(1+0.25*clock.random())):0;
   const localDelay=continuous&&jitter?jitter:undefined;
   const channelUntil=circuit.finish(now,modelOnly?(gateway?'success':'aborted'):outcome,modelOnly?0:failure.retryMs,category,localDelay);
   const modelUntil=model?.finish(now,modelOnly?outcome:'aborted',failure.retryMs,category,localDelay)??0;
   const until=Math.max(channelUntil,modelUntil);
   // The legacy observer reports provider-wide cooldown to the scheduler.
   opts.onFailure?.(failure,channelUntil);
   opts.stopRetry?.throwIfAborted();
   if(decision!=='eligible')throw failure;
   check();
   const base=clock.now(),server=base+failure.retryMs;
   const nextAt=Math.max(until,server,base+jitter);
   const cause=nextAt===server?'retry_after':nextAt===until?'cooldown':'backoff';
   const scope=cause==='backoff'?'request':cause==='cooldown'?
    (modelUntil>channelUntil?'model':'site'):modelOnly?'model':'site';
   const reason=new Failure(category,true,failure.retryMs,false,failure.status).message;
   await wait(nextAt,n+1,reason,{cause,scope,category})
  }
 }finally{pool?.release();for(const scope of circuits)scope.release()}
}

export async function openResponse(request:()=>Promise<Response>,signal:AbortSignal,clock:Runtime,feedback?:(body:unknown)=>void,observer?:Observer){
 let res:Response;
 try{res=await request()}catch(e){
  signal.throwIfAborted();
  if(e instanceof WorkerError)throw e;
  throw new Failure('network',true)
 }
 observer?.headers(res);
 if(!res.ok)throw await httpFailure(res,clock.now(),feedback,signal);
 if(res.headers.get('content-type')?.includes('text/html')){
  void res.body?.cancel().catch(()=>{});
  throw withRetryHeaders(new Failure('site',true,0,false,0,'站点返回非 API 内容'),res,clock.now())
 }
 return res
}
