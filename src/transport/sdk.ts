import {responsePolicy} from '../config/response-policy.js';
import {classify,Failure,failureEnvelope,withRetryHeaders} from '../limits.js';
import {siteMessages} from '../config/site-access.js';
import {WorkerError,clean,fail} from '../policy.js';
import {outboundPayload,publicAnswer,titleRequest} from '../privacy.js';
import {connections,counters,observeHeaders,type Transport} from '../providers/client.js';
import {checkSdkReasoning,checkReportedEffort,validEffort} from '../providers/effort.js';
import {checkOutput,clientTool,incomplete,reserveCalls} from '../providers/output.js';
import {attemptFor} from './accounting.js';
import {openResponse,recover,type RetryNotice} from './retry.js';
import {readEvents} from './sse.js';
import type {Sample} from './timing.js';

type Kind='models'|'responses';
export type SdkHooks={
 diagnostic?:(message:string)=>void,effort?:(sent:unknown,reported:unknown,conflict:boolean,excerpt?:string)=>void,
 retry?:import('./retry.js').RetrySettings,
 timing?:(sample:Sample)=>void,
 check?:()=>void,attempt?:(kind:Kind,n:number,auxiliary:boolean)=>void,wait?:(kind:Kind,notice:RetryNotice)=>void,
 prepare?:(payload:any,displayFile?:(text:string)=>string)=>void,usage?:(kind:Kind,usage:any)=>void,committed?:(output:any[],usage?:any,effort?:string)=>void,preview?:(s:string)=>void
};
const observers=new WeakMap<Transport,SdkHooks>();
// Each job owns a client. Never infer a job's usage by subtracting provider-wide totals.
export function observeSdk(client:object,hooks:SdkHooks){
 const transport=connections.get(client);
 if(!transport||observers.has(transport))fail('无法绑定 SDK 任务观察器');
 observers.set(transport,hooks);
 return ()=>{if(observers.get(transport)===hooks)observers.delete(transport)}
}

async function jsonResponse(res:Response){
 let size=0;
 const chunks:Uint8Array[]=[];
 if(!res.body)incomplete('没有响应体');
 try{
  for await(const part of res.body as any){
   if((size+=part.byteLength)>16777216)fail('响应数据过大');
   chunks.push(part)
  }
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))
 }catch(e){
  if(e instanceof WorkerError)throw e;
  incomplete('未收到完整 JSON')
 }
}

// The SDK runs with maxRetries=0. This adapter owns all attempts, including /models.
export function sdkFetch(transport:Transport):typeof fetch{
 const {id,baseURL,clock,request}=transport;
 const committedCalls=new Set<string>();
 return async(url,init)=>{
  // The SDK may canonicalize an explicit default HTTP port to an empty port.
  if(baseURL.startsWith('http://')&&new URL(baseURL).port===''){
   const normalized=new URL(baseURL).href.replace(/\/+$/,'');
   if(String(url)===normalized+'/models')url=baseURL+'/models';
   else if(String(url)===normalized+'/responses')url=baseURL+'/responses';
  }
  const uri=String(url),models=uri===baseURL+'/models';
  if(!models&&uri!==baseURL+'/responses')fail('禁止未知 API 路径');
  const kind=models?'models':'responses',hooks=observers.get(transport);
  const policy=responsePolicy(id);
  const reported=(response:any)=>{
   const sent=payload.reasoning?.effort,value=response.reasoning?.effort;
   const conflict=sent!=null&&value!=null&&value!==sent;
   const level=validEffort(value)&&!(sensitiveKey&&value.includes(sensitiveKey))?value:undefined;
   let excerpt:string|undefined;
   if(policy.strict&&conflict){
    // Preserve only validated assistant text. An invalid output must still
    // be rejected as a terminal effort conflict, without a protocol retry.
    excerpt='';
    let valid=true;
    try{checkOutput(response.output,undefined,payload.tools)}catch{valid=false}
    if(valid){
     const text=response.output.filter((it:any)=>it.type==='message')
      .flatMap((it:any)=>it.content).map((p:any)=>p.type==='refusal'?p.refusal:p.text).join('\n');
     excerpt=clean(publicAnswer(text,sensitiveKey)).slice(-32000);
    }
   }
   hooks?.effort?.(sent,level,conflict,excerpt);
   checkReportedEffort(payload,response,policy.strict,hooks?.diagnostic);
   return level;
  };
  const headers=new Headers(init?.headers);
  for(const k of [...headers.keys()])if(!['accept','authorization','content-type','user-agent'].includes(k.toLowerCase()))headers.delete(k);
  headers.set('user-agent','relay-workers/2.0');
  const signal=init?.signal??new AbortController().signal;
  if(!models&&typeof init?.body!=='string')fail('无法冻结 SDK 请求');
  const payload=models?{}:JSON.parse(String(init?.body));
  const sensitiveKey=transport.placeholder?'':headers.get('authorization')?.replace(/^Bearer /i,'')??'';
  if(!models){
   checkSdkReasoning(payload);
   hooks?.check?.();
   if(outboundPayload(payload,false,sensitiveKey,process.env.USERPROFILE).blocked)fail('SDK 材料未通过出站检查');
   // Check a long file as one tool result before the runner cuts any pages.
   // A partial value can evade the normal checks on the final request.
   hooks?.prepare?.(payload,text=>{
    const item={type:'function_call_output',call_id:'file-preview',output:text};
    if(outboundPayload({input:[item]},false,sensitiveKey,process.env.USERPROFILE).blocked)
     fail('SDK 文件未通过出站检查');
    return item.output;
   });
   if(outboundPayload(payload,false,sensitiveKey,process.env.USERPROFILE).blocked)fail('SDK 交接内容未通过出站检查');
   const body=JSON.stringify(payload);
   policy.check(Buffer.byteLength(body),hooks?.diagnostic);
   headers.delete('content-length');
   init={...init,body};
  }
  const m=counters(id);
  const start=clock.now();
  let lastPreview=-Infinity;
  const traffic=attemptFor(models?'models':titleRequest(payload)?'sdk_title':'sdk',payload);
  const clear=()=>{if(lastPreview!==-Infinity){lastPreview=-Infinity;hooks?.preview?.('')}};
  const result=await recover({id,model:payload.model,signal,clock,traffic,retry:hooks?.retry,check:hooks?.check,timing:hooks?.timing,
   onAttempt:n=>{clear();hooks?.attempt?.(kind,n,kind==='responses'&&titleRequest(payload));m.attempts++;if(n>1)m.retries++},
   onWait:notice=>hooks?.wait?.(kind,notice),
   onFailure:(e,until)=>{m.errors++;m.lastFailure=e.category;m.cooldown=until;if(e.category==='quota'&&!transport.upstream_gateway)m.remaining=0},
   canReplay:()=>models||payload.store===false&&!payload.background&&
    (!payload.tools||payload.tools.every((x:any)=>['function','custom','web_search','web_search_preview','clock'].includes(x.type)))
  },async (report,observer)=>{
   const usage=(u:any)=>{if(u!=null){report(u);hooks?.usage?.(kind,u)}};
   const attemptSignal=models?AbortSignal.any([signal,AbortSignal.timeout(18000)]):signal;
   const res=await openResponse(()=>request(url,{...init,signal:attemptSignal,headers:new Headers(headers),redirect:'error',credentials:'omit',referrerPolicy:'no-referrer'}),signal,clock,body=>{
    const value=body as any;
    if(!models)usage(value?.response?.usage??value?.usage)
   },observer);
   observeHeaders(id,res);
   const responseHeaders=new Headers(res.headers);
   responseHeaders.delete('content-length');responseHeaders.delete('content-encoding');
   if(!models&&payload.stream){
    const {frames,response}=await readEvents(res,{signal,now:clock.now,tools:payload.tools,usage,first:observer.first,warning:observer.warning,diagnostic:hooks?.diagnostic,
     preview(s){
      if(hooks?.preview&&clock.now()-lastPreview>=100){
       lastPreview=clock.now();
       hooks.preview(publicAnswer(s,sensitiveKey).slice(-32000))
      }
     }});
    const effort=reported(response);
    return {reply:new Response(frames,{headers:responseHeaders,status:res.status}),output:response.output,usage:response.usage,effort}
   }
   const data=await jsonResponse(res).catch(e=>{throw withRetryHeaders(e,res,clock.now())});
   const failure=failureEnvelope(data);
   if(!models)usage(failure?.response?.usage??data?.usage);
   if(failure)throw classify(0,failure,res.headers,clock.now());
   let effort:string|undefined;
   if(models){
    // A local edit may have narrowed the list while /models was in flight.
    // Filter before SDK pagination and catalog truncation, including slug-based lists.
    const allowed=clock.accounting?.requirePolicy(id,traffic).models;
    const list=data?.data??data?.models;
    if(!Array.isArray(list))fail('无可访问的模型目录');
    const ids=allowed&&new Set(allowed);
    const visible=ids?list.filter(m=>ids.has(m?.id||m?.slug)):list;
    if(ids&&!visible.length)fail(siteMessages.site_model);
    data.data=visible;
    if('models' in data)data.models=visible;
   }else{
    if(data?.status!=='completed')throw withRetryHeaders(new Failure('stream',true),res,clock.now());
    effort=reported(data);
    try{checkOutput(data.output,undefined,payload.tools)}catch(e){throw withRetryHeaders(e,res,clock.now())}
   }
   return {reply:new Response(JSON.stringify(data),{headers:responseHeaders,status:res.status}),output:models?undefined:data.output,usage:data.usage,effort}
  });
  signal.throwIfAborted();
  if(result.output){
   // The response already consumed its allocation. A new local tool call
   // must still be allowed when handed off to the SDK, outside replay.
   if(result.output.some(clientTool))clock.accounting?.requirePolicy(id,traffic,payload.model);
   reserveCalls(committedCalls,result.output);
   clear();
   await hooks?.committed?.(result.output,result.usage,result.effort);
   signal.throwIfAborted()
  }
  if(m.cooldown<=clock.now())m.cooldown=0;
  m.ms=clock.now()-start;m.success++;
  return result.reply
 }
}
