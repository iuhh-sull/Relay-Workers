import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from '../qa/fixture.mjs';

const env=await fixture(`
 export {recover} from './src/transport/retry.ts';
 export {MemoryCircuits} from './src/transport/circuit.ts';
 export {Failure,classify} from './src/limits.ts';
`);
after(()=>env.close());
const {recover,MemoryCircuits,Failure,classify}=env.api;

function setup(retry={retry_mode:'continuous'}){
 let now=Date.UTC(2026,11,19);
 const ctrl=new AbortController(),attempts=[],notices=[],samples=[];
 const clock={circuits:new MemoryCircuits(),random:()=>0,now:()=>now,
  sleep:async(ms,signal)=>{
   signal.throwIfAborted();
   assert.ok(Number.isFinite(ms)&&ms>0);
   now+=ms;
  }};
 const opts={id:'demo',model:'sim',traffic:{kind:'responses',estimate:1},clock,retry,signal:ctrl.signal,
  onAttempt(n){attempts.push(n);assert.ok(attempts.length<=13,'意外重复请求')},
  onWait:n=>notices.push(n),timing:s=>samples.push(s)};
 return {opts,ctrl,attempts,notices,samples};
}

test('持续重试跨两轮后成功，实际请求编号连续，每轮仅重置重试序号',async()=>{
 const {opts,attempts,notices,samples}=setup();
 let sent=0;
 const result=await recover(opts,async()=>{
  if(++sent<=12)throw new Failure('network',true);
  return 'received';
 });
 assert.equal(result,'received');
 assert.equal(sent,13);
 assert.deepEqual(attempts,Array.from({length:13},(_,i)=>i+1));
 assert.deepEqual(notices.map(n=>[n.retry_mode,n.retry_round,n.retry_index,n.retry_limit,n.attempt]),
  Array.from({length:12},(_,i)=>['continuous',1+Math.floor(i/5),i%5+1,5,i+2]));
 assert.deepEqual(samples.map(s=>s.attempt),attempts);
 assert.deepEqual(samples.slice(1).map(s=>s.wait_ms/1000),[2,4,8,16,30,30,4,8,16,30,30,4]);
 assert.ok(samples.slice(0,-1).every(s=>s.retry_decision==='eligible'&&s.retryable));
 assert.equal(samples.at(-1).outcome,'complete');
});

test('持续重试保留站方等待期限，首发前共享冷却不占用轮内次数，辅助请求仍有上限',async()=>{
 const {opts,attempts,notices,samples}=setup();
 const initial={...opts,retry:{retry_mode:'off'},onAttempt:undefined,timing:undefined};
 await assert.rejects(recover(initial,async()=>{throw new Failure('network',true,67000)}),Failure);
 await recover(opts,async()=>{
  if(attempts.length<7)throw new Failure('network',true,attempts.length===6?92000:0);
  return 'ok';
 });
 assert.equal(notices[0].retry_index,0);
 assert.equal(samples[0].wait_ms,67000);
 assert.equal(notices.at(-1).retry_round,2);
 assert.equal(notices.at(-1).retry_index,1);
 assert.equal(samples.at(-1).wait_ms,92000);
 for(const kind of ['models','title','sdk_title']){
  const job=setup({retry_mode:'continuous',retry_limit:1});
  job.opts.traffic.kind=kind;
  await assert.rejects(recover(job.opts,async()=>{throw new Failure('network',true)}),Failure);
  assert.equal(job.attempts.length,2);
  assert.equal(job.samples.at(-1).retry_decision,'exhausted');
 }
});

test('持续重试进入第二轮等待时取消，立即退出且不再发起第七次请求',async()=>{
 for(const onlyRetry of [false,true]){
  const {opts,ctrl,attempts,notices}=setup();
  const stop=onlyRetry?new AbortController():ctrl;
  if(onlyRetry)opts.stopRetry=stop.signal;
  const sleep=opts.clock.sleep;
  opts.clock.sleep=async(ms,signal)=>{
   if(notices.length===6)stop.abort();
   await sleep(ms,signal);
  };
  await assert.rejects(recover(opts,async()=>{throw new Failure('network',true)}),{name:'AbortError'});
  assert.equal(ctrl.signal.aborted,!onlyRetry);
  assert.equal(attempts.length,6);
  assert.equal(notices.length,6);
  assert.equal(notices.at(-1).retry_round,2);
  assert.equal(notices.at(-1).retry_index,1);
 }
});

test('停止后续重试不截断正在返回的成功答复',async()=>{
 const {opts,ctrl,attempts}=setup();
 const stop=new AbortController();
 opts.stopRetry=stop.signal;
 const result=await recover(opts,async()=>{
  if(attempts.length===1)throw new Failure('network',true);
  stop.abort();
  return 'complete';
 });
 assert.equal(result,'complete');
 assert.equal(ctrl.signal.aborted,false);
 assert.deepEqual(attempts,[1,2]);
});

test('每次重放都重新核对，持续模式尊重不可重放、站点禁止重试和永久错误',async()=>{
 for(const [reason,error,count] of [
  ['unsafe',new Failure('network',true),6],
  ['forbidden',classify(503,{error:{retryable:false}}),1],
  ['permanent',classify(401,{error:{code:'unauthorized'}}),1]
 ]){
  const {opts,attempts,notices,samples}=setup();
  if(reason==='unsafe')opts.canReplay=()=>attempts.length<6;
  await assert.rejects(recover(opts,async()=>{throw error}),e=>e===error);
  assert.equal(attempts.length,count,reason);
  assert.equal(notices.length,count-1,reason);
  assert.equal(samples.at(-1).retry_decision,reason);
  assert.equal(samples.at(-1).retryable,false);
 }
});

test('有限模式和旧配置的重试次数不含首发，关闭自动重试时只发送一次',async()=>{
 for(const [retry,limit] of [
  [{retry_mode:'limited',retry_limit:7},7],[{retry_mode:'off',retry_limit:3},0],
  [{retry_limit:2},2],[{retry_limit:0},0],[{retries:false},0]
 ]){
  const {opts,attempts,notices,samples}=setup(retry);
  const error=new Failure('network',true);
  await assert.rejects(recover(opts,async()=>{throw error}),e=>e===error);
  assert.equal(attempts.length,limit+1);
  assert.deepEqual(notices.map(n=>[n.retry_index,n.retry_limit,n.attempt]),
   Array.from({length:limit},(_,i)=>[i+1,limit,i+2]));
  assert.equal(samples.at(-1).retry_decision,'exhausted');
 }
});
