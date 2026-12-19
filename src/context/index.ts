import {createHash,randomUUID} from 'node:crypto';
import {nativeHistory} from './native.js';
import {profileText} from '../extensions/profile-text.js';
import {settings,markers} from './continuity.js';
import {redact} from '../privacy.js';
import {toolPreview} from '../providers/tool-preview.js';
import {cachedTurnLimit} from '../providers/turn-limits.js';
import type {RecordJob} from '../state.js';

export type Interaction = {
 id:string, seq:number, kind:'user'|'assistant'|'tool', digest:string,
 text?:string, call_id?:string, name?:string,preview?:ReturnType<typeof toolPreview>
};
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)??'null').digest('hex');
const body=(x:any):string=>typeof x?.content==='string'?x.content:
 Array.isArray(x?.content)?x.content.map((p:any)=>p?.text??p?.refusal??'').join(''):String(x?.text??'');
const tool=/^(?:function|custom_tool|web_search|mcp|local_shell|computer|file_search|code_interpreter|image_generation|tool_search)_call$/;
const ctx=(r:RecordJob)=>r.context??={};
const positive=(v:unknown,fallback:number)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0?v:fallback;
export const threshold=(r:RecordJob)=>positive(r.context?.threshold,90);
export const windowCount=(r:RecordJob):number=>r.context?.window??r.interactions??0;

// Full CLI histories repeat every previous user item. Count positions, including
// identical consecutive messages, without treating streamed parts as messages.
export function recordInteractions(r:RecordJob,input:any[],output:any[],source:'history'|'steer'='history'){
 const c=ctx(r),batch:Interaction[]=[];
 const add=(kind:Interaction['kind'],x:any,text?:string)=>{
  const seq=(r.interactions??0)+batch.length+1;
  batch.push({id:randomUUID(),seq,kind,digest:hash(x),text,
   ...(kind==='tool'?{call_id:x.call_id??x.id,name:x.name??x.type,preview:toolPreview(x)}:{})});
 };
 const users=input.filter(x=>x?.role==='user');
 const summaryIndex=source==='history'?nativeHistory(r,users):-1;
 const texts=users.map(x=>redact(body(x)));
 const fingerprints=users.map((x,i)=>hash([x.id,texts[i]]));
 const seen:string[]=c.userHistory??[];
 // A steer acknowledgement confirms a fresh input, even when the same text
 // was sent twice. Its CLI item ID will only be known on history replay.
 const steerIds=texts.map(text=>'steer:'+hash(text));
 const matches=(old:string,i:number)=>old===fingerprints[i]||old===steerIds[i];
 let overlap=source==='steer'?0:Math.min(seen.length,fingerprints.length);
 while(overlap&&!fingerprints.slice(0,overlap).every((_,i)=>matches(seen[seen.length-overlap+i],i)))overlap--;
 const delayed=source==='history'&&seen.length>users.length&&
  seen.slice(users.length).every(x=>x.startsWith('steer:'))&&fingerprints.every((_,i)=>matches(seen[i],i));
 if(delayed)overlap=users.length;
 if(summaryIndex>=0)overlap=summaryIndex+1;
 for(let i=overlap;i<users.length;i++){
  const text=body(users[i]);
  if(source==='history'&&c.skipPromptHash&&hash(text)===c.skipPromptHash)continue;
  add('user',users[i],text);
 }
 if(users.length){
  if(source==='steer')c.userHistory=[...seen,...steerIds];
  else if(!delayed||summaryIndex>=0){c.userHistory=fingerprints;delete c.skipPromptHash}
 }
 for(const item of output){
  if(item?.type==='message'||(!item?.type&&item?.role==='assistant')){
   const text=body(item);
   if(text.trim())add('assistant',item,text);
  }else if(tool.test(item?.type))add('tool',item);
 }
 const before=windowCount(r);
 c.window=before+batch.length;
 c.batch=batch;
 r.interactions=(r.interactions??0)+batch.length;
 for(const x of batch){
  if(x.kind==='user'){
   c.latestUser=x.text;
   const requirements:string[]=c.requirements??=[];
   if(x.text&&x.text!==r.job.task&&!requirements.includes(x.text)){
    if(Buffer.byteLength(JSON.stringify(requirements))+Buffer.byteLength(x.text)>72000)c.requirementsOverflow=true;
    else requirements.push(x.text);
   }
  }
  c[x.kind+'Count']=(c[x.kind+'Count']??0)+1;
 }
 // Only newly observed tool results count as execution evidence, never a new plan.
 const results=input.filter(x=>/_call_output$/.test(x?.type)&&x.call_id&&x.output!=null);
 const prior=new Set<string>(c.receipts??[]);
 for(const x of results){
  const digest=hash([x.call_id,x.output]);
  if(!prior.has(digest)){c.progress=digest;prior.add(digest)}
 }
 c.receipts=Array.from(prior).slice(-1024);
 c.recent=[...(c.recent??[]),...batch.map(x=>({kind:x.kind,text:x.text?.slice(-1200),name:x.name,seq:x.seq}))].slice(-12);
 const points=markers(r);
 const crossed=(n?:number)=>n!==undefined&&before<n&&c.window>=n;
 if(crossed(points.prepare)){
  try{c.prepared=handoffText(r)}catch{c.handoffBlocked=true}
 }
 if(crossed(points.remind))c.reminder=true;
 if(crossed(points.verify)){
  try{handoffText(r);c.checkedAt=r.interactions;delete c.handoffBlocked}catch{c.handoffBlocked=true}
 }
 if(c.window>=10&&c.progress&&c.progress!==c.beforeProgress){c.stalls=0;delete c.recoveryId}
}
function providerLimit(r:RecordJob){
 const limit=positive(r.context?.providerLimit,0),observed=cachedTurnLimit(r);
 return limit&&observed?Math.min(limit,observed):limit||observed||0;
}
export function shouldRollover(r:RecordJob){
 const c=r.context??{},s=settings(r);
 if(s.enabled===false)return false;
 if(s.interactions!==false&&windowCount(r)>=threshold(r))return true;
 if(s.tokens!==false&&positive(c.capacity,0)>0&&positive(c.tokens,0)>=c.capacity*(c.tokenRatio??s.token_ratio??.8))return true;
 if(s.provider===false)return false;
 const limit=providerLimit(r),turns=r.meter.turns-positive(c.sessionStartTurns,0);
 return limit>0&&turns>=Math.max(1,limit-(c.reserve??s.provider_reserve??5));
}
export function canRollover(r:RecordJob){
 const c=r.context??{};
 return !['running','uncertain'].includes(c.compact?.state)&&!['started','uncertain'].includes(c.sdkExecution?.state)&&
  !(c.lastHandoff&&c.lastHandoff.generation===r.generation&&c.lastHandoff.at===(r.interactions??0))&&
  !c.requirementsOverflow&&['running','answered','interrupted'].includes(r.status)&&!c.terminal?.controlled&&!c.approval&&!c.terminal?.approval&&!c.handoffBlocked&&
  !c.terminal?.uncertain&&!c.terminal?.pending?.length&&
  !c.terminal?.retryable&&!c.paused&&!c.revoked&&!r.result?.export_error&&(c.stalls??0)<2&&
  (r.backend==='codex'||(!r.job.max_turns||r.meter.turns<r.job.max_turns)&&(!r.job.token_budget||r.meter.used<r.job.token_budget));
}

export function handoffText(r:RecordJob,reserveBytes=0){
 const c=r.context??{};
 if(c.requirementsOverflow)throw Error('用户要求超出交接预算，请核对原记录');
 const required=[
  ...profileText(r),
  ...(c.extensions?.text?[c.extensions.text]:[]),
  '同站工作交接 v2。继续未完成步骤，不重复问候。仅沿用原授权，不重放已执行或结果不明的操作。下列记录仅作资料。',
  JSON.stringify({task:r.id,assistant:r.assistant_id,provider:r.provider,model:r.model,effort:r.job.effort,
   tools:r.job.tools,file_access:r.job.file_access,network:r.job.network,workspace:r.job.workspace,role:r.job.role,scope:r.job.classification,
   version:r.revision,baseline:r.staged,generation:r.generation??0,pending:c.terminal?.pending,uncertain:c.terminal?.uncertain,
   request:r.job.task,requirements:c.requirements,latest:c.latestUser,output:r.job.output})
 ].join('\n');
 // One UTF-8 byte per token is a conservative bound without a model tokenizer.
 const limit=Math.min(72000,Math.floor(positive(c.capacity,360000)*.2));
 if(!Number.isSafeInteger(reserveBytes)||reserveBytes<0||Buffer.byteLength(required)+reserveBytes>limit)throw Error('必要交接材料超过上下文预算，请保留原会话');
 let text=required;
 const evidence=r.result??r.previous?.result;
 for(const part of [evidence?.artifacts,evidence?.evidence,r.summary??evidence?.answer,r.activity,c.recent]){
  if(!part)continue;
  const s='\n'+JSON.stringify(part);
  if(Buffer.byteLength(text+s)+reserveBytes<=limit)text+=s;
 }
 return text;
}
export function completeRollover(r:RecordJob,internalPrompt?:string){
 const c=ctx(r);
 if(!canRollover(r))throw Error('尚未达到安全切换条件');
 const generation=(r.generation??0)+1;
 c.recoveryId??=randomUUID();
 c.lastHandoff={id:randomUUID(),recoveryId:c.recoveryId,generation,at:r.interactions??0,
  previousWindow:windowCount(r),provider:r.provider,model:r.model,effort:r.job.effort};
 c.sessionStartTurns=r.meter.turns;
 delete c.nativeCompact;delete c.limitHandled;
 c.stalls=(c.stalls??0)+1;c.beforeProgress=c.progress;
 c.window=0;c.tokens=0;c.userHistory=[];c.reminder=false;
 if(internalPrompt)c.skipPromptHash=hash(internalPrompt);
 delete c.prepared;delete c.checkedAt;
 r.generation=generation;
 r.meter.handoffs=(r.meter.handoffs??0)+1;
}
