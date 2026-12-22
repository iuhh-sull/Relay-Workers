import {test} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';

// All clocks, gateways and file receipts are synthetic. Never read real profiles.
globalThis.fetch=async()=>{throw Error('离线测试禁止网络请求')};
const mocks={
 policy:"export const clean=s=>s,state='test/DEV-01';export class WorkerError extends Error{};export function fail(s){throw new WorkerError(s)}"+
  "export const config={providers:{alt:{backend:'codex'}}},textFile=clean,safeName=clean,checkText=clean,jobInput={parse:clean},reason=String;"+
  "export const save=(_id,_before,after)=>({count:after.size});",
 state:"export function note(r,s){r.activity.push(s)};export const access=()=>true,cancelled=()=>false,read=()=>{},snapshot=()=>{};"+
  "export function create(){throw Error('unexpected handoff')}",
 gateway:"export {counters as metric} from './src/providers/client.ts';",
 scheduler:"export const withAdmission=(_tasks,register)=>register()"
};
const bundle=await build({
 stdin:{resolveDir:process.cwd(),contents:['limits','relay','handoff','providers/client','transport/retry','transport/circuit','transport/sse','transport/sdk']
  .map(name=>'export * from "./src/'+name+'.ts"').join('\n')},
 write:false,bundle:true,platform:'node',format:'esm',
 define:{'import.meta.url':JSON.stringify(import.meta.url)},
 plugins:[{name:'isolate',setup(b){
  b.onResolve({filter:/\/task-policy\.js$/},()=>({path:'policy',namespace:'isolate'}));
  b.onResolve({filter:/\/(?:policy|state|gateway|scheduler)\.js$/},a=>({path:a.path.split('/').at(-1).slice(0,-3),namespace:'isolate'}));
  b.onLoad({filter:/.*/,namespace:'isolate'},a=>({contents:mocks[a.path],resolveDir:process.cwd()}))
 }}]
});
const {classify,readEvents,openResponse,recover,CircuitRequest,MemoryCircuits,interactiveRelay,Failure,ProviderLimit,checkpoint,counters,sdkFetch}=await import(
 'data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
function clock(){
 let now=Date.UTC(2026,10,2);
 const waits=[];
 return {now:()=>now,waits,random:()=>0,circuits:new MemoryCircuits(),
  sleep:async(ms,signal)=>{signal.throwIfAborted();waits.push(ms);now+=ms}}
}
const event=body=>'data: '+JSON.stringify(body)+'\n\n';
const complete=()=>new Response(event({type:'response.completed',response:{status:'completed',
 output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'ok'}]}]}}));
async function simulate(first){
 const timer=clock(),signal=new AbortController().signal,failures=[],usage=[];
 let attempts=0;
 const result=await recover({id:'sim',signal,clock:timer,onFailure:f=>failures.push(f)},async()=>{
  const response=await openResponse(async()=>++attempts===1?first:complete(),signal,timer);
  return readEvents(response,{signal,now:timer.now,usage:u=>{if(u)usage.push(u)}})
 }).catch(error=>error);
 return {attempts,result,failures,usage,waits:timer.waits}
}
test('空流仍遵循禁止重试和毫秒等待，HTTP 200 的错误不重发',async()=>{
 const refused=await simulate(new Response(null,{headers:{'x-should-retry':'false'}}));
 assert.equal(refused.attempts,1);
 assert.equal(refused.result.forbidden,true);
 const delayed=await simulate(new Response(null,{headers:{'retry-after-ms':'9030'}}));
 assert.deepEqual(delayed.waits,[9030]);
 assert.equal(delayed.result.response.status,'completed');
});
test('流式接口返回 JSON 或缺少类型的错误事件，保留错误分类和用量',async()=>{
 for(const [first,kind] of [
  [Response.json({error:{code:'insufficient_quota'}}),'quota'],
  [new Response(event({error:{code:'group_balance_insufficient'}})),'group'],
  [new Response('event: error\n'+event({code:'billing_service_error',retryable:false})),'billing'],
  [new Response('event: error\n'+event({error:{code:'insufficient_quota'}})),'quota'],
  [new Response('event: response.cancelled\n'+event({response:{}})),'interrupted'],
  [new Response(event({type:'response.failed',response:{status_code:403,error:{code:'billing_service_error'}}})),'auth']
 ]){
  const {attempts,result}=await simulate(first);
  assert.equal(attempts,1,kind);
  assert.equal(result.category,kind);
 }
 const billing=await simulate(Response.json({status:'failed',error:{code:'billing_service_error',retry_after:9},usage:{total_tokens:7}}));
 assert.equal(billing.failures[0].category,'billing');
 assert.deepEqual(billing.waits,[9000]);
 assert.deepEqual(billing.usage,[{total_tokens:7}]);
 assert.equal(billing.result.response.status,'completed');
 // An unframed JSON success must never be committed to the CLI as a real stream.
 const invalid=await simulate(Response.json({type:'response.completed',response:{status:'completed',output:[]}}));
 assert.equal(invalid.failures[0].category,'stream');
});
test('分组额度、账户额度、计费暂不可用分开诊断，只读取协议错误',()=>{
 for(const code of ['group_insufficient_balance','insufficient_group_quota','group_quota_exhausted']){
  const error=classify(503,{error:{code}});
  assert.deepEqual([error.category,error.transient],['group',false],code);
 }
 assert.equal(classify(503,{error:{type:'invalid_request_error',code:'billing_service_error'}}).category,'billing');
 assert.equal(classify(503,{error:{code:'billing_service_error',message:'insufficient balance'}}).category,'quota');
 assert.equal(classify(503,{error:{code:'billing_service_error'},output:[{text:'group quota exhausted'}]}).category,'billing');
});
test('分组额度不足单独保存未完成工作，不清零整站、不延长渠道冷却、不生成接力',async()=>{
 const provider='isolated',meter=counters(provider,17);
 meter.cooldown=800;
 const r={id:'local',provider,activity:[],job:{fallback:true,approved_providers:[provider,'alt']}};
 let collects=0;
 const box={collect:async()=>{collects++;return new Map([['work.txt',Buffer.from('saved')]])}};
 await checkpoint(r,classify(503,{error:{code:'group_insufficient_balance'}}).limit(),box,new Map(),[]);
 assert.deepEqual(r.limit,{kind:'quota',retry_after:60,scope:'group'});
 assert.equal(r.transfer_error,undefined);assert.equal(collects,1);assert.equal(r.result.count,1);assert.equal(r.result.partial,true);
 assert.equal(r.handoff,undefined);assert.equal(r.transfer_error,undefined);
 assert.equal(meter.remaining,17);assert.equal(meter.cooldown,800);
 r.job.fallback=false;
 await checkpoint(r,new ProviderLimit('quota',20),box,new Map(),[]);
 assert.equal(r.limit.scope,'account');
 assert.equal(meter.remaining,0);assert.ok(meter.cooldown>800);
});
test('明确禁止重试的协议标志优先于临时错误和等待头',async()=>{
 for(const flags of [{should_retry:'False'},{retryable:0},{retry:'no'},{do_not_retry:'true'}]){
  const {attempts,result,waits}=await simulate(Response.json({error:{code:'billing_service_error',...flags}},
   {status:503,headers:{'retry-after':'80'}}));
  assert.equal(attempts,1,JSON.stringify(flags));
  assert.equal(result.forbidden,true);
  assert.deepEqual(waits,[]);
 }
 assert.equal(classify(503,{error:{retry_after:0,retryable:true,do_not_retry:false}}).forbidden,false);
});
test('交互终端在站点禁止重发后保留预览，无手动重试标记，真实配额仍可保存现场',async()=>{
 for(const code of ['rate_limit_exceeded','billing_service_error','insufficient_quota']){
  const r={provider:'sim',model:'sim',status:'running',activity:[],meter:{turns:0,used:0,tools:0},
   job:{workspace:'text',network:'disabled',classification:'public',tools:[],task:'offline'}};
  const response=event({type:'response.output_text.delta',delta:'部分文字'})+
   event({type:'error',code,retryable:false});
  const frames=[],timer=clock();
  const relay=interactiveRelay(r,{apiKey:'synthetic-only-01',baseURL:'https://sim.invalid/v1'},new AbortController().signal,
   {clock:timer,request:async()=>new Response(response)});
  const req={body:Buffer.from(JSON.stringify({model:'sim',stream:true,store:false,input:[]})).toString('base64')};
  await assert.rejects(relay(req,s=>frames.push(s)),e=>code==='insufficient_quota'?
    e instanceof ProviderLimit&&e.kind==='quota':e instanceof Failure&&e.forbidden);
  assert.equal(r.meter.attempts,1);
  assert.equal(r.partial_text,'部分文字');
  assert.ok(frames.every(text=>text.startsWith(':')));
  assert.deepEqual(timer.waits,[]);
 }
});
test('模型容量冷却不写入渠道级等待时间，其他模型仍能运行',async()=>{
 const timer=clock(),signal=new AbortController().signal,channel=[];
 let attempts=0;
 await assert.rejects(recover({id:'sim',model:'one',clock:timer,signal,
  canReplay:()=>attempts<3,onFailure:(_,until)=>channel.push(until)},async()=>{
   attempts++;throw classify(503,{error:{code:'model_capacity_exceeded'}})
  }),{category:'capacity'});
 assert.deepEqual(channel,[0,0,0]);
 const run=model=>recover({id:'sim',model,clock:timer,signal},async()=>true);
 assert.ok(await run('two'));
 assert.deepEqual(timer.waits,[2000,4000]);
 assert.ok(await run('one'));
 assert.deepEqual(timer.waits,[2000,4000,30000]);
});
test('无状态码的服务器过载在同站跨模型等待，外站独立，SSE 不改写 HTTP 结果',async()=>{
 const timer=clock(),signal=new AbortController().signal,channel=[],timing=[];
 const request=(id,model,fn)=>recover({id,model,clock:timer,signal,traffic:{kind:'responses',estimate:1},
  canReplay:()=>false,onFailure:(_,until)=>channel.push(until),timing:x=>timing.push(x)},fn);
 const start=timer.now();
 const busy=async(_,observer)=>{
  const response=await openResponse(async()=>new Response('event: error\ndata: Our servers are currently overloaded.\n\n',
   {headers:{'retry-after':'8','content-type':'text/event-stream'}}),signal,timer,undefined,observer);
  return readEvents(response,{signal,now:timer.now});
 };
 await assert.rejects(request('sim','one',busy),{category:'site',transient:true,status:0});
 assert.deepEqual(channel,[start+8000]);
 assert.equal(timing[0].status,200);
 assert.equal(timing[0].retry_after_ms,8000);
 assert.equal(timing[0].category,'site');
 await request('other','two',async()=>true);
 assert.deepEqual(timer.waits,[]);
 await request('sim','two',async()=>true);
 assert.deepEqual(timer.waits,[8000]);
 assert.equal(timing[2].wait_ms,8000);
});
test('SDK 服务过载只重试可重发的请求，后台或要求存储时只发送一次',async()=>{
 const baseURL='https://sim.invalid/v1';
 for(const [store,background,stream,replay] of [
  [false,false,true,true],[false,false,false,true],[true,false,true,false],[false,true,false,false]
 ]){
  const timer=clock(),attempts=[];
  const transport=sdkFetch({id:'sdk-overload',baseURL,clock:timer,request:async(_,opts)=>{
   attempts.push(opts.body);
   if(attempts.length===1){
    const error={message:'Our servers are currently overloaded. Please try again later.'};
    return stream?new Response('event: error\n'+event(error)):Response.json({error});
   }
   return stream?complete():Response.json({status:'completed',output:[
    {type:'message',role:'assistant',content:[{type:'output_text',text:'ok'}]}]});
  }});
  const request=transport(baseURL+'/responses',{body:JSON.stringify({model:'sim',input:'offline',store,background,stream})});
  if(replay){
   assert.equal((await request).status,200);
   assert.deepEqual(attempts,[attempts[0],attempts[0]]);
   assert.deepEqual(timer.waits,[2000]);
  }else{
   await assert.rejects(request,{category:'site'});
   assert.equal(attempts.length,1);
   assert.deepEqual(timer.waits,[]);
  }
 }
});
test('目录查询和非流式请求识别显式错误事件及禁止重试',async()=>{
 const baseURL='https://sim.invalid/v1';
 for(const endpoint of ['models','responses']){
  let attempts=0;
  const transport=sdkFetch({id:'sdk',baseURL,clock:clock(),request:async()=>{
   attempts++;
   return Response.json({type:'error',code:'billing_service_error',retryable:false})
  }});
  await assert.rejects(transport(baseURL+'/'+endpoint,{body:JSON.stringify({model:'sim',input:'task',store:false})}),
   {category:'billing',forbidden:true});
  assert.equal(attempts,1);
 }
});
test('较早的并发请求成功时不会清除其他助手刚开启的共享冷却',async()=>{
 const timer=clock(),id='parallel',baseURL='https://sim.invalid/v1';
 const first=Promise.withResolvers();
 const transport=sdkFetch({id,baseURL,clock:timer,request:async()=>first.promise});
 const ok=transport(baseURL+'/models');
 const trouble=sdkFetch({id,baseURL,clock:timer,request:async()=>Response.json(
  {error:{code:'billing_service_error',retryable:false}},{status:503})});
 for(let i=0;i<3;i++)await assert.rejects(trouble(baseURL+'/models'),{category:'billing'});
 const until=timer.now()+30000;
 assert.equal(counters(id).cooldown,until);
 first.resolve(Response.json({data:[]}));
 await ok;
 assert.equal(counters(id).cooldown,until);
});
test('冷却中只有一条恢复请求，取消和迟到的回执不会冲掉新租约',()=>{
 const store=new MemoryCircuits();
 const [a,b,c,d]=Array.from({length:4},()=>new CircuitRequest(store,'sim'));
 const now=100000;
 for(const req of [a,b,c,d])assert.equal(req.enter(now),0);
 for(const req of [a,b,c])req.finish(now,'temporary');
 assert.equal(a.enter(now),now+30000);
 assert.equal(c.enter(now+30000),0);
 assert.ok(a.enter(now+30000)>now+30000);
 c.finish(now+30000,'aborted');
 assert.equal(a.enter(now+30000),0);
 d.finish(now+30000,'success');
 assert.ok(b.enter(now+30000)>now+30000);
 assert.equal(a.finish(now+30000,'temporary'),now+90000);
 assert.equal(b.enter(now+31000),now+90000);
});
