import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fixture} from '../qa/fixture.mjs';

const execute=promisify(execFile);
const extra=`
 export {config} from './src/policy.ts';
 export {localSites} from './src/application/sites.ts';
 export {connect,catalog,health,errCode,metric,observeSdk} from './src/gateway.ts';
 export {interactiveRelay} from './src/relay.ts';
 export {runtime} from './src/transport/retry.ts';
 export {windowUsage} from './src/transport/accounting.ts';
 export {shared} from './src/transport/circuit.ts';
 export {closeWindows} from './src/transport/window.ts';
 export {bindingFingerprint,wakePlan} from './src/runtime/idle.ts';
 export {approveRebuild,previewRebuild} from './src/application/rebuild.ts';
 export {freezeWork} from './src/runtime/progress.ts';
 export {activeIssue} from './src/permissions/active.ts';
`;
const sitePaused=/本站已暂停/;
const modelDenied=/允许列表/;
const payload={model:'sim',store:false,input:[{role:'user',content:'test'}]};
const req=(title=false)=>({headers:{},body:Buffer.from(JSON.stringify({...payload,stream:true,
 ...(title?{instructions:'Generate a title'}:{})})).toString('base64')});
const completed={status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'done'}]}]};
const stream=()=>new Response('data: '+JSON.stringify({type:'response.completed',response:completed})+'\n\n',
 {headers:{'content-type':'text/event-stream'}});
const busy=()=>Response.json({error:{code:'billing_service_error'}},{status:503,headers:{'retry-after':'8'}});

// Real SDK, file-backed policy, SQLite admissions and gateway. Even /health
// uses a local stub, never a socket or credential lookup.
async function setup(t){
 const initialFetch=globalThis.fetch;
 const env=await fixture(extra),a=env.api;
 t.after(()=>{globalThis.fetch=initialFetch;a.closeWindows();a.shared.close();env.close()});
 const base=a.config.providers.demo.baseURL='http://127.0.0.1:9/v1';
 const calls=[],waits=[];
 let now=Date.now();
 const h={a,calls,waits,answer:(endpoint,body)=>endpoint==='models'?
  Response.json({data:[{id:'sim'},{id:'other'}]}):body.stream?stream():Response.json(completed)};
 a.runtime.now=()=>now;
 a.runtime.random=()=>0;
 a.runtime.sleep=async(ms,signal)=>{
  signal.throwIfAborted();waits.push(ms);
  if(waits.length>50)throw Error('unexpected waiting loop');
  if(h.onWait)await h.onWait();
  now+=ms;
 };
 globalThis.fetch=async(url,init)=>{
  assert.ok(String(url)===base+'/models'||String(url)===base+'/responses');
  const endpoint=String(url).slice(base.length+1),body=init.body?JSON.parse(String(init.body)):undefined;
  calls.push({endpoint,body});
  return h.answer(endpoint,body);
 };
 h.client=await a.connect('demo');
 h.job=(options={})=>a.create(randomUUID(),a.jobInput.parse({task:'offline',classification:'public',
  provider:'demo',approved_providers:['demo'],...options}),'demo',new Map());
 h.usage=()=>a.windowUsage('demo',now);
 h.configure=policy=>a.localSites({op:'save',provider:'demo',policy,
  operation_id:randomUUID(),expected_hash:a.localSites({op:'list'}).hash});
 h.external=async policy=>{
  const input={op:'save',provider:'demo',policy,expected_hash:a.localSites({op:'list'}).hash,operation_id:randomUUID()};
  const script='import {localSites} from '+JSON.stringify(env.url)+';'+
   'globalThis.fetch=async()=>{throw Error("no network")};'+
   'console.log(JSON.stringify(localSites('+JSON.stringify(input)+')));';
  const result=await execute(process.execPath,['--input-type=module','-e',script],{
   cwd:env.tmp,env:{LOCALAPPDATA:env.tmp,HOME:env.tmp,TMPDIR:env.tmp,USERPROFILE:env.tmp},timeout:20000});
  assert.equal(JSON.parse(result.stdout).ok,true);
 };
 h.reject=(p,pattern)=>assert.rejects(p,error=>{assert.match(a.errCode(error),pattern);return true});
 return h;
}

test('暂停拦住健康查询、旧客户端的目录与 SDK 以及交互标题，解除后原客户端可再用',async t=>{
 const h=await setup(t),{a,client,calls,configure,reject}=h;
 const r=h.job(),send=a.interactiveRelay(r,client,new AbortController().signal);
 configure({paused:true});
 await reject(a.connect('demo'),sitePaused);
 const health=await a.health('demo');assert.equal(health.ok,false);assert.match(health.error,sitePaused);
 await reject(a.catalog(client),sitePaused);
 await reject(client.responses.create(payload),sitePaused);
 await reject(send(req()),sitePaused);
 await reject(send(req(true)),sitePaused);
 assert.equal(calls.length,0);
 assert.equal(h.usage().requests,0);assert.equal(a.metric('demo').attempts,0);
 assert.equal(r.meter.turns,0);assert.equal(r.meter.attempts,undefined);
 configure({paused:false});
 assert.equal((await a.health('demo')).ok,true);
 await send(req());
 assert.equal(calls.length,2);
 assert.equal(r.summary,'done');
 assert.equal(r.meter.turns,1);
});

test('只展示当前可用目录，允许项排在第 251 位也可用，无交集不会替换模型',async t=>{
 const h=await setup(t),{a,client,configure}=h;
 configure({models:['sim']});
 h.answer=()=>Response.json({data:[...Array.from({length:250},(_,i)=>({id:'excluded-'+i})),
  {id:'sim',supported_reasoning_levels:['high']},{id:'Sim'}]});
 const listed=await a.catalog(client);
 assert.equal(listed.length,1);
 assert.deepEqual(listed,[{id:'sim',context:null,efforts:['high']}]);
 assert.deepEqual((await client.models.list()).data.map(m=>m.id),['sim']);
 const health=await a.health('demo');
 assert.equal(health.ok,true,health.error);
 assert.deepEqual(health.models.map(m=>m.id),['sim']);
 configure({models:['absent']});
 await h.reject(a.catalog(client),modelDenied);
 assert.deepEqual(h.calls.map(x=>x.endpoint),['models','models','models','models']);
 assert.equal(h.usage().requests,4);
});

test('目录发出后收紧或暂停，不能把旧权限下的结果返回给调用方',async t=>{
 const h=await setup(t),{a,client,configure}=h;
 let policy={models:['other']};
 h.answer=()=>{configure(policy);return Response.json({models:[{slug:'sim'},{slug:'other'}]})};
 assert.deepEqual((await a.catalog(client)).map(m=>m.id),['other']);
 policy={paused:true};
 await h.reject(a.catalog(client),sitePaused);
 assert.equal(h.usage().requests,2);assert.equal(h.usage().pending,0);
});

test('受限站点的 SDK 不能省略模型、用近似名称或标题绕过允许列表，已发请求单独计量',async t=>{
 const h=await setup(t),{a,client,configure,reject}=h;
 const r=h.job(),send=a.interactiveRelay(r,client,new AbortController().signal);
 configure({models:['other']});
 for(const model of ['sim','Other','other/sub',undefined,'',null]){
  await reject(client.responses.create({...payload,model}),modelDenied);
 }
 await reject(client.responses.create({...payload,instructions:'Generate a title'}),modelDenied);
 await reject(send(req()),modelDenied);
 await reject(send(req(true)),modelDenied);
 assert.equal(h.calls.length,0);
 assert.equal(h.usage().requests,0);
 assert.equal(a.metric('demo').attempts,0);
 await client.responses.create({...payload,model:'other'});
 assert.equal(h.calls[0].body.model,'other');
 assert.equal(h.usage().requests,1);
});

for(const kind of ['目录','SDK','交互'])test(kind+' 收到 503 后另一进程收紧站点，只保留原尝试和回执',async t=>{
 const h=await setup(t),{a,client,calls,reject}=h;
 const r=h.job(),commits=[];
 const send=a.interactiveRelay(r,client,new AbortController().signal,{committed:(_,out)=>commits.push(out)});
 const call=()=>kind==='目录'?a.catalog(client):kind==='SDK'?client.responses.create(payload):send(req());
 const answer=h.answer;
 h.answer=(endpoint,body)=>calls.length===1?busy():answer(endpoint,body);
 h.onWait=()=>h.external(kind==='目录'?{paused:true}:{models:['other']});
 await reject(call(),kind==='目录'?sitePaused:modelDenied);
 assert.deepEqual(h.waits,[5000]);
 assert.equal(calls.length,1);assert.equal(h.usage().requests,1);
 assert.equal(h.usage().pending,0);assert.equal(a.metric('demo').attempts,1);
 assert.equal(commits.length,0);
 if(kind==='交互'){
  assert.equal(r.retry,undefined);
  assert.deepEqual([r.meter.turns,r.meter.attempts,r.meter.retries??0],[1,1,0]);
  assert.equal(r.timing.recent[0].status,503);
 }
 h.onWait=undefined;
 h.configure(null);
 await call();
 assert.deepEqual(h.waits,[5000,3000]);
 assert.equal(calls.length,2);
 assert.deepEqual(calls[1],calls[0]);
});

test('站点在长退避计时期间暂停，终端先收到撤权通知，恢复后原请求守完剩余等待',async t=>{
 const h=await setup(t),{a,client,configure}=h;
 const r=h.job(),logicalRequest={};
 const ctrl=new AbortController();
 const send=a.interactiveRelay(r,client,ctrl.signal,{logicalRequest,authorize(){
  if(a.activeIssue(r)){ctrl.abort();ctrl.signal.throwIfAborted()}
 }});
 const normal=h.answer;
 h.answer=busy;
 h.onWait=()=>configure({paused:true});
 await assert.rejects(send(req()),{name:'AbortError'});
 assert.equal(ctrl.signal.aborted,true);
 assert.deepEqual(h.waits,[5000]);
 assert.equal(h.calls.length,1);
 h.answer=normal;
 h.onWait=undefined;
 configure(null);
 const resumed=a.interactiveRelay(r,client,new AbortController().signal,{logicalRequest});
 await resumed(req());
 assert.deepEqual(h.waits,[5000,3000]);
 assert.deepEqual([r.meter.turns,r.meter.attempts,r.meter.retries],[1,2,1]);
 assert.equal(r.summary,'done');
});

test('站点窗口等待中改模型，撤回的请求不占后续窗口或模型轮数',async t=>{
 const h=await setup(t),{a,client,configure,calls}=h;
 const r=h.job(),send=a.interactiveRelay(r,client,new AbortController().signal);
 const requests={limit:1,windowMs:15000};
 configure({models:['sim'],requests});
 await a.catalog(client);
 h.onWait=()=>configure({models:['other'],requests});
 await h.reject(send(req()),modelDenied);
 assert.deepEqual(h.waits,[5000]);
 assert.equal(calls.length,1);assert.equal(h.usage().requests,1);
 assert.equal(r.meter.turns,0);assert.equal(r.retry,undefined);
});

test('站点共享冷却期间收回模型，拒绝的请求无需等到冷却结束，其他获准模型仍守原期限',async t=>{
 const h=await setup(t),{client,configure,reject}=h;
 const answer=h.answer;
 h.answer=()=>Response.json({error:{retryable:false}},{status:503,headers:{'retry-after':'120'}});
 await assert.rejects(client.responses.create(payload));
 configure({models:['other']});
 await reject(client.responses.create(payload),modelDenied);
 assert.deepEqual(h.waits,[]);
 assert.equal(h.calls.length,1);
 h.answer=answer;
 await client.responses.create({...payload,model:'other'});
 assert.equal(h.waits.reduce((sum,x)=>sum+x,0),120000);
 assert.equal(h.calls.length,2);
});

test('休眠唤醒与已有重建预览都遵守最新站点范围，驳回不改变队列、检查点或任务',async t=>{
 const h=await setup(t),{a,configure,calls}=h;
 const awake=h.job(),interrupted=h.job();
 for(const r of [awake,interrupted]){
  r.context.binding=a.bindingFingerprint(r);
  r.reply=1;r.summary='saved';r.result={answer:r.summary};
  if(r===awake){
   r.status='answered';r.context.restorable=true;
  }else{
   r.status='interrupted';
   await a.freezeWork(r,new Map(),async()=>new Map(),[]);
  }
  a.persist(r);
  a.enqueue(r.id,'queued');
 }
 const q={id:interrupted.id,expected_version:a.read(interrupted.id).event,revision:interrupted.revision};
 const wake=()=>a.wakePlan(a.read(awake.id),awake.revision,'queued');
 assert.equal(wake().message,'queued');
 const plan=a.previewRebuild(q),confirm={...q,proof:plan.proof,operation_id:randomUUID()};
 const state=r=>({job:a.read(r.id),queue:a.messages(r.id),checkpoint:a.readCheckpoint(r.id)});
 const prior=[state(awake),state(interrupted)];
 for(const [policy,why] of [[{paused:true},sitePaused],[{models:['other']},modelDenied]]){
  configure(policy);
  assert.throws(wake,why);
  assert.throws(()=>a.previewRebuild(q),why);
  assert.throws(()=>a.approveRebuild(confirm),why);
  assert.deepEqual([state(awake),state(interrupted)],prior);
 }
 configure({models:['sim']});
 assert.equal(wake().message,'queued');
 assert.equal(a.previewRebuild(q).proof,plan.proof);
 const approved=a.approveRebuild(confirm);
 try{
  assert.ok(approved.receipt.ok);
  assert.equal(approved.launch.r.model,'sim');
  assert.equal(approved.launch.prompt,plan.prompt);
  assert.deepEqual(a.messages(interrupted.id),prior[1].queue);
  assert.equal(calls.length,0);
 }finally{approved.launch.release()}
});

test('已核对站点的绑定变化后，不能以原任务接续，恢复绑定仍可用',async t=>{
 const h=await setup(t),{a}=h;
 const r=h.job(),site=a.config.providers.demo;
 r.context.binding=a.bindingFingerprint(r);
 r.status='answered';r.context.restorable=true;r.result={answer:'prior'};r.reply=1;
 a.persist(r);
 const wake=()=>a.wakePlan(a.read(r.id),r.revision,'next');
 const old=site.manual_model;
 site.manual_model=true;
 assert.throws(wake,/站点绑定/);
 assert.throws(()=>a.lease(r.id),/站点绑定/);
 site.manual_model=old;
 assert.equal(wake().message,'next');
 assert.equal(h.calls.length,0);
});

test('SDK 等到工具请求时模型已被撤回，保留已发生用量但不交付或重放工具',async t=>{
 const h=await setup(t),{a,client,configure}=h;
 const committed=[],reported=[];
 const detach=a.observeSdk(client,{
  committed:out=>committed.push(out),usage:(_,u)=>reported.push(u.total_tokens)
 });
 t.after(detach);
 const response={status:'completed',usage:{total_tokens:11},output:[
  {type:'function_call',name:'write_file',id:'item',call_id:'call',
   arguments:JSON.stringify({path:'result.txt',text:'offline'})}]};
 const request={...payload,tools:[{type:'function',name:'write_file'}]};
 h.answer=()=>{
  configure({models:['other']});
  return Response.json(response);
 };
 await h.reject(client.responses.create(request),modelDenied);
 assert.equal(h.calls.length,1);
 assert.equal(h.usage().pending,0);
 assert.equal(h.usage().reported,11);
 assert.deepEqual(reported,[11]);
 assert.deepEqual(committed,[]);
 assert.deepEqual(h.waits,[]);
});

test('交互网关在收到工具请求后复核站点，恢复后可手动续同一轮，不发送未交付的工具',async t=>{
 const h=await setup(t),{a,client,configure}=h;
 const r=h.job({workspace:'isolated-copy',tools:['filesystem']});
 const committed=[],frames=[];
 const send=a.interactiveRelay(r,client,new AbortController().signal,{
  logicalRequest:{},committed:(_,output)=>committed.push(output)
 });
 const request={headers:{},body:Buffer.from(JSON.stringify({...payload,stream:true,
  tools:[{type:'function',name:'write_file'}]})).toString('base64')};
 const answer=h.answer;
 h.answer=()=>{
  configure({models:['other']});
  const response={status:'completed',usage:{total_tokens:11},output:[
   {type:'function_call',name:'write_file',id:'item',call_id:'call',
    arguments:JSON.stringify({path:'result.txt',text:'offline'})}]};
  return new Response('data: '+JSON.stringify({type:'response.completed',response})+'\n\n',
   {headers:{'content-type':'text/event-stream'}});
 };
 await h.reject(send(request,s=>frames.push(s)),modelDenied);
 assert.equal(h.calls.length,1);
 assert.equal(h.usage().reported,11);
 assert.equal(h.usage().pending,0);
 assert.deepEqual([r.meter.turns,r.meter.attempts,r.meter.tools,r.meter.used],[1,1,0,11]);
 assert.deepEqual(committed,[]);
 assert.doesNotMatch(frames.join(''),/write_file|response.completed/);
 configure(null);
 h.answer=answer;
 await send(request,s=>frames.push(s));
 assert.equal(h.calls.length,2);
 assert.deepEqual(h.calls[0],h.calls[1]);
 assert.equal(committed.length,1);
 assert.deepEqual([r.meter.turns,r.meter.attempts,r.meter.tools,r.meter.retries],[1,2,0,1]);
 assert.equal(r.summary,'done');
 await h.reject(send(request),/原网络请求已经完成/);
 assert.equal(h.calls.length,2);
});
