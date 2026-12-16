/** Inject a connected, initialized Codex App Server from the authorized runtime.
 * A PTY cannot supply these receipts. No command or input simulation fallback. */
export type Notification={method:string,params:any};
export interface AppConnection {
 request(method:string,params:object,signal:AbortSignal):Promise<unknown>;
 subscribe(receive:(event:Notification)=>void,closed:()=>void):()=>void;
}
export type CompactReceipt={threadId:string,generation:number,turnId:string,itemId:string,
 usage?:{input_tokens?:number,output_tokens?:number,total_tokens?:number,input_tokens_details?:{cached_tokens?:number}}};
export type CompactOptions={
 threadId:string,generation:number,signal:AbortSignal,timeoutMs?:number,
 observedUsage?:(usage:NonNullable<CompactReceipt['usage']>)=>void,
 // The coordinator owns durable idempotence, history comparison and atomic commit.
 allowed:()=>boolean,verify:(receipt:CompactReceipt,signal:AbortSignal)=>Promise<boolean>
};

export const protocolId=(id:unknown):id is string=>typeof id==='string'&&/^[^\s\x00-\x1f\x7f]{1,256}$/.test(id);
function acknowledged(r:any,thread:string,generation:number,turn?:string){
 return !!r&&typeof r==='object'&&!Array.isArray(r)&&!('error' in r)&&
  (!('accepted' in r)||r.accepted===true)&&(!('ok' in r)||r.ok===true)&&
  (!('threadId' in r)||r.threadId===thread)&&(!('generation' in r)||r.generation===generation)&&
  (!turn||!('turnId' in r)||r.turnId===turn)
}
function usageOf(u:any):CompactReceipt['usage']{
 if(!u)return;
 const count=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:undefined;
 const input_tokens=count(u.input_tokens??u.inputTokens),output_tokens=count(u.output_tokens??u.outputTokens);
 const total_tokens=count(u.total_tokens??u.totalTokens);
 const cached_tokens=count(u.input_tokens_details?.cached_tokens??u.cachedInputTokens);
 if(total_tokens===undefined&&(input_tokens===undefined||output_tokens===undefined))return;
 if(input_tokens!==undefined&&cached_tokens!==undefined&&cached_tokens>input_tokens)return;
 if(input_tokens!==undefined&&output_tokens!==undefined&&total_tokens!==undefined&&total_tokens<input_tokens+output_tokens)return;
 return {input_tokens,output_tokens,total_tokens,input_tokens_details:{cached_tokens}}
}

export class AppServer {
 private active=new Set<string>();
 constructor(private connection:AppConnection){}
 async steer(threadId:string,expectedTurnId:string,text:string,signal:AbortSignal,generation=0){
  if(!protocolId(threadId)||!protocolId(expectedTurnId)||!text.trim()||this.active.has(threadId))throw Error('当前轮不可插话');
  signal.throwIfAborted();
  this.active.add(threadId);
  let stop:(()=>void)|undefined;
  try{
   const cancelled=new Promise<never>((_,reject)=>{
    stop=()=>reject(Error('插话未确认，请核对投递状态'));
    signal.addEventListener('abort',stop,{once:true})
   });
   const response=await Promise.race([cancelled,this.connection.request('turn/steer',{
    threadId,expectedTurnId,input:[{type:'text',text,text_elements:[]}]
   },signal)]) as {turnId:string};
   signal.throwIfAborted();
   if(response?.turnId!==expectedTurnId||!acknowledged(response,threadId,generation,expectedTurnId))
    throw Error('插话未确认，请保留消息并核对投递状态');
   return {turnId:expectedTurnId}
  }finally{if(stop)signal.removeEventListener('abort',stop);this.active.delete(threadId)}
 }
 async interrupt(threadId:string,turnId:string,generation:number,signal:AbortSignal,allowed:()=>boolean){
  if(!protocolId(threadId)||!protocolId(turnId)||!allowed()||this.active.has(threadId))throw Error('当前轮不可停止');
  signal.throwIfAborted();
  this.active.add(threadId);
  let unsubscribe:(()=>void)|undefined,stop:(()=>void)|undefined;
  try{
   return await new Promise<{turnId:string,status:'interrupted'}>((resolve,reject)=>{
    let requested=false,accepted=false,interrupted=false,closed=false;
    const fail=()=>{closed=true;reject(Error('未核实当前轮已停止'))};
    stop=fail;
    signal.addEventListener('abort',fail,{once:true});
    const check=()=>{
     if(closed||signal.aborted||!allowed())return fail();
     if(accepted&&interrupted)resolve({turnId,status:'interrupted'})
    };
    unsubscribe=this.connection.subscribe(({method,params:p})=>{
     if(!requested||closed||p?.threadId!==threadId||p.generation!==undefined&&p.generation!==generation)return;
     if(method==='turn/completed'&&p.turn?.id===turnId){
      if(p.turn.status!=='interrupted')return fail();
      interrupted=true;
      try{check()}catch{fail()}
     }
    },fail);
    if(closed||signal.aborted||!allowed())return fail();
    requested=true;
    void this.connection.request('turn/interrupt',{threadId,turnId},signal).then(reply=>{
     if(!acknowledged(reply,threadId,generation,turnId))return fail();
     accepted=true;check()
    }).catch(fail)
   })
  }finally{
   this.active.delete(threadId);
   if(stop)signal.removeEventListener('abort',stop);
   unsubscribe?.()
  }
 }
 async compact(o:CompactOptions):Promise<CompactReceipt>{
  const {threadId,generation}=o;
  if(!threadId||!Number.isSafeInteger(generation)||generation<0||!o.allowed()||this.active.has(threadId))throw Error('当前会话不可压缩');
  const signal=AbortSignal.any([o.signal,AbortSignal.timeout(o.timeoutMs??120000)]);
  signal.throwIfAborted();
  this.active.add(threadId);
  let unsubscribe:(()=>void)|undefined,removeAbort:(()=>void)|undefined;
  try{
   return await new Promise<CompactReceipt>((resolve,reject)=>{
    let started='',itemId='',itemTurn='',done='',ackTurn='',requested=false,accepted=false,verifying=false,stopped=false;
    let usage:CompactReceipt['usage'],tokenTurn='',reported=false,failed=false;
    const report=()=>{
     if(accepted&&usage&&!reported&&started&&started===tokenTurn&&(!ackTurn||started===ackTurn)){
      reported=true;o.observedUsage?.(structuredClone(usage))
     }
    };
    const stop=()=>{
     if(stopped)return;
     stopped=true;
     try{report()}catch{/* The operation must still reject. */}
     reject(Error('压缩未确认，请核对原会话'))
    };
    signal.addEventListener('abort',stop,{once:true});
    removeAbort=()=>signal.removeEventListener('abort',stop);
    const check=()=>{
     if(ackTurn&&[started,itemTurn,done].some(turn=>turn&&turn!==ackTurn))return stop();
     if(accepted&&done){
      report();
      if(failed)return stop();
     }
     if(stopped||verifying||!accepted||!itemId||!done||!started)return;
     if(itemTurn!==started||done!==started||!o.allowed())return stop();
     verifying=true;
     const receipt={threadId,generation,itemId,turnId:done,...(usage?{usage}:{})};
     void o.verify(structuredClone(receipt),signal).then(valid=>{
      if(!valid||!o.allowed()||signal.aborted||stopped)return stop();
      signal.removeEventListener('abort',stop);resolve(receipt)
     }).catch(stop)
    };
    unsubscribe=this.connection.subscribe(({method,params:p})=>{
     if(stopped||!requested||p?.threadId!==threadId||(p?.generation!==undefined&&p.generation!==generation))return;
     try{
      if(!o.allowed()||method==='error')return stop();
      if(method==='turn/started'){
       if(!protocolId(p.turn?.id)||started&&started!==p.turn.id)return stop();
       started=p.turn.id;
       if(tokenTurn&&tokenTurn!==started){usage=undefined;tokenTurn=''}
      }
      if(method==='thread/tokenUsage/updated'&&protocolId(p.turnId)&&(!started||started===p.turnId)){
       // 'total' accumulates all turns. Only the last request belongs to this operation.
       const measured=usageOf(p.tokenUsage?.last);
       if(measured){tokenTurn=p.turnId;usage=measured}
      }
      if(method==='item/completed'&&p.item?.type==='contextCompaction'){
       if(!protocolId(p.turnId)||!protocolId(p.item.id)||itemId&&(itemId!==p.item.id||itemTurn!==p.turnId)||p.item.status&&p.item.status!=='completed')return stop();
       itemId=p.item.id;itemTurn=p.turnId
      }
      if(method==='turn/completed'){
       if(!protocolId(p.turn?.id)||done&&done!==p.turn.id||started&&started!==p.turn.id)return stop();
       done=p.turn.id;
       usage=usageOf(p.turn.usage)??(tokenTurn===done?usage:undefined);
       tokenTurn=done;
       if(p.turn.status!=='completed')failed=true
      }
      check()
     }catch{stop()}
    },stop);
    if(stopped||signal.aborted||!o.allowed())return stop();
    requested=true;
    void this.connection.request('thread/compact/start',{threadId},signal).then(response=>{
     if(!acknowledged(response,threadId,generation))return stop();
     if(response&&typeof response==='object'&&'turnId' in response){
      if(!protocolId(response.turnId))return stop();
      ackTurn=response.turnId;
     }
     accepted=true;check()
    }).catch(stop)
   })
  }finally{this.active.delete(threadId);removeAbort?.();unsubscribe?.()}
 }
}
