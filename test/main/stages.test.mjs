import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fixture} from '../qa/fixture.mjs';
import {ledgerTest} from '../qa/evidence.mjs';

async function environment(t){
 const {api,make,tmp,close}=await fixture(`
  export {action} from './src/interfaces/actions.js';
  export {dispatch,pendingJobs} from './src/orchestration/scheduler.js';
  export {dependencySummary} from './src/orchestration/dependencies.js';
  export {localAcceptance} from './src/application/acceptance.js';
  export {save} from './src/policy.js';`);
 t.after(close);
 const job=api.jobInput.parse({task:'仅做下一步',provider:'demo',approved_providers:['demo'],classification:'public'});
 const stage=(depends_on,requirement)=>api.action('worker_enqueue',{job,operation_id:randomUUID(),expected_version:0,depends_on,requirement});
 function answer(r){
  r=api.read(r.id);
  r.reply=(r.reply??0)+1;r.status='completed';r.result={answer:'仅原任务可见的结果'};
  api.persist(r);
  return r;
 }
 function decide(id,decision='accepted'){
  const {reply,event:expected_version}=api.read(id);
  const params={job_id:id,reply,expected_version};
  const {proof}=api.localAcceptance({op:'preview',...params});
  return api.localAcceptance({op:'decide',decision,...params,proof,operation_id:randomUUID()});
 }
 return {api,make,tmp,job,stage,answer,decide};
}

test('按本人决定放行，撤回后取消原待确认并保留消息和独立副本，重开仍能恢复',async t=>{
 const {api,make,stage,answer,decide}=await environment(t);
 const a=answer(make()),b=answer(make());
 const {job_id:id}=await stage([a.id,b.id],'accepted');
 const queue=()=>api.pendingJobs().find(v=>v.job_id===id);
 assert.deepEqual(queue().wait_reasons,['dependency_accepted']);
 decide(a.id);assert.deepEqual(api.dispatch(),[]);
 decide(b.id);
 api.closeStorage();
 assert.deepEqual(api.dispatch(),[id]);
 const original=api.read(id);
 assert.equal(original.status,'awaiting_confirmation');
 assert.ok(!api.instructions(original,api.snapshot(original)).includes('原任务'));
 assert.ok(!api.instructions(original,api.snapshot(original)).includes(a.id));
 assert.equal(api.snapshot(original).size,0);
 assert.equal(api.dependencySummary(original).changed,false);
 const next=api.enqueue(id,'保留这条待发消息',randomUUID(),original.event);
 decide(a.id,'changes_requested');
 assert.equal(api.dependencySummary(api.read(id)).changed,true);
 assert.throws(()=>api.lease(id),/前置任务/);
 assert.deepEqual(api.dispatch(),[]);
 assert.equal(api.read(id).status,'queued');
 assert.equal(api.messages(id)[0].id,next);
 assert.equal(api.read(id).revision,original.revision+1);
 decide(a.id);
 assert.deepEqual(api.dispatch(),[id]);
 const release=api.lease(id);
 try{
  answer(a);
  api.dispatch();
  assert.equal(api.read(id).status,'awaiting_confirmation','确认中的租约不可收回');
 }finally{release()}
 assert.throws(()=>api.lease(id),/前置任务/);
 api.dispatch();
 assert.deepEqual(queue().wait_reasons,['dependency_accepted']);
 decide(a.id);
 assert.deepEqual(api.dispatch(),[id]);
 assert.equal(api.read(id).meter.turns,0);
 assert.equal(api.read(id).staged,original.staged);
 assert.equal(api.messages(id).length,1);
});

test('核验需有匹配的真实测试记录，接受和只读检查均不能代替核验，下一份答复重新等待',async t=>{
 const {api,stage,decide,tmp}=await environment(t);
 const input=api.jobInput.parse({task:'核对合成输出',workspace:'isolated-copy',tools:['filesystem'],
  provider:'demo',classification:'public',approved_providers:['demo']});
 const r=api.create(randomUUID(),input,'demo',new Map());
 fs.writeFileSync(path.join(tmp,'ledger.test.mjs'),"import test from 'node:test';import assert from 'node:assert/strict';test('本机测试',()=>assert.equal(2+2,4))");
 const {evidence,command,test:run}=ledgerTest(tmp);
 assert.equal(run.status,0);
 function submit(){
  const record=api.read(r.id);
  record.status='completed';record.reply=(record.reply??0)+1;
  record.result={...api.save(r.id,new Map(),new Map(),input,evidence,record.reply),answer:'核对完成',evidence};
  api.persist(record);
 }
 submit();
 const {job_id:id}=await stage([r.id],'verified');
 const check=(name,cmd=command)=>api.action(name,{job_id:r.id,op:'record',commands:[cmd],scope:[],
  operation_id:randomUUID(),expected_version:api.read(r.id).event});
 decide(r.id);
 assert.equal((await check('worker_review')).verified,true);
 assert.deepEqual(api.pendingJobs()[0].wait_reasons,['dependency_verified']);
 assert.deepEqual(api.dispatch(),[]);
 assert.equal((await check('worker_verify')).verified,true);
 assert.deepEqual(api.dispatch(),[id]);
 assert.equal((await check('worker_verify','node --test missing.mjs')).verified,false);
 assert.throws(()=>api.lease(id),/前置任务/);
 assert.deepEqual(api.dispatch(),[]);
 assert.equal((await check('worker_verify')).verified,true);
 assert.deepEqual(api.dispatch(),[id]);
 submit();
 assert.deepEqual(api.dispatch(),[]);
 assert.equal(api.dependencySummary(api.read(id)).items[0].reason,'dependency_verified');
 assert.equal(api.read(id).status,'queued');
});

test('无依赖不能附加条件，消息不接收调度参数，未设置条件的旧任务仍按完整答复放行',async t=>{
 const {api,make,stage,answer}=await environment(t);
 const r=make();
 await assert.rejects(stage([],'verified'),/前置/);
 await assert.rejects(api.action('worker_enqueue',{job_id:r.id,requirement:'accepted',expected_version:r.event,
  operation_id:randomUUID(),message:'消息'}),/调度参数/);
 const child=await stage([r.id]);
 assert.equal(api.pendingJobs()[0].wait_reasons[0],'dependency');
 answer(r);
 assert.deepEqual(api.dispatch(),[child.job_id]);
 assert.equal(api.read(child.job_id).context.approvalBasis,undefined);
});
