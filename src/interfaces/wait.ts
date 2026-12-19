import {eventsSince,read,status,terminal} from '../state.js';
import {head} from '../sessions/events.js';
import {publicNotices} from '../sessions/notifications.js';
import {store} from '../storage/database.js';

// A cursor belongs to a committed event, even if it has no notifications.
// Keep older rows readable without inferring new evidence from free text.
export function notifications(id:string,after:number){
 head(store(),id);
 const items=eventsSince(id,after).map(({event,at,phase,kind,notifications})=>({
  job_id:id,event,at,phase,kind,notifications:publicNotices(notifications)
 }));
 return {job_id:id,last_event:items.at(-1)?.event??after,events:items};
}

export function events(id:string,after:number){
 const items=eventsSince(id,after),r=read(id);
 return {job_id:id,last_event:items.at(-1)?.event??after,events:items,current:status(r)};
}
export function agentStatus(r:ReturnType<typeof read>){
 const snapshot=status(r);
 // SDK tasks store their answer directly on result. The outer projection
 // reduces this to the same short preview as a terminal reply.
 return {...snapshot,answer_preview:snapshot.ready?(r.result?.answer??r.summary)?.slice(0,900):undefined,
  partial_text:snapshot.awaiting_input?r.partial_text?.slice(0,900):undefined};
}
export async function waitFor(id:string,seconds:number,after?:number,signal?:AbortSignal,waitForReply=false){
 signal?.throwIfAborted();
 const initial=read(id);
 const fired=(r:typeof initial)=>terminal.includes(r.status)||(after!==undefined?(r.event??0)>after:
  !['queued','running'].includes(r.status)&&(!waitForReply||r.status!=='awaiting_confirmation')||!!r.summary&&!r.event);
 if(fired(initial))return {...agentStatus(initial),timed_out:false};
 return new Promise((resolve,reject)=>{
  // A wait consumes the latest task state only. Avoid opening every encrypted
  // event and rereading the same snapshot once for each item in a busy page.
  let cursor=initial.event??0;
  const poll=setInterval(()=>check(),150);
  const timer=setTimeout(()=>check(true),seconds*1000);
  function abort(){finish();reject(signal?.reason??new Error('aborted'))}
  function finish(){
   clearInterval(poll);clearTimeout(timer);signal?.removeEventListener('abort',abort);
  }
  function check(timed=false){
   try{
    if(!timed&&head(store(),id).seq===cursor)return;
    const r=read(id);
    cursor=r.event??0;
    const ready=fired(r);
    if(ready||timed){
     const result={...agentStatus(r),timed_out:!ready};
     finish();resolve(result);
    }
   }catch(e){finish();reject(e)}
  }
  signal?.addEventListener('abort',abort,{once:true});
  check();
 });
}
export async function waitAny(ids:string[],seconds:number,signal?:AbortSignal){
 const ctrl=new AbortController();
 const combined=signal?AbortSignal.any([ctrl.signal,signal]):ctrl.signal;
 try{return await Promise.race([...new Set(ids)].map(id=>waitFor(id,seconds,undefined,combined,true)))}
 finally{ctrl.abort()}
}
