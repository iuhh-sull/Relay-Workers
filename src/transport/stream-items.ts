import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {clientTool} from '../providers/output.js';
import {codeName,codeTarget} from '../providers/declarations.js';

type Field='arguments'|'input'|'text'|'identity'|'structure';
const signature=(s:string)=>({bytes:Buffer.byteLength(s),sha256:createHash('sha256').update(s).digest('hex')});
export type StreamWarning={
 source:'delta'|'done'|'item'|'stream',field:Field,output_index?:number,
 observed?:ReturnType<typeof signature>,completed?:ReturnType<typeof signature>
};
export const messageText=(it:any)=>it.content.map((p:any)=>p.text??p.refusal).join('');
const call=(it:any)=>clientTool(it)||it?.type==='mcp_call';
const index=(v:unknown):v is number=>Number.isSafeInteger(v)&&Number(v)>=0;

// Compare JSON arguments by value. Code and text must never be normalized.
function matches(field:Field,a:unknown,b:unknown){
 if(a===b)return true;
 if(field!=='arguments')return false;
 try{
  const left=typeof a==='string'?JSON.parse(a):a,right=typeof b==='string'?JSON.parse(b):b;
  return !!left&&typeof left==='object'&&!Array.isArray(left)&&isDeepStrictEqual(left,right);
 }catch{return false}
}

// Observations never grant a call. Resolve the different gateway keys after the
// final order is known, then compare each call's deltas in arrival order.
export class StreamItems {
 private parts:any[]=[];
 private warned=0;
 private text='';
 readonly finished:any[]=[];
 constructor(private report?:(issue:StreamWarning)=>void){}
 get changed(){return this.warned!==0}
 get deltaText(){return this.text}
 warn(source:StreamWarning['source'],field:Field,output_index?:number,a?:unknown,b?:unknown){
  if(this.warned++>=8||!this.report)return;
  const issue:StreamWarning={source,field};
  if(index(output_index))issue.output_index=output_index;
  if(typeof a==='string')issue.observed=signature(a);
  if(typeof b==='string')issue.completed=signature(b);
  try{this.report(issue)}catch{/* Telemetry cannot invalidate a usable reply. */}
 }
 add(ev:any){
  if(ev.type==='response.output_item.done')this.finished.push(ev.item);
  if(ev.type==='response.output_text.delta'||ev.type==='response.refusal.delta'){
   if(typeof ev.delta==='string')this.text+=ev.delta;
   else this.warn('delta','text',ev.output_index);
   return;
  }
  this.parts.push(ev);
 }
 compare(output:any[],tools:any[]){
  const ids=new Map<string,number>(),messages:number[]=[];
  const alias=(key:unknown,i:number)=>{
   if(typeof key==='string'&&key)ids.set(key,ids.has(key)&&ids.get(key)!==i?-1:i);
  };
  for(const [i,it] of output.entries()){
   alias(it?.id,i);
   if(call(it))alias(it.call_id,i);
   if(it?.type==='message')messages.push(i);
  }
  const added=new Set<number>(),done=new Set<number>();
  const deltas=new Map<number,string>();
  let message=0;
  for(const ev of this.parts){
   const {type,item,output_index:n}=ev;
   const key=ev.item_id??item?.id,callId=ev.call_id??item?.call_id;
   const a=ids.get(key),b=ids.get(callId);
   const i=index(a)?a:index(b)?b:index(n)?n:item?.type==='message'?messages[message]:undefined;
   const it=i==null?undefined:output[i];
   const isItem=type.startsWith('response.output_item.');
   const source=isItem?'item':type.endsWith('.delta')?'delta':'done';
   if(!it||n!=null&&n!==i||key!=null&&a!==i||callId!=null&&b!==i)
    this.warn(source,'identity',i);
   if(!it||i==null)continue;
   if(isItem){
    const end=type.endsWith('.done');
    if(done.has(i)||!end&&added.has(i)||item?.type!==it.type)this.warn('item','structure',i);
    (end?done:added).add(i);
    if(!item||item.type!==it.type)continue;
    if(call(it)){
     const wrapper=codeName(item);
     if((item.name!==it.name||(item.namespace??null)!==(it.namespace??null))&&
        !(wrapper&&wrapper===codeName(it)&&codeTarget(tools,wrapper,item)&&
          isDeepStrictEqual(codeTarget(tools,wrapper,item),codeTarget(tools,wrapper,it)))||
        (item.server_label??null)!==(it.server_label??null))this.warn('item','identity',i);
     for(const field of ['arguments','input'] as const){
      const value=item[field];
      if(value!=null&&value!==''&&!matches(field,value,it[field]))this.warn('item',field,i,value,it[field]);
     }
    }else if(it.type==='message'&&end){
     message++;
     const value=Array.isArray(item.content)?item.content.map((p:any)=>p?.text??p?.refusal??'').join(''):'';
     if(value!==messageText(it))this.warn('item','text',i,value,messageText(it));
    }
    continue;
   }
   const field=type.startsWith('response.function_call_arguments.')?'arguments':'input';
   const value=source==='delta'?ev.delta:ev[field];
   if(it.type!==(field==='arguments'?'function_call':'custom_tool_call')||typeof value!=='string'){
    this.warn(source,'structure',i);continue;
   }
   if(source==='delta')deltas.set(i,(deltas.get(i)??'')+value);
   else if(!matches(field,value,it[field]))this.warn('done',field,i,value,it[field]);
  }
  for(const [i,value] of deltas){
   const it=output[i],field=it.type==='function_call'?'arguments':'input';
   if(!matches(field,value,it[field]))this.warn('delta',field,i,value,it[field]);
  }
  if(this.text){
   const finalText=messages.map(i=>messageText(output[i])).join('');
   if(finalText!==this.text)this.warn('delta','text',undefined,this.text,finalText);
  }
  return done.size===output.length;
 }
}

// Codex consumes output_item.done, not just response.completed. Rebuild both
// from the very same mapped items; never mix raw fragments with an adapted call.
export function completedFrames(response:any){
 const events:string[]=[];
 const add=(ev:any)=>events.push('event: '+ev.type+'\ndata: '+JSON.stringify({...ev,sequence_number:events.length})+'\n\n');
 const {output,...meta}=response;
 add({type:'response.created',response:{...meta,status:'in_progress',output:[],usage:null}});
 for(const [output_index,item] of output.entries()){
  const start={...item,status:'in_progress'};
  if(item.type==='message')start.content=[];
  if(clientTool(item))start[item.type==='function_call'?'arguments':'input']='';
  add({type:'response.output_item.added',output_index,item:start});
  if(item.type==='message'){
   for(const [content_index,p] of item.content.entries()){
    const refusal=p.type==='refusal';
    add({type:refusal?'response.refusal.delta':'response.output_text.delta',output_index,content_index,item_id:item.id,
     delta:refusal?p.refusal:p.text});
   }
  }
  add({type:'response.output_item.done',output_index,item});
 }
 add({type:'response.completed',response});
 return events.join('');
}
