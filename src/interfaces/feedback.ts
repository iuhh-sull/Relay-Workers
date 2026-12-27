import {z} from 'zod';
import {fail} from '../core/errors.js';
import {UUID} from '../sessions/events.js';
import {publicNotices} from '../sessions/notifications.js';

type Data=Record<string,any>;
const preview=240;
export const textRange={
 offset:z.int().nonnegative().optional(),limit:z.int().min(1).max(2000).optional()
};
export const resultRange={...textRange,
 source:z.enum(['answer','partial','previous']).optional(),reply:z.int().nonnegative().optional()
};

// Offsets count Unicode code points. Do not allocate an array of all characters
// in a long answer, and never split a surrogate pair between two pages.
function page(text:string,{offset=0,limit=preview}:Data={}){
 let skipped=0,start=0,end=0,length=0;
 for(const char of text){
  if(skipped<offset){skipped++;start+=char.length;end=start}
  else if(length<limit){end+=char.length;length++}
  else break;
 }
 const has_more=end<text.length;
 return {text:text.slice(start,end),range:{offset,length,has_more,next_offset:has_more?offset+length:undefined}};
}
function answerPage(source:string,reply:number,text:string,input?:Data){
 const {text:answer,range}=page(text,input);
 return {answer,answer_page:{source,reply,...range}};
}
function pick(row:Data,fields:string[]){
 return Object.fromEntries(fields.filter(key=>row[key]!==undefined).map(key=>[key,row[key]]));
}

// Keep scope and live permission checks intact for restricted clients. Detailed
// settings are available on creation and explicit status, not every poll.
function receipt(row:Data,details=false):Data{
 const {preview_text,answer_preview,answer,summary,partial_text,previous_result,result,activity,
  config_snapshot,extension_receipts,agents,applied_compute,
  tool_status,command,also_ready,...rest}=row;
 return details?{...rest,tool_status,config_snapshot,extension_receipts,agents,applied_compute,command}:
  {...rest,tool_status:tool_status&&pick(tool_status,['requested','enabled','terminal','connected','last_denial'])};
}
const phases=new Set(['awaiting_confirmation','queued','running','interrupted','paused','sleeping',
 'answered','completed','failed','cancelled','closed']);
function waitHints(rows:unknown,primary:string,input:Data){
 if(!Array.isArray(rows)||!Array.isArray(input.job_ids))return [];
 const allowed=new Set(input.job_ids);
 allowed.delete(primary);
 const hints=[];
 for(const row of rows){
  if(!row||typeof row.job_id!=='string'||!UUID.test(row.job_id)||!allowed.has(row.job_id)||
     !phases.has(row.status)||!Number.isSafeInteger(row.event)||row.event<0)continue;
  allowed.delete(row.job_id);
  hints.push({job_id:row.job_id,status:row.status,event:row.event});
 }
 return hints;
}
function result(value:Data,input:Data){
 const {result,partial_text,previous_result,...status}=value;
 const source=input.source??'answer',previous=source==='previous';
 const reply=previous?value.previous_reply:value.reply;
 const item=previous?previous_result:result;
 const text=source==='partial'?partial_text:item?.answer;
 if(input.reply!==undefined&&input.reply!==reply)fail('答复版本已变化，请核对最新 reply 再取片段');
 const out:Data=receipt(status);
 if(item&&source!=='partial'){
  // Raw evidence may contain megabytes of console output. Keep verification
  // flags here. File lists and test details have dedicated inspection tools.
  out[previous?'previous_result':'result']=pick(item,['partial','export_pending','verified_exit_zero',
   'count','patch','patchSkipped','patch_sha256','tests_sha256','manifest_sha256','collection','export_error','excluded']);
 }
 if(typeof text==='string'){
  const {answer,answer_page}=answerPage(source,reply,text,input);
  out.answer_page=answer_page;
  if(source==='partial')out.partial_text=answer;
  else out[previous?'previous_result':'result'].answer=answer;
  out.content_trust='untrusted_worker_output';
 }
 return out;
}
function events(value:Data){
 const rows:Data[]=[];
 let bytes=2; // Include the array brackets and each comma on the wire.
 for(const row of value.events){
  const item={...pick(row,['job_id','event','at','phase','kind','reply','message_id','delivery_id','code','reason']),
   notifications:publicNotices(row.notifications)};
  bytes+=Buffer.byteLength(JSON.stringify(item))+(rows.length?1:0);
  if(rows.length&&bytes>6000)break;
  rows.push(item);
 }
 const current=receipt(value.current);
 const last_event=rows.at(-1)?.event??value.last_event;
 return {job_id:value.job_id,last_event,has_more:current.event>last_event,events:rows,current};
}
function collection(value:Data,input:Data){
 const {answer,items,...rest}=value;
 const rows=items.slice(0,input.limit??10);
 const has_more=value.has_more||rows.length<items.length;
 const pagedAnswer=value.offset===0&&answer?answerPage('answer',value.reply,answer):undefined;
 return {...rest,items:rows,has_more,next_offset:has_more?value.offset+rows.length:undefined,
  ...(pagedAnswer?{...pagedAnswer,content_trust:'untrusted_worker_output'}:{})};
}
export function queuePage(queue:Data[],{offset=0,limit=10}:Data={}){
 const rows=queue.slice(offset,offset+limit);
 const has_more=offset+rows.length<queue.length;
 return {queue:rows,queue_length:queue.length,offset,has_more,next_offset:has_more?offset+rows.length:undefined};
}

// Follow the verifier's latest-evidence rule. The index refers to the
// requested commands. Never echo the command or its output in a hint.
function commandIssue(t?:Data){
 if(!t)return 'missing';
 if(t.stale)return 'stale';
 if(!t.finished)return 'unfinished';
 if(!t.matched)return 'unmatched';
 if(t.timeout)return 'timeout';
 if(t.timeout!==false)return 'unverified';
 switch(t.summary){
  case 'failed':case 'empty':case 'truncated':case 'unknown':return t.summary;
 }
 return Number.isInteger(t.code)&&t.code!==0?'nonzero_exit':'unverified';
}
function reviewFeedback(value:Data,input:Data){
 if(input.op==='get'||input.op==='record'||!Array.isArray(value.commands)||
    !Array.isArray(value.verified_commands)||!Array.isArray(value.tests))return value;
 const verified=new Set(value.verified_commands);
 const command_issues=value.commands.flatMap((command:string,command_index:number)=>{
  if(verified.has(command))return [];
  const last=value.tests.findLast((t:Data)=>t.command===command);
  return [{command_index,reason:commandIssue(last)}];
 });
 return command_issues.length?{...value,command_issues}:value;
}

// Project only at the calling-agent boundary, after idempotency replay. The
// terminal, workbench, event log and persisted operation results stay intact.
export function agentFeedback(name:string,value:any,input:Data,fullProfile=false){
 const hints=value?.also_ready;
 if(hints!==undefined){
  const {also_ready,...rest}=value;
  value=rest;
 }
 switch(name){
  case 'worker_list':{
   const detail=input.detail==='full'?'full':'summary';
   const includeClosed=input.include_closed??(detail==='full'||fullProfile);
   const limit=input.jobs_limit??(detail==='full'?25:10);
   const allJobs:Data[]=value.jobs??[];
   let filtered=allJobs;
   if(typeof input.bundle==='string')filtered=filtered.filter((row:Data)=>row.bundle===input.bundle);
   if(!includeClosed){
    const open=filtered.filter((row:Data)=>!['cancelled','closed'].includes(row.status));
    filtered=[...open.filter((row:Data)=>row.status!=='failed'),...open.filter((row:Data)=>row.status==='failed')];
   }
   const jobs=filtered.slice(0,limit).map((row:Data)=>detail==='full'?receipt(row):pick(row,
    ['job_id','bundle','status','provider','model','event','reply','ready','updated','execution_phase','awaiting_input']));
   const providers=detail==='full'?value.providers:(value.providers??[]).map((p:Data)=>{
    const {effective_continuity:c,rolling,metrics,...rest}=p;
    const summary=c?{enabled:c.enabled,retry_mode:c.retry_mode,retry_limit:c.retry_limit,idle_minutes:c.idle_minutes}:undefined;
    const activeRolling=rolling&&(rolling.requests||rolling.tokens||rolling.reasons?.length)?rolling:undefined;
    const activeMetrics=metrics&&(metrics.attempts||metrics.errors||metrics.cooldown)?metrics:undefined;
    return {...rest,...(summary?{continuity_summary:summary}:{}),...(activeRolling?{rolling:activeRolling}:{}),...(activeMetrics?{metrics:activeMetrics}:{})};
   });
   return {...value,detail,providers,jobs,jobs_total:allJobs.length,jobs_omitted:Math.max(0,allJobs.length-jobs.length)};
  }
  case 'assistant_capabilities':{
   if(input.detail==='full'||!Array.isArray(value?.items))return value;
   return {...value,detail:'summary',items:value.items.map((it:Data)=>
    pick(it,['name','type','risk','available','relayDefault']))};
  }
  case 'worker_batch':return value.map((row:Data)=>receipt(row));
  case 'worker_run':case 'worker_spawn':case 'worker_project':
   return receipt(value,true);
  case 'worker_enqueue':
  case 'worker_message':case 'worker_continue':case 'worker_cancel':case 'worker_close':
   return receipt(value);
  case 'worker_status':case 'worker_wait':case 'worker_wait_any':{
   const out:Data=receipt(value,name==='worker_status');
   if(name!=='worker_status'&&!value.timed_out&&hints){
    const others=waitHints(hints,value.job_id,input);
    if(others.length)out.also_ready=others;
   }
   const text=value.ready?value.answer_preview:value.awaiting_input?value.partial_text:undefined;
   if(text&&!value.timed_out&&input.after_event===undefined){
    const {answer,answer_page}=answerPage(value.ready?'answer':'partial',value.reply,text);
    out[value.ready?'answer_preview':'partial_preview']=answer;
    out.answer_page=answer_page;
    out.content_trust='untrusted_worker_output';
   }
   return out;
  }
  case 'worker_review':case 'worker_verify':return reviewFeedback(value,input);
  case 'worker_events':return events(value);
  case 'worker_result':return result(value,input);
  case 'worker_collect':return collection(value,input);
  case 'worker_queue':{
   if(!value.queue)return value;
   const reply=value.offset===undefined?{...value,...queuePage(value.queue)}:value;
   const queue=reply.queue.map(({message,...row}:Data)=>{
    const part=page(message,{limit:100});
    return {...row,message:part.text||undefined,truncated:part.range.has_more||undefined};
   });
   return {...reply,queue};
  }
  case 'worker_handoff':{
   const {text,range}=page(value.text,input);
   return {...value,text,text_page:range,content_trust:'untrusted_worker_output'};
  }
  default:return value;
 }
}
