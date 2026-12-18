import {CapabilityDenied} from '../permissions/denial.js';
import type {LiveTools} from '../permissions/toolset.js';
import {declared} from './declarations.js';

// These are official CLI-local functions, never host or MCP methods.
// Only grant a validated object, not an upstream field claiming approval.
const authorized=new WeakSet<object>();
export const approvedAgentCall=(item:object)=>authorized.has(item);
const path=/^(?:\/root(?:\/[a-z0-9_]{1,64}){0,4}|[a-z0-9_]{1,64})$/;
const validPath=(p:unknown)=>typeof p==='string'&&path.test(p);
export function agentCall(item:any,tools:any[],live:LiveTools){
 const deny=(reason:'undeclared'|'mode'|'format'):never=>{
  throw new CapabilityDenied('unavailable',reason,reason==='format'?'arguments':'policy',item.name,item.type);
 };
 if(!live.agents||!live.connected)deny('mode');
 if(item.type!=='function_call'||!declared(item,tools))deny('undeclared');
 let a;
 try{a=JSON.parse(item.arguments)}catch{return deny('format')}
 if(!a||typeof a!=='object'||Array.isArray(a))deny('format');
 const only=(...keys:string[])=>Object.keys(a).every(k=>keys.includes(k));
 const message=()=>typeof a.message==='string'&&!!a.message.trim()&&a.message.length<=96000&&!a.message.includes('\0');
 switch(item.name){
  case 'spawn_agent':
   if(live.agents!.depth>=live.agents!.max_depth)deny('mode');
   // No model, effort or policy overrides in a fork of this approved task.
   if(!only('task_name','message','fork_turns')||typeof a.task_name!=='string'||
     !/^[a-z0-9_]{1,64}$/.test(a.task_name)||!message()||
      ![undefined,'all','none'].includes(a.fork_turns))deny('format');
   break;
  case 'followup_task':case 'send_message':
   if(!only('target','message')||!validPath(a.target)||!message())deny('format');
   break;
  case 'interrupt_agent':
   if(!only('target')||!validPath(a.target)||a.target==='/root')deny('format');
   break;
  case 'list_agents':
   if(!only('path_prefix')||a.path_prefix!==undefined&&!validPath(a.path_prefix))deny('format');
   break;
  case 'wait_agent':
   if(!only('timeout_ms')||a.timeout_ms!==undefined&&
      (!Number.isSafeInteger(a.timeout_ms)||a.timeout_ms<10000||a.timeout_ms>3600000))deny('format');
   break;
  default:deny('undeclared');
 }
 const result={type:item.type,namespace:item.namespace,name:item.name,call_id:item.call_id,
  id:item.id,status:item.status,arguments:JSON.stringify(a)};
 authorized.add(result);
 return {item:result,permits:[]};
}
