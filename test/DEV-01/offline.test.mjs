import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {build} from 'esbuild';

// Use the real SDK, relay, privacy scanner and protocol code. Replace only app config
// and the job writer. No installed plugin, HTTP server or real user data involved.
globalThis.fetch=async()=>{throw Error('unexpected network')};
const bundle=await build({
 stdin:{resolveDir:process.cwd(),contents:[
  'src/relay','src/gateway','src/limits','src/providers/turn-limits','src/context/index','src/transport/circuit','src/providers/effort','src/providers/output','src/transport/retry','src/transport/sdk','src/transport/buffer'
 ].map(name=>'export * from "./'+name+'.ts"').join('\n')},
 write:false,bundle:true,platform:'node',format:'esm',
 define:{'import.meta.url':JSON.stringify(import.meta.url)},
 plugins:[{name:'local',setup(b){
  b.onResolve({filter:/^openai$/},()=>({path:import.meta.resolve('openai'),external:true}));
  b.onResolve({filter:/\/((?:task-)?policy|state)\.js$/},a=>({path:a.path.endsWith('/state.js')?'state.js':'policy.js',namespace:'local'}));
  b.onLoad({filter:/.*/,namespace:'local'},a=>({resolveDir:process.cwd(),contents:a.path.endsWith('state.js')?
   'export function note(r,s){r.activity.push(s);r.persist?.(s)}':
   `export const root='',state='test/DEV-01',config={providers:{sim:{baseURL:'https://sim.invalid/v1',remaining:9}}};
    export {checkText} from './src/permissions/material.ts';
    export class WorkerError extends Error{}
    export const fail=s=>{throw new WorkerError(s)},clean=s=>s;`}))
 }}]
});
const api=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const {interactiveRelay,StreamInterrupted,FrameBuffer,observeSdk,ProviderLimit,MemoryCircuits,SqliteCircuits,CircuitRequest,
 classify,detectLimit,retryDelay,clientFor,catalog,metric,checkEffort,errCode}=api;
const epoch=Date.UTC(2026,0,3);
test('HTTP errors keep retry directives and usage through the last byte and stop on ambiguous JSON',async()=>{
 const options={status:503,headers:{'Retry-After':'7','Content-Type':'application/json'}};
 const payload=JSON.stringify({error:{retryable:false,retry_after:19},usage:{total_tokens:3}});
 const max=16*1024*1024;
 for(const n of [32767,32768,32769,max]){
  const reports=[];
  const body=new ReadableStream({start(c){
   c.enqueue(Buffer.alloc(n-Buffer.byteLength(payload),32));c.enqueue(Buffer.from(payload));c.close()
  }});
  const e=await api.httpFailure(new Response(body,options),epoch,obj=>reports.push(obj.usage));
  assert.equal(e.forbidden,true);
  assert.equal(e.retryMs,19000);
  assert.deepEqual(reports,[{total_tokens:3}]);
 }
 let cancelled=0;
 const huge=new ReadableStream({start(c){c.enqueue(Buffer.alloc(max+1,32))},cancel(){cancelled++}});
 const broken=new ReadableStream({start(c){c.enqueue(Buffer.from(payload))},pull(c){c.error(Error('cut'))}});
 for(const body of [huge,broken,payload.slice(0,-1)]){
  const e=await api.httpFailure(new Response(body,options),epoch,()=>assert.fail('partial usage'));
  assert.equal(e.forbidden,true);
  assert.equal(e.retryMs,7000);
  assert.doesNotMatch(e.message,/total_tokens|cut/);
 }
 assert.equal(cancelled,1);
 const bom=await api.httpFailure(new Response('\uFEFF'+payload,options),epoch);
 assert.equal(bom.forbidden,true);
 assert.equal(bom.retryMs,19000);
 const plain=await api.httpFailure(new Response('service unavailable',{status:503}),epoch);
 assert.equal(plain.transient,true);
 assert.equal(plain.forbidden,false);
 const abort=new AbortController();
 const stalled=new Response(new ReadableStream({cancel(){cancelled++}}),options);
 const pending=api.openResponse(async()=>stalled,abort.signal,{now:()=>epoch});
 await new Promise(resolve=>setImmediate(resolve));
 abort.abort();
 await assert.rejects(pending,{name:'AbortError'});
 assert.equal(cancelled,2);
});
const key='synthetic-only-0001';
const fakeClock=()=>{
 let time=epoch;
 const waits=[];
 return {now:()=>time,waits,sleep:async(ms,signal)=>{signal.throwIfAborted();waits.push(ms);time+=ms},
  random:()=>0,circuits:new MemoryCircuits()}
};
const pack=x=>({body:Buffer.from(JSON.stringify({model:'sim',stream:true,store:false,input:[],...x})).toString('base64'),headers:{}});
const event=x=>'data: '+JSON.stringify(x)+'\r\n\r\n';
const delta=text=>event({type:'response.output_text.delta',delta:text});
const message=text=>({type:'message',role:'assistant',content:[{type:'output_text',text}]});
const done=(output=[message('ok')],extra={})=>event({type:'response.completed',response:{status:'completed',output,...extra}});
const http=(status=503,code='billing_service_error',headers={})=>Response.json({error:{code}},{status,headers});
const good=()=>new Response(done());
function fixture(request,job={},hooks={}){
 const clock=fakeClock(),ctrl=new AbortController(),frames=[],previews=[],commits=[],sent=[];
 const r={provider:'sim',model:'sim',status:'running',activity:[],meter:{turns:0,used:0,tools:0},
  job:{workspace:'text',network:'disabled',classification:'public',tools:[],task:'offline',...job}};
 const client={apiKey:key,baseURL:'https://sim.invalid/v1'};
 const send=interactiveRelay(r,client,ctrl.signal,{clock,request:async(url,init)=>{
  sent.push({url,body:init.body.toString(),headers:[...init.headers]});
  return request(sent.length,init)
 },preview:s=>previews.push(s),committed:(i,o)=>commits.push([i,o]),...hooks});
 return {clock,r,frames,previews,commits,ctrl,sent,send,run:x=>send(pack(x),s=>frames.push(s))}
}
test('HTTP 与 SSE 协议错误分类，禁止从模型正文推断额度',()=>{
 for(const [status,code,kind,temporary] of [
  [503,'billing_service_error','billing',true],[503,'group_balance_insufficient','group',false],
  [429,'insufficient_quota','quota',false],[503,'no_available_accounts','upstream',true],
  [503,'model_capacity_exceeded','capacity',true],[429,'concurrency_limit','concurrency',true],
  [429,'rate_limit_exceeded','rate',true],[503,'model_not_found','model',false],
  [401,'billing_service_error','auth',false],[403,'insufficient_quota','auth',false],
  [503,'client_not_allowed','client',false],[400,'invalid_request_error','config',false],
  [0,'stream_interrupted','stream',true],[0,'context_length_exceeded','length',false]
 ]){
  const f=classify(status,{response:{error:{code}}});
  assert.deepEqual([f.category,f.transient],[kind,temporary],code)
 }
 assert.equal(classify(503,{error:{message:'Billing service temporarily unavailable. Please retry later.'}}).category,'billing');
 assert.equal(detectLimit(200,{output:[message('insufficient_quota')]}),undefined);
 assert.equal(detectLimit(429,{error:{code:'insufficient_quota'}}).kind,'quota');
 assert.equal(retryDelay('4.25',epoch),4250);
 assert.equal(retryDelay('500ms',epoch),500);
 assert.equal(retryDelay(new Date(epoch+81000).toUTCString(),epoch),81000);
 assert.equal(retryDelay(new Date(epoch-500).toUTCString(),epoch),0)
});
test('标题、工具之后同站冻结重试，计量和提交边界',async()=>{
 const f=fixture(n=>n===1?new Response(done([message('{"title":"title"}')])):n===2?
  http(503,'billing_service_error',{'retry-after':new Date(epoch+7000).toUTCString()}):
  new Response(delta('回答')+done([message('回答')],{usage:{input_tokens:13,input_tokens_details:{cached_tokens:4},output_tokens:2,total_tokens:15}})));
 f.r.meter.tools=3;
 await f.run({instructions:'generate a title'});
 assert.equal(f.commits.length,0);
 const input=[{type:'function_call_output',call_id:'abc',output:'frozen result'}];
 await f.run({input});
 assert.deepEqual(f.sent[1],f.sent[2]);
 assert.deepEqual(f.clock.waits,[7000]);
 assert.deepEqual(f.commits,[[input,[message('回答')]]]);
 assert.equal(f.r.summary,'回答');
 assert.deepEqual(f.previews,['回答','']);
 assert.equal(f.r.retry,undefined);
 assert.equal(f.r.interactions,undefined);
 const m=f.r.meter;
 assert.deepEqual([m.attempts,m.retries,m.turns,m.titles,m.input,m.output,m.cached,m.used,m.effort],[3,1,1,1,13,2,4,15,undefined])
});
test('重试耗尽暂停，冷却优先；首次失败不覆盖上一轮结果',async()=>{
 const f=fixture(()=>http());
 f.r.result={answer:'previous'};f.r.status='answered';
 f.clock.random=()=>1;
 await assert.rejects(f.run(),e=>e instanceof StreamInterrupted&&/计费服务/.test(e.message));
 assert.equal(f.sent.length,6);
 assert.deepEqual(f.clock.waits,[2500,5000,30000,60000,120000]);
 assert.equal(f.r.previous.result.answer,'previous');
 assert.equal(f.commits.length,0);
 assert.ok(f.frames.every(s=>s.startsWith(':')))
});
test('禁止重试、认证、模型、明确额度、取消、预算、站方毫秒',async()=>{
 for(const response of [http(403),http(503,'model_not_found'),http(503,'billing_service_error',{'x-should-retry':'false'}),
   Response.json({error:{retryable:false}},{status:500})]){
  const f=fixture(()=>response);
  await assert.rejects(f.run());assert.equal(f.sent.length,1)
 }
 const quota=fixture(()=>http(429,'insufficient_quota'));
 await assert.rejects(quota.run(),ProviderLimit);
 const f=fixture(()=>http());f.clock.sleep=async()=>f.ctrl.abort();
 await assert.rejects(f.run(),{name:'AbortError'});assert.equal(f.sent.length,1);assert.equal(f.r.retry,undefined);
 const g=fixture(()=>http(),{},{deadline:epoch+100});
 await assert.rejects(g.run(),/时限/);assert.equal(g.sent.length,1);
 const h=fixture(n=>n===1?http(429,'rate_limit_exceeded',{'retry-after-ms':'3999'}):good(),{max_turns:1});
 await h.run();assert.deepEqual(h.clock.waits,[3999]);await h.run();
 assert.equal(h.commits.length,2);assert.match(h.r.activity.join(''),/提醒值/);
 const b=fixture(n=>n===1?new Response(event({type:'response.failed',response:{usage:{total_tokens:5}}})):good(),{token_budget:5});
 await b.run();assert.equal(b.sent.length,2);assert.equal(b.r.meter.used,5);
 assert.match(b.r.activity.join(''),/提醒值/);
});
test('跨连接 SQLite 冷却单租约、原等待优先、逐级恢复、旧尝试隔离',()=>{
 const dir=fs.mkdtempSync('test/DEV-01/circuit-');
 const a=new SqliteCircuits(dir),b=new SqliteCircuits(dir);
 try{
  let now=epoch;
  const one=new CircuitRequest(a,'sim'),other=new CircuitRequest(b,'sim'),late=new CircuitRequest(b,'sim');
  assert.equal(late.enter(now),0);
  for(const ms of [0,0,30000,60000,120000,240000,300000,300000]){
   assert.equal(one.enter(now),0);
   const until=one.finish(now,'temporary');
   if(ms){
    assert.equal(other.enter(now),until);
    late.finish(now,'success');
    now+=ms;
    assert.ok(other.enter(now)>now)
   }
  }
  assert.equal(new CircuitRequest(b,'other').enter(now),0);
  for(let i=0;i<5;i++){
   assert.equal(one.enter(now),0);assert.ok(other.enter(now)>now);
   one.finish(now,'success')
  }
  assert.equal(one.enter(now),0);assert.equal(other.enter(now),0)
 }finally{a.close();b.close();fs.rmSync(dir,{recursive:true,force:true})}
});
test('断流、无码异常、丢尾、分块 UTF-8，预览重置且 CLI 只收成功轮',async()=>{
 for(const tail of ['',event({type:'error',message:'temporary'}),event({type:'response.failed',response:{error:{}}}),
  event({type:'error',code:'stream_interrupted'}),'data: {','data: [DONE]\n\n']){
  const f=fixture(n=>{
   if(n===1)return new Response(delta('失败轮'+key)+tail);
   const data=Buffer.from(delta('好')+done([message('好')]));
   return new Response(new ReadableStream({start(c){for(const x of data)c.enqueue(Uint8Array.of(x));c.close()}}))
  });
  await f.run();
  assert.equal(f.commits.length,1);assert.equal(f.r.summary,'好');
  assert.ok(f.previews[0].includes('失败轮'));assert.ok(!f.previews.join('').includes(key));
  assert.equal(f.frames.filter(s=>!s.startsWith(':')).length,1);
  assert.ok(!f.frames.join('').includes('失败轮'));assert.equal(f.r.meter.used,0)
 }
 const f=fixture(()=>new Response(delta('保留文本')));
 await assert.rejects(f.run(),e=>e instanceof StreamInterrupted&&e.partial==='保留文本');
 assert.equal(f.r.summary,undefined);assert.equal(f.commits.length,0)
});
test('输出上限、插话和内容策略终止均不重复请求',async()=>{
 for(const reason of ['max_output_tokens','user_interrupted','content_filter']){
  const f=fixture(()=>new Response(delta('partial')+event({type:'response.incomplete',response:{incomplete_details:{reason}}})));
  await assert.rejects(f.run(),e=>!(e instanceof StreamInterrupted));
  assert.equal(f.sent.length,1);assert.ok(f.frames.every(s=>s.startsWith(':')))
 }
});
const tool={type:'function_call',name:'read_file',call_id:'call_1',id:'it',arguments:'{"path":"a"}'};
const job={workspace:'isolated-copy',tools:['filesystem']};
const tools=[{type:'function',name:'read_file'}];
const item=it=>event({type:'response.output_item.done',item:it});
const overload='stream disconnected before completion: [Provider] Model service returned an error: '+
 'Original service message (sensitive details removed). Our servers are currently overloaded. Please try again later.';
test('无状态码的服务过载在同站临时等待，模型容量和禁止重试仍独立判定',()=>{
 for(const error of [overload,{message:overload},{code:'server_overloaded'},{message:'服务器过载，请稍后重试'}]){
  const f=classify(0,{type:'error',error});
  assert.deepEqual([f.category,f.transient,f.status,f.forbidden],['site',true,0,false]);
  assert.doesNotMatch(f.message,/Provider|HTTP|sensitive/);
 }
 assert.equal(classify(0,{error:{code:'model_capacity_exceeded',message:overload}}).category,'capacity');
 assert.equal(classify(0,{error:{message:'This model is currently overloaded.'}}).category,'capacity');
 assert.equal(classify(0,{error:{message:overload,do_not_retry:true}}).forbidden,true);
 assert.equal(classify(403,{error:{message:overload}}).category,'auth');
 assert.equal(classify(0,{error:{code:'insufficient_quota',message:overload}}).category,'quota');
});
test('流式过载不交付半成品工具调用，只发送原输入和已收回执，恢复后只提交一次',async()=>{
 const input=[{type:'function_call_output',call_id:'earlier',output:'already finished'}];
 const failedCall={...tool,name:'write_file',arguments:'{"path":"a","text":"uncommitted"}'};
 for(const failure of [
  event({type:'error',message:overload}),
  event({type:'response.failed',response:{status:'failed',error:{message:overload}}}),
  'event: error\n'+event({message:overload}),
  'event: error\ndata: '+overload+'\n\n'
 ]){
  const f=fixture(n=>n===1?new Response(item(failedCall)+failure,{headers:{'retry-after':'7'}}):good(),job);
  await f.run({input,tools:[{type:'function',name:'write_file'}]});
  assert.equal(f.sent.length,2);
  assert.deepEqual(f.sent[0],f.sent[1]);
  assert.deepEqual(f.clock.waits,[7000]);
  assert.deepEqual(f.r.timing.recent.map(x=>[x.status,x.outcome,x.category]),[[200,'failure','site'],[200,'complete',undefined]]);
  assert.deepEqual([f.r.meter.turns,f.r.meter.retries,f.r.meter.tools],[1,1,0]);
  assert.deepEqual(f.commits,[[input,[message('ok')]]]);
  assert.doesNotMatch(f.frames.join('')+JSON.stringify(f.r.timing),/uncommitted|overloaded|Provider/);
 }
});
test('纯文本 SSE error 明确禁止重试时立即停止，普通模型正文中的过载提示不触发重试',async()=>{
 const blocked=fixture(()=>new Response('event: error\ndata: '+overload+' Do not retry.\n\n'));
 await assert.rejects(blocked.run(),{forbidden:true,transient:true,category:'site'});
 assert.equal(blocked.sent.length,1);
 assert.deepEqual(blocked.commits,[]);
 const ok=fixture(()=>new Response(delta(overload)+done([message(overload)])));
 await ok.run();
 assert.equal(ok.sent.length,1);
 assert.equal(ok.r.summary,overload);
});
test('未完成、未授权、重复工具不执行，正文终帧优先于临时调用',async()=>{
 const text=fixture(()=>new Response(item(tool)+done()),job);
 await text.run({tools});assert.equal(text.r.summary,'ok');assert.equal(text.r.meter.tools,0);
 assert.doesNotMatch(text.frames.join(''),/call_1/);
 for(const s of [item(tool),item(tool)+done([{...tool,arguments:'{}'}]),
  done([{...tool,arguments:'{'}]),done([{...tool,name:'spawn_agent'}]),done([tool,tool]),
  done([{...tool,name:'not_declared'}])]){
  const f=fixture(()=>new Response(s),job);await assert.rejects(f.run({tools}));
  assert.ok(f.frames.every(s=>s.startsWith(':')));assert.equal(f.r.meter.tools,0);assert.equal(f.commits.length,0)
 }
 const f=fixture(n=>new Response(item(tool)+(n===1?'':done([tool]))),job);
 await f.run({tools});assert.equal(f.r.meter.tools,1);assert.equal(f.commits.length,1);assert.equal(f.sent.length,2)
});
test('提交、落盘失败及迟到响应不放行，不重试',async()=>{
 const h=fixture(good,{}, {committed(){throw Error('storage')}});
 await assert.rejects(h.run(),/storage/);
 const p=fixture(good);p.r.persist=s=>{if(s.includes('已校验'))throw Error('persist')};
 await assert.rejects(p.run(),/persist/);
 const g=fixture(()=>{g.r.generation=2;return good()});
 await assert.rejects(g.run(),/迟到/);
 for(const f of [h,p,g]){assert.equal(f.sent.length,1);assert.ok(f.frames.every(s=>s.startsWith(':')))}
});
test('CLI 强度与目录自定义值、上游冲突和未报告，clock/deadline',async()=>{
 for(const level of ['none','minimal','low','medium','high','xhigh','max','ultra','persistent'])checkEffort(level,level);
 assert.throws(()=>checkEffort('persistent','medium'),/降级/);
 assert.throws(()=>checkEffort('custom','custom'));
 checkEffort('custom','custom',['custom']);
 const f=fixture(()=>new Response(done([{type:'clock_call'},{type:'reasoning_deadline'},message('ok')])),{effort:'persistent'});
 await f.run({reasoning:{effort:'medium'}});assert.equal(f.sent.length,1);assert.equal(f.r.meter.sent_effort,'medium');
 assert.match(f.r.activity.join(''),/沿用本轮 CLI/);
 await f.run({reasoning:{effort:'persistent'}});assert.equal(f.r.meter.effort,undefined);assert.equal(f.r.meter.sent_effort,'persistent');
 const g=fixture(()=>new Response(done(undefined,{reasoning:{effort:'low'}})));
 await g.run({reasoning:{effort:'ultra'}});assert.equal(g.r.meter.effort_conflict,true);
 assert.equal(g.r.meter.effort,'low');assert.equal(g.commits.length,1)
});
test('真实 SDK 配合本地注入 fetch，目录 503、模型、RPM 和 SDK 断流',async()=>{
 const clock=fakeClock();let calls=0;
 const client=clientFor('sim',key,async url=>{
  calls++;
  if(calls===1)return http();
  if(String(url).endsWith('/models'))return Response.json({data:[{id:'sim',supported_reasoning_levels:['ultra',{effort:'persistent'},'custom']}]},{headers:{'x-ratelimit-remaining-requests':'0'}});
  if(calls===3)return new Response(delta('fail'));
  return new Response(done(),{headers:{'content-type':'text/event-stream'}})
 },clock);
 assert.deepEqual((await catalog(client))[0].efforts,['ultra','persistent','custom']);
 assert.equal(metric('sim').requestsRemaining,0);
 const stream=await client.responses.create({input:'offline',model:'sim',stream:true,store:false});
 const events=[];for await(const x of stream)events.push(x.type);
 assert.deepEqual(events,['response.completed']);assert.equal(calls,4);
 const bad=clientFor('sim',key,async()=>http(401),clock);
 await assert.rejects(catalog(bad),e=>errCode(e).includes('401'))
});

test('title 独立计数，同轮标题失败或成功都不占普通轮次',async()=>{
 const f=fixture(n=>n===1?http(503,'billing_service_error'):new Response(done([message('{"title":"task"}')])));
 await f.run({instructions:'Generate a conversation title'});
 assert.deepEqual([f.r.meter.turns,f.r.meter.titles,f.r.meter.attempts],[0,1,2]);
 assert.equal(f.commits.length,0);
 assert.equal(f.r.summary,undefined);
 const g=fixture(()=>http(),{max_turns:1});
 g.r.meter.turns=1;
 await assert.rejects(g.run({instructions:'Generate a conversation title'}),StreamInterrupted);
 assert.deepEqual([g.r.meter.turns,g.r.meter.titles,g.r.meter.attempts],[1,1,6])
});
test('权限核验完整工具身份、代码模式只放行明确隔离工具',async()=>{
 const permitted={type:'custom_tool_call',name:'exec',namespace:'functions',call_id:'mode-1',input:'text(await tools.mcp__box__run({"command":"true","seconds":5}))'};
 const denied=[
  {...permitted,input:'await tools.mcp__box__run({"command":"true"}) ; await tools.mcp__box__run({"command":"false"})'},
  {...permitted,input:'await tools.mcp__box__write_file({"path":"x","text":"x"})'},
  {...permitted,input:'await tools.exec_command({"cmd":"true"})'},
  {...permitted,name:'other'},
 ];
 const declared=[{type:'custom',name:'exec',namespace:'functions'}];
 const f=fixture(()=>new Response(done([permitted])),{workspace:'isolated-copy',tools:['shell']});
 await f.run({tools:declared});assert.equal(f.commits.length,1);
 for(const item of denied){
  const g=fixture(()=>new Response(done([item])),{workspace:'isolated-copy',role:'reviewer',tools:['filesystem']});
  await assert.rejects(g.run({tools:declared}));
  assert.ok(g.frames.every(x=>x.startsWith(':')))
 }
});
test('同渠道两个 SDK 客户端的并发尝试和用量彼此独立',async()=>{
 const clock=fakeClock(),calls=[];
 const c1=clientFor('sim',key,async(_url,init)=>{
  calls.push(init.body);
  return new Response(done([message('first')],{usage:{input_tokens:2,output_tokens:1,total_tokens:3}}),{headers:{'content-type':'text/event-stream'}})
 },clock);
 const c2=clientFor('sim',key,async(_url,init)=>{
  calls.push(init.body);
  return new Response(done([message('second')],{usage:{input_tokens:4,output_tokens:2,total_tokens:6}}),{headers:{'content-type':'text/event-stream'}})
 },clock);
 const seen1=[],seen2=[],usage1=[],usage2=[];
 const d1=observeSdk(c1,{attempt:(kind,n)=>seen1.push([kind,n]),usage:(kind,u)=>usage1.push([kind,u])});
 const d2=observeSdk(c2,{attempt:(kind,n)=>seen2.push([kind,n]),usage:(kind,u)=>usage2.push([kind,u])});
 await Promise.all([c1,c2].map(async c=>{
  const s=await c.responses.create({input:'x',model:'sim',stream:true,store:false});
  for await(const _ of s){}
 }));
 d1();d2();
 assert.deepEqual(seen1,[['responses',1]]);
 assert.deepEqual(seen2,[['responses',1]]);
 assert.equal(usage1[0][1].total_tokens,3);assert.equal(usage2[0][1].total_tokens,6);
 assert.equal(calls.length,2);
});
test('加密暂存响应溢出阈值后仍可逐字还原并清理',()=>{
 const f=new FrameBuffer(),text='x'.repeat(1200000);
 let file;
 try{
  f.append(text.slice(0,700000));f.append(text.slice(700000));
  file=f.spill.file;
  assert.ok(!fs.readFileSync(file).includes('x'.repeat(64)));
  assert.equal(f.text(),text)
 }finally{f.close()}
 assert.ok(!fs.existsSync(file))
});
test('工具编号不能跨成功请求再次提交',async()=>{
 const call={...tool,call_id:'stable-id'};
 const f=fixture(()=>new Response(done([call])),job);
 const req={tools:[{type:'function',name:'read_file'}]};
 await f.run(req);
 f.r.result=undefined;
 await assert.rejects(f.run({...req,input:[{type:'function_call_output',call_id:'stable-id',output:'done'}]}),/重复/);
 assert.equal(f.frames.filter(x=>!x.startsWith(':')).length,1);
 assert.equal(f.commits.length,1);assert.equal(f.sent.length,2)
});
test('拒绝无权工具和已执行的历史调用，忽略与有效终帧矛盾的临时输出',async()=>{
 for(const [output,declared,extra,prefix=''] of [
  [{...tool,namespace:'foreign'},tools,{}],
  [{...tool,name:'run'},[{name:'run',type:'function'}],{}],
  [{...tool,name:'write_file'},[{name:'write_file',type:'function'}],{role:'reviewer'}],
  [tool,tools,{},event({type:'response.output_item.added',item:tool,output_index:1})],
  [tool,tools,{},event({type:'response.function_call_arguments.done',arguments:tool.arguments,item_id:tool.id,output_index:5})],
  [tool,tools,{},event({type:'response.output_item.added',item:{...tool,namespace:'other'}})],
  [tool,tools,{},event({type:'response.custom_tool_call_input.done',input:tool.arguments,item_id:tool.id})],
  [message('saved'),[],{},item(message('ghost'))]
 ]){
  const f=fixture(()=>new Response(prefix+done([output])),{...job,...extra});
  if(prefix){
   await f.run({tools:declared});
   assert.deepEqual(f.commits,[[[],[output]]]);assert.equal(f.sent.length,1);
   assert.doesNotMatch(f.frames.join(''),/ghost|other/);
   assert.ok(f.r.timing.latest.stream_warnings.length);
   continue;
  }
  await assert.rejects(f.run({tools:declared}));
  assert.equal(f.sent.length,1);assert.equal(f.commits.length,0);
  assert.ok(f.frames.every(s=>s.startsWith(':')))
 }
 const prior=fixture(()=>new Response(done([tool])),job);
 await assert.rejects(prior.run({input:[{type:'function_call_output',call_id:tool.call_id,output:'finished'}],tools}),/重复/);
 assert.equal(prior.commits.length,0)
});
test('隐私改写后的请求才上网，失败后字节保持一致，监视器错误不重试',async()=>{
 const f=fixture(n=>n===1?http():good());
 await f.run({input:[{role:'user',content:'offline@example.org'}]});
 assert.equal(f.sent[0].body,f.sent[1].body);
 assert.ok(!f.sent[0].body.includes('offline@example.org'));
 const g=fixture(()=>new Response(delta('ok')+done()),{},{preview(){throw Error('storage')}});
 await assert.rejects(g.run(),/storage/);assert.equal(g.sent.length,1)
});
test('SDK 跨轮累计失败和成功费用，预算中止与重复工具不重放',async()=>{
 const clock=fakeClock(),attempts=[],usage={used:0},commits=[];
 let count=0;
 const client=clientFor('sim',key,async()=>{
  if(++count===1)return Response.json({status:'failed',error:{code:'billing_service_error'},usage:{total_tokens:7}});
  return Response.json({status:'completed',output:[tool],usage:{input_tokens:5,output_tokens:1}})
 },clock);
 const detach=observeSdk(client,{attempt:(k,n)=>attempts.push([k,n]),usage:(_,u)=>api.recordUsage(usage,u),committed:o=>commits.push(o)});
 assert.throws(()=>observeSdk(client,{}),/绑定/);
 const run=()=>client.responses.create({input:'offline',model:'sim',tools,store:false});
 await run();
 assert.equal(usage.used,13);
 await assert.rejects(run(),e=>errCode(e).includes('重复'));
 assert.equal(usage.used,19);assert.equal(commits.length,1);
 assert.deepEqual(attempts,[['responses',1],['responses',2],['responses',1]]);
 detach();
 const b=clientFor('sim',key,async()=>Response.json({status:'failed',error:{code:'billing_service_error'},usage:{total_tokens:3}}),clock);
 let used=0;
 observeSdk(b,{check(){if(used>=3)throw Error('budget')},usage(_,u){used+=u.total_tokens}});
 await assert.rejects(b.responses.create({model:'sim',store:false,input:'x'}));
 assert.equal(used,3)
});
test('无完成事件仍遵守头部禁止重试和 Retry-After',async()=>{
 const f=fixture(()=>new Response(delta('tail'),{headers:{'x-should-retry':'false'}}));
 await assert.rejects(f.run(),/禁止重试/);assert.equal(f.sent.length,1);
 const g=fixture(n=>n===1?new Response('data: {',{headers:{'retry-after':'9'}}):good());
 await g.run();assert.deepEqual(g.clock.waits,[9000])
});
test('容量不足只冷却对应模型，渠道故障仍跨模型共享',async()=>{
 const clock=fakeClock(),signal=new AbortController().signal;
 const failThree=async code=>{let n=0;
  await assert.rejects(api.recover({clock,signal,id:'a',model:'small',canReplay:()=>n<3},
   async()=>{n++;throw classify(503,{error:{code}})}));
 };
 const probe=model=>api.recover({clock,signal,id:'a',model},async()=>true);
 await failThree('model_capacity_exceeded');
 await probe('large');assert.deepEqual(clock.waits,[2000,4000]);
 await probe('small');assert.equal(clock.waits.at(-1),30000);
 await failThree('billing_service_error');
 await probe('large');assert.equal(clock.waits.at(-1),30000)
});

test('服务端工具先验权限和工具计数',async()=>{
 const f=fixture(good);
 for(const type of ['web_search','mcp','computer_use_preview']){
  await assert.rejects(f.run({tools:[{type}]}),/未授权|未批准/)
 }
 assert.equal(f.sent.length,0);
 const g=fixture(()=>new Response(done([{type:'web_search_call',id:'web1'},message('ok')])),
  {tools:['research'],network:'public-search'});
 await g.run({tools:[{type:'web_search'}]});
 assert.equal(g.r.meter.tools,1);
 assert.equal(g.r.summary,'ok')
});
test('HTTP 与 SSE 错误上限联动，模型正文和标题不参与学习，交接后防重',async()=>{
 const high={code:'model_turn_limit_exceeded',max_model_turns:40};
 const low={code:'model_turn_limit_exceeded',max_model_turns:25};
 const f=fixture(n=>n===1?new Response(done([message(JSON.stringify({error:high}))])):
  n===2?Response.json({error:low},{status:400}):
  n===3?Response.json({error:high},{status:400}):
  new Response(event({type:'response.failed',response:{error:low}})));
 f.r.assistant_id='limit-sim';f.r.context={window:8};
 await f.run();assert.equal(api.cachedTurnLimit(f.r),undefined);
 await assert.rejects(f.run({instructions:'Generate a conversation title'}));
 assert.equal(api.cachedTurnLimit(f.r),undefined);
 await assert.rejects(f.run());assert.equal(api.cachedTurnLimit(f.r),40);
 await assert.rejects(f.run());assert.equal(api.cachedTurnLimit(f.r),25);
 f.r.meter.turns=19;assert.equal(api.shouldRollover(f.r),false);
 f.r.meter.turns++;assert.equal(api.shouldRollover(f.r),true);
 api.completeRollover(f.r);
 assert.equal(api.canRollover(f.r),false);assert.equal(f.r.meter.turns,20);
 assert.equal(f.r.provider,'sim')
});

test('原生 Persistent 保留 disabled 观测，不改写、不冒充真实强度，标题独立',async()=>{
 for(const reported of [undefined,'disabled','persistent']){
  const f=fixture(()=>new Response(done(undefined,{reasoning:{effort:reported}})),{effort:'persistent'});
  await f.run({reasoning:{effort:'disabled'}});
  assert.equal(f.commits.length,1);
  assert.equal(f.r.job.effort,'persistent');
  assert.equal(f.r.meter.native_persistent,true);
  assert.equal(JSON.parse(f.sent[0].body).reasoning.effort,'disabled');
  assert.equal(f.r.meter.effort,reported);
  assert.equal(f.r.meter.effort_conflict,false);
 }
 const title=fixture(()=>new Response(done(undefined,{reasoning:{effort:'low'}})),{effort:'ultra'});
 await title.run({instructions:'generate a title',reasoning:{effort:'disabled'}});
 assert.equal(title.commits.length,0);assert.equal(title.r.meter.turns,0);
 assert.equal(title.r.meter.effort,undefined);
 await title.run({reasoning:{effort:'disabled'}});
 assert.equal(title.sent.length,2);
 assert.equal(title.r.meter.effort_conflict,true);
 assert.equal(title.commits.length,1);
 const conflict=fixture(()=>new Response(done(undefined,{reasoning:{effort:'medium'}})),{effort:'persistent'});
 await conflict.run({reasoning:{effort:'disabled'}});assert.equal(conflict.r.meter.effort_conflict,true);
 assert.equal(conflict.commits.length,1);
});

test('官方 CLI 0.177.4 将工具放入 additional_tools，仍须核对任务权限与命名空间',async()=>{
 const item={type:'custom_tool_call',name:'exec',namespace:'functions',call_id:'additional-1',
  input:'text(await tools.mcp__box__write_file({"path":"summary.md","text":"hello"}))'};
 const reply=()=>new Response(done([item]));
 const declaration={type:'additional_tools',role:'developer',tools:[
  {type:'namespace',name:'functions',tools:[{name:'exec',type:'custom'}]}]};
 const job={workspace:'isolated-copy',tools:['filesystem']};
 const f=fixture(reply,job);
 await f.run({input:[declaration]});
 assert.equal(f.commits.length,1);
 for(const decl of [{...declaration,role:'user'},{...declaration,tools:[{type:'web_search'}]}]){
  const bad=fixture(reply,job);
  await assert.rejects(bad.run({input:[decl]}));
  assert.equal(bad.sent.length,0);
 }
 const restricted=fixture(reply,{...job,role:'reviewer'});
 await assert.rejects(restricted.run({input:[declaration]}),/未授权/);
 assert.equal(restricted.commits.length,0);
});
test('Ultra 只接受同一模型、同次 CLI 元数据证实的 xhigh，禁止推断或改写实发值',async()=>{
 const config={effort:'ultra'};
 const native=(model='sim',level='ultra')=>({
  reasoning:{effort:'xhigh'},client_metadata:{'x-codex-turn-metadata':JSON.stringify({model,reasoning_effort:level})}
 });
 const f=fixture(good,config);
 await f.run(native());
 assert.equal(f.r.meter.native_ultra,true);
 assert.equal(f.r.meter.sent_effort,'xhigh');
 assert.equal(JSON.parse(f.sent[0].body).reasoning.effort,'xhigh');
 for(const req of [native('other'),native('sim','xhigh'),{reasoning:{effort:'xhigh'}},{...native(),reasoning:{effort:'medium'}}]){
  const bad=fixture(good,config);
  await bad.run(req);
  assert.equal(bad.commits.length,1);
  assert.notEqual(bad.r.meter.native_ultra,true);
  assert.equal(bad.r.meter.effort_conflict,true);
  assert.equal(JSON.parse(bad.sent[0].body).reasoning.effort,req.reasoning.effort);
 }
});

test('开发助手只读模式禁止写入和执行，读写模式禁止命令，普通文字不获检索声明',async()=>{
 const tools=[{type:'custom',name:'exec',namespace:'functions'}];
 const task={role:'developer',workspace:'isolated-copy',tools:['filesystem']};
 const ask=async(file_access,tool,allowed)=>{
  const call={type:'custom_tool_call',namespace:'functions',name:'exec',call_id:'scope',
   input:'text(await tools.mcp__box__'+tool+'({"path":"sample.txt","text":"test"}))'};
  const f=fixture(()=>new Response(done([call])),{...task,file_access});
  if(allowed)await f.run({tools});
  else await assert.rejects(f.run({tools}),/未授权/);
  assert.equal(f.commits.length,Number(allowed));
 };
 await ask('read','write_file',false);
 await ask('read','run',false);
 await ask('read','read_file',true);
 await ask('write','write_file',true);
 await ask('write','run',false);
 const no=fixture(good);
 await no.run({});
 assert.equal(JSON.parse(no.sent[0].body).tools,undefined);
 const yes=fixture(good,{tools:['research'],network:'public-search'});
 await yes.run({});
 assert.deepEqual(JSON.parse(yes.sent[0].body).tools,[{type:'web_search'}]);
 await yes.run({instructions:'Generate a conversation title'});
 assert.equal(JSON.parse(yes.sent[1].body).tools,undefined);
});

test('代码模式按实际操作授权，普通写法、静态模板和多次读取不靠关键词判断',async()=>{
 const raw={type:'custom_tool_call',name:'exec',namespace:'functions',call_id:'syntax-1'};
 const tools=[{type:'custom',name:'exec',namespace:'functions'}];
 const check=async(input,ok,access='read')=>{
  const it={...raw,input};
  const f=fixture(()=>new Response(done([it])),{workspace:'isolated-copy',tools:['filesystem'],file_access:access});
  if(ok)await f.run({tools});
  else await assert.rejects(f.run({tools}),/未授权/);
  assert.equal(f.commits.length,Number(ok));
  if(ok)assert.equal(f.commits[0][1][0].input,input);
  else assert.ok(f.frames.every(s=>s.startsWith(':')));
 };
 await check("/* write_file */ const a=await tools.mcp__box__read_file({path:'./a.md',}); text(a);",true);
 await check('text(await tools.mcp__box__list_files({})); text(await tools.mcp__box__read_file({path:`a.md`}))',true);
 await check('text(await tools.mcp__box__write_file({path:"x.md",text:"run, exec_command, search"}))',true,'write');
 for(const input of [
  "text(await tools.mcp__box__read_file({path:'../unselected.md'}))",
  "await tools.mcp__box__list_files({});await tools.mcp__box__write_file({path:'a',text:'x'})",
  "text(await tools.mcp__box__read_file({path:other()}))",
  "text(await tools.mcp__box__read_file({path:'a',path:'b'}))",
  "text(await tools.mcp__box__read_file({path:'a',...params}))",
  "await tools.mcp__box__read_file({get path(){return 'a'}})",
  "const x=await tools.mcp__box__list_files({}); text(x); unrelated()"
 ])await check(input,false);
});

test('授权检索和只读副本并用，公开问题放行，私有目标和未授权写操作均不交 CLI',async()=>{
 const item={type:'custom_tool_call',name:'exec',namespace:'functions',call_id:'search'};
 const job={classification:'approved-copy',network:'public-search',tools:['filesystem','research'],workspace:'isolated-copy',file_access:'read'};
 const tools=[{type:'custom',name:'exec',namespace:'functions'}];
 for(const [q,allow] of [['tools.mcp__box__write_file 的公开文档',true],['https://example.org',true],['file:///work/sample.md',false],['http://[::1]/local',false]]){
  const input='text(await tools.web__run({search_query:[{q:'+JSON.stringify(q)+'}]}))';
  const f=fixture(()=>new Response(done([{...item,input}])),job);
  if(allow)await f.run({tools});
  else await assert.rejects(f.run({tools}),e=>e.missing==='private_search');
  assert.equal(f.commits.length,Number(allow));
 }
 const g=fixture(good,job);
 const user={role:'user',content:'整理公开说明'};
 const risk={type:'custom_tool_call_output',call_id:'t1',output:'password=dummy-value'};
 await g.run({input:[user,risk,{type:'custom_tool_call_output',call_id:'t2',output:'保留此项 37'}]});
 const wire=g.sent[0].body;
 assert.doesNotMatch(wire,/dummy-value/);
 assert.match(wire,/保留此项 37/);
 assert.match(wire,/本机未外发/);
 assert.equal(g.commits.length,1);
});

test('按次计时分开 HTTP 响应头、SSE 事件、站点等待和响应完成，不保留正文',async()=>{
 const f=fixture(async n=>{
  await f.clock.sleep(n===1?17:23,f.ctrl.signal);
  if(n===1)return http(503,'billing_service_error',{'retry-after':'4','x-sample':'omit'});
  return new Response(new ReadableStream({
   async pull(controller){
    if(this.done){
     await f.clock.sleep(70,f.ctrl.signal);
     controller.enqueue(Buffer.from(done([message('private_marker')])));
     controller.close();
    }else{
     this.done=true;
     await f.clock.sleep(30,f.ctrl.signal);
     controller.enqueue(Buffer.from(delta('private_marker')));
    }
   }
  },{highWaterMark:0}));
 });
 await f.run();
 const {timing}=f.r;
 assert.equal(timing.attempts,2);
 assert.equal(timing.wait_ms,4000);
 const [a,b]=timing.recent;
 assert.deepEqual([a.status,a.category,a.headers_ms,a.duration_ms,a.wait_ms,a.retry_after_ms],[503,'billing',17,17,0,4000]);
 assert.deepEqual([b.status,b.headers_ms,b.first_event_ms,b.duration_ms,b.wait_ms],[200,23,53,123,4000]);
 assert.deepEqual(timing.latest,b);
 assert.doesNotMatch(JSON.stringify(timing),/private_marker|x-sample|omit|Bearer|https|synthetic/);
});
test('目录、标题和 SDK 的无流式请求单独计时，未收到响应头时保留未知',async()=>{
 const clock=fakeClock(),seen=[];
 let calls=0;
 const client=clientFor('sim',key,async url=>{
  await clock.sleep(25,new AbortController().signal);
  if(++calls===1)throw Error('test-only-unavailable');
  if(String(url).endsWith('/models'))return Response.json({data:[{id:'sim'}]});
  return Response.json({status:'completed',output:[message('ok')]});
 },clock);
 await catalog(client,undefined,undefined,s=>seen.push(s));
 const release=observeSdk(client,{timing:s=>seen.push(s)});
 await client.responses.create({input:'x',model:'sim',store:false});
 release();
 assert.deepEqual(seen.map(s=>[s.kind,s.wait_ms,s.duration_ms,s.headers_ms,s.first_event_ms,s.category]),[
  ['models',0,25,undefined,undefined,'network'],['models',2000,25,25,undefined,undefined],
  ['sdk',0,25,25,undefined,undefined]
 ]);
 const f=fixture(()=>good());
 for(let i=0;i<15;i++)await f.run();
 const previous=f.r.timing.latest;
 await f.run({instructions:'generate a title'});
 assert.equal(f.r.timing.latest,previous);
 assert.equal(f.r.timing.recent.length,12);
 assert.equal(f.r.timing.attempts,16);
 assert.equal(f.r.timing.recent.at(-1).kind,'title');
});

test('站点和任务可关闭安全重试，目录、交互和 SDK 均遵守本次次数，等待上限按配置显示',async()=>{
 for(const retry of [{retries:false,retry_limit:5},{retry_limit:0},{retry_limit:1},{retry_limit:6}]){
  const max=retry.retries===false?0:retry.retry_limit;
  const seen=[];
  const f=fixture(()=>http(),{continuity:retry});
  await assert.rejects(f.run());
  assert.equal(f.sent.length,max+1);
  assert.equal(f.r.meter.turns,1);
  for(const kind of ['models','sdk']){
   let calls=0;
   const client=clientFor('sim',key,async()=>{calls++;return http()},fakeClock());
   if(kind==='models')await assert.rejects(catalog(client,undefined,(n)=>{if(n)seen.push(n)},undefined,undefined,retry));
   else{
    const end=observeSdk(client,{retry,wait:(_,n)=>seen.push(n)});
    try{await assert.rejects(client.responses.create({input:'x',model:'sim',stream:true,store:false}))}finally{end()}
   }
   assert.equal(calls,max+1);
  }
  assert.ok(seen.every(n=>n.retry_limit===max));
  assert.equal(!!seen.length,max>0);
 }
});

test('文字与拒绝片段混排时只提交一次，进度快照不会流入客户端',async()=>{
 const mixed=message('说明');
 mixed.content.push({type:'refusal',refusal:'婉拒'});
 const interim=event({type:'response.in_progress',response:{id:'r1',output:[message('未完成草稿')]}});
 const wire=interim+delta('说明')+event({type:'response.refusal.delta',delta:'婉拒'})+done([mixed],{id:'r1'});
 const f=fixture(()=>new Response(wire));
 await f.run();
 assert.equal(f.sent.length,1);
 assert.deepEqual(f.commits,[[[],[mixed]]]);
 assert.equal(f.r.summary,'说明\n婉拒');
 assert.doesNotMatch(f.frames.join(''),/未完成草稿/);
});

test('参数片段等价 JSON 无警告，值变化只按终帧执行一次',async()=>{
 const call={...tool,name:'write_file',arguments:'{"path":"a","text":"x"}'};
 const prefix=event({type:'response.function_call_arguments.delta',item_id:'it',delta:'{ "text": "x", "path": "a" }'})+
  event({type:'response.function_call_arguments.done',item_id:'it',arguments:'{"path":"a", "text":"x"}'})+
  item({...call,arguments:'{"text":"x","path":"a"}'});
 const declared={tools:[{type:'function',name:'write_file'}]};
 const f=fixture(()=>new Response(prefix+done([call])),job);
 await f.run(declared);
 assert.equal(f.sent.length,1);
 assert.deepEqual(f.commits,[[[],[call]]]);
 const bad=fixture(()=>new Response(prefix+done([{...call,arguments:'{"path":"a","text":"changed"}'}])),job);
 assert.equal(f.r.timing.latest.stream_warnings,undefined);
 await bad.run(declared);
 assert.equal(bad.sent.length,1);
 assert.equal(bad.commits.length,1);
 assert.equal(JSON.parse(bad.commits[0][1][0].arguments).text,'changed');
 assert.ok(bad.r.timing.latest.stream_warnings.some(v=>v.field==='arguments'));
});

test('直接模式在授权版本变化后仅提示当前客户端仍可用的工具',async()=>{
 let version=0;
 const choice={list_files:true,read_file:true,write_file:true,run:'off',web_search:false};
 const f=fixture(good,job,{tools:()=>({version,available:{...choice,write_file:!version},choice,
  declared:['list_files','read_file','write_file'],installed:true,structured:false,ready:true,connected:true})});
 const declared={tools:[{type:'function',name:'mcp__box__read_file'},{type:'function',name:'mcp__box__write_file'}]};
 await f.run(declared);
 version++;
 await f.run(declared);
 assert.equal(JSON.parse(f.sent[0].body).input.length,0);
 const hint=JSON.parse(f.sent[1].body).input.at(-1).content[0].text;
 assert.match(hint,/v1.*read_file/);assert.doesNotMatch(hint,/list_files|write_file|functions.exec/);
});

test('工具流 · 两个并行调用混用 item_id、call_id 和 output_index，同一份上游响应只交付一次',async()=>{
 const a={...tool,arguments:'{"path":"one.md"}'},b={...tool,id:'it-two',call_id:'call_2',arguments:'{"path":"二.md"}'};
 const part=q=>event({type:'response.function_call_arguments.delta',...q});
 const wire=part({item_id:a.id,output_index:0,delta:'{"path":'})+
  part({item_id:b.call_id,delta:'{"path":"二'})+part({output_index:0,delta:'"one.md"}'})+
  part({item_id:b.id,output_index:1,delta:'.md"}'})+
  event({type:'response.function_call_arguments.done',item_id:a.id,arguments:a.arguments})+
  item(a)+item(b)+done([a,b]);
 const source=new Response(wire,{headers:{'content-type':'text/event-stream'}});
 const direct=(await source.clone().text()).trim().split('\r\n\r\n').map(s=>JSON.parse(s.slice(6))).at(-1).response.output;
 const f=fixture(()=>source,job);
 await f.run({tools});
 assert.deepEqual(f.commits,[[[],direct]]);
 assert.equal(f.sent.length,1);
 assert.equal(f.r.meter.tools,2);
 assert.equal(f.r.timing.recent[0].stream_warnings,undefined);
});

test('工具流 · 分片重复、错序、缺失时用完整终帧，HTTP 200 只告警并保留正文和用量',async()=>{
 const args='{"path":"hidden-final.md"}',partial='{"path":"hidden-fragment.md"}';
 const output=[message('正文仍可读'),{...tool,arguments:args}];
 const wire=event({type:'response.function_call_arguments.delta',item_id:tool.id,output_index:1,delta:partial}).repeat(2)+
  event({type:'response.function_call_arguments.done',item_id:tool.id,output_index:1,arguments:partial})+
  item({...tool,arguments:partial})+done(output,{usage:{total_tokens:23}});
 const f=fixture(()=>new Response(wire),job);
 await f.run({tools});
 assert.deepEqual(f.commits,[[[],output]]);
 assert.equal(f.sent.length,1);
 assert.deepEqual([f.r.meter.used,f.r.meter.tools],[23,1]);
 const events=f.frames.join('').split('\n').filter(s=>s.startsWith('data: ')).map(s=>JSON.parse(s.slice(6)));
 assert.deepEqual(events.filter(e=>e.type==='response.output_item.done').map(e=>e.item),output);
 assert.doesNotMatch(f.frames.join(''),/hidden-fragment/);
 const sample=f.r.timing.recent[0];
 assert.equal(sample.status,200);
 assert.equal(sample.outcome,'complete');
 const warning=sample.stream_warnings.find(w=>w.source==='delta');
 assert.equal(warning.field,'arguments');
 assert.equal(warning.output_index,1);
 assert.equal(warning.observed.bytes,Buffer.byteLength(partial)*2);
 assert.equal(warning.completed.bytes,Buffer.byteLength(args));
 assert.match(warning.completed.sha256,/^[0-9a-f]{64}$/);
 assert.doesNotMatch(JSON.stringify([f.r.timing,f.r.activity]),/hidden-|call_1|one\.md/);
});

test('兼容网关 · 完整 JSON 到达即交付，不等待 HTTP 连接关闭',{timeout:2000},async()=>{
 let cancelled=false;
 const f=fixture(()=>new Response(new ReadableStream({
  start(stream){
   const reply=JSON.stringify({object:'response',status:'completed',output:[message('已完成')]});
   stream.enqueue(Buffer.from(reply.slice(0,-2)));
   stream.enqueue(Buffer.from(reply.slice(-2)));
  },
  cancel(){cancelled=true}
 })));
 await f.run();
 assert.equal(f.r.summary,'已完成');
 assert.equal(f.sent.length,1);
 assert.equal(cancelled,true);
});

test('兼容网关 · 仅有进度文字的终帧可追问，下一轮正常收尾',async()=>{
 const f=fixture(n=>new Response(n===1?done([{...message('还在检查'),phase:'commentary'}]):done()));
 await f.run();
 assert.equal(f.r.summary,undefined);
 assert.equal(f.r.partial_text,'还在检查');
 assert.equal(f.r.context.awaitingInput,true);
 assert.match(f.frames.join(''),/还在检查/);
 await f.run({input:[{role:'user',content:'请继续'}]});
 assert.equal(f.r.summary,'ok');
 assert.equal(f.r.partial_text,undefined);
 assert.ok(!f.r.context.awaitingInput);
});

test('兼容网关 · 未完成事件只有消息条目也能保留正文，不提交残缺工具',async()=>{
 const f=fixture(()=>new Response(event({type:'response.incomplete',response:{
  status:'incomplete',incomplete_details:{reason:'max_output_tokens'},
  output:[{type:'reasoning',summary:[{text:'PRIVATE'}]},tool,{...message('保留可见内容'),status:'incomplete'}]
 }})),job);
 await assert.rejects(f.run({tools}));
 assert.equal(f.r.partial_text,'保留可见内容');
 assert.equal(f.sent.length,1);
 assert.equal(f.commits.length,0);
 const end=fixture(()=>new Response(item(message('只有条目'))+'data: [DONE]\n\n'),{continuity:{retries:false}});
 await assert.rejects(end.run(),e=>e instanceof StreamInterrupted&&e.partial==='只有条目');
 assert.equal(end.commits.length,0);
});
