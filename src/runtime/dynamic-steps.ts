import {dynamicProgram} from '../permissions/dynamic-code.js';
import {CapabilityDenied,reasons} from '../permissions/denial.js';
import type {LiveTools} from '../permissions/toolset.js';
import {resolveStep,type Permit} from '../providers/box-adapter.js';
import {describeCall,toolPreview} from '../providers/tool-preview.js';
import type {ToolPreview} from '../../shared/tool-activity.js';

type Plan={callId:string,version:number,names:string[],seen:Set<number>};
type Decision={allow:boolean,reply:string,permit?:Permit,callId?:string,preview?:ToolPreview};
export class DynamicSteps{
 private active=new Map<string,Plan>();
 commit(items:any[]){
  for(const item of items){
   const p=dynamicProgram(item);
   if(p)this.active.set(p.ticket,{callId:item.call_id,version:p.version,names:p.names,seen:new Set()});
  }
 }
 retain(active:(id:string)=>boolean){
  for(const [key,plan] of this.active)if(!active(plan.callId))this.active.delete(key);
 }
 decide(request:unknown,live:LiveTools,allowed:boolean):Decision{
  let callId:string|undefined,name:string|undefined;
  try{
   if(typeof request!=='string'||request.length>64000)throw new CapabilityDenied('format');
   const q=JSON.parse(request),plan=this.active.get(q?.ticket);
   if(!plan||!Number.isSafeInteger(q.seq)||q.seq<1||q.seq>500||plan.seen.has(q.seq)||!plan.names.includes(q.name))
    throw new CapabilityDenied('unavailable','identity');
   name=q.name;callId=plan.callId;
   plan.seen.add(q.seq);
   if(!allowed||live.version!==plan.version||!live.dynamicSteps)throw new CapabilityDenied('unavailable','changed');
   const result=resolveStep(q.name,q.args,live);
   const reply=JSON.stringify({name:result.name,args:result.args});
   if(Buffer.byteLength(reply)>120000)throw new CapabilityDenied('format');
   const args=q.name==='apply_patch'&&typeof q.args==='string'?{patch:q.args}:q.args;
   return {allow:true,reply,callId,permit:result.permit?{...result.permit,callId}:undefined,
    preview:toolPreview(describeCall({},[{name:q.name,args}]))};
  }catch(e){
   const error=e instanceof CapabilityDenied?reasons[e.reason]:reasons.format;
   return {allow:false,reply:JSON.stringify({error:error+'。仅当前步骤未执行，请勿重放已完成的步骤。'}),callId,
    preview:name?toolPreview(describeCall({},[{name}],error)):undefined};
  }
 }
}
