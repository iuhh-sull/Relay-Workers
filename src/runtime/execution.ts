import {createHash} from 'node:crypto';
import {fail,clean} from '../policy.js';
import type {Relay} from '../box.js';

export type Request=Parameters<Relay>[0];
export function payload(request:Request){
 return JSON.parse(Buffer.from(request.body,'base64').toString('utf8'))
}
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
const callTypes=['custom_tool_call','function_call','local_shell_call'];
const isOutput=(item:any)=>callTypes.some(type=>item?.type===type+'_output');

export class ExecutionGuard {
 private pending=new Set<string>();
 private seen=new Set<string>();
 private running=new Map<string,string>();
 private interactive=new Set<string>();
 private executions=new Set<string>();
 private ambiguous=false;
 private resultHashes=new Map<string,string>();
 unknown(){this.ambiguous=true}
 get conflicted(){return this.ambiguous}
 get runningCommand(){
  for(const [id,tool] of this.running)if(tool==='run')return id
 }
 get uncertain(){return this.ambiguous||!!this.pending.size||!!this.running.size}
 get ids(){return [...this.pending,...this.running.keys()]}
 /** Reserve each complete call before the first CLI-visible byte. */
 commit(output:any[]){
  const next=new Set<string>();
  for(const item of output){
   if(!callTypes.includes(item?.type))continue;
   const id=item.call_id;
   if(typeof id!=='string'||!id||id.length>256||this.seen.has(id)||next.has(id))fail('工具编号重复或缺失，禁止再次执行');
   next.add(id)
  }
  if(this.seen.size+next.size>100000)fail('工具记录达到上限，需人工核对');
  for(const id of next){this.pending.add(id);this.seen.add(id)}
 }
 event(e:any){
  if(!['run','read_file','write_file','edit_file','apply_patch','list_files'].includes(e?.tool))return false;
  if(typeof e.execution_id!=='string'||!/^[0-9a-f]{32}$/.test(e.execution_id)){this.ambiguous=true;return false}
  const id=e.execution_id;
  if(e.state==='started'&&!this.executions.has(id)&&this.executions.size<100000){
   this.executions.add(id);this.running.set(id,e.tool);
   if(e.tool==='run'&&e.native===true)this.interactive.add(id)
  }
  else if(['finished','failed'].includes(e.state)&&this.running.get(id)===e.tool){
   this.running.delete(id);this.interactive.delete(id);
   if(e.uncertain)this.ambiguous=true;
  }else this.ambiguous=true;
  return true
 }
 /** Match result ids, never infer completion from a screen scrape or exit code. */
 reconcile(input:any[]){
  const latest:any[]=[];
  for(const item of input){
   if(!isOutput(item))continue;
   const id=item.call_id;
   if(!this.seen.has(id))continue;
   const value=JSON.stringify(item.output);
   if(value===undefined||item.output===null||typeof item.output==='string'&&
      /^(?:error:\s*)?(?:timed out awaiting tool|tool call (?:was )?aborted|transport closed)/i.test(item.output.trim())){
    this.ambiguous=true;continue
   }
   const hash=digest(value), prior=this.resultHashes.get(id);
   if(prior&&prior!==hash)this.ambiguous=true;
   if(this.pending.delete(id)){this.resultHashes.set(id,hash);latest.push(item)}
  }
  // A native exec receipt can return a session ID before the child exits.
  // Let the client send write_stdin. Freeze, idle and rollover still require
  // every command to finish and every call to have an unambiguous receipt.
  if(this.ambiguous||this.pending.size||this.running.size!==this.interactive.size)fail('工具执行结果不明，已暂停，请先核对执行记录');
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
