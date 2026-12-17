import {smallContent} from '../permissions/file-content.js';
import {z} from 'zod';
import {isDeepStrictEqual} from 'node:util';
import {answerKey} from '../artifacts/outcome.js';
import {openExport} from '../artifacts/review.js';
import {fail} from '../core/errors.js';
import {catalog,approvedBuiltin,runBuiltin} from '../extensions/builtins.js';
import {projectOf} from '../permissions/active.js';
import {scopeConflict} from '../permissions/assistant.js';
import {read,snapshot,type RecordJob} from '../state.js';
import {cancelled,mutate,append,head} from '../sessions/events.js';
import {current} from '../sessions/records.js';
import {operationResult,once,store,transaction} from '../storage/database.js';

const hash=z.string().regex(/^[a-f0-9]{64}$/);
const choose={job_id:z.uuid(),reply:z.int().nonnegative(),expected_version:z.int().positive(),
 id:z.enum(['relay.file-info','relay.line-diff']),file:z.string().min(1).max(200),sha256:hash};
const input=z.discriminatedUnion('op',[
 z.strictObject({...choose,op:z.literal('preview')}),
 z.strictObject({...choose,op:z.literal('run'),proof:hash,operation_id:z.uuid()}),
 z.strictObject({op:z.literal('receipt'),job_id:z.uuid(),operation_id:z.uuid()}),
 z.strictObject({op:z.literal('history'),job_id:z.uuid()})
]);
type Query=z.infer<typeof input>;
type Selection=Extract<Query,{op:'run'|'preview'}>;
type Response={job_id:string,reply:number,id:string,file:string,sha256:string,operation_id:string,
 state:'checking'|'complete'|'failed',at:number,result?:Awaited<ReturnType<typeof runBuiltin>>,event?:number};
const domain=(id:string)=>'local-tools:'+id;
const context=(r:RecordJob)=>({assistant_id:r.assistant_id??'default',provider:r.provider,
 project:projectOf(r)??fail('本机工具需要归属项目和该项目的授权')});
function validate(r:RecordJob,q:Selection){
 const key=answerKey(r);
 if(!key||r.event!==q.expected_version||(r.reply??0)!==q.reply||cancelled(r.id))fail('完整答复或任务版本已变化，请刷新');
 if(scopeConflict(r.job,r.provider))fail('当前任务超出助手权限上限');
 const ctx=context(r);
 const approved=approvedBuiltin(ctx,q.id);
 const proof=store().vault.digest(JSON.stringify([key,q.expected_version,ctx,q.id,approved,q.file,q.sha256]));
 return {ctx,proof,approved};
}
function preview(q:Selection){
 const r=read(q.job_id);
 const {ctx,proof,approved}=validate(r,q);
 const item=openExport(r,{reply:q.reply}).items.find(f=>f.file===q.file&&f.status!=='deleted'&&f.sha256===q.sha256);
 if(!item)fail('所选文件与本轮清单不符');
 return {job_id:r.id,reply:q.reply,version:r.event,id:q.id,file:q.file,sha256:q.sha256,bytes:item.bytes,
  ...ctx,proof,digest:approved.digest,generation:approved.generation};
}
function previous(job:string,op:string,q?:Selection){
 const key=domain(job);
 return operationResult<Response>(store(),key,op,q)??operationResult<Response>(store(),key+':started',op,q);
}
function history(r:RecordJob){
 const s=store();
 const rows=s.db.prepare("SELECT seq,body FROM events WHERE job=? AND kind='extension.checked' ORDER BY seq DESC LIMIT 20").all(r.id);
 return {job_id:r.id,reply:r.reply??0,hook:r.result?.delivery_note,items:rows.flatMap(row=>{
  const entry=s.vault.open<{operation_id:string}>('event:'+r.id+':'+row.seq,row.body);
  const result=operationResult<Response>(s,domain(r.id),entry.operation_id);
  return result?.event===row.seq?[result]:[];
 })};
}

// The browser selects one immutable artifact. Only the host can supply a
// snapshot, a permission, a filename or a service to an adapter.
export async function localTools(value:unknown){
 const q=input.parse(value);
 if(q.op==='history')return history(read(q.job_id));
 if(q.op==='preview')return preview(q);
 const id=q.job_id,op=q.operation_id,scope=domain(id);
 if(q.op==='receipt')return previous(id,op)??{job_id:id,operation_id:op,state:'unknown'};
 const prior=previous(id,op,q);
 if(prior)return prior;
 const checked=preview(q);
 if(q.proof!==checked.proof)fail('授权、扩展或答复已变化，请重新预览');
 const base:Response={job_id:id,reply:q.reply,operation_id:op,id:q.id,file:q.file,sha256:q.sha256,
  at:Date.now(),state:'checking'};
 const recheck=(r:RecordJob)=>{
  const {ctx,proof}=validate(r,q);
  if(proof!==q.proof)fail('本轮材料或授权已变化，请重新预览');
  return ctx;
 };
 // Reserve before awaiting MCP. A disconnect can only look up this operation.
 const reservation=transaction(s=>{
  const other=previous(id,op,q);
  if(other)return {other};
  const ctx=recheck(current(s,id));
  once(s,scope+':started',op,q,()=>base);
  return {ctx};
 });
 if(reservation.other)return reservation.other;
 let result:Awaited<ReturnType<typeof runBuiltin>>;
 try{
  result=await runBuiltin(reservation.ctx!,q.id,q.sha256,guard=>{
   const r=read(id);
   recheck(r);
   guard.assertActive();
   const {data}=openExport(r,{reply:q.reply}).read(q.file,q.sha256);
   guard.assertActive();
   const before=q.id==='relay.line-diff'?snapshot(r).get(q.file):undefined;
   return {data,before:before?smallContent(before):undefined,json:/\.json$/i.test(q.file)};
  });
 }catch{result={ok:false,started:false,reason:'授权或工作副本已变化，请重新核对'}}
 return mutate(id,s=>once<Response>(s,scope,op,q,()=>{
  head(s,id);
  if(result.ok)try{
   const ctx=recheck(current(s,id));
   const {grant,generation,digest}=result.receipt;
   if(!isDeepStrictEqual(approvedBuiltin(ctx,q.id),{grant,generation,digest}))fail('授权已变化');
  }catch{result={ok:false,started:true,reason:'授权或本轮答复已变化，结果已丢弃'}}
  const state=result.ok?'complete':'failed';
  const event=append(s,id,'extension.checked',{reply:q.reply,id:q.id,operation_id:op,state});
  return {...base,event,state,result};
 }));
}

export function builtinCatalog(){return catalog}
