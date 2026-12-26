import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fixture} from '../qa/fixture.mjs';

const env=await fixture(`
 export {CircuitRequest,MemoryCircuits,shared} from './src/transport/circuit.ts';
 export {accounting,windowUsage} from './src/transport/accounting.ts';
 export {closeWindows} from './src/transport/window.ts';
 export {recordTiming} from './src/transport/timing.ts';
 export {recordUsage} from './src/providers/client.ts';
 export {recover,openResponse} from './src/transport/retry.ts';
 export {channelStats,usageDetails} from './src/interfaces/usage.ts';
 export {action} from './src/interfaces/actions.ts';
 export {clientFor,observeSdk} from './src/gateway.ts';
 export {config,WorkerError} from './src/policy.ts';
 export {interactiveRelay} from './src/relay.ts';
 export {classify,Failure} from './src/limits.ts';
`);
const {CircuitRequest,MemoryCircuits,shared,accounting,windowUsage,closeWindows,recordTiming,
 recordUsage,recover,openResponse,channelStats,usageDetails,classify,Failure,WorkerError}=env.api;
after(()=>{shared.close();closeWindows();env.close()});
const start=Date.UTC(2026,11,15,12);
const invoke=promisify(execFile);
function setup(id='demo',kind='responses',estimate=9,storage=false){
 let time=start;
 const samples=[],notices=[],waits=[];
 const ctl=new AbortController();
 const clock={circuits:storage?shared:new MemoryCircuits(),now:()=>time,random:()=>0,
  sleep:async(ms,signal)=>{signal.throwIfAborted();waits.push(ms);time+=ms},
  ...(storage?{accounting}:{})};
 const opts={id,model:'sim',traffic:{kind,estimate},clock,signal:ctl.signal,
  timing:s=>samples.push(s),onWait:n=>notices.push(n)};
 return {opts,clock,ctl,samples,notices,waits};
}

test('临时计费 503 与原轮成功分别记录站方用量、缓存和自动重试原因，过滤响应正文和凭据',async()=>{
 const {opts,clock,samples,notices}=setup('bill','responses',11,true);
 const row=env.make();row.provider='bill';row.model='sim';
 const meter=row.meter;
 let sent=0;
 await recover(opts,async(report,observer)=>{
  const first=++sent===1;
  const usage=first?{prompt_tokens:13,completion_tokens:4,prompt_tokens_details:{cached_tokens:11}}:
   {input_tokens:7,output_tokens:6,total_tokens:13,input_tokens_details:{cached_tokens:3}};
  const charge=u=>{report(u);recordUsage(meter,u)};
  const response=await openResponse(async()=>Response.json(first?
    {error:{code:'billing_service_error',message:'private-detail',request_id:'diagnostic-test-only'},usage}:
    {usage,answer:'content-omit'},first?{status:503,headers:{'retry-after':'8','x-token':'sensitive-value'}}:{}),
    opts.signal,clock,body=>charge(body.usage),observer);
  charge((await response.json()).usage);
 });
 assert.equal(sent,2);
 assert.deepEqual(notices.map(n=>[n.since,n.nextAt,n.kind,n.scope,n.cause,n.category,n.attempt,n.retry_index,n.retry_limit]),
  [[start,start+8000,'responses','site','retry_after','billing',2,1,5]]);
 assert.deepEqual(samples.map(s=>[s.status,s.wait_ms,s.retryable,s.retry_decision,s.token_source,s.tokens,s.cached_tokens]),
  [[503,0,true,'eligible','reported',17,11],[200,8000,undefined,undefined,'reported',13,3]]);
 for(const item of samples)recordTiming(row,item);
 const details=usageDetails(row,clock.now());
 assert.deepEqual([details.tokens.total,details.tokens.input,details.tokens.output,details.tokens.cached],[30,20,10,14]);
 assert.deepEqual([details.rolling.requests,details.rolling.reported,details.rolling.cached],[2,30,14]);
 assert.deepEqual(details.recent_attempts,samples);
 assert.doesNotMatch(JSON.stringify([details,notices]),/private-detail|diagnostic-test-only|sensitive-value|x-token|content-omit|Bearer|https:/);
});

test('仅估算、未知、真实零及不合规缓存彼此区分，估算不会抬高任务实际消耗',async()=>{
 for(const [estimate,usage,source,tokens,cached] of [
  [7,undefined,'estimated',7,null],[null,undefined,'unknown',null,null],[3,{total_tokens:0},'reported',0,null],
  [0,undefined,'estimated',0,null],[7,{total_tokens:8,input_tokens:6,input_tokens_details:{cached_tokens:7}},'reported',8,null],
  [7,{input_tokens:5,output_tokens:2,input_tokens_details:{cached_tokens:0}},'reported',7,0]
 ]){
  const {opts,samples}=setup('sample','sdk',estimate);
  await recover(opts,async report=>{report(usage)});
  const item=samples[0];
  assert.deepEqual([item.token_source,item.tokens,item.cached_tokens],[source,tokens,cached]);
  const meter={used:0};recordUsage(meter,usage);
  assert.deepEqual([meter.used,meter.cached??null],[source==='reported'?tokens:0,cached]);
 }
});

test('明确额度、限流、协议禁止、无法安全重放、自动重试耗尽和本地中止分别诊断',async()=>{
 for(const [mode,status,code,reason,attempts] of [
  ['quota',503,'insufficient_quota','permanent',1],['group',503,'group_balance_insufficient','permanent',1],
  ['auth',401,'auth','permanent',1],['forbid',503,'billing_service_error','forbidden',1],
  ['unsafe',429,'rate_limit_exceeded','unsafe',1],['stream',0,'stream_interrupted','exhausted',6],
  ['abort',0,'none','aborted',1],['reject',0,'none','rejected',1]
 ]){
  const {opts,ctl,samples,notices}=setup(mode);
  let checks=0;
  opts.canReplay=()=>{checks++;return mode!=='unsafe'};
  await assert.rejects(recover(opts,async()=>{
   if(mode==='abort'){ctl.abort();ctl.signal.throwIfAborted()}
   if(mode==='reject')throw Error('unfiltered-text');
   throw classify(status,{error:{code,message:'unfiltered-text',retryable:mode!=='forbid'}});
  }));
  assert.equal(samples.length,attempts,mode);
  assert.equal(samples.at(-1).retry_decision,reason,mode);
  assert.equal(samples.at(-1).retryable,false);
  assert.equal(checks,mode==='unsafe'?1:attempts-1);
  assert.ok(samples.slice(0,-1).every(s=>s.retry_decision==='eligible'&&s.retryable));
  assert.doesNotMatch(JSON.stringify([samples,notices]),/unfiltered-text/);
  if(mode==='stream'){
   assert.deepEqual(notices.map(n=>n.cause),['backoff','backoff','cooldown','cooldown','cooldown']);
   assert.deepEqual(notices.map(n=>n.retry_index),[1,2,3,4,5]);
   assert.deepEqual(notices.map(n=>n.since),[start,start+2000,start+6000,start+36000,start+96000]);
  }
 }
});

test('站点与模型冷却只向另一进程暴露当前范围的诊断，读取不能取得恢复租约',async()=>{
 const provider='siblings',model='sim',modelId=JSON.stringify([provider,model]);
 const site=new CircuitRequest(shared,provider),specific=new CircuitRequest(shared,modelId);
 assert.equal(site.enter(start),0);assert.equal(specific.enter(start),0);
 site.finish(start,'temporary',8000,'billing');
 specific.finish(start,'temporary',12000,'capacity');
 site.release();specific.release();
 const view=async(model,now)=>{
  const script=`
   import {channelStats,shared} from ${JSON.stringify(env.url)};
   globalThis.fetch=async()=>{throw Error('offline')};
   const r={provider:${JSON.stringify(provider)},model:${JSON.stringify(model)}};
   const result=channelStats(r,${now});
   console.log(JSON.stringify(result));shared.close();`;
  const {stdout}=await invoke(process.execPath,['--input-type=module','-e',script],{
   cwd:env.tmp,env:{LOCALAPPDATA:env.tmp,HOME:env.tmp,TMPDIR:env.tmp},timeout:15000});
  return JSON.parse(stdout);
 };
 const a=await view(model,start+2000),b=await view('other',start+2000);
 assert.equal(a.attempts,0);
 assert.deepEqual(a.shared.site,{phase:'cooldown',until:start+8000,level:0,streak:1,category:'billing'});
 assert.deepEqual(a.shared.model,{phase:'cooldown',until:start+12000,level:0,streak:1,category:'capacity'});
 assert.deepEqual(b.shared.site,a.shared.site);assert.equal(b.shared.model,null);
 assert.doesNotMatch(JSON.stringify(a.shared),/preferred|lease|epoch|ticket|expiry|siblings|sim/);
 assert.equal((await view(model,start+8000)).shared.site.phase,'recovering');
 const probe=new CircuitRequest(shared,provider);
 assert.equal(probe.enter(start+8000),0);
 assert.equal((await view(model,start+8100)).shared.site.phase,'probing');
 probe.finish(start+8100,'success');
 assert.equal((await view(model,start+8200)).shared.site,null);
 const other=channelStats({provider:'unrelated',model},start+8200);
 assert.deepEqual(other.shared,{site:null,model:null});
});

test('共享冷却和窗口串联时保留连续等待的开始时间，首次请求不占自动重试次数',async()=>{
 const {opts,clock,notices,samples}=setup('layers','responses',10,true);
 const c=new CircuitRequest(shared,JSON.stringify(['layers','sim']));
 assert.equal(c.enter(start),0);
 c.finish(start,'temporary',9000,'capacity');c.release();
 const policy={requests:{limit:1,windowMs:18000}};
 const fs=await import('node:fs');
 const file=env.api.state+'/scheduler.json';
 fs.writeFileSync(file,JSON.stringify({sites:{layers:policy}}));
 try{
  const over=accounting.reserve('layers',{kind:'models',estimate:0},start);
  assert.ok(over.ok);accounting.settle(over.ticket,0,start);
  await recover(opts,async()=>true);
  assert.deepEqual(notices.map(n=>[n.since,n.nextAt,n.cause,n.scope,n.category,n.retry_index]),[
   [start,start+9000,'cooldown','model','capacity',0],
   [start,start+18000,'window','site',undefined,0]
  ]);
  assert.deepEqual(notices[1].window,['requests']);
  assert.equal(samples[0].wait_ms,18000);assert.equal(samples[0].attempt,1);
  assert.equal(windowUsage('layers',clock.now()).requests,1);
 }finally{fs.rmSync(file)}
});

test('交互任务正在等待和恢复后，另一进程的两项正式接口读到相同受限字段，不派单或写入任务',async()=>{
 const row=env.make('offline');
 let time=Date.now(),calls=0,during;
 const at=time;
 const read=async()=>{
  const script=`
   import {action,closeStorage,closeWindows,shared,read} from ${JSON.stringify(env.url)};
   globalThis.fetch=async()=>{throw Error('offline')};
   Date.now=()=>${time};
   const job_id=${JSON.stringify(row.id)};
   const prior=read(job_id).event;
   const usage=await action('worker_usage',{job_id});
   const diag=await action('worker_diagnostics',{job_id});
   console.log(JSON.stringify({usage,diag,prior,after:read(job_id).event}));
   shared.close();closeWindows();closeStorage();`;
  const {stdout}=await invoke(process.execPath,['--input-type=module','-e',script],{
   cwd:env.tmp,env:{LOCALAPPDATA:env.tmp,HOME:env.tmp,TMPDIR:env.tmp},timeout:15000});
  const data=JSON.parse(stdout);
  assert.equal(data.after,data.prior);
  assert.deepEqual(data.usage.recent_attempts,data.diag.recent_attempts);
  assert.deepEqual(data.usage.channel.shared,data.diag.channel.shared);
  assert.doesNotMatch(stdout,/opaque-detail|fixture-key|dummy-header|private-input|private-output|ticket|preferred|epoch/);
  return data;
 };
 const clock={circuits:shared,accounting,now:()=>time,random:()=>0,
  sleep:async(ms,signal)=>{signal.throwIfAborted();during??=await read();time+=ms}};
 const client=env.api.clientFor('demo','fixture-key',async()=>{
  calls++;
  if(calls===1)return Response.json({error:{code:'billing_service_error',message:'opaque-detail'},
    usage:{prompt_tokens:8,completion_tokens:3,prompt_tokens_details:{cached_tokens:4}}},
    {status:503,headers:{'retry-after':'8','x-trace':'dummy-header'}});
  const response={status:'completed',usage:{total_tokens:6},output:[
   {type:'message',role:'assistant',content:[{type:'output_text',text:'private-output'}]}]};
  return new Response('data: '+JSON.stringify({type:'response.completed',response})+'\n\n');
 },clock);
 const send=env.api.interactiveRelay(row,client,new AbortController().signal);
 await send({headers:{},body:Buffer.from(JSON.stringify({model:'sim',stream:true,reasoning:{effort:'high'},
  input:[{role:'user',content:'private-input'}]})).toString('base64')});
 assert.equal(calls,2);
 assert.equal(during.diag.retry.since,at);
 assert.equal(during.diag.retry.nextAt,at+8000);
 assert.equal(during.diag.retry.retry_index,1);
 assert.equal(during.diag.channel.shared.site.until,at+8000);
 assert.equal(during.diag.channel.shared.site.category,'billing');
 assert.equal(during.diag.channel.attempts,0);
 assert.equal(during.diag.recent_attempts.length,1);
 assert.equal(during.usage.tokens.total,11);
 assert.equal(during.usage.rolling.pending,0);
 const after=await read();
 assert.equal(after.diag.retry,undefined);
 assert.deepEqual(after.diag.channel.shared,{site:null,model:null});
 assert.equal(after.usage.tokens.total,17);
 assert.equal(after.usage.rolling.reported,17);
 assert.equal(after.usage.local.retry_and_window_wait_ms,8000);
 assert.deepEqual(after.diag.recent_attempts.map(s=>[s.tokens,s.retry_decision]),[[11,'eligible'],[6,undefined]]);
});

test('跨进程同时结束冷却，只有一个恢复请求。进程退出后保留等待，再由单一请求接续',async()=>{
 const id='simultaneous',model='small';
 const holder=new CircuitRequest(shared,id);
 for(let i=0;i<3;i++){
  assert.equal(holder.enter(start),0);
  holder.finish(start,'temporary',0,'site');
 }
 holder.release();
 const info=now=>channelStats({provider:id,model},now).shared.site;
 const first=start+30000;
 assert.deepEqual(info(start),{phase:'cooldown',until:first,level:1,streak:3,category:'site'});
 // The selected process exits immediately after acquisition. Other processes
 // still see its lease. No outgoing requests or secret values are required.
 const code=`
  import {shared,CircuitRequest} from ${JSON.stringify(env.url)};
  globalThis.fetch=async()=>{throw Error('offline')};
  const request=new CircuitRequest(shared,${JSON.stringify(id)});
  const next=request.enter(${first});
  console.log(JSON.stringify({next,waiting:request.waiting}));
  shared.close();`;
 const peers=await Promise.all(Array.from({length:5},async()=>{
  const {stdout}=await invoke(process.execPath,['--input-type=module','-e',code],{
   cwd:env.tmp,env:{LOCALAPPDATA:env.tmp,HOME:env.tmp,TMPDIR:env.tmp},timeout:15000});
  return JSON.parse(stdout);
 }));
 assert.equal(peers.filter(p=>p.next===0).length,1);
 assert.deepEqual(peers.filter(p=>p.next>0),Array(4).fill({
  next:first+500,waiting:{cause:'probe',category:'site'}
 }));
 assert.equal(info(first+59999).phase,'probing');
 assert.equal(info(first+60000).phase,'recovering');
 const {opts,clock,notices,samples}=setup(id,'sdk',2,true);
 let time=first+59000,sent=0;
 clock.now=()=>time;
 clock.sleep=async ms=>{time+=ms};
 await recover(opts,async()=>{sent++;return true});
 assert.equal(sent,1);
 assert.equal(notices[0].cause,'probe');
 assert.equal(notices[0].category,'site');
 assert.equal(notices[0].scope,'site');
 assert.ok(notices.every(n=>n.since===first+59000&&n.attempt===1&&n.retry_index===0));
 assert.equal(samples[0].wait_ms,1000);
 assert.equal(info(time),null);
});

test('跨进程旧记录没有类别时保留未知，非标准类别与租约信息不得出现在等待或渠道诊断中',async()=>{
 const {opts,clock,notices}=setup('legacy','sdk',3,true);
 shared.update('legacy',c=>{c.streak=1;c.until=start+2000;c.category='unrecognized-content';c.preferred='secret-ticket'});
 const first=channelStats({provider:'legacy',model:'sim'},start);
 assert.equal(first.shared.site.category,null);
 assert.equal(first.shared.site.phase,'cooldown');
 let sent=0;
 await recover(opts,async()=>{
  if(++sent===1)throw new Failure('site',true,0,false,503,'nonpublic-body');
 });
 assert.equal(sent,2);
 assert.equal(notices[0].category,undefined);
 assert.equal(notices.at(-1).category,'site');
 assert.doesNotMatch(JSON.stringify([first,notices]),/unrecognized-content|secret-ticket|nonpublic-body/);
 assert.equal(channelStats({provider:'legacy',model:'sim'},clock.now()).shared.site,null);
});

test('SDK 对 503 和成功答复中明确的数字零单独记账，不用输入估算替代已报告的零',async()=>{
 const row=env.make('zero');row.provider='zero';
 env.api.config.providers.zero={...env.api.config.providers.demo};
 const {clock}=setup('zero','sdk',null,true);
 const receipts=[];
 let calls=0;
 const client=env.api.clientFor('zero','fixture-key',async()=>++calls===1?
  Response.json({error:{code:'billing_service_error'},usage:0},{status:503}):
  Response.json({status:'completed',usage:0,output:[{type:'message',role:'assistant',
   content:[{type:'output_text',text:'done'}]}]}),clock);
 const detach=env.api.observeSdk(client,{
  timing:s=>recordTiming(row,s),usage:(_,u)=>{receipts.push(u);recordUsage(row.meter,u)}
 });
 try{
  await client.responses.create({model:'sim',input:'test',store:false});
  const details=usageDetails(row,clock.now());
  assert.equal(calls,2);
  assert.deepEqual(receipts,[0,0]);
  assert.deepEqual(details.recent_attempts.map(s=>[s.token_source,s.tokens]),[['reported',0],['reported',0]]);
  assert.equal(details.tokens.total,0);
  assert.equal(details.rolling.tokens,0);
  for(let i=0;i<12;i++)recordTiming(row,{kind:'models',at:clock.now()+i,attempt:1,wait_ms:0,
   duration_ms:0,outcome:'complete',token_source:'estimated',tokens:0,cached_tokens:null});
  assert.ok(row.timing.recent.every(item=>item.token_source==='estimated'));
  assert.equal(usageDetails(row,clock.now()+12).tokens.total,0);
 }finally{detach()}
});

test('无法确认重放安全性时保留原失败诊断和共享等待，计量只结算一次',async()=>{
 const {opts,clock,samples,notices}=setup('uncertain','sdk',5,true);
 opts.canReplay=()=>{throw Error('private-status')};
 let attempts=0;
 await assert.rejects(recover(opts,async report=>{
  attempts++;
  report({total_tokens:7});
  throw new Failure('site',true,5000,false,503);
 }),{category:'site',status:503});
 assert.equal(attempts,1);
 assert.equal(samples[0].retry_decision,'unsafe');
 assert.equal(samples[0].retryable,false);
 assert.deepEqual(notices,[]);
 assert.doesNotMatch(JSON.stringify(samples),/private-status/);
 assert.equal(shared.inspect('uncertain','sim',clock.now()).site.until,start+5000);
 const view=windowUsage('uncertain',clock.now());
 assert.deepEqual([view.pending,view.requests,view.tokens],[0,1,7]);
});

test('等待恢复名额时本机照常复查，每个连续的范围只写一次等待记录，范围改变会通知',async()=>{
 const row=env.make('offline');
 const at=Date.now();
 let time=at,calls=0,checks=0;
 const site=new CircuitRequest(shared,'demo'),model=new CircuitRequest(shared,JSON.stringify(['demo','sim']));
 for(const holder of [site,model]){
  assert.equal(holder.enter(at-1),0);
  holder.finish(at-1,'temporary',1,holder===site?'site':'capacity');
  assert.equal(holder.enter(at),0);
 }
 const clock={circuits:shared,accounting,now:()=>time,random:()=>0,
  sleep:async(ms,signal)=>{
   signal.throwIfAborted();
   assert.equal(ms,500);
   assert.equal(row.retry.cause,'probe');
   assert.equal(row.retry.since,at);
   assert.equal(row.retry.scope,time<at+30000?'site':'model');
   checks++;
   time+=ms;
   if(time===at+30000)site.finish(time,'success');
  }};
 const client=env.api.clientFor('demo','fixture-key',async()=>{
  calls++;
  const response={status:'completed',output:[
   {type:'message',role:'assistant',content:[{type:'output_text',text:'done'}]}]};
  return new Response('data: '+JSON.stringify({type:'response.completed',response})+'\n\n');
 },clock);
 const send=env.api.interactiveRelay(row,client,new AbortController().signal);
 try{
  await send({headers:{},body:Buffer.from(JSON.stringify({model:'sim',stream:true,reasoning:{effort:'high'},
   input:[{role:'user',content:'offline'}]})).toString('base64')});
  const count=env.api.store().db.prepare("SELECT count(*) AS n FROM facts WHERE job=? AND kind='recovery'").get(row.id).n;
  assert.equal(checks,120);
  assert.equal(calls,1);
  assert.equal(row.retry,undefined);
  assert.equal(row.timing.recent.at(-1).wait_ms,60000);
  assert.equal(count,2);
 }finally{site.release();model.release()}
});

test('非瞬时拒绝记录脱敏 reason_code，且不泄露原始错误文本或凭据',async()=>{
 const cases=[
  ['policy_changed',Object.assign(new Error('secret-token-123'),{name:'CapabilityDenied',reason:'changed'})],
  ['capability_denied',Object.assign(new Error('secret-token-456'),{name:'CapabilityDenied',reason:'scope'})],
  ['empty_or_duplicate_output',new WorkerError('上游响应未提供可用正文 secret-xyz')],
  ['response_too_large',new WorkerError('响应数据过大超过上限')],
  ['effort_conflict',new WorkerError('上游推理强度冲突，未交给客户端')],
  ['deadline_exceeded',new WorkerError('超过任务时限')],
  ['rejected_unknown',new Error('completely arbitrary private detail https://internal.local/x')]
 ];
 for(const [expected,err] of cases){
  const {opts,samples}=setup('reject-'+expected);
  await assert.rejects(recover(opts,async()=>{throw err}));
  assert.equal(samples.length,1,expected);
  assert.equal(samples[0].retry_decision,'rejected',expected);
  assert.equal(samples[0].reason_code,expected,expected);
  assert.doesNotMatch(JSON.stringify(samples[0]),/secret-token|secret-xyz|private detail|internal\.local/);
 }
});
