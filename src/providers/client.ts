import {reportedUsage} from '../transport/timing.js';
import type {Runtime} from '../transport/retry.js';
export type Transport={id:string,baseURL:string,request:typeof fetch,clock:Runtime,placeholder?:boolean,upstream_gateway?:boolean};
export const connections=new WeakMap<object,Transport>();
type Metrics={success:number,errors:number,cooldown:number,ms:number,remaining?:number,
 requestsRemaining?:number,attempts:number,retries:number,lastFailure?:string};
const metrics=new Map<string,Metrics>();
export function counters(id:string,remaining?:number){
 if(!metrics.has(id))metrics.set(id,{success:0,errors:0,cooldown:0,ms:0,remaining,attempts:0,retries:0});
 return metrics.get(id)!
}
export function observeHeaders(id:string,res:Response){
 const rem=res.headers.get('x-ratelimit-remaining-requests');
 if(rem&&/^\d+$/.test(rem))counters(id).requestsRemaining=Number(rem)
}

export function recordUsage(m:{used:number,input?:number,output?:number,cached?:number},usage:unknown){
 const {tokens,input,output,cached}=reportedUsage(usage);
 if(input!==null)m.input=(m.input??0)+input;
 if(output!==null)m.output=(m.output??0)+output;
 if(cached!==null)m.cached=(m.cached??0)+cached;
 if(tokens!==null)m.used+=tokens;
 return tokens;
}
