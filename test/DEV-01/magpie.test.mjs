import {test} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {setTimeout as delay} from 'node:timers/promises';

// Real coordinator and RPC checks. Only job persistence and plugin I/O are synthetic.
const bundle=await build({stdin:{resolveDir:process.cwd(),contents:`
 export * from './src/providers/magpie.ts';
 export * from './src/context/coordinator.ts';
 export * from './src/context/index.ts';
 export {seed} from './src/state.js';
`},platform:'node',write:false,bundle:true,format:'esm',plugins:[{name:'offline',setup(b){
 b.onResolve({filter:/\/state\.js$/},()=>({path:'state',namespace:'fixture'}));
 b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:`
  let snapshot;
  export function seed(r){snapshot=structuredClone(r)}
  export function read(){return structuredClone(snapshot)}
  export function messages(){return snapshot.queue??[]}
  export function checkpointJob(){return {id:'snapshot',event:snapshot.event}}
  export function persist(r){r.event++;seed(r)}
 `}))
}}]});
const api=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const {MagpieAdapter,selectCompactor,compactJob,TurnLimitCache,parseTurnFeedback}=api;
const usage={input_tokens:10,output_tokens:2,input_tokens_details:{cached_tokens:4},total_tokens:12};
function fixture(overrides={}){
 const host=new AbortController(),plugin=new AbortController(),calls=[];
 const ack=Promise.withResolvers();
 let send,close,off=0;
 const connection={
  request(method,params,signal){calls.push({method,params,signal});return ack.promise},
  subscribe(onEvent,onClose){send=onEvent;close=onClose;return ()=>{off++}}
 };
 const binding={threadId:'t',generation:4,enabled:true,version:'0.2.2',signal:plugin.signal,connection,...overrides};
 const adapter=new MagpieAdapter(binding);
 const native={async compact(){throw Error('unexpected fallback')}};
 const o={threadId:'t',generation:4,signal:host.signal,allowed:()=>true,verify:async()=>true,timeoutMs:2000};
 function complete(generation=4,id='turn',status='completed',cost=usage){
  const event=(method,params)=>send({method,params:{threadId:'t',generation,...params}});
  event('turn/started',{turn:{id}});
  event('item/completed',{turnId:id,item:{type:'contextCompaction',id:'item'}});
  event('turn/completed',{turn:{id,status,usage:cost}})
 }
 return {native,adapter,binding,host,plugin,calls,ack,o,complete,close:()=>close(),off:()=>off}
}
const record=()=>({id:'job',provider:'sim',model:'m',revision:1,status:'running',
 job:{task:'fake',tools:[],token_budget:200},meter:{used:7,tools:3,turns:8,attempts:10},
 interactions:91,generation:4,event:1,context:{window:91,configVersion:2}});
test('缺失、禁用、版本不符和卸载时只选原生连接',()=>{
 const native=fixture().native;
 assert.equal(selectCompactor(native).server,native);
 for(const values of [{enabled:false},{version:'0.2.1'},{version:'0.2.3'},{generation:-1},{connection:null}]){
  const f=fixture(values);
  assert.equal(selectCompactor(native,f.adapter).server,native);assert.equal(f.calls.length,0)
 }
 const f=fixture();
 assert.equal(selectCompactor(native,f.adapter).engine,'magpie');
 f.plugin.abort();assert.equal(selectCompactor(native,f.adapter).engine,'app-server')
});
test('完成通知早于 RPC 受理，只在历史验证后原子提交一次，计入真实费用',async()=>{
 const f=fixture(),r=record();api.seed(r);
 const verify=Promise.withResolvers();
 const opts={...f.o,...selectCompactor(f.native,f.adapter),verify:()=>verify.promise};
 const task=compactJob(r,opts);
 assert.equal(await compactJob(r,opts),'blocked');
 assert.equal(f.calls.length,1);assert.equal(f.calls[0].method,'thread/compact/start');
 assert.deepEqual(f.calls[0].params,{threadId:'t'});
 f.complete(3,'old');f.complete();
 assert.equal(r.context.compact.state,'running');
 f.ack.resolve({});await delay(0);
 assert.equal(r.meter.used,7);assert.equal(r.context.historyVersion,undefined);
 verify.resolve(true);
 assert.equal(await task,'compacted');
 assert.equal(await compactJob(r,opts),'blocked');
 assert.equal(r.context.compact.engine,'magpie');
 assert.equal(r.context.compact.receipt.turnId,'turn');
 assert.deepEqual(r.meter,{turns:9,attempts:11,used:19,input:10,output:2,cached:4,tools:3,compactions:1});
 assert.equal(r.interactions,91);assert.equal(r.context.window,0);assert.equal(f.off(),1)
});
test('只受理无完成、旧世代通知、超时、退出、取消和校验失败均不交付',async()=>{
 for(const failure of ['ack','stale','closed','uninstalled','cancelled','verify','denied','wrong-reply','failed','changed']){
  const f=fixture();
  const task=f.adapter.compact({...f.o,timeoutMs:20,verify:async()=>failure!=='verify'});
  const pending=assert.rejects(task);
  f.ack.resolve(failure==='denied'?{accepted:false}:failure==='wrong-reply'?{threadId:'foreign'}:{});
  if(failure==='closed')f.close();
  else if(failure==='uninstalled')f.plugin.abort();
  else if(failure==='cancelled')f.host.abort();
  else if(failure==='stale')f.complete(2);
  else if(failure==='changed'){f.binding.generation++;f.complete()}
  else if(failure!=='ack')f.complete(4,'current',failure==='failed'?'failed':'completed');
  const keep=setTimeout(()=>{},200);
  try{await pending}finally{clearTimeout(keep)}
  assert.equal(f.off(),1);assert.equal(f.calls.length,1);assert.equal(f.adapter.available,false)
 }
});
test('插件退出后的同一检查点不再触发，交接保留费用和站点',async()=>{
 const f=fixture(),r=record();api.seed(r);
 const run=()=>compactJob(r,{...f.o,...selectCompactor(f.native,f.adapter)});
 const task=run();f.plugin.abort();
 assert.equal(await task,'handoff');
 assert.equal(await run(),'blocked');assert.equal(f.calls.length,1);
 api.completeRollover(r);
 assert.equal(api.shouldRollover(r),false);
 assert.equal(r.provider,'sim');assert.equal(r.meter.used,7);
 assert.equal(r.meter.turns,9);assert.equal(r.meter.handoffs,1)
});
test('可信反馈区分模型轮数与用户轮数，排除自述、模糊数、冲突及非正数',()=>{
 const valid={code:'session_turn_limit_exceeded',message:'模型已回复 81 轮，上限为 80 轮'};
 assert.deepEqual(parseTurnFeedback({error:valid}),{metric:'model',limit:80});
 assert.deepEqual(parseTurnFeedback({response:{error:{code:'invalid_request_error',message:'maximum of 95 model turns'}}}),{metric:'model',limit:95});
 assert.deepEqual(parseTurnFeedback({type:'error',code:'user_turn_limit_exceeded',turn_limit:'12'}),{metric:'user',limit:12});
 for(const payload of [valid,{output:[{message:valid.message}]},{error:{...valid,code:'rate_limit_exceeded'}},
  {error:{...valid,limit:100}},{error:{...valid,message:'已回复 87 轮'}},
  {error:{...valid,message:'已回复 87 轮，上限为 86 轮，限制 84 轮'}},
  {error:{code:'model_turn_limit_exceeded',max_model_turns:0}},
  {error:{code:'model_turn_limit_exceeded',max_model_turns:1.2}}]){
  assert.equal(parseTurnFeedback(payload),undefined)
 }
});
test('站点、模型、助手、配置和指标各自独立。低上限优先，过期后允许上调',()=>{
 let time=100;
 const r=record(),cache=new TurnLimitCache(()=>time);
 const put=n=>cache.observe(r,{error:{code:'model_turn_limit_exceeded',max_model_turns:n}});
 assert.equal(cache.get(r),undefined);assert.ok(put(105));time++;put(100);time++;put(110);
 assert.equal(cache.get(r),100);
 for(const change of [{provider:'other'},{model:'x'},{assistant_id:'a'},{context:{configVersion:3}}])
  assert.equal(cache.get({...r,...change}),undefined);
 cache.observe(r,{error:{code:'session_turn_limit_exceeded',max_turns:8}});
 assert.equal(cache.get(r,'user'),8);assert.equal(cache.get(r),100);
 time=101+api.MAGPIE_TURN_LIMIT_TTL;
 assert.equal(cache.get(r),undefined);put(115);assert.equal(cache.get(r),115);
 time=0;assert.equal(cache.get(r),undefined)
});

test('压缩和交互独立记账，历史验证器不能改写用量，未报告用量保持未知',async()=>{
 const f=fixture(),r=record();api.seed(r);
 const o={...f.o,...selectCompactor(f.native,f.adapter),verify:async c=>{
  if(c.usage)c.usage.total_tokens=0;
  return true
 }};
 const task=compactJob(r,o);f.ack.resolve({});f.complete();
 assert.equal(await task,'compacted');assert.equal(r.meter.used,19);
 r.interactions++;api.seed(r);
 const next=compactJob(r,o);
 f.complete(4,'turn');f.complete(4,'second','completed',null);
 assert.equal(await next,'compacted');assert.equal(r.context.compact.receipt.turnId,'second');
 assert.equal(r.meter.used,19);assert.equal(r.meter.turns,10);assert.equal(r.interactions,92);
 r.interactions++;r.job.token_budget=19;api.seed(r);
 assert.equal(await compactJob(r,o),'blocked');assert.equal(f.calls.length,2)
});
