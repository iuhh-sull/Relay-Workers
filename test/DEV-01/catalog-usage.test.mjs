import {test} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

// Keep catalog(), both runtime owners, real SDK, rolling windows, attempt facts
// and encrypted task storage. Replace only credentials, network and WSL.
async function load(t,backend,manual=false){
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'catalog-'));
 const out=path.join(folder,'test.mjs');
 let api;
 const paths=['HOME','USERPROFILE','LOCALAPPDATA','TMPDIR','APPDATA'];
 const previous=paths.map(k=>[k,process.env[k]]);
 const saved=globalThis.fetch;
 globalThis.fetch=async()=>{throw Error('offline test')};
 t.after(()=>{
  globalThis.fetch=saved;delete globalThis.catalogMock;
  for(const [k,v] of previous)if(v===undefined)delete process.env[k];else process.env[k]=v;
  api?.shared.close();api?.closeWindows();api?.closeStorage();
  fs.rmSync(folder,{recursive:true,force:true});
 });
 for(const key of paths)process.env[key]=folder;
 const provider={baseURL:'https://example.invalid/v1',secret:'WORKER_DEMO_KEY',model:'sim',backend};
 fs.writeFileSync(path.join(folder,'profiles.json'),JSON.stringify({providers:{demo:provider},roles:{general:'offline'}}));
 await build({stdin:{resolveDir:process.cwd(),contents:`
   export * from './src/state.ts';
   export {attend,rebuildAttend} from './src/attend.ts';
   export {Box} from './src/box.ts';
   export {requestRecovery,takeRecoveries} from './src/application/recovery-auto.ts';
   export {approveRebuild,previewRebuild} from './src/application/rebuild.ts';
   export {freezeWork} from './src/runtime/progress.ts';
   export {bindingFingerprint} from './src/runtime/idle.ts';
   export {active,startAuto} from './src/automatic.ts';
   export {config,jobInput} from './src/policy.ts';
   export {usageDetails} from './src/interfaces/usage.ts';
   export {runtime} from './src/transport/retry.ts';
   export {shared} from './src/transport/circuit.ts';
   export {closeWindows} from './src/transport/window.ts';`},
  bundle:true,platform:'node',format:'esm',packages:'external',outfile:out,
  plugins:[{name:'disposable-catalog',setup(b){
   b.onLoad({filter:/[\\/]src[\\/]box\.ts$/},()=>({contents:`
    export class Box{
     async info(){return {image:'default',image_revision:'image.fixture',available:['codex','codex-code-mode-host']}}
     async stage(){}
     async ask(q){return q.op==='open'?{opened:true}:{finished:true,code:0}}
     async close(){}
    }`}));
   b.onResolve({filter:/^\.\/gateway\.js$/},args=>
    /[\\/](?:automatic|attend)\.ts$/.test(args.importer)?{path:'local',namespace:'mock'}:undefined);
   b.onLoad({filter:/.*/,namespace:'mock'},()=>({resolveDir:process.cwd(),contents:`
    export * from './src/gateway.ts';
    import {clientFor} from './src/gateway.ts';
    export const connect=async id=>clientFor(id,'synthetic',globalThis.catalogMock);`}));
  }}]});
 api=await import(pathToFileURL(out));
 api.config.providers.demo.manual_model=manual;
 let now=Date.now();
 api.runtime.now=()=>now;
 api.runtime.sleep=async(ms,signal)=>{signal.throwIfAborted();now+=ms};
 api.runtime.random=()=>0;
 const run=async(mock,rebuild=false)=>{
  const calls=[];
  globalThis.catalogMock=async url=>{
   calls.push(String(url));
   return mock(calls.length);
  };
  const job=api.jobInput.parse({provider:'demo',approved_providers:['demo'],task:'offline',classification:'public',timeout:10});
  const r=backend==='codex'?api.create(randomUUID(),job,'demo',new Map()):api.startAuto(job,'demo',new Map());
  const view={revision:r.revision,rows:24,cols:80,write(){}};
  if(rebuild){
   r.status='interrupted';r.reply=1;r.summary='saved';
   r.meter.turns=1;r.meter.attempts=1;
   const latest={kind:'responses',at:now-50,attempt:1,wait_ms:0,headers_ms:12,duration_ms:30,status:200,outcome:'complete'};
   r.timing={attempts:1,wait_ms:0,tools:0,tool_ms:0,recent:[latest],latest};
   r.context={...r.context,binding:api.bindingFingerprint(r)};
   await api.freezeWork(r,new Map(),async()=>new Map(),[]);
   api.persist(r);
   const mid=api.enqueue(r.id,'waiting');
   const version=()=>({id:r.id,revision:r.revision,expected_version:api.read(r.id).event});
   const {proof}=api.previewRebuild(version());
   const {launch}=api.approveRebuild({...version(),proof,operation_id:randomUUID()});
   try{await api.rebuildAttend(launch.r,view,launch)}finally{launch.release()}
   assert.equal(api.messages(r.id)[0].id,mid);
   const plan=api.previewRebuild(version());
   assert.notEqual(plan.proof,proof);
   assert.deepEqual(plan.usage,api.read(r.id).meter);
  }else if(backend==='codex')await api.attend(r.id,view);
  else{
   for(let n=0;n<500&&api.active.has(r.id);n++)await delay(10);
   assert.ok(!api.active.has(r.id));
  }
  assert.ok(calls.every(u=>u===provider.baseURL+'/models'));
  const saved=api.read(r.id);
  const facts=api.factsSince(r.id,0,'attempt');
  // Committed events use wall time. Under load they can land after the simulated retry clock.
  return {calls,saved,facts,...api.usageDetails(saved,Math.max(now,Date.now()))};
 };
 return Object.assign(run,{api});
}

test('终端在上游退避时断开，保存现场并同站恢复一次，最终答复不重发',{timeout:12000},async t=>{
 const {api}=await load(t,'codex',true);
 let opened=0,requests=0,prompt,firstPoll,retrying=false;
 api.runtime.sleep=async(ms,signal)=>{
  retrying=true;
  await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
  signal.throwIfAborted();
 };
 const job=api.jobInput.parse({provider:'demo',approved_providers:['demo'],task:'keep editing',classification:'public',timeout:8});
 const r=api.create(randomUUID(),job,'demo',new Map());
 const view={revision:r.revision,rows:24,cols:80,write(){}};
 globalThis.catalogMock=async()=>{
  if(!requests++)return Response.json({error:{code:'billing_service_error'}},{status:503});
  const response={status:'completed',output:[{id:'msg_1',role:'assistant',type:'message',status:'completed',
   content:[{type:'output_text',text:'done'}]}]};
  return new Response('data: '+JSON.stringify({type:'response.completed',response})+'\n\n');
 };
 api.Box.prototype.ask=async q=>{
  if(q.op==='open'){opened++;firstPoll=true;prompt=q.confirmedPrompt;return {opened:true}}
  if(q.op==='halt')return {};
  if(firstPoll){
   firstPoll=false;
   return {request:{headers:{},body:Buffer.from(JSON.stringify({model:'sim',stream:true,input:[{role:'user',content:prompt}]})).toString('base64')}};
  }
  await delay(5);
  if(opened===1&&retrying||api.read(r.id).status==='answered')return {disconnected:true};
  return {};
 };
 await api.attend(r.id,view);
 const pending=api.requestRecovery(r.id);
 assert.equal(pending.state,'pending',JSON.stringify([pending,api.read(r.id).error]));
 let launch;
 const remaining=api.read(r.id).retry.nextAt-Date.now();
 assert.ok(remaining>0);
 await api.takeRecoveries(()=>false,p=>launch=p.launch);
 assert.equal(launch,undefined);
 await delay(remaining+10);
 await api.takeRecoveries(()=>false,p=>launch=p.launch);
 assert.ok(launch);
 try{await api.rebuildAttend(launch.r,view,launch)}finally{launch.release()}
 const saved=api.read(r.id);
 assert.equal(saved.result?.answer,'done',JSON.stringify([saved.error,saved.activity]));
 assert.equal(saved.generation,1);
 assert.equal(saved.provider,'demo');
 assert.equal(saved.reply,1);
 assert.equal(opened,2);
 assert.equal(requests,2);
 assert.equal(api.requestRecovery(r.id).state,'idle');
});

for(const stream of [false,true]){
 test('SDK '+(stream?'SSE':'JSON')+' 空白答复不能标为成功或重发，保留用量和有效原文',async t=>{
  const {api}=await load(t,'sdk');
  for(const text of ['  ok  ','',' \r\n\t ', '\u3000']){
   let calls=0;
   globalThis.catalogMock=async(url,init)=>{
    if(String(url)==='https://example.invalid/v1/models')return Response.json({data:[{id:'sim'}]});
    calls++;
    assert.equal(String(url),'https://example.invalid/v1/responses');
    assert.equal(!!JSON.parse(init.body).stream,stream);
    const response={id:'resp_1',object:'response',model:'sim',status:'completed',usage:{input_tokens:2,output_tokens:1,total_tokens:3},
     output:[{id:'msg_1',type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text,annotations:[]}]}]};
    return stream?new Response('data: '+JSON.stringify({type:'response.completed',response})+'\n\n',
     {headers:{'content-type':'text/event-stream'}}):Response.json(response);
   };
   const job=api.jobInput.parse({provider:'demo',approved_providers:['demo'],task:'offline',classification:'public',timeout:10,stream});
   const {id}=api.startAuto(job,'demo',new Map());
   for(let n=0;n<500&&api.active.has(id);n++)await delay(10);
   assert.ok(!api.active.has(id));
   const saved=api.read(id);
   assert.equal(calls,1);
   assert.equal(saved.meter.used,3);
   if(text.trim()){
    assert.equal(saved.status,'completed',saved.error);
    assert.equal(saved.result.answer,text);
   }else{
    assert.equal(saved.status,'failed',JSON.stringify(text));
    assert.equal(saved.result,undefined);
   }
  }
 });
}

for(const backend of ['codex','sdk']){
 test(backend+' 目录 503 后重试，只记两次网络尝试，一次重试，不增加模型轮数和 Token',async t=>{
  const run=await load(t,backend);
  // The SDK receives an unavailable model after the retry. No inference follows.
  const {calls,saved,facts,local,rolling,recent_attempts}=await run(n=>n===1?
   Response.json({error:{code:'billing_service_error'}},{status:503,headers:{'retry-after':'3'}}):
   Response.json({data:[{id:backend==='codex'?'sim':'other'}]}));
  assert.equal(calls.length,2);
  assert.equal(saved.status,backend==='codex'?'closed':'failed',saved.error);
  assert.deepEqual([rolling.requests,rolling.byKind.models.requests,rolling.tokens,rolling.pending],[2,2,0,0]);
  assert.deepEqual(recent_attempts.map(a=>[a.kind,a.attempt,a.status]),[['models',1,503],['models',2,200]]);
  assert.equal(local.measured_attempts,2);
  assert.equal(local.retry_and_window_wait_ms,3000);
  assert.equal(local.first_response_ms,null);
  assert.equal(local.full_response_ms,null);
  assert.deepEqual([local.attempts,local.attempts_last_60s,local.retries,local.logical_turns,saved.meter.used],[2,2,1,0,0]);
  assert.deepEqual(facts.map(f=>[f.data.attempt,f.data.turn]),[[1,0],[2,0]]);
  assert.equal(saved.retry,undefined);
 });
}

test('禁止重试的目录失败只记一次，手选模型跳过目录时记零次',async t=>{
 for(const manual of [false,true]){
  const run=await load(t,'codex',manual);
  const {calls,saved,facts,local,rolling}=await run(()=>Response.json({error:{retryable:false}},{status:503}));
  const n=manual?0:1;
  assert.deepEqual([calls.length,rolling.requests,facts.length,local.attempts??0,local.measured_attempts??0],[n,n,n,n,n]);
  assert.equal(saved.status,manual?'closed':'failed');
  assert.equal(local.logical_turns,0);
  assert.equal(local.retries??0,0);
 }
});

test('重建时目录失败，保留原答复及新失败的回执，不回滚已发生的请求',async t=>{
 const run=await load(t,'codex');
 const {calls,saved,facts,local,rolling,recent_attempts}=await run(n=>
  Response.json({error:{retryable:n===1}},{status:503}),true);
 assert.equal(calls.length,2);
 assert.equal(saved.status,'interrupted');
 assert.equal(saved.summary,'saved');
 assert.equal(saved.reply,1);
 assert.equal(rolling.requests,2);
 assert.deepEqual(facts.map(f=>f.data.attempt),[1,2,3]);
 assert.deepEqual([local.attempts,local.attempts_last_60s,local.measured_attempts,local.retries,local.logical_turns],[3,3,3,1,1]);
 assert.deepEqual([local.first_response_ms,local.full_response_ms,local.retry_and_window_wait_ms],[12,30,2000]);
 assert.deepEqual(recent_attempts.map(a=>[a.kind,a.status]),[['responses',200],['models',503],['models',503]]);
 assert.equal(saved.retry,undefined);
});
