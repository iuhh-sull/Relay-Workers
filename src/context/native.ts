import {createHash} from 'node:crypto';
import type {RecordJob} from '../state.js';

// Codex 0.177.4 identifies both /compact and automatic compaction on the
// Responses request. Never classify a user message by its wording.
export function nativeRequest(body:any){
 const raw=body?.client_metadata?.['x-codex-turn-metadata'];
 if(typeof raw!=='string')return;
 try{
  const meta=JSON.parse(raw);
  if(meta?.request_kind!=='compaction')return;
  return {trigger:meta.compaction?.trigger==='manual'?'manual':'auto',
   phase:meta.compaction?.phase==='post_turn'?'post_turn':'turn'} as const;
 }catch{return}
}
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
const text=(item:any):string=>typeof item?.content==='string'?item.content:
 (Array.isArray(item?.content)?item.content.map((p:any)=>p?.text??'').join(''):'');
export const boundary=(r:RecordJob)=>[r.generation??0,r.interactions??0].join('/');

export function receivedSummary(r:RecordJob,request:NonNullable<ReturnType<typeof nativeRequest>>,output:any[]){
 const message=output.findLast(x=>x?.type==='message'&&x.role==='assistant');
 const summary=text(message);
 if(!summary.trim()||output.some(x=>!['reasoning','message'].includes(x?.type)))
  throw Error('原生压缩未返回有效的纯文字摘要');
 const c=r.context??={};
 c.nativeCompact={...request,state:'received',boundary:boundary(r),generation:r.generation??0,
  digest:digest(summary),length:summary.length,turn:r.meter.turns};
}

// Receipt alone is not a successful history change. Check the exact suffix
// inserted by the CLI, not terminal display text or an HTTP status.
export function nativeHistory(r:RecordJob,input:any[]){
 const c=r.context??={},ticket=c.nativeCompact;
 if(ticket?.state!=='received'||ticket.generation!==(r.generation??0))return -1;
 const idx=input.findLastIndex(item=>{
  if(item?.role!=='user')return false;
  const s=text(item);
  return s.startsWith('Another language model started to solve this problem')&&
   s.at(-ticket.length-1)==='\n'&&digest(s.slice(-ticket.length))===ticket.digest;
 });
 if(idx<0)return -1;
 c.nativeCompact={...ticket,state:'confirmed',confirmedAt:r.interactions??0};
 c.historyVersion=(c.historyVersion??0)+1;
 c.window=0;c.tokens=0;c.reminder=false;
 delete c.prepared;delete c.checkedAt;
 r.meter.compactions=(r.meter.compactions??0)+1;
 return idx;
}
