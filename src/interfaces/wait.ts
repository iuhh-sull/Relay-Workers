import {setTimeout as delay} from 'node:timers/promises';
import {fail} from '../core/errors.js';
import {eventsSince,read,status,terminal} from '../state.js';
import {firstUnreadPosition,head} from '../sessions/events.js';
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
 if(after>(r.event??0))fail('事件游标超出任务当前进度');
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
export async function waitAny(ids:string[],seconds:number,signal?:AbortSignal,afterEvents?:Record<string,number>){
 const jobs=[...new Set(ids)];
 if(afterEvents!==undefined){
  signal?.throwIfAborted();
  if(!jobs.length||!afterEvents||typeof afterEvents!=='object'||Array.isArray(afterEvents)||
    Object.keys(afterEvents).length!==jobs.length)fail('after_events 必须为每个任务提供事件游标');
  const tracked=jobs.map(id=>{
   const after=afterEvents[id];
   if(!Object.hasOwn(afterEvents,id)||!Number.isSafeInteger(after)||after<0)fail('任务事件游标无效');
   return {id,after};
  });
  // An already seen terminal task must not wake every poll. Check all cursors
  // before returning a match, without opening any task or event bodies.
  const deadline=performance.now()+seconds*1000;
  for(;;){
   const db=store();
   const rows=tracked.map(({id,after})=>{
    const {phase,seq}=head(db,id);
    if(after>seq)fail('事件游标超出任务当前进度');
    return {job_id:id,status:phase,event:seq,timed_out:seq===after};
   });
   const changed=rows.filter(row=>!row.timed_out);
   if(changed.length===1)return changed[0];
   if(changed.length){
    // Use the first unread position rather than the latest update. A busy
    // job cannot starve another task whose result still needs attention.
    const ready=changed.map(row=>({row,at:firstUnreadPosition(db,row.job_id,afterEvents[row.job_id])}));
    return ready.reduce((a,b)=>a.at<=b.at?a:b).row;
   }
   const left=deadline-performance.now();
   if(left<=0)return rows[0];
   await delay(Math.min(150,left),undefined,{signal});
  }
 }
 const ctrl=new AbortController();
 const combined=signal?AbortSignal.any([ctrl.signal,signal]):ctrl.signal;
 try{return await Promise.race(jobs.map(id=>waitFor(id,seconds,undefined,combined,true)))}
 finally{ctrl.abort()}
}
