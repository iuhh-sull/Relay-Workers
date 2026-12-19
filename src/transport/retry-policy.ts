import type {z} from 'zod';
import type {retryMode} from '../config/runtime.js';

export type RetryMode=z.infer<typeof retryMode>;
export type RetrySettings={retry_mode?:RetryMode,retries?:boolean,retry_limit?:number};
export const retriesPerRound=5;

// The finite preference survives switching from limited to continuous and
// back. Old snapshots without a mode keep their original switch and count.
export function retryPlan(settings:RetrySettings={},gateway=false){
 const fallback=gateway?1:5;
 const mode=settings.retry_mode??(settings.retries===false||settings.retry_limit===0?'off':'limited');
 const limit=settings.retry_limit===0&&mode!=='off'?fallback:settings.retry_limit??fallback;
 return {mode,limit};
}

export function retryPosition(attempt:number){
 const completed=Math.max(0,attempt-2);
 return {retry_round:Math.floor(completed/retriesPerRound)+1,
  retry_index:attempt===1?0:1+completed%retriesPerRound};
}
