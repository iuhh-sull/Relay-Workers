import {AsyncLocalStorage} from 'node:async_hooks';

export type CopyProgress={
 phase:'scan'|'snapshot'|'start',files:number,bytes:number,total_files?:number,total_bytes?:number,
 reused_bytes:number,elapsed_ms:number,remaining_ms?:number
};
type Sink=(value:CopyProgress)=>void;
const local=new AsyncLocalStorage<{sink:Sink,start:number,phaseAt:number,last:number,phase?:string}>();

// No paths cross the worker boundary. Timing is per phase since a directory
// walk cannot know the post-filter byte total until it is complete.
export function trackCopy<T>(sink:Sink,work:()=>T){
 const now=performance.now();
 return local.run({sink,start:now,phaseAt:now,last:-Infinity},work);
}
export function copyProgress(phase:CopyProgress['phase'],files=0,bytes=0,total_files?:number,total_bytes?:number,reused_bytes=0){
 const ctx=local.getStore();
 if(!ctx)return;
 const now=performance.now();
 if(ctx.phase!==phase){ctx.phaseAt=now;ctx.phase=phase}
 else if(now-ctx.last<250&&total_files!==files)return;
 ctx.last=now;
 const remaining_ms=total_bytes!==undefined&&bytes>0?Math.round(Math.max(0,total_bytes/bytes-1)*(now-ctx.phaseAt)):undefined;
 ctx.sink({phase,files,bytes,total_files,total_bytes,reused_bytes,remaining_ms,elapsed_ms:Math.round(now-ctx.start)});
}
