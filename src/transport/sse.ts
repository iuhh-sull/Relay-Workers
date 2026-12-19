import {createParser} from 'eventsource-parser';
import {classify,Failure,failureEnvelope,withRetryHeaders} from '../limits.js';
import {fail,type Job} from '../policy.js';
import {identifier,checkItem,checkEnvelope,checkSequence,checkToolIdentity,clientTool,incomplete} from '../providers/output.js';
import {FrameBuffer} from './buffer.js';
import {adaptCall,failureCall,type Permit} from '../providers/box-adapter.js';
import {codeMode} from '../providers/declarations.js';
import type {LiveTools} from '../permissions/toolset.js';
import {CapabilityDenied,deniedOperation,type ToolDenial} from '../permissions/denial.js';
import {StreamItems,completedFrames,type StreamWarning} from './stream-items.js';
import type {ResponsePhase} from '../../shared/execution-phase.js';

type Options={warning?:(issue:StreamWarning)=>void,delivered?:(id:string)=>boolean,diagnostic?:(message:string)=>void,signal:AbortSignal,now:()=>number,job?:Job,tools?:any[],live?:LiveTools,first?:()=>void,preview?:(text:string)=>void,
 feedback?:(body:unknown)=>void,usage?:(usage:any)=>void,signalPhase?:(phase:ResponsePhase)=>void};
const bytesLimit=12000000;
export type Completed={frames:string,response:any,permits?:Permit[],denials:ToolDenial[]};
export async function readEvents(res:Response,opts:Options):Promise<Completed>{
 const reader=res.body?.getReader();
 if(!reader)throw withRetryHeaders(new Failure('stream',true,0,false,0,'响应中断 · 站点未返回响应体'),res,opts.now());
 const decoder=new TextDecoder('utf-8',{fatal:true});
 const frames=new FrameBuffer(),items=new StreamItems(opts.warning);
 const localCall=(item:any)=>clientTool(item)||!!opts.live&&item?.type==='mcp_call';
 let bytes=0,partial='',id:string|undefined,count=0;
 const warnings=new Set<string>();
 function warn(text:string){
  if(!warnings.has(text)){warnings.add(text);opts.diagnostic?.(text)}
 }
 // A gateway can put the only assistant text in an incomplete final
 // envelope or in output_item.done. Keep that text as a preview only.
 function previewItems(output:any){
  if(!opts.job||!opts.preview||!Array.isArray(output))return;
  const text=output.filter(it=>it?.type==='message'&&(it.role==null||it.role==='assistant')&&Array.isArray(it.content))
   .flatMap(it=>it.content).map(p=>p?.type==='refusal'?p.refusal:p?.type==='output_text'||p?.type==null?p?.text:undefined)
   .filter(s=>typeof s==='string').join('');
  if(text){
   partial=text.slice(-64000);
   opts.preview(partial);
  }
 }
 function frame(piece:string,name?:string,plain=false,more=false):Completed|undefined{
  piece=piece.trim();
  if(!piece)return;
  if(piece==='[DONE]')incomplete('未收到完成事件');
  let ev;
  try{ev=JSON.parse(piece)}catch{
   if(more)return;
   // SSE permits text data. Only an explicit error event may supply a
   // plaintext diagnostic, never a text delta or an untyped broken frame.
   const failure=failureEnvelope(piece,name);
   if(failure)throw classify(0,failure,res.headers,opts.now());
   if(!plain&&opts.job){items.warn('stream','structure');return}
   incomplete('事件格式不完整')
  }
  for(const rid of [ev?.response?.id,ev?.response_id]){
   if(rid==null)continue;
   if(typeof rid!=='string'||!rid||id&&rid!==id){items.warn('stream','identity');continue}
   id=rid
  }
  const failure=failureEnvelope(ev,name);
  if(failure){
   previewItems(failure.response?.output??failure.output);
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
  if(plain){
   if(!opts.job)incomplete('未收到流式完成事件');
   if(ev?.object==='response'&&ev.status==='completed')ev={type:'response.completed',response:ev};
   if(ev?.type!=='response.completed')incomplete('未收到流式完成事件');
   items.warn('stream','structure');
  }
  if(ev&&typeof ev==='object'&&ev.type==null&&name?.startsWith('response.'))ev.type=name;
  if(!ev||typeof ev.type!=='string'||!/^([\w.-]{1,120})$/.test(ev.type)){
   if(opts.job){items.warn('stream','structure');return}
   incomplete('事件缺少类型');
  }
  if(++count>100000)fail('响应事件过多');
  if(count===1)opts.first?.();
  const {type,item,response,output_index:index}=ev;
  // Only explicit reasoning events justify the "thinking" indicator.
  // Neither the event payload nor internal reasoning leaves this parser.
  opts.signalPhase?.(type.startsWith('response.reasoning')||type==='response.output_item.added'&&item?.type==='reasoning'?'thinking':
    type.startsWith('response.web_search_call.')?'remote_tool':
    type==='response.output_text.delta'||type==='response.refusal.delta'?'responding':'stream');
  if(index!=null&&(!Number.isSafeInteger(index)||index<0))items.warn('stream','identity');
  if(type==='response.output_text.delta'||type==='response.refusal.delta'){
   items.add(ev);
   if(typeof ev.delta==='string'){
    partial=(partial+ev.delta).slice(-64000);
    opts.preview?.(partial);
   }
  }else if(type==='response.output_item.done'||type==='response.output_item.added'||
    /^response\.(?:function_call_arguments|custom_tool_call_input)\.(?:delta|done)$/.test(type)){
   // Some providers stream a different ID, name or representation here.
   // Treat all interim items alike. Only completed output reaches adaptCall.
   items.add(ev);
  }else if(item!=null){
   items.warn('stream','structure');
   delete ev.item;
  }
  if(type!=='response.completed'){
   // Interim snapshots are advisory only. Never expose their contents to
   // the CLI or use them to synthesize an output or a tool permit.
   if(Array.isArray(response?.output)){
    if(response.output.length)warn('已忽略生成中的临时输出，等待完整回执');
    response.output=[];
   }
   frames.append('event: '+type+'\ndata: '+JSON.stringify(ev)+'\n\n');
   return
  }
  if(!response||response.status&&response.status!=='completed')incomplete('完成状态不一致');
  opts.usage?.(response.usage);
  // A terminal event can omit messages even when it includes a tool.
  // Recover actual assistant text, never a call, from the earlier events.
  if(Array.isArray(response.output)||response.output==null){
   response.output??=[];
   if(!response.output.some((it:any)=>it?.type==='message')){
    const text=items.finished.filter(it=>{
     if(it?.type!=='message')return false;
     try{checkItem(it,true);return true}catch{return false}
    });
    if(text.length||items.deltaText){
     const recovered=text.length?text:[{type:'message',role:'assistant',status:'completed',
      content:[{type:'output_text',text:items.deltaText,annotations:[]}]}];
     response.output.unshift(...recovered);
     items.warn('stream','text');
    }
   }
  }
  // A gateway may repeat a call or include an incomplete sibling. Keep the
  // other outputs and never grant a call twice, even across CLI requests.
  if(opts.live&&Array.isArray(response.output)){
   const calls=new Map<string,any>(),ids=new Set<string>();
   const unique=[];
   for(const [i,it] of response.output.entries()){
    if(!localCall(it)){
     try{checkItem(it,true,opts.job,opts.tools)}catch{
      items.warn('item','structure',i);continue;
     }
    }else{
     const key=it.call_id??(it.type==='mcp_call'?it.id:undefined);
     if(!identifier(key)||opts.delivered?.(key)){
      items.warn('item','identity',i);continue;
     }
     const prior=calls.get(key);
     if(prior){
      // Identical repetitions are one call. Conflicting full calls with the
      // same ID have no authoritative parameters, so return a format receipt.
      if(prior.type!==it.type||prior.name!==it.name||prior.namespace!==it.namespace||
         prior.server_label!==it.server_label||prior.arguments!==it.arguments||prior.input!==it.input||
         prior.status!==it.status||it.type==='mcp_call'&&(it.output!=null||it.error!=null||it.approval_request_id!=null))
       prior.status='incomplete';
      items.warn('item','identity',i);continue;
     }
     calls.set(key,it);
    }
    if(it.id!=null&&(!identifier(it.id)||ids.has(it.id))){
     items.warn('item','identity',i);
     if(it.type==='mcp_call'&&it.call_id==null)it.call_id=it.id;
     delete it.id;
    }
    if(it.id)ids.add(it.id);
    unique.push(it);
   }
   if(response.output.length&&!unique.length)fail('上游未提供可用正文或新的完整调用，已跳过无法识别或重复的操作');
   response.output=unique;
  }
  const output=response.output;
  const changes=new Map<any,any>(),permits:Permit[]=[];
  const denials:ToolDenial[]=[],tools=opts.tools??[];
  checkSequence(output,it=>{
   const live=opts.live;
   if(!live||!localCall(it)){
    checkItem(it,true,opts.job,tools);
    return it;
   }
   try{
    checkEnvelope(it,true);
    if(!identifier(it.name)||it.namespace!=null&&!identifier(it.namespace))
     throw new CapabilityDenied('format','format','mapping',it.name,it.type);
    checkToolIdentity(it.type==='mcp_call'&&it.call_id==null?{...it,call_id:it.id}:it);
    const change=adaptCall(it,tools,live);
    checkItem(change.item,true,opts.job,tools,live.nativeExec);
    if(change.item!==it)changes.set(it,change.item);
    // Correlate the permit with the actual CLI wrapper, not its provider alias.
    // This metadata stays in the relay and is never a grant on its own.
    for(const permit of change.permits)permits.push({...permit,callId:change.item.call_id});
    return change.item;
   }catch(e){
    const error=e instanceof Failure&&e.category==='stream'?
     new CapabilityDenied('format','format','arguments',it.name,it.type):e;
    if(!(error instanceof CapabilityDenied)||!opts.job)throw e;
    const denial=deniedOperation(opts.job,error.kind(it.type),live.available,live.version,live.declared,live.nativeExec,codeMode(tools),live.dynamicSteps);
    const failed=failureCall({...it,status:'completed'},tools,denial);
    changes.set(it,failed);
    denials.push(denial);
    return failed;
   }
  });
  const allDone=items.compare(output,tools);
  if(items.changed)warn('流式片段与完成事件有差异，已按完整回执交付');
  const rebuild=items.changed||changes.size||!!opts.job&&(!allDone||output.some(localCall));
  if(changes.size)response.output=output.map((it:any)=>changes.get(it)??it);
  if(rebuild)return {frames:completedFrames(response),response,permits,denials};
  frames.append('event: response.completed\ndata: '+JSON.stringify(ev)+'\n\n');
  return {frames:frames.text(),response,permits,denials}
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
   // Some gateways ignore the stream flag and return a JSON envelope.
   if(!started&&text.trimStart()){
    started=true;
    if(text.trimStart().startsWith('{'))plain='';
   }
   if(plain!==undefined){
    plain+=text;
    // Some gateways leave an HTTP connection open after sending a single
    // valid JSON response. A complete envelope already ends this exchange.
    if(opts.job&&!done&&text.trimEnd().endsWith('}'))complete=frame(plain,undefined,true,true);
   }
   else if(started)parser.feed(text);
   if(complete)return complete;
   if(done){
    if(plain!==undefined)complete=frame(plain,undefined,true);
    else parser.feed('\n\n');
    if(complete)return complete;
    incomplete('未收到完成事件')
   }
  }
 }catch(e){
  if(!partial&&!opts.signal.aborted)previewItems(items.finished);
  throw withRetryHeaders(e,res,opts.now())
 }
 finally{opts.signal.removeEventListener('abort',cancel);cancel();frames.close()}
}
