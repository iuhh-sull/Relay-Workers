import {createHash,randomBytes} from 'node:crypto';
import {CapabilityDenied,type Reason,type ToolDenial} from '../permissions/denial.js';
import {codeModeCalls,discoverCodeTools,execOptions,waitArguments} from '../permissions/code-mode.js';
import {activeNames,codeToolNames,isBox,type BoxName,type LiveTools} from '../permissions/toolset.js';
import {safeName} from '../permissions/material.js';
import {publicSearchArguments} from '../privacy.js';
import {fail} from '../core/errors.js';
import {isNativeCommand,nativeCommand} from './native-tools.js';
import {codeName,codeTarget,declared} from './declarations.js';
import {describeCall} from './tool-preview.js';
import {nativeProgram} from '../permissions/native-program.js';
import {agentCall} from './collaboration.js';
export {codeMode,declared} from './declarations.js';

export type Permit={name:BoxName,digest:string,version:number,callId?:string,internal?:boolean,permitId?:string};
export type Adapted={item:any,permits:Permit[]};
const own=(o:unknown,k:string)=>o!=null&&Object.hasOwn(o,k);
const prefixed=(name:string)=>typeof name==='string'&&name.startsWith('mcp__box__')?name.slice('mcp__box__'.length):undefined;
function identity(it:any,tools:any[]):BoxName|undefined{
 if(it.type==='mcp_call')return it.server_label==='box'&&it.namespace==null&&isBox(it.name)?it.name:undefined;
 if(it.type!=='function_call')return;
 if(it.namespace==='box'||it.namespace==='mcp__box')return isBox(it.name)?it.name:undefined;
 if(it.namespace!=null)return;
 const key=prefixed(it.name);
 if(isBox(key))return key;
 // Bare names belong to the root tool domain only if explicitly declared there.
 if(isBox(it.name)&&declared(it,tools))return it.name;
}
function canonical(name:BoxName,args:any,live:LiveTools,kind:string){
 const reject=(r:Reason):never=>{throw new CapabilityDenied(name,r,r==='path'||r==='format'?'arguments':
  r==='undeclared'?'declaration':r==='offline'||r==='not_installed'?'executor':'policy',name,kind)};
 if(!activeNames(live.choice).includes(name))reject('disabled');
 if(!live.installed)reject('not_installed');
 if(!live.connected)reject('offline');
 if(!live.ready||!live.declared.includes(name))reject('undeclared');
 if(!activeNames(live.available).includes(name))reject('mode');
 if(!args||typeof args!=='object'||Array.isArray(args))reject('format');
 const exact=(...keys:string[])=>Object.keys(args).length===keys.length&&keys.every(k=>own(args,k));
 const only=(...keys:string[])=>Object.keys(args).every(k=>keys.includes(k));
 const local=(value:unknown,dir=false):string=>{
  if(typeof value!=='string')return reject('format');
  if(dir&&['.','/work','./','/work/'].includes(value))return '';
  const relative=value.replace(/^\/work\//,'').replace(/^(?:\.\/)+/,'');
  try{return safeName(dir?relative.replace(/\/$/,''):relative,dir)}catch{return reject('path')}
 };
 if(name==='list_files'){
  if(!only('path'))reject('format');
  const path=own(args,'path')?local(args.path,true):'';
  return path?{path}:{};
 }
 if(name==='apply_patch'){
  if(!exact('patch')||typeof args.patch!=='string'||!args.patch.trim()||args.patch.includes('\0'))reject('format');
  const patch=args.patch.replace(/^(\*\*\* (?:(?:Add|Update|Delete) File|Move to): )([^\r\n]*)/gm,
   (_:string,prefix:string,path:string)=>prefix+local(path.trim()));
  return {patch};
 }
 if(name==='run'){
  const key=live.structured?'argv':'command';
  const seconds=own(args,'seconds')?args.seconds:own(args,'timeout')?args.timeout:0;
  if(!only(key,'seconds','timeout','cwd')||own(args,'seconds')&&own(args,'timeout')||
     !Number.isInteger(seconds)||seconds<0||seconds>604800)reject('format');
  const cwd=own(args,'cwd')?local(args.cwd,true):'';
  const options=cwd?{seconds,cwd}:{seconds};
  if(live.structured){
   const a=args.argv;
   if(!Array.isArray(a)||!a.length||a.length>256||!a.every(x=>typeof x==='string'&&!x.includes('\0'))||
      !a[0].trim()||a.reduce((n,s)=>n+Buffer.byteLength(s)+1,0)>32768)reject('format');
   return {argv:a,...options};
  }
  if(typeof args.command!=='string'||!args.command.trim()||args.command.includes('\0'))reject('format');
  return {command:args.command,...options};
 }
 const path=local(args.path);
 if(name==='view_image'){
  if(!exact('path'))reject('format');
  return {path};
 }
 if(name==='read_file'){
  if(!only('path','start_line','end_line','start_column'))reject('format');
  for(const key of ['start_line','end_line','start_column'])if(own(args,key)&&
    (!Number.isSafeInteger(args[key])||args[key]<1||args[key]>33554433))reject('format');
  if(args.start_line>args.end_line)reject('format');
  return {...args,path};
 }
 if(name==='edit_file'){
  if(!exact('path','old_text','new_text')||typeof args.old_text!=='string'||!args.old_text||
     typeof args.new_text!=='string')reject('format');
  return {path,old_text:args.old_text,new_text:args.new_text};
 }
 if(exact('path','text')&&typeof args.text==='string')return {path,text:args.text};
 if(exact('path','content')&&typeof args.content==='string')return {path,text:args.content};
 return reject('format');
}
function parseArgs(item:any){
 if(typeof item.arguments==='object'&&item.arguments!==null)return item.arguments;
 try{return JSON.parse(item.arguments)}catch{throw new CapabilityDenied('format','format','arguments',item.name,item.type)}
}
function permit(name:BoxName,args:object,version:number,permitId?:string):Permit{
 // All accepted values are flat JSON objects containing scalar values or an argv array.
 const wire=JSON.stringify(args,Object.keys(args).sort());
 return {name,digest:createHash('sha256').update(wire).digest('hex'),version,...(permitId?{permitId}:{})};
}
// Resolve the original arguments only after the CLI has computed them.
// Neither tool names nor command launcher arguments come back unchecked.
export function resolveStep(name:string,value:unknown,live:LiveTools){
 if(!live.dynamicSteps||!live.nativeExec||live.structured||live.available.run!=='allow'||
    !codeToolNames(live,true).includes(name))throw new CapabilityDenied('unavailable','disabled','policy',name);
 if(name==='web__run'){
  if(!value||typeof value!=='object'||Array.isArray(value))throw new CapabilityDenied('format','format','arguments','web_search');
  if(!publicSearchArguments(value))throw new CapabilityDenied('private_search','private_search','arguments','web_search');
  return {name,args:value,permit:undefined};
 }
 if(isNativeCommand(name)){
  const {args,run,permitId}=nativeCommand(name,value,live,'custom_tool_call');
  return {name,args,permit:run?permit('run',run,live.version,permitId):undefined};
 }
 const key=name==='apply_patch'||name==='view_image'?name:prefixed(name);
 if(!isBox(key))throw new CapabilityDenied('unavailable','identity','mapping',name);
 const input=name==='apply_patch'&&typeof value==='string'?{patch:value}:value;
 const args=canonical(key,input,live,'custom_tool_call');
 const permitId=randomBytes(16).toString('hex');
 return {name:'mcp__box__'+key,args:{...args,_relay_permit:permitId},permit:permit(key,args,live.version,permitId)};
}
function generated(name:string,args:object,index=0){
 if(name==='mcp__box__view_image'){
  const v='preview'+index;
  return 'const '+v+'=await tools.'+name+'('+JSON.stringify(args)+');'+
   v+'.isError?text('+v+'):image('+v+'.content[0])';
 }
 return 'text(await tools.'+name+'('+JSON.stringify(args)+'))';
}
// Return the failure on this call's own CLI result channel. No provider
// arguments, source, paths or arbitrary tool names enter the replacement.
// The generated error has no tool calls and receives no execution permits.
export function failureCall(item:any,tools:any[],denial:ToolDenial){
 const {code,executed,tool,reason,message,alternative}=denial;
 const error=JSON.stringify({code,executed,tool,reason,message,alternative,
  ...(tool==='functions.exec'&&(reason==='format'||reason==='expression')?{guidance:denial.guidance}:{})});
 const ids={id:item.id,status:item.status,call_id:item.call_id??item.id};
 const exec=codeTarget(tools,'exec');
 if(exec)return describeCall({...ids,...exec,input:'throw new Error('+JSON.stringify(error)+')'},[{name:tool}],message);
 // Without code mode, let the official CLI produce its own missing-tool
 // receipt. Only a reserved, absent name may reach the dispatcher here.
 const missing={type:'function_call',name:'relay_operation_denied_'+reason};
 if(declared(missing,tools))fail('本地错误回执名称冲突');
 return describeCall({...ids,...missing,arguments:error},[{name:tool}],message);
}
export function adaptCall(item:any,tools:any[],live:LiveTools):Adapted{
 const kind=item.type;
 if(item.namespace==='collaboration')return agentCall(item,tools,live);
 const reject=(reason:Reason):never=>{throw new CapabilityDenied('unavailable',reason,
    reason==='undeclared'?'declaration':'mapping',item.namespace?item.namespace+'.'+item.name:item.name,kind)};
 const wrapper=codeName(item);
 const exec=codeTarget(tools,'exec',wrapper==='exec'?item:undefined);
 const localCall=(input:string)=>({id:item.id,status:item.status,call_id:item.call_id,...exec,input});
 if(wrapper==='wait'){
  const wait=codeTarget(tools,'wait',item);
  if(!exec||!wait)reject('undeclared');
  // The host can only join its own cells. Waiting is also needed for
  // approved MCP commands and reads and never creates another permit.
  const args=parseArgs(item);
  const stop=args?.terminate===true&&live.cancellable?.includes(args.cell_id);
  if(!live.connected||!stop&&!activeNames(live.available).length)reject('mode');
  return {item:{id:item.id,status:item.status,call_id:item.call_id,...wait,
   arguments:waitArguments(args)},permits:[]};
 }
 const native=(name:'exec_command'|'write_stdin',args:unknown)=>{
  const checked=nativeCommand(name,args,live,kind);
  return {args:checked.args,permits:checked.run?[permit('run',checked.run,live.version,checked.permitId)]:[]};
 };
 if(kind==='function_call'&&item.namespace==null&&isNativeCommand(item.name)){
  if(!exec&&!declared(item,tools))reject('undeclared');
  const raw=parseArgs(item);
  const {args,permits}=native(item.name,raw);
  const mapped=exec?localCall(generated(item.name,args)):{...item,arguments:JSON.stringify(args)};
  return {item:describeCall(mapped,[{name:item.name,args:raw}]),permits};
 }
 if(wrapper==='exec'){
  if(!exec)reject('undeclared');
  const permits:Permit[]=[];
  try{
   const webDeclared=declared({type:'function_call',name:'web__run'},tools)||declared({type:'function_call',namespace:'web',name:'run'},tools);
   if(live.dynamicSteps){
    const result=nativeProgram(localCall(item.input),live,webDeclared,input=>native('exec_command',input));
    return {...result,item:describeCall(result.item,[])};
   }
   const catalog=discoverCodeTools(item.input,()=>codeToolNames(live,webDeclared));
   if(catalog){
    execOptions(item.input);
    return {item:describeCall(localCall(catalog),[{name:'ALL_TOOLS'}]),permits};
   }
   let calls;
   calls=codeModeCalls(item.input);
   if(!calls.length)throw new CapabilityDenied('format');
   const input=calls.map(({name,args},index)=>{
    if(name==='web__run'){
     if(!live.available.web_search)throw new CapabilityDenied('web_search','disabled','policy','web_search',kind);
     if(!publicSearchArguments(args))throw new CapabilityDenied('private_search','private_search','arguments','web_search',kind);
     return generated('web__run',args);
    }
    if(isNativeCommand(name)){
     const command=native(name,args);
     permits.push(...command.permits);
     return generated(name,command.args);
    }
    const key=name==='apply_patch'||name==='view_image'?name:prefixed(name);
    if(!isBox(key))throw new CapabilityDenied('unavailable','identity','mapping',name,kind);
    const a=canonical(key,args,live,kind);
    const token=live.agents?randomBytes(16).toString('hex'):undefined;
    permits.push(permit(key,a,live.version,token));
    return generated('mcp__box__'+key,token?{...a,_relay_permit:token}:a,index);
   }).join(';\n');
   return {item:describeCall(localCall(execOptions(item.input)+input),calls),permits};
  }catch(e){
   if(e instanceof CapabilityDenied){
    if(e.missing==='format')e.tool='functions.exec';
    e.kind(kind);
   }
   throw e;
  }
 }
 if(kind==='mcp_call'&&(item.output!=null||item.error!=null||item.approval_request_id!=null))reject('uncertain');
 // Native MCP requests may carry only the item ID. Preserve it unchanged
 // as the CLI correlation ID. Never invent one for an unidentifiable call.
 if(kind==='mcp_call'&&item.call_id==null){
  if(typeof item.id!=='string'||!item.id)reject('format');
  item={...item,call_id:item.id};
 }
 const patch=item.namespace==null&&item.name==='apply_patch'&&['custom_tool_call','function_call'].includes(kind);
 const image=kind==='function_call'&&item.namespace==null&&item.name==='view_image';
 const name=patch?'apply_patch':image?'view_image':identity(item,tools);
 if(!name){
  if(kind==='function_call'&&declared(item,tools)&&
     (item.namespace==='web'&&item.name==='run'||item.namespace==null&&['web__run','web_search','web_search_preview'].includes(item.name)))
   return {item:describeCall(item,[{name:item.namespace==='web'?'web.run':item.name}]),permits:[]};
  return reject(item.namespace!=null||kind==='mcp_call'||declared(item,tools)?'identity':'undeclared');
 }
 const fn={type:'function_call',name,namespace:'mcp__box'};
 const target=[fn,{...fn,namespace:'box'},{type:'function_call',name:'mcp__box__'+name},
  ...(!patch&&!image&&item.namespace==null&&item.name===name?[{type:'function_call',name}]:[])].find(c=>declared(c,tools));
 if(!target&&!exec)reject('undeclared');
 const raw=patch&&kind==='custom_tool_call'?{patch:item.input}:parseArgs(item);
 const args=canonical(name,patch&&raw&&Object.keys(raw).length===1&&own(raw,'input')?{patch:raw.input}:raw,live,kind);
 const token=live.agents?randomBytes(16).toString('hex'):undefined;
 const request=token?{...args,_relay_permit:token}:args;
 const mapped=target?{id:item.id,status:item.status,call_id:item.call_id,...target,arguments:JSON.stringify(request)}:
  localCall(generated('mcp__box__'+name,request));
 return {item:describeCall(mapped,[{name:item.name,args}]),permits:[permit(name,args,live.version,token)]};
}

// Work from the fully validated stream. Never forward original code, argument
// fragments or server-specific aliases alongside a translated completion.
export function adaptedFrames(wire:string,response:any,changes:Map<any,any>){
 if(!changes.size)return wire;
 const indices=new Map<number,any>(),byId=new Map<string,any>(),byCall=new Map<string,any>();
 for(const [index,it] of response.output.entries()){
  if(!changes.has(it))continue;
  const mapped=changes.get(it);
  indices.set(index,mapped);
  if(it.id)byId.set(it.id,mapped);
  if(it.call_id!=null)byCall.set(it.call_id,mapped);
 }
 response.output=response.output.map((it:any)=>changes.get(it)??it);
 const events:string[]=[];
 for(const part of wire.split('\n\n')){
  if(!part)continue;
  const ev=JSON.parse(part.slice(part.indexOf('\ndata: ')+7));
  const to=indices.get(ev.output_index)??byId.get(ev.item_id??ev.item?.id)??byCall.get(ev.item?.call_id);
  if(ev.type==='response.completed')ev.response=response;
  else if(to){
   if(ev.type==='response.output_item.added'){
    ev.item={...to,status:'in_progress',[to.type==='function_call'?'arguments':'input']:''};
   }else if(ev.type==='response.output_item.done')ev.item=to;
   else if(/^response\.(?:function_call_arguments|custom_tool_call_input|mcp_call)\./.test(ev.type))continue;
  }
  if(Number.isInteger(ev.sequence_number))ev.sequence_number=events.length;
  events.push('event: '+ev.type+'\ndata: '+JSON.stringify(ev)+'\n\n');
 }
 const text=events.join('');
 if(Buffer.byteLength(text)>16*1024*1024)fail('终端响应超过缓冲限制');
 return text;
}
