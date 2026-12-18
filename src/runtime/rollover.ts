import type {Box} from '../box.js';
import {fail} from '../policy.js';
import {titleRequest} from '../privacy.js';
import {nativePersistent,nativeUltra} from '../providers/effort.js';
import {payload,type Request} from './execution.js';

export type Launch={initial?:boolean,model:string,effort?:string,confirmedPrompt:string,search:boolean,access:string};
export type Size={rows:number,cols:number};

/** Never dispatch a request from a candidate until the owner has accepted the switch.
 * Every pre-switch error leaves the original HTTP exchange and PTY intact. */
export async function prepareSession(box:Pick<Box,'ask'>,launch:Launch,size:Size,allowed:()=>boolean,now=Date.now,opening=false){
 const end=now()+20000;
 let display=Buffer.alloc(0) as Buffer;
 let prepared=false,skippedTitle=false;
 let frames:{code:number,data:string,end:boolean,exchange_id?:string}[]=[];
 try{
  if(!allowed())fail('终端已接管或任务已暂停');
  prepared=!!(await box.ask({op:opening?'open':'prepare',...launch})).opened;
  if(!prepared)fail('新会话启动失败');
  while(allowed()&&now()<end){
   const e=await box.ask({op:opening?'poll':'probe',...size,frames});frames=[];
   if(e.finished||e.disconnected||e.events?.length)fail('新会话未就绪');
   if(e.terminal)display=Buffer.concat([display,Buffer.from(e.terminal,'base64')]).subarray(-262144);
   if(!e.request)continue;
   const request:Request=e.request,body=payload(request);
   if(titleRequest(body)&&!skippedTitle){
    // Never send a candidate's auxiliary request upstream before committing ownership.
    skippedTitle=true;
    frames=[{code:400,end:true,...(request.exchange_id?{exchange_id:request.exchange_id}:{}),
     data:Buffer.from('{"error":{"message":"Title unavailable"}}').toString('base64')}];
    continue
   }
   // Native CLI Persistent can emit "disabled" on the wire. This alone is
   // neither an effort downgrade nor evidence of a particular upstream level.
   const wire=body.reasoning?.effort;
   if(titleRequest(body)||body.model!==launch.model||body.stream!==true||!Array.isArray(body.input)||
      body.store!=null&&body.store!==false||body.background||
      launch.effort&&wire!==launch.effort&&!nativePersistent(launch.effort,wire)&&!nativeUltra(launch.effort,body))fail('新会话与已确认配置不一致');
   const lastUser=body.input.findLast((x:any)=>x?.role==='user');
   const parts=lastUser?.content;
   const received=parts===launch.confirmedPrompt||Array.isArray(parts)&&
    parts.every((p:any)=>p?.type==='input_text'&&typeof p.text==='string')&&
    parts.map((p:any)=>p.text).join('')===launch.confirmedPrompt;
   if(!received)fail('交接内容未送达新会话');
   if(!allowed())break;
   return {request,display,methods:e.box_methods}
  }
  fail('切换超时或接管中')
 }catch(error){
  if(prepared&&!opening)await box.ask({op:'discard'});
  throw error
 }
}
