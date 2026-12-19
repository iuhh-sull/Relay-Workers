import {z} from 'zod';
import {fail} from '../core/errors.js';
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
  tool_status,command,...rest}=row;
 return details?{...rest,tool_status,config_snapshot,extension_receipts,agents,applied_compute,command}:
  {...rest,tool_status:tool_status&&pick(tool_status,['requested','enabled','terminal','connected','last_denial'])};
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
 }
 return out;
}
function events(value:Data){
 const rows:Data[]=[];
 let bytes=0;
 for(const row of value.events){
  const item={...pick(row,['job_id','event','at','phase','kind','reply','message_id','delivery_id','code','reason']),
   notifications:publicNotices(row.notifications)};
  bytes+=Buffer.byteLength(JSON.stringify(item));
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
 return {...rest,items:rows,has_more,next_offset:has_more?value.offset+rows.length:undefined,
  ...(value.offset===0&&answer?answerPage('answer',value.reply,answer):{})};
}
export function queuePage(queue:Data[],{offset=0,limit=10}:Data={}){
 const rows=queue.slice(offset,offset+limit);
 const has_more=offset+rows.length<queue.length;
 return {queue:rows,queue_length:queue.length,offset,has_more,next_offset:has_more?offset+rows.length:undefined};
}

// Project only at the calling-agent boundary, after idempotency replay. The
// terminal, workbench, event log and persisted operation results stay intact.
export function agentFeedback(name:string,value:any,input:Data){
 switch(name){
  case 'worker_list':return {...value,jobs:value.jobs.map((row:Data)=>pick(row,
   ['job_id','bundle','status','provider','model','event','reply','ready','updated','execution_phase','awaiting_input']))};
  case 'worker_batch':return value.map((row:Data)=>receipt(row));
  case 'worker_run':case 'worker_spawn':case 'worker_project':
   return receipt(value,true);
  case 'worker_enqueue':
  case 'worker_message':case 'worker_continue':case 'worker_cancel':case 'worker_close':
   return receipt(value);
  case 'worker_status':case 'worker_wait':case 'worker_wait_any':{
   const out:Data=receipt(value,name==='worker_status');
   const text=value.ready?value.answer_preview:value.awaiting_input?value.partial_text:undefined;
   if(text&&!value.timed_out&&input.after_event===undefined){
    const {answer,answer_page}=answerPage(value.ready?'answer':'partial',value.reply,text);
    out[value.ready?'answer_preview':'partial_preview']=answer;
    out.answer_page=answer_page;
   }
   return out;
  }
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
   return {...value,text,text_page:range};
  }
  default:return value;
 }
}
