// Magpie Turn Guard v0.2.2, MIT (c) 2026 cduyzh. See release/MAGPIE.md.
// Reuse the host's checked RPC path. No subprocess, plugin code loading or history writes.
import {AppServer,type AppConnection,type CompactOptions} from '../runtime/app-server.js';
export * from './turn-limits.js';

export const MAGPIE_GUARD_VERSION='0.2.2';
export type MagpieBinding={
 enabled:boolean,version:string,connection:AppConnection,signal:AbortSignal,
 threadId:string,generation:number
};
const validId=(v:unknown):v is string=>typeof v==='string'&&/^[^\s\x00-\x1f\x7f]{1,256}$/.test(v);
export class MagpieAdapter {
 private readonly server:AppServer;
 private readonly stopped=new AbortController();
 private active=false;
 private readonly threadId?:string;
 private readonly generation?:number;
 private readonly connection?:AppConnection;
 private readonly signal?:AbortSignal;
 private readonly completed=new Set<string>();

 constructor(private readonly binding?:MagpieBinding){
  this.threadId=binding?.threadId;
  this.generation=binding?.generation;
  this.connection=binding?.connection;
  this.signal=binding?.signal;
  this.server=new AppServer({
   request:(method,params,signal)=>{
    if(!this.available||method!=='thread/compact/start')throw Error('Magpie 会话已变化');
    return this.connection!.request(method,params,signal).then(reply=>{
     if(!reply||typeof reply!=='object'||Array.isArray(reply)||'error' in reply||
      'accepted' in reply&&reply.accepted!==true||'ok' in reply&&reply.ok!==true||
      'threadId' in reply&&reply.threadId!==this.threadId||'generation' in reply&&reply.generation!==this.generation)
      throw Error('Magpie 未确认压缩请求');
     return reply
    })
   },
   subscribe:(receive,closed)=>this.connection!.subscribe(event=>{
    const p=event?.params;
    if(p?.threadId!==this.threadId||p?.generation!==this.generation)return;
    const id=p.turnId??p.turn?.id;
    if(this.completed.has(id))return;
    if(!this.available||['thread/unload','thread/archive','thread/close','turn/interrupt','turn/steer'].includes(event.method)||
       event.method==='thread/started'&&p.thread?.canAcceptDirectInput===false){
     closed();return
    }
    if(['turn/started','turn/completed'].includes(event.method)&&!validId(p.turn?.id)||
       event.method==='item/completed'&&p.item?.type==='contextCompaction'&&(!validId(p.turnId)||!validId(p.item.id))){
     closed();return
    }
    receive(event)
   },()=>{this.dispose();closed()})
  })
 }
 get available(){
  const b=this.binding;
  return !!b&&b.enabled===true&&b.version===MAGPIE_GUARD_VERSION&&
   !!this.connection&&typeof this.connection.request==='function'&&typeof this.connection.subscribe==='function'&&
   this.connection===b.connection&&validId(this.threadId)&&b.threadId===this.threadId&&
   Number.isSafeInteger(b.generation)&&b.generation>=0&&b.generation===this.generation&&
   this.signal instanceof AbortSignal&&this.signal===b.signal&&!this.signal.aborted&&!this.stopped.signal.aborted
 }
 dispose(){this.stopped.abort()}
 async compact(o:CompactOptions){
  if(!this.available||this.active||o.threadId!==this.threadId||o.generation!==this.generation||
    o.signal.aborted||!o.allowed())throw Error('Magpie 不可用、已在压缩或会话已变化');
  const signal=AbortSignal.any([o.signal,this.signal!,this.stopped.signal]);
  const allowed=()=>!signal.aborted&&this.available&&o.allowed();
  this.active=true;
  try{
   const receipt=await this.server.compact({...o,signal,allowed,
    verify:(candidate,signal)=>o.verify(structuredClone(candidate),signal)});
   if(!allowed())throw Error('Magpie 压缩结果已过期');
   this.completed.add(receipt.turnId);
   return receipt
  }catch(e){
   // Without a matched receipt an earlier operation might still emit notifications.
   // Quarantine this binding until the owner supplies a newly reconciled connection.
   this.dispose();throw e
  }finally{this.active=false}
 }
}

// Choose before the coordinator reserves this boundary. Never retry on another engine.
export function selectCompactor(server:Pick<AppServer,'compact'>,adapter?:MagpieAdapter){
 return adapter?.available?{engine:'magpie' as const,server:adapter}:{engine:'app-server' as const,server}
}
