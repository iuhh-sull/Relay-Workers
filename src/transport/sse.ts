import {createParser} from 'eventsource-parser';
import {classify,Failure,failureEnvelope,withRetryHeaders} from '../limits.js';
import {fail,type Job} from '../policy.js';
import {checkItem,checkEnvelope,checkSequence,checkToolIdentity,clientTool,incomplete} from '../providers/output.js';
import {FrameBuffer} from './buffer.js';
import {adaptCall,adaptedFrames,failureCall,type Permit} from '../providers/box-adapter.js';
import {codeMode,codeName,codeTarget} from '../providers/declarations.js';
import type {LiveTools} from '../permissions/toolset.js';
import {CapabilityDenied,deniedOperation,type ToolDenial} from '../permissions/denial.js';
import {isDeepStrictEqual} from 'node:util';
import type {ResponsePhase} from '../../shared/execution-phase.js';

type Options={diagnostic?:(message:string)=>void,signal:AbortSignal,now:()=>number,job?:Job,tools?:any[],live?:LiveTools,first?:()=>void,preview?:(text:string)=>void,
 feedback?:(body:unknown)=>void,usage?:(usage:any)=>void,signalPhase?:(phase:ResponsePhase)=>void};
const bytesLimit=12000000;
export type Completed={frames:string,response:any,permits?:Permit[],denials:ToolDenial[]};
type Fragment={text:string,done?:string,index?:number,kind:string};
const messageText=(it:any)=>it.content.map((p:any)=>p.text??p.refusal).join('');
// Some relays reserialize JSON between argument deltas and the completed
// call. Compare parsed objects only for JSON arguments, never for code.
function sameArguments(a:unknown,b:unknown){
 if(a===b)return true;
 try{
  const left=typeof a==='string'?JSON.parse(a):a,right=typeof b==='string'?JSON.parse(b):b;
  return !!left&&typeof left==='object'&&!Array.isArray(left)&&isDeepStrictEqual(left,right);
 }catch{return false}
}

export async function readEvents(res:Response,opts:Options):Promise<Completed>{
 const reader=res.body?.getReader();
 if(!reader)throw withRetryHeaders(new Failure('stream',true,0,false,0,'响应中断 · 站点未返回响应体'),res,opts.now());
 const decoder=new TextDecoder('utf-8',{fatal:true});
 const frames=new FrameBuffer(),finished:any[]=[],pending:any[]=[];
 const localCall=(item:any)=>clientTool(item)||!!opts.live&&item?.type==='mcp_call';
 const fragments=new Map<string|number,Fragment>();
 let bytes=0,partial='',id:string|undefined,count=0,deltaText='';
 const warnings=new Set<string>();
 function warn(text:string){
  if(!warnings.has(text)){warnings.add(text);opts.diagnostic?.(text)}
 }
 function frame(piece:string,name?:string,plain=false):Completed|undefined{
  piece=piece.trim();
  if(!piece)return;
  if(piece==='[DONE]')incomplete('未收到完成事件');
  let ev;
  try{ev=JSON.parse(piece)}catch{
   // SSE permits text data. Only an explicit error event may supply a
   // plaintext diagnostic, never a text delta or an untyped broken frame.
   const failure=failureEnvelope(piece,name);
   if(failure)throw classify(0,failure,res.headers,opts.now());
   incomplete('事件格式不完整')
  }
  for(const rid of [ev?.response?.id,ev?.response_id]){
   if(rid==null)continue;
   if(typeof rid!=='string'||!rid||id&&rid!==id)fail('响应编号发生变化');
   id=rid
  }
  const failure=failureEnvelope(ev,name);
  if(failure){
   opts.feedback?.(failure);
   opts.usage?.(failure.response?.usage??failure.usage);
   throw classify(0,failure,res.headers,opts.now())
  }
  // A successful Chat Completions answer will never finish a Responses
  // stream. Preserve reported usage and avoid paying for identical retries.
  if((ev?.object==='chat.completion'||ev?.object==='chat.completion.chunk')&&Array.isArray(ev.choices)){
   opts.usage?.(ev.usage);
   throw new Failure('config',false,0,false,0,'收到 Chat Completions 格式，交互任务需要 /v1/responses 流式接口')
  }
  if(plain)incomplete('未收到流式完成事件');
  if(!ev||typeof ev.type!=='string'||!/^([\w.-]{1,120})$/.test(ev.type))incomplete('事件缺少类型');
  if(++count>100000)fail('响应事件过多');
  if(count===1)opts.first?.();
  const {type,item,response,output_index:index}=ev;
  // Only explicit reasoning events justify the "thinking" indicator.
  // Neither the event payload nor internal reasoning leaves this parser.
  opts.signalPhase?.(type.startsWith('response.reasoning')||type==='response.output_item.added'&&item?.type==='reasoning'?'thinking':
    type.startsWith('response.web_search_call.')?'remote_tool':
    type==='response.output_text.delta'||type==='response.refusal.delta'?'responding':'stream');
  if(index!=null&&(!Number.isSafeInteger(index)||index<0))fail('输出项索引无效');
  if(type==='response.output_text.delta'||type==='response.refusal.delta'){
   if(typeof ev.delta!=='string')incomplete('文字片段格式错误');
   deltaText+=ev.delta;
   partial=(partial+ev.delta).slice(-64000);
   opts.preview?.(partial)
  }
  if(type==='response.output_item.done'||type==='response.output_item.added'){
   const done=type.endsWith('.done');
   // A call is never delivered before completion. Defer scope decisions to
   // the complete response so even a denied call gets its real usage receipt.
   if(!localCall(item)||!done&&item.type!=='mcp_call')checkItem(item,done,opts.job,opts.tools);
   if(opts.live&&item?.type==='mcp_call'&&(item.output!=null||item.error!=null||item.approval_request_id!=null))
    throw new CapabilityDenied('unavailable','uncertain','mapping',item.name,item.type);
   if(done)finished.push(item);
   pending.push({item,index,done})
  }else if(item!=null){
   if(type==='response.completed'||type.endsWith('.delta')||type.endsWith('.done')||type.endsWith('.added')){
    delete ev.item;
   }else{
    warn('已略过非标准的中间事件，工具和答复只按完整回执核对');
    return;
   }
  }
  if(/^response\.(?:function_call_arguments|custom_tool_call_input)\.(?:delta|done)$/.test(type)){
   const key=ev.item_id??index;
   if(key==null||ev.item_id!=null&&typeof ev.item_id!=='string')incomplete('缺少工具片段标识');
   const kind=type.startsWith('response.function')?'function_call':'custom_tool_call';
   const entry:Fragment=fragments.get(key)??{text:'',index,kind};
   if(entry.done!==undefined||entry.kind!==kind||entry.index!==index)fail('工具片段顺序或类型冲突');
   if(type.endsWith('.delta')){
    if(typeof ev.delta!=='string')incomplete('工具片段格式错误');
    entry.text+=ev.delta
   }else{
    entry.done=kind==='function_call'?ev.arguments:ev.input;
    if(typeof entry.done!=='string')incomplete('工具参数缺失')
   }
   fragments.set(key,entry)
  }
  if(type!=='response.completed'){
   // Interim snapshots are advisory only. Never expose their contents to
   // the CLI or use them to synthesize an output or a tool permit.
   if(type==='response.in_progress'&&Array.isArray(response?.output)){
    if(response.output.length)warn('已忽略生成中的临时输出，等待完整回执');
    response.output=[];
   }
   else if(response?.output?.length)fail('完成前收到未校验的整轮输出');
   frames.append('event: '+type+'\ndata: '+JSON.stringify(ev)+'\n\n');
   return
  }
  if(!response||response.status&&response.status!=='completed')incomplete('完成状态不一致');
  opts.usage?.(response.usage);
  // Some gateways omit finalized messages on the terminal event.
  if(!response.output?.length&&finished.length&&finished.every(it=>it.type==='message'))response.output=finished;
  const output=response.output;
  const changes=new Map<any,any>(),permits:Permit[]=[];
  const denials:ToolDenial[]=[],tools=opts.tools??[];
  checkSequence(output,it=>{
   const live=opts.live;
   if(!live||!localCall(it)){
    checkItem(it,true,opts.job,tools);
    return it;
   }
   checkEnvelope(it,true);
   checkToolIdentity(it.type==='mcp_call'&&it.call_id==null?{...it,call_id:it.id}:it);
   try{
    const change=adaptCall(it,tools,live);
    checkItem(change.item,true,opts.job,tools,live.nativeExec);
    if(change.item!==it)changes.set(it,change.item);
    // Correlate the permit with the actual CLI wrapper, not its provider alias.
    // This metadata stays in the relay and is never a grant on its own.
    for(const permit of change.permits)permits.push({...permit,callId:change.item.call_id});
    return change.item;
   }catch(e){
    if(!(e instanceof CapabilityDenied)||!opts.job||e.reason==='uncertain'||e.reason==='changed')throw e;
    const denial=deniedOperation(opts.job,e.kind(it.type),live.available,live.version,live.declared,live.nativeExec,codeMode(tools),live.dynamicSteps);
    const failed=failureCall(it,tools,denial);
    changes.set(it,failed);
    denials.push(denial);
    return failed;
   }
  });
  const byId=new Map<string,any>(),byCall=new Map<string,any>();
  for(const it of output){
   if(it.id)byId.set(it.id,it);
   if(localCall(it)&&it.call_id!=null)byCall.set(it.call_id,it)
  }
  const doneItems=new Set(),added=new Set();
  const messages=output.filter((it:any)=>it.type==='message');
  let messageIndex=0;
  for(const {item:it,index,done} of pending){
   const final=index!=null?output[index]:it.id?byId.get(it.id):localCall(it)?byCall.get(it.call_id):
    it.type==='message'?messages[messageIndex]:undefined;
   if(!final&&it.id==null&&index==null&&!localCall(it)&&it.type!=='message')continue;
   if(!final||it.type!==final.type||it.id!=null&&it.id!==final.id)fail('输出项与完成事件不一致');
   const seen=done?doneItems:added;
   if(seen.has(final)||!done&&doneItems.has(final))fail('重复输出项事件');
   seen.add(final);
   if(localCall(it)){
    const wrapper=codeName(it);
    const sameName=it.name===final.name&&(it.namespace??null)===(final.namespace??null)||
     opts.live&&wrapper&&wrapper===codeName(final)&&!!codeTarget(tools,wrapper,it)&&
      isDeepStrictEqual(codeTarget(tools,wrapper,it),codeTarget(tools,wrapper,final));
    if(!sameName||['call_id','server_label'].some(k=>(it[k]??null)!==(final[k]??null))||
       it.arguments!=null&&it.arguments!==''&&!sameArguments(it.arguments,final.arguments)||
       it.input!=null&&it.input!==''&&it.input!==final.input)fail('工具调用与完成事件不一致')
   }else if(it.type==='message'&&done){
    if(messageText(it)!==messageText(final))fail('消息与完成事件不一致');
    messageIndex++
   }
  }
  for(const [key,part] of fragments){
   const it=typeof key==='number'?output[key]:byId.get(key);
   const args=it?.arguments??it?.input;
   const matches=(value:string)=>part.kind==='function_call'?sameArguments(value,args):value===args;
   if(it?.type!==part.kind||part.index!=null&&output[part.index]!==it||
    part.text&&!matches(part.text)||part.done!==undefined&&!matches(part.done))fail('工具片段与完成事件不一致')
  }
  if(deltaText&&messages.map(messageText).join('')!==deltaText)incomplete('文字片段与完成事件不一致');
  frames.append('event: response.completed\ndata: '+JSON.stringify(ev)+'\n\n');
  return {frames:adaptedFrames(frames.text(),response,changes),response,permits,denials}
 }
 let complete:Completed|undefined,plain:string|undefined,started=false;
 const parser=createParser({maxBufferSize:bytesLimit,onEvent({data,event}){
  if(!complete)complete=frame(data,event);
 },onError(error){
  if(error.type==='max-buffer-size-exceeded')fail('响应数据过大');
 }});
 const cancel=()=>{void reader.cancel().catch(()=>{})};
 opts.signal.addEventListener('abort',cancel,{once:true});
 try{
  for(;;){
   opts.signal.throwIfAborted();
   let done:boolean,text='';
   // Only transport/decoder errors can be retried. Local observer and storage failures are final.
   try{
    const chunk=await reader.read();
    done=chunk.done;
    bytes+=chunk.value?.byteLength??0;
    if(bytes<=bytesLimit)text=decoder.decode(chunk.value,{stream:!done})
   }catch{
    opts.signal.throwIfAborted();
    throw new Failure('stream',true,0,false,0,'响应中断 · 连接提前结束或编码错误')
   }
   opts.signal.throwIfAborted();
   if(bytes>bytesLimit)fail('响应数据过大');
   // A few gateways return a plain JSON error with HTTP 200. Never
   // interpret a non-streamed success as a completed Responses event.
   if(!started&&text.trimStart()){
    started=true;
    if(text.trimStart().startsWith('{'))plain='';
   }
   if(plain!==undefined)plain+=text;
   else if(started)parser.feed(text);
   if(complete)return complete;
   if(done){
    if(plain!==undefined)frame(plain,undefined,true);
    else parser.feed('\n\n');
    if(complete)return complete;
    incomplete('未收到完成事件')
   }
  }
 }catch(e){throw withRetryHeaders(e,res,opts.now())}
 finally{opts.signal.removeEventListener('abort',cancel);cancel();frames.close()}
}
