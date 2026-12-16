import assert from 'node:assert/strict';
import {fixture,sha} from './fixture.mjs';

export function load(context=true,coordinator=false){
  const names=['relay','limits','providers/effort','transport/retry','transport/circuit','transport/sse',
    'runtime/rollover','runtime/execution','runtime/app-server','privacy','config/snapshot',
    'artifacts/review','artifacts/receipt','orchestration/control','orchestration/scheduler'];
  if(context)names.push('context/index');
  if(coordinator)names.push('context/coordinator');
  return fixture(names.map(n=>"export * from './src/"+n+".js';").join('\n')+
    "export {clientFor,catalog} from './src/gateway.js';export * as policy from './src/policy.js';");
}

// Independent seeds let a single failing scenario run without replaying earlier cases.
export function options(env,seed){
  const digest=sha(seed);
  let state=parseInt(digest.slice(0,8),16)||1;
  function random(){
    state^=state<<13;state^=state>>>17;state^=state<<5;
    return (state>>>0)/4294967296;
  }
  const int=(lo,hi)=>lo+Math.floor(random()*(hi-lo+1));
  let time=Date.UTC(2026,0,1)+int(1,365*86400)*1000;
  const waits=[];
  const clock={now:()=>time,random,circuits:new env.api.MemoryCircuits(),
    advance:ms=>time+=ms,sleep:async(ms,signal)=>{
      signal.throwIfAborted();
      assert.ok(ms>0&&waits.length<200);
      waits.push(ms);time+=ms;
    }};
  return {...env,clock,waits,digest,tag:'case-'+digest.slice(0,12),int,random,seed};
}
export const encode=obj=>({headers:{},body:Buffer.from(JSON.stringify(obj)).toString('base64')});
export const event=obj=>'data: '+JSON.stringify(obj)+'\r\n\r\n';
export const textItem=text=>({type:'message',role:'assistant',content:[{type:'output_text',text}]});
export const completed=(output,extra={})=>event({type:'response.completed',
  response:{status:'completed',output,...extra}});
export const user=content=>({role:'user',content});
export const call=id=>({id:'item-'+id,type:'function_call',name:'read_file',arguments:'{"path":"input.txt"}',call_id:id});
export const result=(id,output)=>({type:'function_call_output',call_id:id,output});
export const unavailable=(headers={})=>Response.json({error:{code:'billing_service_error'}},{status:503,headers});

export async function candidate(ctx,prompt,fault='none',effort='high'){
  const {clock,api,int,tag}=ctx;
  const launch={model:'sim',effort,confirmedPrompt:prompt,search:false,access:''};
  const input=[user(fault==='lost'?prompt.slice(0,-1):prompt)];
  const data={stream:true,model:fault==='model'?'wrong':'sim',input,reasoning:{effort:fault==='downgrade'?'low':effort}};
  const ops=[];
  let allowed=true;
  const box={async ask(arg){
    ops.push(arg.op);
    clock.advance(int(1,400));
    if(arg.op==='prepare')return {opened:true};
    if(arg.op==='discard')return {};
    if(fault==='timeout'){clock.advance(20001);return {}}
    if(fault==='disconnect')return {disconnected:true};
    if(fault==='takeover')allowed=false;
    if(fault==='tool')return {events:[{tool:'write_file'}]};
    if(fault==='background')data.background=true;
    return {request:encode(data),terminal:Buffer.from(tag).toString('base64')};
  }};
  const prepared=api.prepareSession(box,launch,{rows:int(10,100),cols:int(70,240)},()=>allowed,clock.now);
  if(fault==='none'){
    const p=await prepared;
    assert.deepEqual(api.payload(p.request),data);
    assert.equal(p.display.toString(),tag);
    assert.deepEqual(ops,['prepare','probe']);
    return p;
  }
  await assert.rejects(prepared,/未就绪|超时|不一致|未送达/);
  assert.deepEqual(ops,['prepare','probe','discard']);
}
