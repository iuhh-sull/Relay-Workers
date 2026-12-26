import type {StreamWarning} from './stream-items.js';
import type {Attempt} from './accounting.js';
import type {Category} from './categories.js';
import type {Charge} from '../../shared/execution-phase.js';

export type RetryDecision='eligible'|'exhausted'|'forbidden'|'permanent'|'unsafe'|'aborted'|'rejected';
export type RejectReason='policy_changed'|'deadline_exceeded'|'capability_denied'|'empty_or_duplicate_output'|'invalid_output_schema'|'response_too_large'|'effort_conflict'|'model_unavailable'|'rejected_unknown';
export type Sample={
 kind:Attempt['kind'],at:number,attempt:number,wait_ms:number,status?:number,headers_ms?:number,
 first_event_ms?:number,duration_ms:number,outcome:'complete'|'failure'|'aborted'|'rejected',
 category?:Category,reason_code?:RejectReason,retry_after_ms?:number,forbidden?:boolean,resumed?:true,
 provider?:string,switched?:true,slot_id?:string,key_rotated?:true,
 retryable?:boolean,retry_decision?:RetryDecision,stream_warnings?:StreamWarning[],
 token_source?:'reported'|'estimated'|'unknown',tokens?:number|null,cached_tokens?:number|null,
 charge?:Omit<Charge,'receipts'>
};
export type Timing={
 attempts:number,wait_ms:number,tools:number,tool_ms:number,latest?:Sample,recent:Sample[],reported?:true,
 charges?:Charge[]
};
type Target={timing?:Timing};

// No message, URL, header, tool argument, or provider error string belongs in
// the timing record. Each task owns its bounded history, even across restarts.
function stats(target:Target){
 return target.timing??={attempts:0,wait_ms:0,tools:0,tool_ms:0,recent:[]};
}
export function recordTiming(target:Target,item:Sample){
 const summary=stats(target);
 summary.attempts++;
 summary.wait_ms+=item.wait_ms;
 if(item.token_source==='reported')summary.reported=true;
 if(item.charge){
  const {amount,currency}=item.charge;
  const totals=summary.charges??=[];
  const entry=totals.find(v=>v.currency===currency);
  if(entry){entry.amount+=amount;entry.receipts++}
  else totals.push({amount,currency,receipts:1});
 }
 summary.recent=[...summary.recent.slice(-11),item];
 if(item.outcome==='complete'&&(item.kind==='responses'||item.kind==='sdk'))summary.latest=item;
}
export function toolTime(target:Target,ms:unknown){
 if(typeof ms!=='number'||!Number.isSafeInteger(ms)||ms<0)return;
 const summary=stats(target);
 summary.tools++;
 summary.tool_ms+=ms;
}

export const elapsed=(at:number,now:number)=>Math.max(0,Math.round(now-at));
export type Observer={headers:(r:Response)=>void,first:()=>void,warning?:(issue:StreamWarning)=>void};

const valid=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0;
const fields=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};

// Match both supported token naming conventions. Only an authoritative
// total (or a complete input/output pair) may replace the window estimate.
export function reportedUsage(usage:unknown){
 const u=fields(usage);
 const input=u.input_tokens??u.prompt_tokens,output=u.output_tokens??u.completion_tokens;
 const combined=valid(input)&&valid(output)?input+output:undefined;
 const tokens=valid(usage)?usage:valid(u.total_tokens)?u.total_tokens:valid(combined)?combined:null;
 // Cache hits are already part of the reported input and may be absent.
 const cached=fields(u.input_tokens_details??u.prompt_tokens_details).cached_tokens;
 return {tokens,input:valid(input)?input:null,output:valid(output)?output:null,
  cached:tokens!==null&&valid(cached)&&cached<=tokens&&(!valid(input)||cached<=input)?cached:null};
}

const currencies=new Set(Intl.supportedValuesOf('currency'));
function reportedCharge(usage:unknown){
 const data=fields(usage);
 const currency=data.cost_usd!==undefined?'USD':data.currency;
 const amount=data.cost_usd!==undefined?data.cost_usd:data.cost;
 // A bare cost can be points, local credits or a gateway-specific unit.
 // Never convert it to dollars or mix two currencies in a subtotal.
 if(typeof currency==='string'&&currencies.has(currency)&&typeof amount==='number'&&
    Number.isFinite(amount)&&amount>=0&&amount<=Number.MAX_SAFE_INTEGER)return {amount,currency};
}

export function attemptUsage(usage:unknown,estimate:number|null){
 const {tokens,cached}=reportedUsage(usage);
 const charge=reportedCharge(usage);
 const token_source:Sample['token_source']=tokens!==null?'reported':valid(estimate)?'estimated':'unknown';
 return {token_source,tokens:tokens??(valid(estimate)?estimate:null),cached_tokens:cached,...(charge?{charge}:{})};
}
