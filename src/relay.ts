import {responsePolicy} from './config/response-policy.js';
import type OpenAI from 'openai';
import {createHash} from 'node:crypto';
import {rehearsal} from './core/variant.js';
import {type RecordJob,note} from './state.js';
import {clean,fail,WorkerError} from './policy.js';
import {outboundPayload,publicAnswer,titleOnly,titleRequest} from './privacy.js';
import {type Relay} from './box.js';
import {Failure} from './limits.js';
import {connections,counters,observeHeaders,recordUsage} from './providers/client.js';
import {checkEffort,modelLevels,nativePersistent,nativeUltra,validEffort} from './providers/effort.js';
import {nativeRequest,receivedSummary} from './context/native.js';
import {requestTools,clientTool,reserveCalls} from './providers/output.js';
import {repeatedFailure,toolFeedback} from './providers/tool-feedback.js';
import {detectStuck,type StuckSignal} from './providers/stuck-detector.js';
import type {Permit} from './providers/box-adapter.js';
import {codeEntries,declared} from './providers/declarations.js';
import {activeNames,describeTools,scopedJob,type LiveTools} from './permissions/toolset.js';
import {CapabilityDenied,type ToolDenial} from './permissions/denial.js';
import {dynamicProgram} from './permissions/dynamic-code.js';
import {attemptFor} from './transport/accounting.js';
import {recover,openResponse,runtime,type RetryNotice,type Runtime} from './transport/retry.js';
import {observeTurnFeedback} from './providers/turn-limits.js';
import {readEvents} from './transport/sse.js';
import {recordTiming} from './transport/timing.js';
import type {ResponsePhase} from '../shared/execution-phase.js';

export class StreamInterrupted extends WorkerError {
 constructor(message:string,readonly partial:string,readonly canFailover=false){super(message)}
}
export type RelayHooks={
 stopRetry?:AbortSignal,retryState?:(notice?:RetryNotice)=>void,
 signalPhase?:(phase:ResponsePhase)=>void,
 authorize?:()=>void,preview?:(s:string)=>void,
 onStuck?:(signal:StuckSignal)=>boolean|void,
 agent?:{name:string,turns:number,used:number,reported?:true,input?:number,cached?:number,output?:number},
 beforeCommit?:()=>void,
 committed?:(input:any[],output:any[],permits:Permit[],denials?:ToolDenial[])=>void,
 tools?:()=>LiveTools,inventory?:(mode:'code'|'direct'|'none',entries:ReturnType<typeof codeEntries>)=>void,
 clock?:Runtime,request?:typeof fetch,deadline?:number,logicalRequest?:object
};
type Meter=RecordJob['meter']&{
 attempts?:number,retries?:number,input?:number,output?:number,cached?:number,titles?:number,
 cli_effort?:string,sent_effort?:string,effort_conflict?:boolean,native_persistent?:boolean,native_ultra?:boolean
};
const delivered=new WeakMap<RecordJob,Set<string>>();
// Keep the local resolver and its single-cell ticket out of provider history.
// Match exact generated inputs, never a model supplied comment or identifier.
const programs=new WeakMap<RecordJob,Map<string,{digest:string,source:string,field:string}>>();
const programDigest=(s:string)=>createHash('sha256').update(s).digest('hex');
// Only the live PTY owns this identity. It is never accepted from the wire,
// persisted, or reused after a changed prompt, successful response or handoff.
const ongoing=new WeakMap<object,{fingerprint:string,turn:number,closed:boolean,provider:string}>();
// The preview is a replaceable snapshot. Only complete, committed events reach the CLI.
export function interactiveRelay(record:RecordJob,client:OpenAI,signal:AbortSignal,hooks:RelayHooks={}):Relay{
 const r=record as RecordJob&{preview_text?:string,retry?:RetryNotice,generation?:number};
 return async (req,emit)=>{
  signal.throwIfAborted();
  const original=structuredClone(r.job),m:Meter=r.meter;
  const agent=hooks.agent;
  const live=hooks.tools?.(),j=live?scopedJob(original,live.available):original;
  const {provider,model,revision,generation}=r;
  const seen=delivered.get(record)??new Set<string>();
  delivered.set(record,seen);
  const conn=connections.get(client),key=client.apiKey,baseURL=client.baseURL;
  if(conn&&(conn.id!==provider||conn.baseURL!==baseURL))fail('渠道配置不一致');
  const clock=hooks.clock??conn?.clock??runtime;
  const request=hooks.request??conn?.request??globalThis.fetch;
  const snapshot=JSON.stringify(original);
  function current(){
   if(r.provider!==provider||r.model!==model||r.revision!==revision||r.generation!==generation||JSON.stringify(r.job)!==snapshot)
    fail('任务配置或会话已变化，丢弃迟到响应')
  }
  function check(){
   hooks.authorize?.();
   current();
   if(live&&hooks.tools?.().version!==live.version)throw new CapabilityDenied('unavailable','changed','policy');
  }
  check();
  const policy=responsePolicy(provider);
  if(req.body.length>policy.encodedMax)policy.tooLarge();
  const body=Buffer.from(req.body,'base64');
  policy.check(body.length);
  const v=JSON.parse(body.toString());
  if(v?.model!==model||v.stream!==true||!Array.isArray(v.input)||v.store!=null&&v.store!==false||v.background)fail('模型或请求不符合确认范围');
  const compact=nativeRequest(v),auxiliary=!compact&&titleRequest(v);
  const history=programs.get(record);
  const retained=new Set<string>();
  for(const item of v.input){
   if(!auxiliary&&typeof item?.call_id==='string')seen.add(item.call_id);
   const field=item?.type==='custom_tool_call'?'input':item?.type==='function_call'?'arguments':undefined;
   if(!field||typeof item[field]!=='string')continue;
   const original=history?.get(item.call_id);
   if(original&&original.field===field&&programDigest(item[field])===original.digest){
    retained.add(item.call_id);
    item[field]=original.source;
   }
   else if(original||/^(?:\/\/ @exec: [^\n]*\n)?\/\/ relay-(?:native-program|steps)-v1\n/.test(item[field]))
    fail('本地编排记录无法匹配，请核对原会话');
  }
  if(live&&(!live.available.web_search||auxiliary||compact)){
   // The CLI may retain a search declaration from before local revocation.
   for(const part of [v,...v.input.filter((t:any)=>t?.type==='additional_tools'&&t.role==='developer')])
    if(Array.isArray(part.tools))part.tools=part.tools.filter((t:any)=>!['web_search','web_search_preview'].includes(t?.type));
  }
  const tools=requestTools(v,j,auxiliary||!!compact);
  if(live&&!auxiliary&&!compact){
   const entries=codeEntries(tools),code=entries.length>0;
   const direct=!code&&tools.some(t=>t.type==='function'||t.type==='namespace'&&['box','mcp__box'].includes(t.name));
   hooks.inventory?.(code?'code':direct?'direct':'none',entries);
   if(code&&live.declared.length){
    const text=describeTools(live.available,live.declared,live.nativeExec,live.dynamicSteps).replace('functions.exec',entries[0].name)+
     (entries[1]?' 如果返回 cell ID，用 '+entries[1].name+'({cell_id}) 续等，不要重跑命令。':'');
    v.input.push({role:'developer',content:[{type:'input_text',text}]});
   }else if(direct&&live.version>0){
    // A long-lived client may retain an older declaration after revocation.
    // Name only functions that are both live and present in this request.
    const available=activeNames(live.available,live.declared).filter(name=>name==='web_search'||live.declared.includes(name)&&
     [{name},{name:'mcp__box__'+name},{name,namespace:'mcp__box'},{name,namespace:'box'}]
      .some(fn=>declared({type:'function_call',...fn},tools)));
    const text='当前授权 v'+live.version+'。'+(available.length?'只可按客户端声明调用 '+available.join('、')+'。':'仅可文字回答。');
    v.input.push({role:'developer',content:[{type:'input_text',text}]});
   }
  }
  if(!auxiliary&&!agent&&!compact&&j.workspace==='isolated-copy'){
   const hint=repeatedFailure(v.input);
   if(hint){
    v.input.push({role:'developer',content:[{type:'input_text',text:hint}]});
    if(!r.activity.includes(hint))note(r,hint);
   }
   const cont=r.context?.configSnapshot?.continuity??j.continuity;
   const stuck=detectStuck(v.input,{enabled:cont?.stuck_detection,threshold:cont?.stuck_threshold});
   if(stuck){
    (r.context??={}).stuck={...stuck,at:clock.now()};
    if(!r.activity.includes(stuck.hint))note(r,stuck.hint);
    if(stuck.level==='pause'&&hooks.onStuck?.(stuck)===true){
     signal.throwIfAborted();
     fail(stuck.hint);
    }
    if(!hint)v.input.push({role:'developer',content:[{type:'input_text',text:stuck.hint}]});
   }else if(r.context?.stuck){
    delete r.context.stuck;
   }
  }
  const effort=v.reasoning?.effort;
  const native=nativePersistent(j.effort,effort);
  const ultra=nativeUltra(j.effort,v);
  const previousEffort={cli_effort:m.cli_effort,effort_conflict:m.effort_conflict,sent_effort:m.sent_effort,effort:m.effort,native_persistent:m.native_persistent,native_ultra:m.native_ultra};
  if(!auxiliary&&!agent){
   m.cli_effort=validEffort(effort)?effort:undefined;
   m.native_persistent=native;
   m.native_ultra=ultra;
   m.effort_conflict=m.effort_conflict===true||!!j.effort&&j.effort!==effort&&!native&&!ultra;
   m.sent_effort=undefined;m.effort=undefined
  }
  try{checkEffort(auxiliary?undefined:j.effort,effort,modelLevels.get(client)?.get(model),auxiliary,v)}
  catch(e){
   if(!(e instanceof WorkerError))throw e;
   if(!auxiliary&&!agent)m.effort_conflict=true;
   if(!auxiliary&&policy.strictCLI)throw e;
   note(r,'CLI 推理档位与任务设置或目录不同，沿用本轮 CLI 请求');
  }
  if(!key)fail('缺少站点凭据，未发送');
  const publicText=j.classification==='public'&&j.workspace==='text'&&!j.bundle&&j.tools.every(t=>t==='research');
  const publicOnly=publicText&&j.network==='public-search';
  const sensitiveKey=conn?.placeholder?'':key;
  const guard=outboundPayload(v,publicOnly,sensitiveKey,process.env.USERPROFILE);
  for(const hit of guard.findings)note(r,'本机检查 · '+hit.source+' · '+hit.kind+('line' in hit&&hit.line?' · 第 '+hit.line+' 行第 '+hit.column+' 列':'')+' · '+hit.action);
  if(guard.blocked){
   const hit=guard.findings.find(x=>x.action==='阻断')!;
   fail('未发送 · '+hit.source+' · '+hit.kind)
  }
  // outboundPayload can replace sensitive text. Freeze its checked form, never the raw input.
  v.store=false;
  const wire=JSON.stringify(v);
  policy.check(Buffer.byteLength(wire),msg=>note(r,msg));
  const logical=hooks.logicalRequest;
  // An approved direct route is frozen at human confirmation. Failover
  // may change only that destination, never the request bytes or model.
  const route=r.context?.autoRoute;
  const identity=route?[route,{...original,provider:undefined}]:[provider,snapshot,baseURL];
  const fingerprint=logical?createHash('sha256').update(JSON.stringify([r.id,model,revision,generation,identity,auxiliary]))
   .update(wire).digest('hex'):'';
  const resumed=logical&&ongoing.get(logical);
  const switched=!!resumed&&resumed.provider!==provider;
  if(resumed&&(resumed.closed||resumed.fingerprint!==fingerprint||!live?.agents&&resumed.turn!==m.turns))
   fail('原网络请求已经完成或任务内容已变化，请核对现场');
  const prior={status:r.status,summary:r.summary,result:r.result,previous:r.previous,error:r.error,preview_text:r.preview_text};
  for(const item of v.input.slice(-12).reverse()){
   if(clientTool(item)||item?.role==='user'||item?.role==='assistant')break;
   if(!publicOnly&&['custom_tool_call_output','function_call_output'].includes(item?.type)){
    const kind=toolFeedback(item.output);
    if(kind&&!r.activity.includes(kind))note(r,kind)
   }
  }
  const headers=new Headers({'content-type':'application/json',accept:'text/event-stream',authorization:'Bearer '+key});
  for(const k of ['user-agent','originator','openai-beta','version','session_id','x-codex-turn-metadata','x-codex-beta-features','x-codex-window-id','x-codex-turn-state','x-responsesapi-include-timing-metrics']){
   if(route&&!['user-agent','originator','openai-beta','version'].includes(k))continue;
   const val=req.headers?.[k];if(typeof val==='string'&&val.length<=1024&&/^[\x20-\x7e]+$/.test(val))headers.set(k,val)
  }
  if(!auxiliary&&!compact&&!agent){
   if(r.result?.answer&&!r.result.partial)r.previous={reply:r.reply??0,result:r.result};
   if(!resumed)r.partial_text=undefined;
   r.status='running';r.error=undefined;r.summary=undefined;r.result=undefined
  }
  const stats=counters(provider),started=clock.now();
  const previousTiming=r.timing?.latest;
  let lastPreview=-Infinity,partial='',saved=resumed?r.partial_text??'':'',attempts=0;
  let waiting:RetryNotice|undefined;
  function retryState(next?:RetryNotice){
   waiting=next;
   if(hooks.retryState)hooks.retryState(next);
   else if(!agent)r.retry=next;
  }
  const publish=(s:string)=>{
   if(auxiliary||compact||agent)return;
   const text=publicAnswer(s,sensitiveKey).slice(-32000);
   r.preview_text=text||undefined;
   hooks.preview?.(text)
  };
  const savePartial=()=>{
   if(partial&&!auxiliary&&!compact&&!agent){publish(partial);saved=r.preview_text??''}
  };
  const local=new AbortController();
  const active=AbortSignal.any([signal,local.signal]);
  emit?.(': connected\n\n');
  const ping=emit?setInterval(()=>{
   try{emit(': keepalive\n\n')}catch{local.abort(new WorkerError('本地客户端已断开'))}
  },10000):undefined;
  try{
   const traffic=attemptFor(auxiliary?'title':'responses',v);
   const result=await recover({id:provider,model,signal:active,clock,check,deadline:hooks.deadline,traffic,
    retry:r.context?.configSnapshot?.continuity??j.continuity,stopRetry:hooks.stopRetry,
    timing:rehearsal?undefined:sample=>recordTiming(r,{...sample,...(route?{provider}:{}),
     ...(resumed?{resumed:true}:{}),...(switched&&sample.attempt===1?{switched:true}:{})}),
    onAttempt(n){
     hooks.signalPhase?.('network');
     attempts=n;
     retryState(n>1&&waiting?{...waiting,in_flight:true}:undefined);
     if(n===1&&!resumed){
      if(auxiliary)m.titles=(m.titles??0)+1;
      else{
       m.turns++;if(agent)agent.turns++;
      }
      if(logical)ongoing.set(logical,{fingerprint,turn:m.turns,closed:false,provider});
     }
     else{
      if(resumed)resumed.provider=provider;
      m.retries=(m.retries??0)+1;stats.retries++
     }
     if(r.preview_text)publish('');
     partial='';lastPreview=-Infinity;
     m.attempts=(m.attempts??0)+1;stats.attempts++;
     if(!auxiliary&&!agent)m.sent_effort=effort;
     note(r,(agent?agent.name+' · ':'')+(rehearsal?'本地文字统计':auxiliary?'客户端生成标题':compact?'Codex 原生压缩':'请求 '+model)+(resumed?' · 原轮重试':'')+' · 第 '+n+' 次尝试')
    },
    onWait(notice){
     hooks.signalPhase?.('retry');
     retryState(notice);
     const step=notice.retry_round&&notice.retry_index?
      '第 '+notice.retry_round+' 轮重试 '+notice.retry_index+'/'+notice.retry_limit:'等待第 '+notice.attempt+' 次尝试';
     note(r,(agent?agent.name+' · ':'')+notice.reason+' · '+step)
    },
    onFailure(f,until){
     stats.errors++;stats.cooldown=until;stats.lastFailure=f.category;
     if(f.category==='quota'&&!conn?.upstream_gateway)stats.remaining=0;
     savePartial()
    }
   },async (report,observer)=>{
    const usage=(u:any)=>{
     report(u);recordUsage(m,u);
     if(agent&&recordUsage(agent,u)!==null)agent.reported=true;
    };
    const feedback=(body:unknown)=>{if(!auxiliary)observeTurnFeedback(r,body)};
    const res=await openResponse(()=>request(baseURL+'/responses',{method:'POST',headers:new Headers(headers),
     body:Buffer.from(wire),redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',signal:active}),active,clock,body=>{
      const value=body as any;
      usage(value?.response?.usage??value?.usage);feedback(body)
     },observer);
    observeHeaders(provider,res);
    return readEvents(res,{feedback,delivered:id=>seen.has(id),signalPhase:hooks.signalPhase,signal:active,now:clock.now,job:j,tools,live:auxiliary||compact?undefined:live,first:observer.first,warning:observer.warning,diagnostic:message=>note(r,message),
     preview:s=>{
      partial=s;
      if(clock.now()-lastPreview>=100){lastPreview=clock.now();publish(s)}
     },
     usage
    })
   });
   active.throwIfAborted();
   current();
   // A complete stream has been charged, but its tools have not reached the
   // terminal. Revocation here must leave the uncommitted logical turn open
   // for explicit retry after reapproval. Never retry the commit itself.
   if(!auxiliary)hooks.beforeCommit?.();
   if(live&&result.response.output.some(clientTool)&&hooks.tools?.().version!==live.version)
    throw new CapabilityDenied('unavailable','changed','policy');
   if(result.response.output.some(clientTool))clock.accounting?.requirePolicy(provider,traffic,model);
   if(logical)ongoing.get(logical)!.closed=true;
   const {response,frames}=result;
   const reported=response.reasoning?.effort;
   const conflict=!auxiliary&&reported!=null&&effort!=null&&reported!==effort&&!(native&&reported==='persistent')&&!(ultra&&reported==='ultra');
   if(!auxiliary&&!agent){
    m.effort=validEffort(reported)?reported:undefined;
    m.effort_conflict=m.effort_conflict===true||conflict
   }
   const output:any[]=response.output;
   const text=output.filter(it=>it.type==='message').flatMap(it=>it.content).map(p=>p.text??p.refusal??'').join('\n');
   const title=auxiliary||!agent&&titleOnly(text,v,j.task);
   if(conflict&&!title){
    if(policy.strictCLI){
     // Keep a reviewable text excerpt. Never issue tool permits or replay
     // a paid response rejected after receipt.
     if(!agent&&!compact&&text)r.partial_text=publicAnswer(text,sensitiveKey,publicOnly).slice(-32000);
     note(r,'上游报告的推理强度与发送值不一致，严格模式停止交付');
     fail('上游推理强度冲突，未交给客户端');
    }
    note(r,'上游报告的推理强度与发送值不一致，已保留完整答复，请核对用量')
   }
   if(r.preview_text)publish('');
   if(compact){
    receivedSummary(agent?{...r,context:{}}:r,compact,output);
    await hooks.committed?.(v.input,output,[]);
    note(r,'已收到 Codex 压缩摘要，等待下一轮历史核对')
   }else if(title){
    if(output.some(clientTool))fail('标题请求不允许工具调用');
    if(!auxiliary){
     // Some CLIs only identify the title through the terminal JSON shape.
     m.turns--;m.titles=(m.titles??0)+1;
     if(r.timing?.latest&&r.timing.latest!==previousTiming){
      r.timing.latest.kind='title';r.timing.latest=previousTiming;
     }
     Object.assign(m,previousEffort);Object.assign(r,prior)
    }
    note(r,'客户端标题已忽略，不计入任务答复')
   }else{
    const calls=output.filter(clientTool);
    const visible=text&&!calls.length
     ?(publicText?publicAnswer(text,sensitiveKey,publicOnly):clean(publicAnswer(text,sensitiveKey))):undefined;
    const summary=output.some(it=>it.type==='message'&&it.phase!=='commentary')?visible:undefined;
    // No network retry is possible beyond this point, including on hook/storage errors.
    current();
    reserveCalls(seen,output);
    const usage=response.usage;
    const size=usage?.total_tokens??(usage?.input_tokens+usage?.output_tokens);
    if(!agent&&Number.isSafeInteger(size)&&size>0)(r.context??={}).tokens=size;
    await hooks.committed?.(v.input,output,result.permits??[],result.denials);
    // A fork may retain the parent's earlier cells after the parent has
    // compacted them. Never discard another live thread's history here.
    if(history&&!live?.agents&&!v.previous_response_id&&!v.conversation)
     for(const id of history.keys())if(!retained.has(id))history.delete(id);
    for(const item of calls){
     const program=dynamicProgram(item);
     const field=item.type==='custom_tool_call'?'input':'arguments';
     let source=program?.source??item[field];
     if(!program&&live?.agents){
      // Strip only this call's host-generated nonces. Other content,
      // including the command itself, still passes the outbound scanner.
      for(const p of result.permits??[])if(p.callId===item.call_id&&p.permitId){
       source=source.replace(new RegExp(',?"_relay_permit":"'+p.permitId+'"'),'').replace(' '+p.permitId,'');
      }
     }
     if(source===item[field])continue;
     const cache=programs.get(record)??new Map();
     cache.set(item.call_id,{field,digest:programDigest(item[field]),source});
     programs.set(record,cache);
    }
    active.throwIfAborted();current();
    m.tools+=calls.length-result.denials.length+output.filter(it=>it.type==='web_search_call').length;
    if(!agent){
     r.summary=summary;
     r.partial_text=summary?undefined:visible?.slice(-32000);
     // With no local call to answer, a commentary-only completion may be
     // the last request from the CLI. Let the user or agent speak again,
     // without promoting a progress update to a verified final answer.
     if(!summary&&!calls.length){
      (r.context??={}).awaitingInput=true;
      r.error='本轮没有最终答复，可在原终端继续输入';
     }else if(r.context?.awaitingInput)delete r.context.awaitingInput;
    }
    note(r,(agent?agent.name+' · ':'')+'已校验第 '+(agent?.turns??m.turns)+' 轮响应 · 工具请求 '+calls.length)
   }
   active.throwIfAborted();
   current();
   if(!auxiliary&&(j.max_turns&&m.turns>=j.max_turns||j.token_budget&&m.used>=j.token_budget)){
    const message='本任务已达到轮数或 Token 提醒值，终端保持运行';
    if(!r.activity.includes(message))note(r,message);
   }
   stats.success++;stats.ms=clock.now()-started;
   if(stats.cooldown<=clock.now())stats.cooldown=0;
   if(emit)emit(frames);
   return {code:200,data:emit?'':Buffer.from(frames).toString('base64')}
  }catch(e){
   if(hooks.stopRetry?.aborted&&saved)r.partial_text=saved;
   if(e instanceof Failure){
    const limit=e.limit();
    if(saved)r.partial_text=saved;
    note(r,e.message+' · 已尝试 '+attempts+' 次');
    if(e.category==='config'&&(e.status===404||e.status===405))
     fail(e.message+'。请核对 API 基础地址，交互任务需要 /v1/responses 流式接口');
    // The terminal can replay a StreamInterrupted on a manual retry marker.
    // Preserve the quota checkpoint path, but never offer replay when prohibited.
    if(e.forbidden&&limit?.kind!=='quota')throw e;
    if(e.transient)throw new StreamInterrupted(e.message,saved,
     !auxiliary&&!compact&&!saved&&!v.previous_response_id&&!v.conversation&&
     (e.category==='network'||[408,429,500,502,503,504].includes(e.status)));
    throw limit??e
   }
   throw e
  }finally{
   clearInterval(ping);
   if(waiting){retryState();note(r,'已停止等待')}
  }
 }
}
