import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fixture} from '../qa/fixture.mjs';

const start=Date.UTC(2026,11,15,11);
const exec=promisify(execFile);
const extra=`
 export {config} from './src/policy.ts';
 export {localSites} from './src/application/sites.ts';
 export {dispatch,scheduleJob,scheduling,pendingJobs,assertAdmission} from './src/orchestration/scheduler.ts';
 export {providerBudget} from './src/orchestration/resources.ts';
 export {leaseProbe,tryTurn} from './src/orchestration/leases.ts';
 export {bindAppServer,compactConnected} from './src/runtime/connections.ts';
 export {requestStop} from './src/orchestration/control.ts';
 export {clientFor,catalog,observeSdk} from './src/gateway.ts';
 export {shared,MemoryCircuits} from './src/transport/circuit.ts';
 export {accounting,attemptFor,windowUsage} from './src/transport/accounting.ts';
 export {closeWindows} from './src/transport/window.ts';
 export {runtime,recover} from './src/transport/retry.ts';
 export {interactiveRelay} from './src/relay.ts';
 export {usageDetails} from './src/interfaces/usage.ts';
 import {config} from './src/policy.ts';
 for(const id of ['xingchi','alt','third'])config.providers[id]={...config.providers.demo};
`;
async function setup(t,budget){
 const f=await fixture(extra),a=f.api;
 fs.mkdirSync(a.state,{recursive:true});
 const configure=policy=>fs.writeFileSync(path.join(a.state,'scheduler.json'),JSON.stringify(policy));
 configure(budget);
 t.after(()=>{a.closeWindows();a.shared.close();f.close()});
 let now=start;
 const waits=[];
 const clock={...a.runtime,circuits:new a.MemoryCircuits(),now:()=>now,random:()=>0,
  sleep:async(n,signal)=>{signal.throwIfAborted();waits.push(n);now+=n}};
 const child=async code=>{
  const entry='import * as a from '+JSON.stringify(f.url)+';globalThis.fetch=()=>{throw Error("offline")};';
  const {stdout}=await exec(process.execPath,['--input-type=module','-e',entry+code],{
   cwd:f.tmp,env:{LOCALAPPDATA:f.tmp,HOME:f.tmp,USERPROFILE:f.tmp,TMPDIR:f.tmp},timeout:20000});
  return JSON.parse(stdout);
 };
 const job=id=>a.jobInput.parse({provider:id,approved_providers:[id],classification:'public',task:'仅用合成材料'});
 const enqueue=id=>a.scheduleJob(job(id),{priority:3,group:id,depends_on:[]},randomUUID(),0).job_id;
 const create=id=>a.create(randomUUID(),job(id),id,new Map());
 const usage=(id='demo')=>a.windowUsage(id,now);
 return {a,clock,configure,create,child,enqueue,usage,waits};
}
const limit=(n,ms)=>({limit:n,windowMs:ms});
const demand=(provider,n)=>Array.from({length:n},()=>({provider,tokens:0,bytes:0}));
const payload={model:'sim',stream:true,store:false,input:[{role:'user',content:'hello world'}]};
const request={headers:{},body:Buffer.from(JSON.stringify(payload)).toString('base64')};
const complete=(tokens=9)=>new Response('data: '+JSON.stringify({type:'response.completed',response:{
 status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'ok'}]}],
 usage:{input_tokens:tokens-2,output_tokens:2,total_tokens:tokens,input_tokens_details:{cached_tokens:2}}}})+'\n\n',{headers:{'content-type':'text/event-stream'}});

test('跨进程争用同一站 10−1−2 席，另一站独立；取消和重新放行不重排已确认记录',async t=>{
 const {a,enqueue,child}=await setup(t,{sites:{xingchi:{concurrency:10,reserved:{main:1,other:2}},alt:{concurrency:4},third:{concurrency:3}}});
 assert.deepEqual(a.providerBudget('xingchi',10),{ceiling:10,external:3,limit:7,occupied:0,occupied_job_ids:[]});
 a.assertAdmission([...demand('xingchi',7),...demand('alt',4),...demand('third',3)]);
 assert.throws(()=>a.assertAdmission(demand('xingchi',8)),/站点并发/);
 const ids=Array.from({length:10},()=>enqueue('xingchi'));
 const alt=Array.from({length:5},()=>enqueue('alt'));
 const all=await child('console.log(JSON.stringify(a.dispatch()));');
 assert.equal(new Set(all).size,all.length);
 assert.equal(all.filter(x=>ids.includes(x)).length,7);
 assert.equal(all.filter(x=>alt.includes(x)).length,4);
 assert.equal(a.scheduling(a.read(all[0])).provider_budget.occupied,0);
 const leases=new Map(all.map(id=>[id,a.lease(id)]));
 t.after(()=>{for(const release of leases.values())release()});
 const waves=await Promise.all(Array.from({length:5},()=>child('console.log(JSON.stringify(a.dispatch()));')));
 assert.deepEqual(waves.flat(),[]);
 const blocked=a.pendingJobs();
 assert.equal(blocked.length,4);
 assert.ok(blocked.every(x=>x.wait_reasons.includes('provider_slots')));
 const target=all.find(x=>ids.includes(x));
 a.requestStop(target,'cancel');
 assert.deepEqual(a.dispatch(),[],'实际运行者完成退出前保留并发名额');
 leases.get(target)();
 const promoted=await child('console.log(JSON.stringify(a.dispatch()));');
 assert.equal(promoted.length,1);assert.ok(ids.includes(promoted[0]));
 assert.equal(a.read(target).status,'cancelled');
 assert.equal(a.pendingJobs().filter(x=>x.provider==='alt').length,1);
});

test('有主终端已答复或中断立即让位，续聊与压缩重新申请，取消空闲终端不倒占',async t=>{
 const {a,create,child}=await setup(t,{sites:{demo:{concurrency:1}}});
 const first=create('demo'),second=create('demo');
 const view=()=>a.localSites({op:'list'}).sites.find(site=>site.provider==='demo');
 const own=a.lease(first.id);
 let other;
 try{
  first.status='running';first.pid=process.pid;a.persist(first);
  assert.deepEqual(view().budget.occupied_job_ids,[first.id]);
  first.status='answered';first.result={answer:'保留答复'};a.persist(first);
  assert.equal(view().available,1);
  other=a.lease(second.id);
  assert.equal(a.tryTurn(first.id),undefined);
  assert.throws(()=>a.lease(first.id),/正在执行/);
  assert.deepEqual(view().budget.occupied_job_ids,[second.id]);
  other();
  const compact=a.tryTurn(first.id);
  assert.equal(a.tryTurn(first.id),undefined);
  assert.equal(await child(`try{a.lease('${second.id}')();console.log(true)}catch{console.log(false)}`),false);
  compact();
  const follow=a.tryTurn(first.id);
  compact();
  assert.deepEqual(view().budget.occupied_job_ids,[first.id]);
  first.status='running';a.persist(first);
  follow();
  assert.equal(view().available,0);
  first.status='interrupted';a.persist(first);
  assert.equal(view().available,1);
  other=a.lease(second.id);
  a.requestStop(first.id,'cancel');
  assert.deepEqual(view().budget.occupied_job_ids,[second.id]);
 }finally{other?.();own()}
 assert.equal(view().available,1);
 assert.equal(a.read(first.id).result.answer,'保留答复');
});

test('已答复任务的 App Server 压缩先抢运行名额，站点满载时不记账，不发请求',async t=>{
 const {a,create}=await setup(t,{sites:{demo:{concurrency:1}}});
 const r=create('demo');
 r.status='answered';r.result={answer:'原答复'};a.persist(r);
 let calls=0,occupied=[];
 const listeners=new Set();
 const unbind=a.bindAppServer(r.id,{threadId:'thread',generation:0,revision:r.revision,authorized:()=>true,
  methods:['thread/compact/start'],verify:async()=>true,currentTurn:()=>undefined,
  connection:{subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn)},async request(){
   calls++;
   occupied=a.scheduling(a.read(r.id)).provider_budget.occupied_job_ids;
   for(const fn of listeners){
    fn({method:'turn/started',params:{threadId:'thread',turn:{id:'compact'}}});
    fn({method:'item/completed',params:{threadId:'thread',turnId:'compact',item:{id:'i',type:'contextCompaction'}}});
    fn({method:'turn/completed',params:{threadId:'thread',turn:{id:'compact',status:'completed'}}});
   }
   return {};
  }}});
 const other=a.lease(create('demo').id),signal=AbortSignal.timeout(3000);
 try{
  assert.equal(await a.compactConnected(r.id,signal),'blocked');
  assert.equal(calls,0);
  assert.equal(a.read(r.id).event,r.event);
  other();
  assert.equal(await a.compactConnected(r.id,signal),'compacted');
  assert.equal(calls,1);
  assert.deepEqual(occupied,[r.id]);
  assert.equal(a.scheduling(a.read(r.id)).provider_slots,1);
 }finally{other();unbind()}
});

test('显式配置站点的运行租约彼此独立，查询共享站点预算，旧池继续约束未配置站点',async t=>{
 const {a,create,configure}=await setup(t,{legacySharedPool:true,sites:{demo:{concurrency:3},alt:{concurrency:2}}});
 const leases=[];
 try{
  for(const name of ['demo','demo','demo','alt','alt','third','third'])leases.push(a.lease(create(name).id));
  assert.throws(()=>a.leaseProbe('demo'),/上限为 3/);
  assert.throws(()=>a.leaseProbe('third'),/共享并发/);
  leases.shift()();
  const probe=a.leaseProbe('demo');leases.push(probe);
  assert.throws(()=>a.lease(create('demo').id),/上限为 3/);
  configure({sites:{demo:{concurrency:5,reserved:{main:1,other:1}},alt:{concurrency:1}}});
  assert.throws(()=>a.leaseProbe('alt'),/上限为 1/);
 }finally{leases.forEach(f=>f())}
});

test('真实 relay 同站重试，503 费用和成功回执各一次，等待不占新尝试',async t=>{
 const {a,clock,create,usage,child,waits}=await setup(t,{sites:{demo:{requests:limit(1,3000),tokens:limit(100,8000)}}});
 const r=create('demo'),sent=[],notices=[];
 const http=async(url,init)=>{
  sent.push({at:clock.now(),body:String(init.body)});
  if(sent.length===1)return Response.json({error:{code:'billing_service_error'},usage:{total_tokens:9}},{status:503});
  return complete(16);
 };
 const client=a.clientFor('demo','offline-token',http,clock);
 const send=a.interactiveRelay(r,client,new AbortController().signal,{authorize(){if(r.retry)notices.push(r.retry)}});
 await send(request);
 assert.equal(sent.length,2);
 assert.equal(sent[0].body,sent[1].body);
 assert.deepEqual(waits,[2000,1000]);
 assert.deepEqual([r.meter.used,r.meter.attempts,r.meter.turns,r.meter.retries],[25,2,1,1]);
 const u=usage();
 assert.deepEqual([u.requests,u.reported,u.estimated,u.pending,u.cached],[1,25,0,0,2]);
 assert.ok(notices.some(n=>n.window?.includes('requests')));
 const other=await child('console.log(JSON.stringify(a.windowUsage("demo",'+clock.now()+')));');
 assert.equal(other.reported,25);assert.equal(other.pending,0);assert.equal(other.nextAt,clock.now()+3000);
 assert.equal(usage('alt').requests,0);
});

test('目录、标题、SDK 流与 CLI 共用两种窗口，独立统计真实用量和估算',async t=>{
 const {a,clock,usage,waits,create}=await setup(t,{sites:{demo:{requests:limit(3,1000),tokens:limit(90,2000)}}});
 let calls=0;
 const client=a.clientFor('demo','offline-token',async url=>{
  calls++;
  if(String(url).endsWith('/models'))return Response.json({data:[{id:'sim'}]});
  if(calls===2)return Response.json({status:'completed',output:[{type:'message',content:[{text:'ok'}]}]});
  if(calls===3)return complete(70);
  return complete(7);
 },clock);
 await a.catalog(client);assert.equal(usage().requests,1);
 await client.responses.create({...payload,stream:false},{maxRetries:0});
 assert.equal(usage().estimated,a.attemptFor('sdk',payload).estimate);
 const stream=await client.responses.create(payload,{maxRetries:0});
 for await(const event of stream)assert.equal(event.type,'response.completed');
 const u=usage();
 assert.equal(u.byKind.models.requests,1);assert.equal(u.byKind.sdk.requests,2);
 assert.equal(u.reported,70);assert.ok(u.estimated>0);
 const send=a.interactiveRelay(create('demo'),client,new AbortController().signal);
 const body={...payload,instructions:'Generate a title'};
 await send({headers:{},body:Buffer.from(JSON.stringify(body)).toString('base64')});
 assert.equal(calls,4);assert.ok(waits.length>0);assert.equal(clock.now(),start+2000);
 assert.equal(usage().byKind.title.requests,1);assert.equal(usage().estimated,0);
});

test('等待时取消、发出前回调失败或输入大于整个窗口都不消耗虚构请求',async t=>{
 const {a,clock,usage,configure}=await setup(t,{sites:{demo:{requests:limit(1,1200)}}});
 const opts={id:'demo',clock,traffic:a.attemptFor('responses',payload),signal:new AbortController().signal};
 let count=0;
 const send=async report=>{count++;report({total_tokens:12})};
 await assert.rejects(a.recover({...opts,onAttempt(){throw Error('write failed')}},send),/write failed/);
 assert.equal(usage().requests,0);
 configure({sites:{demo:{tokens:limit(1,5000)}}});
 await assert.rejects(a.recover(opts,send),/整个 Token 窗口/);
 assert.equal(usage().requests,0);
 configure({sites:{demo:{requests:limit(1,1200)}}});
 await a.recover(opts,send);
 const ctrl=new AbortController();
 await assert.rejects(a.recover({...opts,signal:ctrl.signal,onWait:()=>ctrl.abort()},send),e=>e.name==='AbortError');
 assert.equal(usage().requests,1);assert.equal(usage().pending,0);assert.equal(count,1);
});

test('工作台配置保留其他站点和资源设置，旧窗口不得覆盖新设置，操作回执可重查',async t=>{
 const initial={perGroup:5,sites:{alt:{concurrency:6,tokens:limit(90,500)}}};
 const {a,child}=await setup(t,initial);
 const before=a.localSites({op:'list'}),policy={concurrency:10,reserved:{main:1,other:2},requests:limit(3,1800)};
 const save={op:'save',operation_id:randomUUID(),expected_hash:before.hash,provider:'xingchi',policy};
 const saved=a.localSites(save);
 assert.notEqual(saved.hash,before.hash);
 assert.deepEqual(a.localSites(save),saved);
 assert.throws(()=>a.localSites({...save,provider:'alt'}),/不一致/);
 assert.throws(()=>a.localSites({...save,operation_id:randomUUID()}),/已变更/);
 const read=await child('console.log(JSON.stringify(a.localSites({op:"list"})))');
 const current=read.sites.find(r=>r.provider==='xingchi');
 assert.equal(read.hash,saved.hash);assert.equal(current.available,7);
 assert.deepEqual(current.policy,policy);
 assert.equal(current.rolling.requestLimit,3);
 assert.deepEqual(read.sites.find(r=>r.provider==='alt').policy,initial.sites.alt);
 const next={...save,operation_id:randomUUID(),expected_hash:saved.hash};
 for(const value of [{concurrency:-1},{reserved:{main:1}},{tokens:{limit:0,windowMs:3}},{credentials:'none'}])
  assert.throws(()=>a.localSites({...next,policy:value}));
 assert.throws(()=>a.localSites({...next,provider:'none'}),/站点不存在/);
 a.localSites({...next,policy:null});
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(a.state,'scheduler.json'))),initial);
});

test('双窗口限制排队，已批准任务等待期间收紧或放宽无需重启',async t=>{
 const policy={sites:{demo:{requests:limit(1,3000),tokens:limit(10,9000)}}};
 const {a,clock,configure,enqueue,waits}=await setup(t,policy);
 const id=enqueue('demo'),slot=a.accounting.reserve('demo',{kind:'responses',estimate:7},start);
 a.accounting.settle(slot.ticket,{total_tokens:12},start);
 const reasons=a.pendingJobs(start)[0];
 assert.deepEqual(reasons.wait_reasons,['window_requests','window_tokens']);
 assert.equal(reasons.next_window_at,start+9000);
 assert.deepEqual(a.dispatch(start+2999),[]);
 assert.deepEqual(a.pendingJobs(start+3000)[0].wait_reasons,['window_tokens']);
 assert.deepEqual(a.dispatch(start+8999),[]);
 const notes=[];
 const sleep=clock.sleep;
 clock.sleep=async(n,signal)=>{await sleep(n,signal);configure({sites:{demo:{requests:limit(2,3000)}}})};
 const response=await a.recover({clock,traffic:{kind:'responses',estimate:6},id:'demo',signal:new AbortController().signal,
  onWait:n=>notes.push(n)},async report=>{report(4);return 'complete'});
 assert.equal(response,'complete');assert.equal(notes.length,1);
 assert.deepEqual(notes[0].window,['requests','tokens']);
 assert.deepEqual(waits,[5000]);
 assert.deepEqual(a.dispatch(clock.now()),[id]);
 const usage=a.usageDetails(a.read(id),clock.now());
 assert.equal(usage.rolling.reported,16);
});

test('每站独立 2 席，兼容模式接收超过 2 MiB 的多行流并告警，严格模式不重试',async t=>{
 const {a,create,configure,clock}=await setup(t,{});
 a.assertAdmission([...demand('demo',2),...demand('alt',2),...demand('third',2)]);
 assert.throws(()=>a.assertAdmission(demand('demo',3)),/站点并发/);
 const r=create('demo');
 const client={apiKey:'synthetic-only',baseURL:'https://example.invalid/v1'};
 const data={...payload,reasoning:{effort:'high'},input:[{role:'user',content:'A'.repeat(2200000)}]};
 const body={headers:{},body:Buffer.from(JSON.stringify(data)).toString('base64')};
 let sent=0,commits=0;
 const reply=JSON.stringify({type:'response.completed',response:{status:'completed',reasoning:{effort:'medium'},output:[
  {type:'message',role:'assistant',content:[{type:'refusal',refusal:'已完成'}]}]}},null,2);
 const send=a.interactiveRelay(r,client,new AbortController().signal,{clock,committed(){commits++},request:async()=>{
  sent++;
  return new Response('data: {"type":"response.future","item":{"type":"future"}}\r\n\r\ndata: {"type":"response.refusal.delta","delta":"已完成"}\n\n'+
    reply.split('\n').map(s=>'data: '+s).join('\r\n')+'\r\n\r\n')
 }});
 await send(body);
 assert.equal(commits,1);assert.equal(r.meter.effort_conflict,true);assert.equal(r.summary,'已完成');
 configure({sites:{demo:{request_mib:2}}});
 await assert.rejects(send(body),/Compact/);assert.equal(sent,1);
 configure({sites:{demo:{request_mib:4,strict_effort:true,effort_policy:'strict'}}});
 await assert.rejects(send(body),/强度冲突/);assert.equal(sent,2);assert.equal(commits,1);
});
