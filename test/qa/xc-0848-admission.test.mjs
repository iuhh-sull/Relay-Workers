// Real SQLite and runtime leases, synthetic profiles and fetch stub only.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fixture} from './fixture.mjs';

async function rig(t){
 const f=await fixture(`
   export {config} from './src/task-policy.js';
   export {withAdmission,dispatch,scheduleJob,scheduling} from './src/orchestration/scheduler.js';
   export {health} from './src/gateway.js';
   export {shared} from './src/transport/circuit.js';
 `);
 const {api}=f;
 t.after(()=>{api.shared.close();f.close()});
 // This in-memory profile selects the built-in local-test path. No sockets
 // are ever opened. The fixture rejects fetch unless a test supplies its stub.
 api.config.providers.xingchi={...api.config.providers.demo,baseURL:'http://127.0.0.1:1/v1'};
 fs.mkdirSync(api.state,{recursive:true});
 const configure=policy=>fs.writeFileSync(path.join(api.state,'scheduler.json'),JSON.stringify(policy));
 const job=api.jobInput.parse({classification:'public',task:'离线并发模拟',provider:'xingchi',approved_providers:['xingchi']});
 const need=[{provider:'xingchi',bytes:0,tokens:0}];
 const create=()=>api.withAdmission(need,()=>api.create(randomUUID(),job,'xingchi',new Map()));
 return {api,configure,job,need,create};
}

test('兼容站 A外部预留全部席位时，健康检查不能产生额外目录请求',async t=>{
 const {api,configure}=await rig(t);
 const requests=[];
 const previous=globalThis.fetch;
 globalThis.fetch=async url=>{
  requests.push(String(url));
  return Response.json({data:[{id:'sim'}]});
 };
 try{
  configure({externalSlots:{xingchi:10}});
  const blocked=await api.health('xingchi');
  assert.equal(requests.length,0);
  assert.equal(blocked.ok,false);
  configure({externalSlots:{xingchi:9}});
  const available=await api.health('xingchi');
  assert.equal(available.ok,true);
  assert.deepEqual(requests,['http://127.0.0.1:1/v1/models']);
 }finally{globalThis.fetch=previous}
});

test('休眠任务收到追问，另一任务占据唯一全局环境时不能取得第二份运行租约',async t=>{
 const {api,configure,create}=await rig(t);
 configure({slots:1});
 const first=create();
 first.status='answered';
 first.context.restorable=true;
 first.result={answer:'可恢复的答复'};
 api.persist(first);
 api.sleepJob(first.id,first.event,Date.now()+601000);
 const second=create();
 const release=api.lease(second.id);
 let extra;
 try{
  const mid=api.enqueue(first.id,'收到后继续');
  assert.throws(()=>{extra=api.lease(first.id)});
  assert.deepEqual(api.messages(first.id),[{id:mid,message:'收到后继续'}]);
 }finally{extra?.();release()}
 second.status='completed';
 api.persist(second);
 const resume=api.lease(first.id);
 resume();
});

test('正在接管前收紧兼容站 A外部预留，持有者保留，新增运行租约暂停',async t=>{
 const {api,configure,create}=await rig(t);
 configure({externalSlots:{xingchi:8}});
 const first=create(),second=create();
 const release=api.lease(first.id);
 try{
  configure({externalSlots:{xingchi:9}});
  assert.throws(()=>api.lease(second.id));
  assert.equal(api.store().db.prepare('SELECT count(*) n FROM leases').get().n,1);
 }finally{release()}
 const next=api.lease(second.id);
 next();
});

test('资源采样期间把兼容站 A外部预留提高到十席，直接创建不可继续使用旧上限',async t=>{
 const {api,configure,need}=await rig(t);
 configure({externalSlots:{xingchi:9}});
 const sample=()=>{
  configure({externalSlots:{xingchi:10}});
  return {diskFreeBytes:2**30};
 };
 let created=false;
 assert.throws(()=>api.withAdmission(need,()=>{created=true},{sample}));
 assert.equal(created,false);
});

test('资源采样期间把兼容站 A外部预留提高到十席，原排队项保持等待',async t=>{
 const {api,configure,job}=await rig(t);
 configure({externalSlots:{xingchi:9}});
 const r=api.scheduleJob(job,{priority:1,group:'local',depends_on:[]},randomUUID(),0);
 const sample=()=>{
  configure({externalSlots:{xingchi:10}});
  return {diskFreeBytes:2**30};
 };
 assert.deepEqual(api.dispatch(Date.now(),{sample}),[]);
 assert.equal(api.read(r.job_id).status,'queued');
 configure({externalSlots:{xingchi:9}});
 assert.deepEqual(api.dispatch(),[r.job_id]);
});
