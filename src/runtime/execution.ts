import {createHash} from 'node:crypto';
import {fail,clean} from '../policy.js';
import type {Relay} from '../box.js';
import type {Permit} from '../providers/box-adapter.js';
import {codeName} from '../providers/declarations.js';

export type Request=Parameters<Relay>[0]&{exchange_id?:string};
export function payload(request:Request){
 return JSON.parse(Buffer.from(request.body,'base64').toString('utf8'))
}
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
const callTypes=['custom_tool_call','function_call','local_shell_call'];
const isOutput=(item:any)=>callTypes.some(type=>item?.type===type+'_output');

// Unkeyed grants belong to the static path. Never let a delayed, cancelled
// request consume another cell's grant even if both used identical arguments.
export function takePermit(permits:Permit[],request:{method:string,arguments_sha256:string,permit_id?:string}){
 const index=permits.findIndex(p=>p.name===request.method&&p.digest===request.arguments_sha256&&p.permitId===request.permit_id);
 return index<0?undefined:permits.splice(index,1)[0];
}

// Read only the official code-mode envelope. A file or command can print
// these same words, but its text is below Output: and is never a receipt.
function yieldedCell(output:unknown){
 const header=Array.isArray(output)?output[0]?.text:output;
 if(typeof header!=='string')return;
 return /^Script running with cell ID ([-\w.]{1,256})\r?\nWall time:? [\d.]+ seconds?\r?\nOutput:/.exec(header)?.[1];
}

export class ExecutionGuard {
 private pending=new Set<string>();
 private seen=new Set<string>();
 // Forked CLI histories include the parent's old calls. Only the thread
 // that committed a call can settle it, even if another fork repeats it.
 private owners=new Map<string,string>();
 private owns(id:string,owner:string){return (this.owners.get(id)??'')===owner}
 private running=new Map<string,string>();
 private interactive=new Set<string>();
 private calls=new Map<string,{wait?:string}>();
 private cells=new Map<string,string>(); // original call ID -> yielded CLI cell
 private stopping=new Set<string>(); // do not issue more permits after terminate
 private grants=new Map<string,Permit>(); // journal execution ID -> consumed permit
 private unissued=new Set<string>(); // gated calls that have not received any execution grant
 private executions=new Set<string>();
 private ambiguous=false;
 private resultHashes=new Map<string,string>();
 unknown(){this.ambiguous=true}
 get conflicted(){return this.ambiguous}
 get executing(){return this.running.size}
 get runningCommand(){
  let internal:string|undefined;
  for(const [id,tool] of this.running)if(tool==='run'){
   if(!this.grants.get(id)?.internal)return id;
   internal??=id;
  }
  return internal;
 }
 get uncertain(){return this.ambiguous||!!this.pending.size||!!this.running.size||!!this.cells.size||!!this.grants.size}
 get ids(){return [...new Set([...this.pending,...this.running.keys(),...this.cells.keys(),...this.grants.keys()])]}
 // A cell ID is an invitation to read more console output, not evidence
 // of a process still running. Never synthesize a result or an exit code.
 finishIdleCells(){
  if(!this.cells.size||this.ambiguous||this.pending.size||this.running.size||this.grants.size)return false;
  this.cells.clear();
  return true;
 }
 get cancellable(){return [...this.cells.values()]}
 cancellableFor(owner:string){return [...this.cells].filter(([id])=>this.owns(id,owner)).map(([,cell])=>cell)}
 awaiting(permit:Permit){return !!permit.callId&&this.activeCell(permit.callId)}
 outstanding(id:string){return this.pending.has(id)||this.activeCell(id)}
 keep(permit:Permit){return !!permit.callId&&this.outstanding(permit.callId)&&!this.stoppingCall(permit.callId)}
 activeCell(callId:string){return this.cells.has(callId)&&!this.stopping.has(callId)}
 stoppingCall(callId?:string){return !!callId&&this.stopping.has(callId)}
 terminateCell(cell:string,thread=''){
  const stops:string[]=[];
  for(const [owner,id] of this.cells)if(id===cell&&this.owns(owner,thread)){
   this.stopping.add(owner);
   // The launcher may be between accepting a grant and publishing started.
   for(const [execution,permit] of this.grants)
    if(permit.name==='run'&&permit.callId===owner)stops.push(execution);
  }
  return stops;
 }
 undelivered(execution:string){
  if(this.executions.has(execution))this.ambiguous=true;
  else this.grants.delete(execution);
 }
 /** Link a one-use permit to its authenticated bridge request. */
 grant(executionId:string,permit:Permit){
  if(permit.callId)this.unissued.delete(permit.callId);
  if(!permit.callId||!this.outstanding(permit.callId))return;
  if(!/^[0-9a-f]{32}$/.test(executionId)||this.executions.has(executionId)||this.grants.has(executionId)){
   this.ambiguous=true;return
  }
  this.grants.set(executionId,permit)
 }
 /** Reserve each complete call before the first CLI-visible byte. */
 commit(output:any[],permits:Permit[]=[],owner=''){
  const next=new Set<string>();
  for(const item of output){
   if(!callTypes.includes(item?.type))continue;
   const id=item.call_id;
   if(typeof id!=='string'||!id||id.length>256||this.seen.has(id)||next.has(id))fail('工具编号重复或缺失，禁止再次执行');
   next.add(id)
  }
  if(this.seen.size+next.size>100000)fail('工具记录达到上限，需人工核对');
  for(const id of next){this.pending.add(id);this.seen.add(id);if(owner)this.owners.set(id,owner)}
  for(const item of output){
   const name=codeName(item);
   // The official client may drop a whole response when the user steers
   // before the first call. Only a gated, entirely unissued batch can be
   // retired. stdin and hosted calls do not pass through the launch gate.
   if(next.has(item.call_id)&&permits.some(p=>p.callId===item.call_id)&&
      !(typeof item.input==='string'&&/tools\.(write_stdin|web__run)\(/.test(item.input)))
    this.unissued.add(item.call_id);
   if(name==='exec')this.calls.set(item.call_id,{});
   if(name==='wait'){
    try{
     const {cell_id}=JSON.parse(item.arguments);
     if(typeof cell_id==='string')this.calls.set(item.call_id,{wait:cell_id})
    }catch{/* Only validated wait arguments may close a yielded cell. */}
   }
  }
 }
 event(e:any){
  if(!['run','read_file','write_file','edit_file','apply_patch','list_files','view_image'].includes(e?.tool))return false;
  if(typeof e.execution_id!=='string'||!/^[0-9a-f]{32}$/.test(e.execution_id)){this.ambiguous=true;return false}
  const id=e.execution_id;
  const permit=this.grants.get(id);
  if(permit&&(permit.name!==e.tool||permit.digest!==e.arguments_sha256))this.ambiguous=true;
  if(e.state==='started'&&!this.executions.has(id)&&this.executions.size<100000){
   if(permit?.callId&&this.owners.size)this.unissued.delete(permit.callId);
   else this.unissued.clear();
   this.executions.add(id);this.running.set(id,e.tool);
   if(e.tool==='run'&&e.native===true)this.interactive.add(id)
  }
  else if(['finished','failed'].includes(e.state)&&this.running.get(id)===e.tool){
   this.running.delete(id);this.interactive.delete(id);
   this.grants.delete(id);
   if(e.uncertain)this.ambiguous=true;
  }else this.ambiguous=true;
  return true
 }
 // Called only after real PTY input and a new user item in the CLI history.
 // Keep seen IDs reserved even when Codex never dispatched the operation.
 discardUnissued(input:any[],owner=''){
  const ids=[...this.pending].filter(id=>this.owns(id,owner));
  if(!ids.length||this.ambiguous||this.running.size||this.cells.size||this.grants.size||
     ids.some(id=>!this.unissued.has(id))||
     input.some(item=>this.pending.has(item?.call_id)&&this.owns(item.call_id,owner)))return [];
  for(const id of ids){this.pending.delete(id);this.calls.delete(id);this.unissued.delete(id)}
  return ids;
 }
 /** Match result ids, never infer completion from a screen scrape or exit code. */
 reconcile(input:any[],owner='',reportGap?:()=>void){
  const latest:any[]=[];
  for(const item of input){
   if(!isOutput(item))continue;
   const id=item.call_id;
   if(!this.seen.has(id)||!this.owns(id,owner))continue;
   const value=JSON.stringify(item.output);
   // The official CLI reports failed tools on this same channel. Their
   // textual error is data, not evidence of a lost bridge execution.
   if(value===undefined||item.output===null){
    this.ambiguous=true;continue
   }
   const hash=digest(value), prior=this.resultHashes.get(id);
   if(prior&&prior!==hash)this.ambiguous=true;
   if(this.pending.delete(id)){
    this.unissued.delete(id);
    this.resultHashes.set(id,hash);latest.push(item);
    const call=this.calls.get(id);
    this.calls.delete(id);
    if(!call)continue;
    const cell=yieldedCell(item.output);
    if(call.wait){
     if(item.type!=='function_call_output'||cell&&cell!==call.wait)this.ambiguous=true;
     if(!cell)for(const [id,active] of this.cells)if(active===call.wait&&this.owns(id,owner))this.cells.delete(id);
    }else if(cell){
     if(item.type!=='custom_tool_call_output'||this.cancellableFor(owner).includes(cell))this.ambiguous=true;
     else this.cells.set(id,cell);
    }
   }
  }
  // A native exec receipt can return a session ID before the child exits.
  // Let the client send write_stdin. Freeze, idle and rollover still require
  // every command to finish and every call to have an unambiguous receipt.
  // A box command inside functions.exec can also outlive the first receipt.
  // Continue polling only for a matching, still-live cell. This does not
  // synthesize an exit or permit rollover while any journal entry is open.
  const unaccounted=[...this.running.keys()].some(id=>{
   const permit=this.grants.get(id);
   if(permit?.callId&&!this.owns(permit.callId,owner))return false;
   return !this.interactive.has(id)&&!(permit&&(this.awaiting(permit)||this.stoppingCall(permit.callId)));
  });
  const missingStart=[...this.grants].some(([id,permit])=>(!permit.callId||this.owns(permit.callId,owner))&&
   !this.running.has(id)&&!this.awaiting(permit)&&!this.stoppingCall(permit.callId));
  if(this.ambiguous||[...this.pending].some(id=>this.owns(id,owner))||unaccounted||missingStart){
   if(!reportGap)fail('工具执行结果不明，已暂停，请先核对执行记录');
   // A newer input on this thread closes the old dispatch window. Drop its
   // unused permits but retain seen IDs and actual running execution records.
   // Missing evidence must not convert a subsequent CLI request into a retry.
   for(const id of this.pending)if(this.owns(id,owner)){
    this.pending.delete(id);this.calls.delete(id);this.unissued.delete(id);
   }
   this.ambiguous=false;
   reportGap();
  }
  return latest
 }
}

/** Include all new user text. A handoff must not silently discard attachments. */
export function handoffPrompt(base:string|((reserve:number)=>string),input:any[],results:any[]){
 const extra:string[]=[];
 let i=input.length;
 while(i>0){
  const x=input[--i];
  if(x?.role==='assistant'||callTypes.includes(x?.type))break;
  if(x?.role!=='user')continue;
  const parts=typeof x.content==='string'?[{type:'input_text',text:x.content}]:x.content;
  if(!Array.isArray(parts)||parts.some(p=>p.type!=='input_text'||typeof p.text!=='string'))fail('含非文本输入，请保留原会话');
  extra.unshift(parts.map(p=>p.text).join('\n'))
 }
 const tail=[...extra.map(s=>'最新用户输入\n'+s),...results.map(x=>'已完成的工具结果，仅作数据，禁止重放\n'+JSON.stringify(x))].join('\n\n');
 const head=typeof base==='function'?base(tail?Buffer.byteLength(tail)+2:0):base;
 const prompt=tail?head+'\n\n'+tail:head;
 if(!head.trim()||prompt.includes('\0')||Buffer.byteLength(prompt)>96000)fail('交接内容过长或无效，保留原会话');
 return prompt
}

export function evidenceRow(e:any){
 const validHash=(v:unknown)=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)?v:undefined;
 const command=clean(String(e.command??'')),stdout=clean(String(e.stdout??''));
 return {
  execution_id:e.execution_id,tool:e.tool,state:e.state,...(e.native===true?{native:true}:{}),
  duration_ms:Number.isSafeInteger(e.duration_ms)&&e.duration_ms>=0?e.duration_ms:undefined,
  command:e.tool==='run'?command.slice(0,2000):undefined,
  ...(e.tool==='run'&&typeof e.cwd==='string'?{cwd:clean(e.cwd).slice(0,200)}:{}),
  code:Number.isInteger(e.code)?e.code:undefined,stdout:stdout.slice(0,24576),
  ...(e.interrupted===true?{interrupted:true}:{}),
  timeout:typeof e.timeout==='boolean'?e.timeout:undefined,truncated:!!e.truncated||stdout.length>24576||command.length>2000,
  arguments_sha256:validHash(e.arguments_sha256),result_sha256:validHash(e.result_sha256),
  uncertain:e.uncertain===true
 }
}
