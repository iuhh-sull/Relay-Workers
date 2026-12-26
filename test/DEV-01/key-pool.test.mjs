import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {testTemp} from '../temp.mjs';
import {fixture} from '../qa/fixture.mjs';

test('KeyPool: 429/quota/auth 0ms 热切不污染站点熔断，5xx 不盲切全池，全池冷却等待最早恢复与 vaultStamp 自动解禁',async t=>{
 const f=await fixture(`
  export {MemoryKeyPool,SqliteKeyPool,KeyPoolRequest} from './src/transport/key-pool.ts';
  export {MemoryCircuits} from './src/transport/circuit.ts';
  export {recover} from './src/transport/retry.ts';
  export {Failure} from './src/limits.ts';
 `);
 t.after(f.close);
 const {MemoryKeyPool,SqliteKeyPool,KeyPoolRequest,MemoryCircuits,recover,Failure}=f.api;

 const mkClock=()=>{
  let now=1_000_000;
  const sleeps=[];
  const circuits=new MemoryCircuits();
  const keyPool=new MemoryKeyPool();
  return {
   clock:{
    now:()=>now,
    random:()=>0,
    sleep:async ms=>{sleeps.push(ms);now+=ms},
    circuits,
    keyPool
   },
   advance:ms=>{now+=ms},
   sleeps,
   circuits,
   keyPool
  };
 };

 // 1. 429 on primary -> 0ms hot-swap to k2, site circuit remains untouched, sample records slot_id & key_rotated
 {
  const {clock,sleeps,circuits,keyPool}=mkClock();
  const slots=[{id:'primary',stamp:'s1'},{id:'k2',stamp:'s2'}];
  const used=[],samples=[];
  const res=await recover({
   id:'siteA',signal:new AbortController().signal,clock,
   traffic:{kind:'responses',estimate:100},
   keyPool:{slots,strategy:'priority'},
   timing:s=>samples.push(s)
  },async(_r,_o,slotId)=>{
   used.push(slotId);
   if(slotId==='primary')throw new Failure('rate',true,12000,false,429);
   return 'ok-from-'+slotId;
  });
  assert.equal(res,'ok-from-k2');
  assert.deepEqual(used,['primary','k2']);
  assert.equal(sleeps.length,0);
  assert.equal(samples[0].slot_id,'primary');
  assert.equal(samples[0].key_rotated,undefined);
  assert.equal(samples[1].slot_id,'k2');
  assert.equal(samples[1].key_rotated,true);
  // Site circuit was NOT poisoned
  const siteState=circuits.update('siteA',c=>({...c}));
  assert.equal(siteState.streak,0);
  assert.equal(siteState.until,0);
  // Primary slot is in cooldown; k2 is healthy
  const summary=Object.fromEntries(keyPool.inspect('siteA',clock.now()).map(s=>[s.slot_id,s]));
  assert.equal(summary.primary.phase,'cooldown');
  assert.equal(summary.k2.phase,'healthy');
  assert.equal(summary.k2.ok_count,1);
 }

 // 2. 401 auth_failed & quota exhausted hot-swap cleanly; updating vaultStamp auto-unbans primary!
 {
  const {clock,sleeps,keyPool}=mkClock();
  const slots=[{id:'primary',stamp:'v1'},{id:'k2',stamp:'v2'},{id:'k3',stamp:'v3'}];
  const used=[];
  const res=await recover({
   id:'siteB',signal:new AbortController().signal,clock,
   keyPool:{slots,strategy:'priority'}
  },async(_r,_o,slotId)=>{
   used.push(slotId);
   if(slotId==='primary')throw new Failure('auth',false,0,false,401);
   if(slotId==='k2')throw new Failure('quota',false,0,false,429);
   return 'ok-'+slotId;
  });
  assert.equal(res,'ok-k3');
  assert.deepEqual(used,['primary','k2','k3']);
  assert.equal(sleeps.length,0);

  // If primary's key is replaced (stamp v1 -> v1-new), next call auto-unbans primary and picks it first!
  const used2=[];
  const res2=await recover({
   id:'siteB',signal:new AbortController().signal,clock,
   keyPool:{slots:[{id:'primary',stamp:'v1-new'},{id:'k2',stamp:'v2'},{id:'k3',stamp:'v3'}],strategy:'priority'}
  },async(_r,_o,slotId)=>{
   used2.push(slotId);
   return 'unbanned-'+slotId;
  });
  assert.equal(res2,'unbanned-primary');
  assert.deepEqual(used2,['primary']);
  const primarySum=keyPool.inspect('siteB',clock.now()).find(s=>s.slot_id==='primary');
  assert.equal(primarySum.phase,'healthy');
 }

 // 3. All slots auth_failed -> surfaces auth error immediately without hanging 30m
 {
  const {clock,sleeps}=mkClock();
  const slots=[{id:'primary',stamp:'a'},{id:'k2',stamp:'b'}];
  await assert.rejects(()=>recover({
   id:'siteC',signal:new AbortController().signal,clock,
   keyPool:{slots}
  },async()=>{throw new Failure('auth',false,0,false,401)}),e=>e instanceof Failure&&e.category==='auth');
  assert.equal(sleeps.length,0);
 }

 // 4. Upstream 503 site failure does NOT rotate away or burn k2; runs standard backoff on primary
 {
  const {clock,sleeps,keyPool}=mkClock();
  const slots=[{id:'primary'},{id:'k2'}];
  const used=[];
  const res=await recover({
   id:'siteD',signal:new AbortController().signal,clock,
   keyPool:{slots,strategy:'priority'}
  },async(_r,_o,slotId)=>{
   used.push(slotId);
   if(used.length===1)throw new Failure('site',true,0,false,503);
   return 'recovered';
  });
  assert.equal(res,'recovered');
  assert.deepEqual(used,['primary','primary']);
  assert.ok(sleeps.length>=1);
  const k2Sum=keyPool.inspect('siteD',clock.now()).find(s=>s.slot_id==='k2');
  assert.equal(k2Sum.err_count,0);
  assert.equal(k2Sum.phase,'healthy');
 }

 // 5. All slots hit 429 -> waits for earliest slot cooldown (k2: 5s vs primary: 20s) then succeeds
 {
  const {clock,sleeps}=mkClock();
  const slots=[{id:'primary'},{id:'k2'}];
  const used=[];
  const res=await recover({
   id:'siteE',signal:new AbortController().signal,clock,
   keyPool:{slots,strategy:'priority'}
  },async(_r,_o,slotId)=>{
   used.push(slotId);
   if(used.length===1)throw new Failure('rate',true,20000,false,429);
   if(used.length===2)throw new Failure('rate',true,5000,false,429);
   return 'after-wait-'+slotId;
  });
  assert.equal(res,'after-wait-k2');
  assert.deepEqual(used,['primary','k2','k2']);
  assert.ok(sleeps.some(ms=>ms>=5000&&ms<=15000));
 }

 // 6. Non-replayable (canReplay=false) or forbidden=true never hot-swaps
 {
  const {clock}=mkClock();
  const slots=[{id:'primary'},{id:'k2'}];
  const used=[];
  await assert.rejects(()=>recover({
   id:'siteF',signal:new AbortController().signal,clock,
   keyPool:{slots},
   canReplay:()=>false
  },async(_r,_o,slotId)=>{used.push(slotId);throw new Failure('rate',true,0,false,429)}),Failure);
  assert.deepEqual(used,['primary']);
 }

 // 7. Cross-process SqliteKeyPool single-probe lease prevents thundering herd + round_robin distribution
 {
  const dir=testTemp('keypool-db-');
  const db1=new SqliteKeyPool(dir);
  const db2=new SqliteKeyPool(dir);
  t.after(()=>{db1.close();db2.close();fs.rmSync(dir,{recursive:true,force:true})});
  const slots=[{id:'primary'},{id:'k2'}];

  // Round-robin distributes across primary and k2
  const rr1=new KeyPoolRequest(db1,'siteG',slots,'round_robin');
  const rr2=new KeyPoolRequest(db2,'siteG',slots,'round_robin');
  const a1=rr1.acquire(1000);
  rr1.finish(1001,'success');
  const a2=rr2.acquire(1002);
  rr2.finish(1003,'success');
  assert.equal(a1.ok&&a1.slotId,'primary');
  assert.equal(a2.ok&&a2.slotId,'k2');

  // Put both slots in cooldown until t=16000
  const p1=new KeyPoolRequest(db1,'siteH',slots,'priority');
  assert.equal(p1.acquire(1000).slotId,'primary');
  p1.finish(1000,'rate',{retryMs:15000});
  assert.equal(p1.acquire(1000).slotId,'k2');
  p1.finish(1000,'rate',{retryMs:15000});

  // At t=17000, db1 gets single-probe lease on primary, db2 gets k2, and a 3rd caller sees probe wait!
  const probe1=new KeyPoolRequest(db1,'siteH',slots,'priority');
  const probe2=new KeyPoolRequest(db2,'siteH',slots,'priority');
  const probe3=new KeyPoolRequest(db2,'siteH',slots,'priority');
  const r1=probe1.acquire(17000);
  const r2=probe2.acquire(17000);
  const r3=probe3.acquire(17000);
  assert.deepEqual(r1,{ok:true,slotId:'primary',probing:true});
  assert.deepEqual(r2,{ok:true,slotId:'k2',probing:true});
  assert.equal(r3.ok,false);
  assert.equal(r3.reason,'probe');
  probe1.finish(17100,'success');
  probe2.release();
  // Read-only inspect sees primary healthy without acquiring leases
  const ro=new SqliteKeyPool(dir);
  const snap=ro.inspect('siteH',17200);
  assert.equal(snap.find(x=>x.slot_id==='primary').phase,'healthy');
 }
});
