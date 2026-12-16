import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fixture} from '../qa/fixture.mjs';

// Both processes share only this test's temporary gateway database.
const local=await fixture(`
 export {CircuitRequest,MemoryCircuits,shared} from './src/transport/circuit.ts';
 export {recover,openResponse} from './src/transport/retry.ts';
 export {classify} from './src/limits.ts';`);
const {CircuitRequest,MemoryCircuits,shared,recover,openResponse,classify}=local.api;
after(()=>{shared.close();local.close()});
const epoch=Date.UTC(2026,11,15,12);
const signal=new AbortController().signal;
const exec=promisify(execFile);
const child=async (id,model)=>{
 const script=`
  import {shared,recover} from ${JSON.stringify(local.url)};
  globalThis.fetch=async()=>{throw Error('offline')};
  let time=${epoch};
  const waits=[];
  const clock={circuits:shared,now:()=>time,sleep:async ms=>{waits.push(ms);time+=ms},random:()=>0};
  await recover({id:${JSON.stringify(id)},model:${JSON.stringify(model)},clock,signal:new AbortController().signal,
   traffic:{kind:'sdk',estimate:1}},async()=>true);
  shared.close();
  console.log(JSON.stringify(waits));`;
 const {stdout}=await exec(process.execPath,['--input-type=module','-e',script],{
  cwd:local.tmp,env:{LOCALAPPDATA:local.tmp,HOME:local.tmp,TMPDIR:local.tmp},timeout:15000});
 return JSON.parse(stdout);
};

test('首次临时错误即跨进程共享站方等待，站点和模型各自生效',async()=>{
 const clock={circuits:shared,now:()=>epoch,random:()=>0,sleep:async()=>assert.fail('原请求已停止')};
 for(const [id,status,code,headers,expected] of [
  ['rate',429,'rate_limit_exceeded',{'retry-after':'9'},9000],
  ['busy',503,'billing_service_error',{'retry-after':new Date(epoch+21000).toUTCString()},21000],
  ['model',503,'model_capacity_exceeded',{'retry-after-ms':'4500'},4500],
  ['auth',401,'invalid_api_key',{'retry-after':'30'},0]
 ]){
  let calls=0;
  await assert.rejects(recover({id,model:'small',signal,clock,canReplay:()=>false,traffic:{kind:'responses',estimate:1}},
   async()=>openResponse(async()=>{calls++;return Response.json({error:{code}},{status,headers})},signal,clock)),{status});
  assert.equal(calls,1);
  shared.close();
  if(id==='model')assert.deepEqual(await child(id,'large'),[]);
  assert.deepEqual(await child(id,'small'),expected?[expected]:[],id);
 }
});

test('并发成功或较短等待不能提前解禁，站方时间到达后只允许一条恢复请求',()=>{
 const store=new MemoryCircuits();
 const [a,b,late,one,two,three]=Array.from({length:6},()=>new CircuitRequest(store,'sim'));
 for(const request of [a,b,late])assert.equal(request.enter(epoch),0);
 a.finish(epoch,'temporary',9000);
 b.finish(epoch+100,'temporary',1000);
 late.finish(epoch+300,'success');
 assert.equal(one.enter(epoch+500),epoch+9000);
 // The original waiter has priority until it cancels or its grace expires.
 assert.equal(one.enter(epoch+9000),epoch+10000);
 a.release();
 assert.equal(one.enter(epoch+9000),0);
 assert.ok(two.enter(epoch+9000)>epoch+9000);
 one.finish(epoch+9001,'aborted');
 assert.equal(two.enter(epoch+9001),0);
 two.finish(epoch+9100,'temporary',1200);
 assert.equal(three.enter(epoch+9200),epoch+39100);
});

test('同批迟到的更长站方要求可以延长冷却，恢复后旧回执无法重开',()=>{
 const store=new MemoryCircuits();
 const [a,b,c,late,older,waiter]=Array.from({length:6},()=>new CircuitRequest(store,'sim'));
 for(const r of [a,b,c,late,older])assert.equal(r.enter(epoch),0);
 a.finish(epoch,'temporary',40000);
 b.finish(epoch,'temporary');
 c.finish(epoch,'temporary',3000);
 assert.equal(waiter.enter(epoch+1000),epoch+40000);
 late.finish(epoch+2000,'temporary',60000);
 assert.equal(waiter.enter(epoch+40000),epoch+62000);
 assert.equal(c.enter(epoch+62000),0);
 c.finish(epoch+62100,'success');
 older.finish(epoch+62200,'temporary',80000);
 assert.equal(waiter.enter(epoch+62300),0);
});

test('早于本次错误的成功请求不抹掉后续故障，恢复后允许同站并发',()=>{
 const store=new MemoryCircuits();
 const [a,b,c,late,one,two]=Array.from({length:6},()=>new CircuitRequest(store,'sim'));
 for(const r of [a,b,c,late])assert.equal(r.enter(epoch),0);
 a.finish(epoch,'temporary');
 b.finish(epoch,'temporary');
 late.finish(epoch+1000,'success');
 c.finish(epoch+2000,'temporary');
 assert.equal(one.enter(epoch+3000),epoch+32000);
 assert.equal(c.enter(epoch+32000),0);
 c.finish(epoch+32100,'success');
 assert.equal(one.enter(epoch+32200),0);
 assert.equal(two.enter(epoch+32200),0);
});

test('恢复请求租约失效后，原请求下一次正常尝试仍可更新共享等待',()=>{
 const store=new MemoryCircuits();
 const [old,fresh,peer]=Array.from({length:3},()=>new CircuitRequest(store,'sim'));
 assert.equal(old.enter(epoch),0);
 old.finish(epoch,'temporary',3000);
 assert.equal(old.enter(epoch+3000),0);
 assert.equal(fresh.enter(epoch+64000),0);
 fresh.finish(epoch+65000,'success');
 old.finish(epoch+66000,'temporary',120000);
 assert.equal(old.enter(epoch+68000),0);
 old.finish(epoch+69000,'temporary',7000);
 assert.equal(peer.enter(epoch+70000),epoch+76000);
});

test('目录与两种标题请求成功均不清除主请求连续故障或提前恢复',async()=>{
 for(const kind of ['models','title','sdk_title']){
  const circuits=new MemoryCircuits(),waits=[];
  let now=epoch;
  const clock={circuits,now:()=>now,random:()=>0,sleep:async ms=>{waits.push(ms);now+=ms}};
  const send=(type,fail=false)=>recover({id:'sim',model:type==='models'?undefined:'small',signal,clock,
   traffic:{kind:type,estimate:1},canReplay:()=>false},async()=>{
    if(fail)throw classify(503,{error:{code:'billing_service_error'}});
    return true;
   });
  await assert.rejects(send('responses',true),{status:503});
  await send(kind);
  await assert.rejects(send('sdk',true),{status:503});
  await send(kind);
  await assert.rejects(send('responses',true),{status:503});
  await send(kind);
  assert.deepEqual(waits,[30000],kind);
  await assert.rejects(send('sdk',true),{status:503});
  await send('responses');
  assert.deepEqual(waits,[30000,60000],kind);
 }
});

test('辅助请求自身故障可由相同请求恢复，主请求成功也可恢复同站',async()=>{
 for(const kind of ['models','title','sdk_title']){
  const circuits=new MemoryCircuits(),waits=[];
  let now=epoch;
  const clock={circuits,now:()=>now,random:()=>0,sleep:async ms=>{waits.push(ms);now+=ms}};
  for(const type of [kind,'responses']){
   let calls=0;
   await recover({id:'sim',signal,clock,traffic:{kind,estimate:0}},async()=>{
    if(++calls<=3)throw classify(503,{error:{code:'billing_service_error'}});
    return true;
   });
   await recover({id:'sim',signal,clock,traffic:{kind:type,estimate:1}},async()=>true);
  }
  assert.deepEqual(waits,[2000,4000,30000,2000,4000,30000]);
 }
});
