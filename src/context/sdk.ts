import {automaticHandoff} from './continuity.js';
import {applyPatch,createTwoFilesPatch} from 'diff';
import {createHash,randomUUID} from 'node:crypto';
import {fail} from '../core/errors.js';
import {checkExtensions,persist,type RecordJob} from '../state.js';
import {canRollover,completeRollover,handoffText,recordInteractions,shouldRollover} from './index.js';
import {handoffPrompt} from '../runtime/execution.js';
import type {SdkHooks} from '../transport/sdk.js';
import {validEffort} from '../providers/effort.js';

// A strict rejection is never committed to the agent history. Persist its
// receipt through the same diagnostic write as the policy warning.
export function sdkEffortReceipt(r:RecordJob):NonNullable<SdkHooks['effort']>{
 return (sent,reported,conflict,excerpt)=>{
  r.meter.sent_effort=validEffort(sent)?sent:undefined;
  r.meter.effort=validEffort(reported)?reported:undefined;
  r.meter.effort_conflict=r.meter.effort_conflict===true||conflict;
  if(excerpt!==undefined){
   r.preview_text=undefined;
   r.partial_text=excerpt||undefined;
  }
 };
}

const hash=(data:unknown)=>createHash('sha256').update(JSON.stringify(data)).digest('hex');

// Keep proofs for this runner only. The bridge still reads the file every
// time. A truncated, invalid UTF-8 or masked result cannot prove equality.
export function sdkReads(){
 const proof=new Map<string,{path:string,digest:string}>();
 const writes=new Map<string,{path:string,digest:string}>();
 const note='Same as next read.';
 const reverse='Earlier version. Reverse diff from next full read:\n';
 const literal='Literal file contents follow:\n';
 const pages=new Map<string,{path:string,source:string,display:string,offset:number}>();
 const headers=new Map<string,string>();
 let displayFile:((text:string)=>string)|undefined;
 function page(id:string|undefined,path:string,data:Buffer,text:string,cursor?:string|null){
  const expired='File page. changed or expired. Read again from the start.';
  const source=createHash('sha256').update(data).digest('hex');
  const prior=cursor==null?undefined:pages.get(cursor);
  const tag=(body:string)=>{if(id)headers.set(id,hash(body));return body};
  if(cursor!=null&&(!prior||prior.path!==path||prior.source!==source))return tag(expired);
  if(!displayFile)return tag('File page. Full file check unavailable.');
  const filtered=displayFile(text);
  const display=createHash('sha256').update(filtered).digest('hex');
  if(prior&&prior.display!==display)return tag(expired);
  if(filtered.length<=32000)return filtered;
  const start=prior?.offset??0;
  let end=Math.min(start+31920,filtered.length);
  const last=filtered.charCodeAt(end-1);
  if(last>=0xd800&&last<=0xdbff)end--;
  const next=end<filtered.length?randomUUID():null;
  if(next){
   if(pages.size>=256)pages.delete(pages.keys().next().value!);
   pages.set(next,{path,source,display,offset:end});
  }
  return tag('File page. truncated='+(next!==null)+' next_cursor='+next+'\n'+filtered.slice(start,end));
 }
 function eligible(call:any,out:any){
  if(call?.type!=='function_call'||call.name!=='read_file'||out?.type!=='function_call_output'||
     call.call_id!==out.call_id||typeof out.output!=='string'||
     (call.status&&call.status!=='completed')||(out.status&&out.status!=='completed'))return;
  const read=proof.get(call.call_id);
  if(!read)return;
  let args;
  try{args=JSON.parse(call.arguments)}catch{return}
  if(args?.path!==read.path||args.cursor!=null||Object.keys(args).some(k=>k!=='path'&&k!=='cursor'))return;
  return read;
 }
 function confirmed(call:any,result:any,path:string,current:string){
  if(call?.type!=='function_call'||call.name!=='write_file'||result?.type!=='function_call_output'||
     call.call_id!==result.call_id||result.output!=='ok'||(call.status&&call.status!=='completed')||
     (result.status&&result.status!=='completed'))return false;
  const write=writes.get(call.call_id);
  if(write?.path!==path||write.digest!==hash(current))return false;
  try{
   const args=JSON.parse(call.arguments);
   return args.path===path&&args.text===current&&Object.keys(args).length===2;
  }catch{return false}
 }
 return {
  written(id:string|undefined,path:string,text:string){
   if(id&&text.length<=32000)writes.set(id,{path,digest:hash(text)});
  },
  checkFile(check:(text:string)=>string){displayFile=check},
  result(id:string|undefined,path:string,data:Buffer,cursor?:string|null){
   const text=data.toString('utf8');
   if(text.length>32000||cursor!=null)return page(id,path,data,text,cursor);
   if(id&&Buffer.from(text).equals(data))
    proof.set(id,{path,digest:hash(text)});
   return text;
  },
  project(input:any[]){
   const calls=new Set<string>(),results=new Set<string>(),readIds=new Set<string>();
   let unique=true;
   for(const item of input){
    if(!item?.call_id)continue;
    const ids=item.type==='function_call'?calls:results;
    if(ids.has(item.call_id))unique=false;
    if(item.type==='function_call'&&item.name==='read_file')readIds.add(item.call_id);
    ids.add(item.call_id);
   }
   let sent:any[]|undefined;
   // Quote reserved prefixes exactly once, including on a single read or
   // after a reset. A real patch file can itself be a valid wire delta.
   for(let i=0;i<input.length;i++){
    const item=input[i];
    if(item?.type!=='function_call_output'||!readIds.has(item.call_id)||typeof item.output!=='string')continue;
    if(item.output.startsWith(note)||item.output.startsWith(reverse)||item.output.startsWith(literal)||
       item.output.startsWith('File page.')&&headers.get(item.call_id)!==hash(item.output)){
     sent??=input.slice();
     sent[i]={...item,output:literal+item.output};
    }
   }
   if(!unique||proof.size<2)return sent??input;
   // Work backwards. A patch must point to a complete newer read, never
   // another patch. Keep all original tool arguments and execution receipts.
   const partial=new Set<number>();
   let attempts=0;
   for(let i=input.length-3;i>=1;i--){
    const out=input[i],next=input[i+2];
    const a=eligible(input[i-1],out);
    if(!a||Buffer.byteLength(out.output)<=note.length)continue;
    if(out.output===next?.output){
     const b=eligible(input[i+1],next);
     if(!b||a.path!==b.path||a.digest!==b.digest||a.digest!==hash(out.output))continue;
     sent??=input.slice();
     sent[i]={...out,output:note};
     if(partial.has(i+2))partial.add(i);
     continue;
    }
    if(input[i+1]?.name!=='write_file'||partial.has(i+4)||attempts>=4)continue;
    const latest=input[i+4],b=eligible(input[i+3],latest);
    if(!b||a.path!==b.path||a.digest===b.digest||a.digest!==hash(out.output)||b.digest!==hash(latest.output)||
       !confirmed(input[i+1],next,a.path,latest.output))continue;
    attempts++;
    try{
     const patch=createTwoFilesPatch('next','previous',latest.output,out.output,'','',
      {context:1,maxEditLength:64,timeout:15});
     if(!patch)continue;
     const output=reverse+patch;
     if(Buffer.byteLength(JSON.stringify(output))>=Buffer.byteLength(JSON.stringify(out.output))||
        applyPatch(latest.output,patch,{autoConvertLineEndings:false})!==out.output)continue;
     sent??=input.slice();
     sent[i]={...out,output};
     partial.add(i);
    }catch{/* Preserve the full result on unsupported line endings or input. */}
   }
   return sent??input;
  },
  reset(){proof.clear();writes.clear();pages.clear();headers.clear()}
 };
}

// Runner owns the full SDK history. Only project its verified suffix onto the
// stateless Responses request. On retries the transport reuses the frozen body.
export function sdkContext(r:RecordJob,reads=sdkReads()){
 let cut=0,prefix='',prompt='',pending:string[]=[];
 return {
  prepare(payload:any,displayFile?:(text:string)=>string){
   if(displayFile)reads.checkFile(displayFile);
   checkExtensions(r);
   if(payload.model!==r.model||r.job.effort&&payload.reasoning?.effort!==r.job.effort)
    fail('SDK 请求和确认的模型或推理强度不一致');
   if(payload.store!==false||payload.previous_response_id||payload.conversation||payload.background||
     !Array.isArray(payload.input))fail('SDK 请求必须携带独立历史');
   if(r.job.max_turns&&r.meter.turns>=r.job.max_turns)fail('达到任务轮次预算');
   const items:any[]=payload.input;
   if(cut&&(items.length<cut||hash(items.slice(0,cut))!==prefix))fail('SDK 历史边界已变化，保留检查点');
   const completed=items.slice(cut).filter(x=>x?.type==='function_call_output'&&pending.includes(x.call_id));
   if(pending.length!==completed.length||pending.some(id=>completed.filter(x=>x.call_id===id&&x.output!=null).length!==1))
    fail('SDK 工具回执缺失或重复，禁止重放');
   if(pending.length){
    recordInteractions(r,completed,[]);
    persist(r,undefined,completed.map(x=>({kind:'execution',data:{call_id:x.call_id,result_sha256:hash(x.output)}})));
    pending=[];
   }
   if(shouldRollover(r)&&automaticHandoff(r)){
    if(!canRollover(r)||r.context?.sdkExecution?.state==='started'||r.context?.sdkExecution?.state==='uncertain')
     fail('尚无安全的 SDK 交接边界');
    const handoff=handoffPrompt(n=>handoffText(r,n),[],completed);
    const next=structuredClone(r);
    completeRollover(next,handoff);
    cut=items.length;prefix=hash(items);prompt=handoff;
    next.context!.sdkBoundary={cut,prefix};
    persist(next,undefined,[{kind:'recovery',data:{engine:'sdk',action:'handoff',cut,prefix}}]);
    Object.assign(r,next);
    reads.reset();
   }
   if(cut)payload.input=[{role:'user',content:prompt},...items.slice(cut)];
   payload.input=reads.project(payload.input);
  },
  committed(output:any[],usage?:any,effort?:string){
   checkExtensions(r);
   pending=output.filter(x=>x.type==='function_call').map(x=>x.call_id);
   const size=usage?.total_tokens??(usage?.input_tokens+usage?.output_tokens);
   if(Number.isSafeInteger(size)&&size>0)(r.context??={}).tokens=size;
   r.meter.effort=effort;
   recordInteractions(r,[],output);
   r.preview_text=undefined;
   persist(r);
  }
 };
}
