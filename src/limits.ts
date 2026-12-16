import {WorkerError} from './policy.js';

import {labels,type Category} from './transport/categories.js';
export type {Category} from './transport/categories.js';

export class ProviderLimit extends WorkerError{
 constructor(readonly kind:'quota'|'rate',readonly retryAfter:number,detail?:string,readonly scope:'account'|'group'='account'){
  super(detail??(kind==='quota'?labels.quota:'供应商临时限流，建议 '+retryAfter+' 秒后再试'))
 }
}
export class Failure extends WorkerError{
 constructor(readonly category:Category,readonly transient:boolean,readonly retryMs=0,
             readonly forbidden=false,readonly status=0,readonly reason?:string){
  super((status?'HTTP '+status+' · ':'')+(reason??labels[category])+
   (retryMs?' · 站方要求等待 '+retryMs+' 毫秒':'')+(forbidden?' · 禁止重试':''))
 }
 limit(){
  const seconds=Math.ceil((this.retryMs||60000)/1000);
  if(this.category==='quota'||this.category==='group')
   return new ProviderLimit('quota',seconds,this.message,this.category==='group'?'group':'account');
  if(this.category==='rate'||this.category==='concurrency')return new ProviderLimit('rate',seconds,this.message)
 }
}

// Dates must be HTTP dates. Date.parse also accepts short integers as years.
export function retryDelay(value:unknown,now:number,ms=false):number{
 if(typeof value!=='number'&&typeof value!=='string')return 0;
 const s=String(value).trim();
 const match=/^(\d+(?:\.\d+)?)\s*(ms|s)?$/i.exec(s);
 if(match){
  const n=Math.ceil(Number(match[1])*(match[2]?.toLowerCase()==='ms'||(!match[2]&&ms)?1:1000));
  return Number.isSafeInteger(n)&&n<8e15?n:8e15
 }
 if(!ms&&/^[a-z]{3,9}[, ]/i.test(s)){
  const date=Date.parse(s);
  if(Number.isFinite(date))return Math.max(0,date-now)
 }
 return 0
}

const negative=(v:unknown)=>v===false||v===0||typeof v==='string'&&/^(false|no|0)$/i.test(v.trim());
const affirmative=(v:unknown)=>v===true||v===1||typeof v==='string'&&/^(true|yes|1)$/i.test(v.trim());
const failureEvents=new Set(['error','response.failed','response.incomplete','response.cancelled','response.canceled','response.error','stream_interrupted']);
const failureStatuses=new Set(['failed','incomplete','cancelled','canceled']);
export function failureEnvelope(body:any,event?:string){
 if(event&&failureEvents.has(event)){
  if(typeof body!=='object'||!body)return {type:event,error:body};
  return body.type?body:{...body,type:event}
 }
 if(failureEvents.has(body?.type)||body?.error||body?.response?.error||
    failureStatuses.has(body?.status)||failureStatuses.has(body?.response?.status))return body
}
// Only inspect the protocol error envelope. Model content never determines routing.
export function classify(status:number,obj:any,headers=new Headers(),now=Date.now()):Failure{
 const error=obj?.response?.error??obj?.error??obj;
 const response=obj?.response??obj;
 const fields=[error,response,obj];
 if(!status){
  // The response status may be "failed" while a nested numeric status is authoritative.
  const codes=[...fields.flatMap(x=>[x?.status_code,x?.status]),error?.code];
  const n=codes.find(x=>(typeof x==='number'||typeof x==='string')&&/^[45]\d\d$/.test(String(x)));
  if(n!==undefined)status=Number(n)
 }
 const tags=[obj?.type,error?.type,error?.code,typeof error==='string'?error:error?.message,
  response?.incomplete_details?.reason,obj?.reason,response?.status].filter(v=>typeof v==='string')
  .map(s=>s.slice(0,1200)).join(' ').toLowerCase();
 const forbidden=['x-should-retry','should-retry','x-retryable'].some(k=>headers.get(k)?.split(',').some(negative))||
  fields.some(x=>[x?.retryable,x?.should_retry,x?.retry].some(negative)||affirmative(x?.do_not_retry))||
  /do[ _-]not[ _-]retry|(?:non|not)[ _-]?retryable|禁止重试/.test(tags);
 const wait=Math.max(retryDelay(headers.get('retry-after'),now),retryDelay(headers.get('retry-after-ms'),now,true),
  retryDelay(headers.get('x-retry-after-ms'),now,true),
  ...fields.flatMap(x=>[retryDelay(x?.retry_after,now),retryDelay(x?.retry_after_ms,now,true)]));
 const fail=(kind:Category,temporary=false)=>new Failure(kind,temporary,wait,forbidden,status);
 if([401,403].includes(status)||/authentication|permission_denied|invalid_api_key|unauthorized|forbidden|access_denied/.test(tags))return fail('auth');
 if(/client_not_allowed|unsupported.client|不支持.*客户端/.test(tags))return fail('client');
 if(/model.not.found|unsupported.model|invalid.model|model.{0,40}does not exist|模型不存在/.test(tags))return fail('model');
 if(/max_messages|reasoning_deadline_exceeded|max_(?:output_)?tokens|context_length|length_limit|output_limit|\blength\b|上下文过长/.test(tags))return fail('length');
 if(/content_filter|safety_violation|policy_violation/.test(tags))return fail('filtered');
 if(/cancel[l]?ed|user_interrupted|turn_interrupted|interrupted.by.user|steer(?:ed|ing)|插话/.test(tags))return fail('interrupted');
 if(/(?:group|分组).{0,36}(?:balance|quota|余额|额度).{0,24}(?:exhaust|insufficient|not.enough|不足|用尽|exceed|deplet)|(?:insufficient.group|group.insufficient).(?:balance|quota|credits?)/.test(tags))return fail('group');
 if(/insufficient_quota|quota_exceeded|quota_exhausted|balance_exhausted|insufficient_balance|balance_not_enough|hard_limit_reached|spend_limit_exceeded|insufficient_credits|额度已用完|额度不足|余额不足|配额已耗尽|insufficient (?:credit|balance|quota)|credit balance exhausted|exceeded your current quota/.test(tags))return fail('quota');
 if(status>=400&&status<500&&status!==408&&status!==429)return fail('config');
 if(/billing.service.(?:error|temporarily.unavailable|unavailable)|计费服务暂/.test(tags))return fail('billing',true);
 if(/invalid_request|invalid_parameter|unsupported_parameter|bad_request|configuration_error/.test(tags))return fail('config');
 if(/no.{0,24}(?:available|healthy|eligible).{0,25}(?:account|channel|upstream|provider)|无可用.*(?:账号|渠道|账户)/.test(tags))return fail('upstream',true);
 if(/concurren|parallel.limit|并发/.test(tags))return fail('concurrency',true);
 // An explicit server overload applies across models. Keep a more specific
 // model error code authoritative even if a gateway appends a generic notice.
 if(typeof error?.code==='string'&&/^model[_ -](?:capacity|overload|saturat)/i.test(error.code))return fail('capacity',true);
 if(/\b(?:server|service)s?(?:[ _-](?:is|are|currently|temporarily|heavily)){0,3}[ _-]overload(?:ed)?(?:\b|_)|(?:服务器|服务端)(?:当前|暂时)?过载/.test(tags))return fail('site',true);
 if(/overload|capacity|saturated|繁忙|满载|模型过载/.test(tags))return fail('capacity',true);
 if(status===429||/rate.limit|too.many.requests|限流/.test(tags))return fail('rate',true);
 if(/stream.interrupted|stream.disconnected|connection.error|premature.eof/.test(tags))return fail('stream',true);
 if([408,500,502,503,504].includes(status)||/server.error|temporar|timeout|unavailable|try.again|暂不可用/.test(tags))return fail('site',true);
 return fail('unknown',!status&&!error?.code&&obj?.type!=='response.incomplete'&&response?.status!=='incomplete')
}
// An incomplete stream can end without an error event. Honor HTTP retry directives then too.
export function withRetryHeaders(e:unknown,res:Response,now:number){
 if(!(e instanceof Failure)||!e.transient)return e;
 const header=classify(0,{},res.headers,now);
 if(!header.forbidden&&header.retryMs<=e.retryMs)return e;
 return new Failure(e.category,true,Math.max(header.retryMs,e.retryMs),e.forbidden||header.forbidden,e.status,e.reason)
}
export function detectLimit(status:number,obj:any,header?:string|null){
 return classify(status,obj,header?new Headers({'retry-after':header}):undefined).limit()
}
export async function httpFailure(res:Response,now=Date.now(),feedback?:(body:unknown)=>void){
 const reader=res.body?.getReader();
 let size=0;
 const chunks:Uint8Array[]=[];
 if(reader)try{
  while(size<32768){
   const {done,value}=await reader.read();
   if(done)break;
   chunks.push(value.subarray(0,32768-size));size+=value.length
  }
 }catch{/* Status and headers remain authoritative on a truncated error body. */}
 finally{void reader.cancel().catch(()=>{})}
 const text=Buffer.concat(chunks).toString('utf8');
 let obj;
 try{obj=JSON.parse(text)}catch{obj={message:text}}
 if(size<32768)feedback?.(obj);
 return classify(res.status,obj,res.headers,now)
}
export async function inspectFailure(res:Response,report?:(detail:string)=>void){
 const failure=await httpFailure(res);
 report?.(failure.message);
 return failure.limit()
}
