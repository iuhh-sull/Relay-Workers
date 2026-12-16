// Adapted from kaipol/magpie-plugin-xingchi turn-limits.mjs, MIT (c) 2026 postdare.
// Fixed revision and license in release/MAGPIE.md. No credential or account material.
import {createHash} from 'node:crypto';
export const MAGPIE_TURN_LIMIT_TTL=60*60*1000;
type Metric='model'|'user';
type Feedback={metric:Metric,limit:number};
type Scope={provider:string,model:string,assistant_id?:string,context?:{configVersion?:string|number}};
type Entry={limit:number,at:number};
function limitNumber(value:unknown){
 if(typeof value==='string'&&/^\d+$/.test(value))value=Number(value);
 return typeof value==='number'&&Number.isSafeInteger(value)&&value>0?value:undefined
}

// Only transport error envelopes qualify. Free text and a rejected count alone
// cannot establish an exact ceiling. Reject conflicting fields or metrics.
export function parseTurnFeedback(payload:any):Feedback|undefined{
 const err=payload?.response?.error??payload?.error??(payload?.type==='error'?payload:undefined);
 if(!err||typeof err!=='object'||Array.isArray(err))return;
 const code=typeof err.code==='string'?err.code.toLowerCase():'';
 const message=typeof err.message==='string'?err.message:'';
 if(message.length>4096)return;
 const specific=/^(?:(?:model|session|user|conversation)_)?(?:turn|round)s?_limit(?:_exceeded|_reached)?$/.test(code);
 if(!specific&&code&&code!=='invalid_request_error')return;
 const model=code.startsWith('model_')||err.max_model_turns!=null||err.model_turn_limit!=null||
  /模型|\bmodel\s+(?:turns?|rounds?|replies|responses?)\b/i.test(message);
 const user=code.startsWith('user_')||/用户|\buser\s+(?:turns?|rounds?)\b/i.test(message);
 if(model&&user)return;
 const fields=['max_model_turns','model_turn_limit','max_turns','turn_limit','limit'];
 const values=fields.filter(k=>Object.hasOwn(err,k)).map(k=>limitNumber(err[k]));
 const explicit=[
  /(?:上限|限制)\s*(?:为|是|[:：])?\s*(\d+)\s*轮/gi,
  /\b(?:limit|maximum|max)\s*(?:of|is|:|=)?\s*(\d+)\s*(?:(?:model|user)\s+)?(?:turns?|rounds?)\b/gi
 ].flatMap(re=>[...message.matchAll(re)].map(m=>limitNumber(m[1])));
 if(!specific&&(!model||!explicit.length))return;
 values.push(...explicit);
 const limit=values[0];
 if(!limit||values.some(v=>v!==limit))return;
 return {metric:model?'model':'user',limit}
}

// Use the configured identity rather than secrets. Strictly local, bounded and
// injectable. An expired or rolled-back entry never extends its own lifetime.
export class TurnLimitCache {
 private readonly values=new Map<string,Entry>();
 constructor(private readonly now:()=>number=Date.now){}
 private scope(job:Scope,metric:Metric){
  const {provider,model,assistant_id='default',context}=job;
  if(!provider||!model||!assistant_id)return;
  return createHash('sha256').update(JSON.stringify(['v1',provider,model,assistant_id,context?.configVersion??0,metric])).digest('hex')
 }
 private entry(key:string,now:number){
  const entry=this.values.get(key);
  if(!entry)return;
  if(entry.at<=now&&now-entry.at<MAGPIE_TURN_LIMIT_TTL)return entry;
  this.values.delete(key)
 }
 get(job:Scope,metric:Metric='model'){
  const scope=this.scope(job,metric);
  return scope?this.entry(scope,this.now())?.limit:undefined
 }
 observe(job:Scope,payload:unknown){
  const feedback=parseTurnFeedback(payload);
  if(!feedback)return false;
  const {limit,metric}=feedback,scope=this.scope(job,metric),at=this.now();
  if(!scope||!Number.isSafeInteger(at)||at<0)return false;
  const prior=this.entry(scope,at);
  if(metric==='model'&&prior&&prior.limit<=limit)return true;
  if(!prior&&this.values.size>=1024)this.values.delete(this.values.keys().next().value!);
  this.values.set(scope,{limit,at});
  return true
 }
}
const cache=new TurnLimitCache();
export const observeTurnFeedback=(job:Scope,payload:unknown)=>cache.observe(job,payload);
export const cachedTurnLimit=(job:Scope,metric:Metric='model')=>cache.get(job,metric);
