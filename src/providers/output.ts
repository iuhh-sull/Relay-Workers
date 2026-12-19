import {publicSearchArguments} from '../privacy.js';
import {CapabilityDenied} from '../permissions/denial.js';
import {access} from '../permissions/task.js';
import {codeModeCalls,waitArguments} from '../permissions/code-mode.js';
import {safeName} from '../permissions/material.js';
import {fail,type Job} from '../policy.js';
import {Failure} from '../limits.js';
import {codeName,declared} from './declarations.js';
import {isNativeCommand} from './native-tools.js';
import {dynamicProgram} from '../permissions/dynamic-code.js';
import {approvedAgentCall} from './collaboration.js';

export function incomplete(reason:string):never{
 throw new Failure('stream',true,0,false,0,'响应中断 · '+reason)
}
export const clientTool=(item:any)=>['custom_tool_call','function_call'].includes(item?.type);
export const identifier=(id:unknown)=>typeof id==='string'&&/^[^\s\x00-\x1f\x7f]{1,256}$/.test(id);
const search=(job:Job)=>job.network==='public-search'&&job.tools.includes('research');

// Codex 0.177.4 also carries declarations in structured developer input.
// A declaration is not a grant. Output must still pass authorize() for the job.
export function requestTools(body:any,job:Job,auxiliary:boolean){
 const tools:any[]=[];
 const add=(list:unknown)=>{
  checkCapabilities(job,list,auxiliary);
  if(Array.isArray(list))tools.push(...list);
 };
 add(body.tools);
 for(const item of body.input){
  if(item?.type!=='additional_tools')continue;
  if(item.role!=='developer'||!Array.isArray(item.tools))fail('工具清单来源不符合客户端协议');
  add(item.tools);
 }
 // Some third-party model catalogs omit the hosted search tool in the CLI.
 // Explicit task consent is independent of which local copy, if any, is mounted.
 if(!auxiliary&&search(job)&&!tools.some(t=>['web_search','web_search_preview'].includes(t.type))){
  const hosted={type:'web_search'};
  body.tools=[...(body.tools??[]),hosted];
  tools.push(hosted);
 }
 return tools;
}

// Hosted capabilities can run upstream before the first SSE frame arrives.
export function checkCapabilities(job:Job,tools:any,auxiliary:boolean){
 if(tools==null)return;
 if(!Array.isArray(tools))fail('工具声明格式错误');
 for(const t of tools){
  if(t?.type==='namespace'){
   if(!identifier(t.name)||!Array.isArray(t.tools)||t.tools.some((x:any)=>!['function','custom'].includes(x?.type)))
    fail('工具命名空间声明错误')
  }else if(['web_search','web_search_preview'].includes(t?.type)){
   if(auxiliary||!search(job))fail('未授权公开检索')
  }else if(!['function','custom','clock','tool_search'].includes(t?.type))fail('未批准的服务端能力')
 }
}

function authorize(job:Job,item:any,nativeExec=false):void{
 const {name,namespace}=item;
 if(namespace==='collaboration'&&approvedAgentCall(item))return;
 if(codeName(item)==='exec'){
  // Only a compiler-owned object with its exact generated body can enter
  // the per-step resolver. A copied string on the wire has no such identity.
  if(nativeExec&&access(job)==='exec'&&!job.command_review&&dynamicProgram(item))return;
  // Validate every operation before releasing any part of the response.
  for(const {name,args} of codeModeCalls(item.input)){
   authorize(job,{type:'function_call',name,arguments:JSON.stringify(args)},nativeExec);
  }
  return
 }
 const mode=access(job);
 const isBox=namespace==='mcp__box'||namespace==='box'||namespace==null;
 const key=name.replace(/^mcp__box__/,'');
 if(codeName(item)==='wait'){
  let args;
  try{args=JSON.parse(item.arguments)}catch{throw new CapabilityDenied('format','format','arguments','functions.wait',item.type)}
  waitArguments(args);
  if(!mode&&!search(job)&&!args.terminate)throw new CapabilityDenied('unavailable','mode');
  return;
 }
 if(nativeExec&&mode==='exec'&&!job.command_review&&item.type==='function_call'&&
    namespace==null&&isNativeCommand(name))return;
 if(isBox&&mode&&item.type==='function_call'){
  if(key==='list_files')return;
  if(key==='apply_patch'&&(name!=='apply_patch'||namespace!=null)&&(mode==='write'||mode==='exec'))return;
  if(key==='read_file'||key==='view_image'&&(name!=='view_image'||namespace!=null)||
     (key==='write_file'||key==='edit_file')&&(mode==='write'||mode==='exec')){
   let args;
   try{args=JSON.parse(item.arguments)}catch{incomplete('工具参数截断')}
   if(typeof args?.path!=='string')throw new CapabilityDenied('format');
   // The bridge verifies actual paths again inside the isolated workspace.
   const relative=args.path.replace(/^\/work\//,'').replace(/^(?:\.\/)+/,'');
   try{safeName(relative)}catch{throw new CapabilityDenied('path')}
   return;
  }
  if(key==='run'&&mode==='exec')return;
 }
 if(search(job)&&((namespace==='web'&&name==='run')||
   namespace==null&&['web__run','web_search','web_search_preview'].includes(name))){
  let args;
  try{args=JSON.parse(item.arguments??item.input)}catch{throw new CapabilityDenied('format')}
  if(!args||typeof args!=='object'||Array.isArray(args))throw new CapabilityDenied('format');
  if(!publicSearchArguments(args))throw new CapabilityDenied('private_search');
  return;
 }
 throw new CapabilityDenied(key==='write_file'||key==='edit_file'||key==='run'||key==='read_file'?key:
  key==='web__run'||key==='web_search'?'web_search':'unavailable')
}

export function checkToolIdentity(item:any){
 if(!identifier(item.name)||!identifier(item.call_id))incomplete('工具标识不完整');
 if(item.namespace!=null&&!identifier(item.namespace))fail('工具命名空间无效');
}
export function checkEnvelope(item:any,complete:boolean){
 if(!item||typeof item.type!=='string')incomplete('无效输出项');
 if(item.id!=null&&!identifier(item.id))fail('输出项编号无效');
 if(complete&&item.status!=null&&item.status!=='completed')incomplete('输出项尚未完成');
}
export function checkItem(item:any,complete:boolean,job?:Job,tools?:any[],nativeExec=false){
 checkEnvelope(item,complete);
 if(item.type==='message'){
  if(item.role!=null&&item.role!=='assistant')fail('消息角色无效');
  if(complete&&(!Array.isArray(item.content)||!item.content.length||item.content.some((p:any)=>
   !(typeof p?.text==='string'&&(p.type==null||p.type==='output_text')||typeof p?.refusal==='string'&&p.type==='refusal'))))incomplete('消息正文不完整');
  return
 }
 if(['reasoning','compaction','clock_call','clock_call_output','reasoning_deadline'].includes(item.type))return;
 if(item.type==='web_search_call'){
  if(job&&!search(job)||!tools?.some(t=>['web_search','web_search_preview'].includes(t?.type)))fail('未授权公开检索');
  return
 }
 if(!clientTool(item))fail('未批准的服务端能力');
 if(!complete)return;
 checkToolIdentity(item);
 if(!declared(item,tools))throw new CapabilityDenied('unavailable','undeclared','declaration',item.name,item.type);
 if(job)authorize(job,item,nativeExec);
 const args=item.type==='function_call'?item.arguments:item.input;
 if(typeof args!=='string'||!args.trim())incomplete('工具输入不完整');
 if(item.type==='function_call'){
  let parsed;
  try{parsed=JSON.parse(args)}catch{incomplete('工具参数截断')}
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))incomplete('工具参数格式错误')
 }
}
export function checkSequence(output:any,validated:(item:any)=>any){
 if(!Array.isArray(output)||!output.length)incomplete('完成事件没有输出');
 const calls=new Set<string>(),ids=new Set<string>();
 for(const raw of output){
  const it=validated(raw);
  if(it.id){
   if(ids.has(it.id))fail('重复输出项编号');
   ids.add(it.id)
  }
  if(!clientTool(it))continue;
  if(calls.has(it.call_id))fail('重复工具调用编号');
  calls.add(it.call_id)
 }
}
export function checkOutput(output:any,job?:Job,tools?:any[],nativeExec=false){
 checkSequence(output,it=>{
  checkItem(it,true,job,tools,nativeExec);
  return it;
 });
}

// Reserve only validated successful outputs. A later delivery error must never replay a call.
export function reserveCalls(seen:Set<string>,output:any[]){
 const ids=output.filter(clientTool).map(it=>it.call_id);
 if(ids.some(id=>seen.has(id)))fail('工具调用编号已提交，禁止重复执行');
 if(seen.size+ids.length>100000)fail('工具记录达到上限，需人工核对');
 for(const id of ids)seen.add(id)
}
