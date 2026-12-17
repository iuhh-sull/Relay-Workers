import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

// The gateway is excluded so neither scheduling nor the child can contact a site.
const {outputFiles}=await build({
 stdin:{resolveDir:path.resolve(import.meta.dirname,'../..'),contents:`
  export * from './src/orchestration/scheduler.js';
  export {providerBudget} from './src/orchestration/resources.js';
  export {state,jobInput} from './src/policy.js';
  export {create,read,persist,lease,capacity,closeStorage} from './src/state.js';
  import {config} from './src/policy.js';
  for(const id of ['xingchi','keyruo','second','third'])config.providers[id]={...config.providers.mock};
 `},
 format:'esm',bundle:true,platform:'node',target:'node24',packages:'external',write:false,
 plugins:[{name:'offline',setup(b){
  b.onResolve({filter:/\/gateway\.js$/},()=>({path:'gateway',namespace:'offline'}));
  b.onLoad({filter:/.*/,namespace:'offline'},()=>({contents:`
   export const metric=()=>({cooldown:0}),route=j=>[j.provider];
   export const safeEnv=()=>{throw Error('offline')};`}));
 }}]
});
const needs=(n,provider='xingchi')=>Array.from({length:n},()=>({provider,bytes:0,tokens:0}));

async function fixture(t){
 const tmp=fs.mkdtempSync(path.join(import.meta.dirname,'admission-'));
 const old=process.env.LOCALAPPDATA;
 process.env.LOCALAPPDATA=tmp;
 let api;
 t.after(()=>{
  api?.closeStorage();
  if(old===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=old;
  fs.rmSync(tmp,{recursive:true,force:true});
 });
 const file=path.join(tmp,'offline.mjs'),url=pathToFileURL(file).href;
 fs.writeFileSync(file,outputFiles[0].contents);
 fs.writeFileSync(path.join(tmp,'profiles.json'),JSON.stringify({
  providers:{mock:{baseURL:'https://example.invalid/v1',secret:'WORKER_MOCK_KEY',model:'sim',backend:'codex'}},
  roles:{general:'本地模拟'}
 }));
 api=await import(url);
 assert.equal(path.dirname(api.state),tmp);
 fs.mkdirSync(api.state,{recursive:true});
 const configure=value=>fs.writeFileSync(path.join(api.state,'scheduler.json'),JSON.stringify(value));
 const job=provider=>api.jobInput.parse({provider,approved_providers:[provider],task:'离线调度',classification:'public'});
 const queue=(group,provider='xingchi')=>api.scheduleJob(job(provider),
  {priority:1,group,depends_on:[]},randomUUID(),0).job_id;
 const create=(provider='xingchi')=>api.create(randomUUID(),job(provider),provider,new Map()).id;
 function child(code){
  const result=spawnSync(process.execPath,['--input-type=module','-e',
   'import * as api from '+JSON.stringify(url)+'; const need='+JSON.stringify(needs(1))+';'+code],
   {cwd:tmp,env:{LOCALAPPDATA:tmp,HOME:tmp,USERPROFILE:tmp,TMPDIR:tmp},encoding:'utf8',timeout:10000});
  assert.equal(result.status,0,result.stderr);
  return result.stdout.trim();
 }
 return {api,configure,queue,create,child};
}

test('默认为主端预留兼容站 A一席，显式零和插件上限各自生效',async t=>{
 const {api,configure}=await fixture(t);
 assert.deepEqual(api.providerBudget('xingchi',api.capacity('xingchi')),{ceiling:10,external:1,limit:9,occupied:0,occupied_job_ids:[]});
 assert.deepEqual(api.providerBudget('keyruo',api.capacity('keyruo')),{ceiling:5,external:0,limit:5,occupied:0,occupied_job_ids:[]});
 api.assertAdmission([...needs(9),...needs(5,'keyruo'),...needs(2,'mock')]);
 let registered=false;
 assert.throws(()=>api.withAdmission(needs(10),()=>{registered=true}),/站点并发/);
 assert.equal(registered,false);
 assert.throws(()=>api.assertAdmission(needs(6,'keyruo')),/站点并发/);
 configure({externalSlots:{xingchi:0,keyruo:3},byProvider:{xingchi:25}});
 api.assertAdmission([...needs(10),...needs(2,'keyruo'),...needs(2,'mock')]);
 assert.throws(()=>api.assertAdmission(needs(11)),/站点并发/);
 assert.throws(()=>api.assertAdmission(needs(3,'keyruo')),/站点并发/);
 configure({externalSlots:{xingchi:4},byProvider:{xingchi:3},slots:4});
 api.assertAdmission([...needs(3),...needs(1,'mock')]);
 assert.throws(()=>api.assertAdmission(needs(4)),/站点并发/);
 configure({externalSlots:{keyruo:0}});
 assert.equal(api.providerBudget('xingchi',10).limit,9);
});

test('共用 SQLite 的创建预留和排队公平轮转均受外部席位约束',async t=>{
 const {api,configure,queue,child}=await fixture(t);
 configure({externalSlots:{xingchi:9}});
 const a=queue('first'),b=queue('first'),c=queue('second');
 const now=Date.now();
 for(const [index,id] of [a,b,c].entries()){
  const r=api.read(id);
  r.created=new Date(now-100+index).toISOString();
  api.persist(r,r.event);
 }
 api.withAdmission(needs(1),()=>{
  const out=child(`
   console.log(api.dispatch().length);
   try{api.withAdmission(need,()=>console.log('duplicate'))}catch(e){console.log(e.message)}`);
  assert.match(out,/^0\r?\n站点并发/);
  const details=api.scheduling(api.read(a));
  assert.deepEqual(details.provider_budget,{ceiling:10,external:9,limit:1,occupied:0,occupied_job_ids:[]});
  assert.equal(details.provider_slots,0);
  assert.equal(details.resources.occupied,1);
  assert.ok(details.wait_reasons.includes('provider_slots'));
 });
 child('api.withAdmission(need,()=>process.exit(0))');
 assert.deepEqual(api.dispatch(now),[a]);
 // Awaiting a user's confirmation does not itself consume a provider slot.
 assert.doesNotThrow(()=>api.assertAdmission(needs(1)));
 const finished=api.read(a);
 finished.status='completed';api.persist(finished,finished.event);
 api.closeStorage();
 assert.deepEqual(api.dispatch(now),[c]);
 assert.equal(api.read(b).status,'queued');
 configure({externalSlots:{xingchi:8}});
 assert.deepEqual(api.dispatch(now),[b]);
});

test('超额预留只暂停对应站点，非法配置阻止新任务，改正后原队列可继续',async t=>{
 const {api,configure,queue}=await fixture(t);
 const a=queue('first'),b=queue('second','keyruo');
 configure({externalSlots:{xingchi:12}});
 assert.deepEqual(api.dispatch(),[b]);
 assert.equal(api.scheduling(api.read(a)).provider_slots,0);
 for(const externalSlots of [{xingchi:-1},{xingchi:1.5},{xingchi:'1'},{xingch:3},null]){
  configure({externalSlots});
  assert.throws(()=>api.assertAdmission(needs(1)),/invalid_budget/);
  assert.equal(api.providerBudget('xingchi',10).limit,0);
  assert.ok(api.pendingJobs()[0].wait_reasons.includes('invalid_budget'));
  assert.deepEqual(api.dispatch(),[]);
 }
 configure({});
 assert.deepEqual(api.dispatch(),[a]);
});

test('仅运行中的会话占 provider slot，历史和待确认记录保留但不占位',async t=>{
 const {api,configure,create,queue}=await fixture(t);
 configure({externalSlots:{xingchi:0},sites:{xingchi:{concurrency:1}}});
 for(const status of ['answered','completed','failed','interrupted','sleeping','awaiting_confirmation','paused']){
  const r=api.read(create('xingchi'));r.status=status;
  if(['answered','completed','sleeping'].includes(status))r.result={answer:'已保留'};
  api.persist(r);
 }
 const pending=queue('next');
 assert.deepEqual(api.providerOccupiedJobs('xingchi'),[]);
 assert.equal(api.scheduling(api.read(pending)).provider_slots,1);
 const running=api.read(create('xingchi'));running.status='running';running.pid=process.pid;api.persist(running);
 assert.deepEqual(api.providerOccupiedJobs('xingchi'),[running.id]);
 assert.equal(api.scheduling(api.read(pending)).provider_slots,0);
 assert.deepEqual(api.scheduling(api.read(pending)).provider_budget.occupied_job_ids,[running.id]);
});

test('另一进程在采样和写入之间抢到最后一席时，旧快照不得再创建',async t=>{
 const {api,configure,queue,child}=await fixture(t);
 configure({externalSlots:{xingchi:9}});
 const waiting=queue('last');
 // sample runs after reading the active rows but before taking the write lock.
 let promoted,created=false;
 const sample=()=>{
  promoted=child('console.log(api.dispatch().join())');
  return {diskFreeBytes:2**30};
 };
 assert.doesNotThrow(()=>api.withAdmission(needs(1),()=>{created=true},{sample}));
 assert.equal(promoted,waiting);
 assert.equal(created,true);
 assert.equal(api.read(waiting).status,'awaiting_confirmation');
});

test('兼容站 A和 兼容站 B 各剩两席时独立于第三方共享池，单站预算只限制对应站点',async t=>{
 const {api,configure,create,child,queue}=await fixture(t);
 configure({legacySharedPool:true,externalSlots:{xingchi:8,keyruo:3},byProvider:{mock:1,second:1}});
 const thirdParty=[...needs(1,'mock'),...needs(1,'second')];
 api.assertAdmission([...needs(2),...needs(2,'keyruo'),...thirdParty]);
 assert.throws(()=>api.assertAdmission(needs(2,'mock')),/站点并发/);
 assert.throws(()=>api.assertAdmission([...thirdParty,...needs(1,'third')]),/站点并发/);
 const queued=api.read(queue('shared','third')),xc=api.read(queue('xc'));
 api.withAdmission(thirdParty,()=>{
  const details=api.scheduling(queued);
  assert.equal(details.provider_budget.limit,2);
  assert.equal(details.provider_slots,0);
  assert.ok(details.wait_reasons.includes('shared_slots'));
  assert.equal(api.scheduling(xc).provider_slots,2);
 });
 const releases=[];
 const take=provider=>releases.push(api.lease(create(provider)));
 try{
  take('mock');
  assert.throws(()=>api.lease(create('mock')),/上限为 1/);
  take('xingchi');take('xingchi');
  take('keyruo');take('keyruo');
  take('second');
  assert.throws(()=>api.lease(create('third')),/共享并发/);
  assert.throws(()=>api.lease(create('keyruo')),/上限为 2/);
  const next=create();
  const check='try{api.lease('+JSON.stringify(next)+')();console.log("OK")}catch(e){console.log(e.message)}';
  assert.match(child(check),/上限为 2/);
  releases[1]();
  assert.equal(child(check),'OK');
 }finally{for(const release of releases)release()}
});

test('运行租约在确认或恢复前重读新预算，已有租约保留，非法配置停止新租约',async t=>{
 const {api,configure,create}=await fixture(t);
 const first=create(),next=create(),release=api.lease(first);
 try{
  configure({externalSlots:{xingchi:9}});
  assert.throws(()=>api.lease(next),/上限为 1/);
  configure({externalSlots:{xingchi:10}});
  assert.throws(()=>api.lease(next),/没有可用/);
  configure({externalSlots:{xingchi:-1}});
  assert.throws(()=>api.lease(next),/配置无效/);
  configure({externalSlots:{xingchi:0},byProvider:{xingchi:1}});
  assert.throws(()=>api.lease(next),/上限为 1/);
 }finally{release()}
 api.lease(next)();
});
