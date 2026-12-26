import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fixture} from '../qa/fixture.mjs';

const success={tool:'run',state:'finished',code:0,timeout:false,result_sha256:'a'.repeat(64)};
async function project(t,options={}){
 const f=await fixture(`
  export {localWorkspace} from './src/application/workspaces.ts';
  export {requestAgentMessage} from './src/application/agent-message.ts';
  export {workspaceSyncSummary,applyWorkspaceSync,syncWorkspace} from './src/runtime/workspace-sync.ts';
  export {evidenceRow} from './src/runtime/execution.ts';
  export {CommandRefresh} from './src/runtime/command-refresh.ts';
 `);
 t.after(f.close);
 const a=f.api,folder=fs.mkdtempSync(path.join(path.dirname(f.tmp),'relay-refresh-')),bundle='project';
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true,maxRetries:5}));
 const put=(file,value='data')=>fs.writeFileSync(path.join(folder,file),value);
 put('base.txt','base');
 const {destination}=a.localWorkspace({op:'list'}).sites[0];
 const {job_id}=a.localWorkspace({op:'save',folder,bundle,provider:'demo',assistant_id:'default',access:'exec',
  mode:'auto',destination,task:'inspect files',expected_version:0,operation_id:randomUUID(),...options});
 const r=a.read(job_id);
 r.pid=process.pid;r.status='running';r.context.toolRuntime={terminal:'desk',workspaceSync:2};
 a.persist(r);
 const base=a.snapshot(r),refresh=new a.CommandRefresh();
 const summary=()=>a.workspaceSyncSummary(r);
 const apply=ask=>a.applyWorkspaceSync(r,base,{syncCheckpoint:'test',ask,addInputs(){}});
 return {a,r,folder,put,refresh,summary,apply};
}

test('命令回执触发一次增量刷新，合并密集操作，保留隐私核对和原副本冲突保护',async t=>{
 const {a,r,put,refresh,summary,apply}=await project(t);
 put('base.txt','host change');
 put('new.txt');
 put('.env');
 put('check.txt','password="demo123"');
 for(const change of [{tool:'read_file'},{state:'started'},{state:'failed'},{code:1},{timeout:true},
  {interrupted:true},{uncertain:true},{result_sha256:undefined}]){
  refresh.observe({...success,...change});
  await refresh.flush(r,0);
  assert.equal(summary().operation,undefined);
 }
 refresh.observe(success);
 refresh.observe(success);
 await refresh.flush(r,0);
 assert.equal(summary().state,'queued');
 assert.ok(summary().review_required);
 const sent=[];
 await apply(async q=>{
  sent.push(q.name);
  if(q.name==='base.txt'){
   assert.match(q.previous_sha256,/^[a-f0-9]{64}$/);
   return {conflict:true};
  }
  return {ok:true,added:true,next:Buffer.from(q.data,'base64').length};
 });
 assert.deepEqual(sent.sort(),['base.txt','new.txt']);
 assert.equal(summary().conflicts,1);
 assert.equal(a.snapshot(a.read(r.id)).get('base.txt').toString(),'base');
 const previous=summary().operation;
 put('later.txt');
 await refresh.flush(r,5000);
 assert.equal(summary().operation,previous);
});

for(const tool of ['write_file','edit_file','apply_patch'])test(tool+' uses file receipts without shell exit fields',async t=>{
 const {a,r,put,refresh,summary,apply}=await project(t,{access:'write'});
 put('from-ide.txt');
 const receipt={tool,state:'finished',result_sha256:'a'.repeat(64)};
 for(const change of [{state:'started'},{state:'failed'},{uncertain:true},{timeout:true},
  {interrupted:true},{code:1},{result_sha256:'incomplete'}]){
  refresh.observe(a.evidenceRow({...receipt,...change}));
  await refresh.flush(r,0);
  assert.equal(summary().operation,undefined);
 }
 refresh.observe(a.evidenceRow(receipt));
 await refresh.flush(r,0);
 assert.equal(summary().state,'queued');
 await apply(async q=>({ok:true,added:true,next:Buffer.from(q.data,'base64').length}));
 assert.equal(refresh.clearToWrite(r),false,'one invalid sibling holds the entire write batch');
 refresh.finishTurn();
 refresh.observe(a.evidenceRow(receipt));
 await refresh.flush(r,3100);
 assert.equal(refresh.clearToWrite(r),true);
});

test('the next model request drains pending edits once inside the cooldown',async t=>{
 const {r,put,refresh,summary}=await project(t);
 refresh.observe(success);
 await refresh.flush(r,0);
 put('latest.txt');
 refresh.observe(success);
 await refresh.flush(r,20);
 assert.equal(summary().operation,undefined);
 await refresh.flush(r,25,true);
 assert.equal(summary().state,'queued');
 assert.equal(refresh.flush(r,26,true),undefined);
});

test('多次命令合并为一次尾部刷新，不在空闲轮询中重复扫描',async t=>{
 const {r,put,refresh,summary,apply}=await project(t);
 refresh.observe(success);
 await refresh.flush(r,0);
 assert.equal(summary().operation,undefined);
 put('later.txt');
 for(const now of [50,100,150]){
  refresh.observe(success);
  await refresh.flush(r,now);
  assert.equal(summary().operation,undefined);
 }
 await refresh.flush(r,5000);
 assert.equal(summary().state,'queued');
 await apply(async q=>({ok:true,added:true,next:Buffer.from(q.data,'base64').length}));
 const completed=summary().operation;
 put('next.txt');
 await refresh.flush(r,10000);
 assert.equal(summary().operation,completed);
});

test('手动同步和消息队列优先，未知的同步回执不可触发重发',async t=>{
 const {a,r,put,refresh,summary,apply}=await project(t);
 put('manual.txt');
 const manual=a.syncWorkspace({job_id:r.id,operation_id:randomUUID(),revision:r.revision});
 refresh.observe(success);
 await refresh.flush(r,0);
 assert.equal(summary().operation,manual.operation);
 await apply(async()=>{throw Error('lost reply')});
 assert.equal(summary().state,'failed');
 assert.equal(summary().unknown,1);
 refresh.observe(success);
 await refresh.flush(r,5000);
 assert.equal(summary().operation,manual.operation);
});

test('合并操作时手动请求优先，结束后不再触发旧的命令刷新',async t=>{
 const {a,r,put,refresh,summary,apply}=await project(t);
 refresh.observe(success);
 await refresh.flush(r,0);
 put('manual.txt');
 refresh.observe(success);
 const manual=a.syncWorkspace({job_id:r.id,operation_id:randomUUID(),revision:r.revision});
 await refresh.flush(r,100);
 await apply(async q=>({ok:true,added:true,next:Buffer.from(q.data,'base64').length}));
 put('unrelated.txt');
 await refresh.flush(r,5000);
 assert.equal(summary().operation,manual.operation);
});

test('源目录暂不可用时保留原副本，后续命令不能重试失败的操作',async t=>{
 const {a,r,folder,put,refresh,summary}=await project(t);
 const moved=folder+'-moved';
 fs.renameSync(folder,moved);
 try{
  refresh.observe(success);
  await refresh.flush(r,0);
 }finally{fs.renameSync(moved,folder)}
 const failed=summary();
 assert.equal(failed.state,'failed');
 put('new.txt');
 refresh.observe(success);
 await refresh.flush(r,5000);
 assert.equal(summary().operation,failed.operation);
 assert.equal(a.snapshot(a.read(r.id)).has('new.txt'),false);
});

test('待投递消息保留原队列及其同步时机',async t=>{
 const {a,r,put,refresh,summary}=await project(t);
 put('queued.txt');
 a.requestAgentMessage(a.read(r.id),'inspect the new file',randomUUID(),undefined,randomUUID());
 const pending=a.messages(r.id);
 assert.equal(pending.length,1);
 refresh.observe(success);
 await refresh.flush(r,0);
 assert.equal(summary().operation,undefined);
 assert.deepEqual(a.messages(r.id),pending);
});

for(const options of [{mode:'confirm'},{lock_manifest:true}]){
 test('不为手动模式或固定清单开启命令后刷新 '+JSON.stringify(options),async t=>{
  const {r,put,refresh,summary}=await project(t,options);
  put('later.txt');
  refresh.observe(success);
  await refresh.flush(r,0);
  assert.equal(summary()?.operation,undefined);
 });
}

test('无权访问、部分范围及不确定执行期间不接收文件',async t=>{
 const {a,r,put,refresh,summary}=await project(t);
 put('later.txt');
 for(const filtered of [
  {...r,job:{...r.job,selected_files:['base.txt']}},
  {...r,context:{...r.context,terminal:{executing:1,uncertain:true}}},
  {...r,pid:undefined},{...r,status:'interrupted'}]){
  refresh.observe(success);
  await refresh.flush(filtered,0);
  assert.equal(summary().operation,undefined);
 }
 a.localWorkspace({op:'revoke',bundle:r.job.bundle,expected_version:1,operation_id:randomUUID()});
 refresh.observe(success);
 await refresh.flush(r,5000);
 assert.equal(summary()?.operation,undefined);
});

test('恢复缺失的本机文件后，下一次命令刷新清除过期缺失计数',async t=>{
 const {r,folder,put,refresh,summary}=await project(t);
 fs.unlinkSync(path.join(folder,'base.txt'));
 refresh.observe(success);
 await refresh.flush(r,0);
 assert.equal(summary().missing_count,1);
 assert.equal(refresh.clearToWrite(r),true,'collection checks missing paths individually');
 put('base.txt','base');
 refresh.observe(success);
 await refresh.flush(r,3000);
 assert.equal(summary().missing_count??0,0);
 assert.equal(refresh.clearToWrite(r),true);
});

test('普通退出失败只阻断当前请求批次，后续独立成功回执恢复写回',async t=>{
 const {a,r,refresh}=await project(t);
 for(const tool of ['run','write_file','edit_file','apply_patch']){
  refresh.observe(a.evidenceRow({...success,code:1}));
  assert.equal(refresh.flush(r,0,true),undefined);
  assert.equal(refresh.clearToWrite(r),false);
  refresh.observe({...success,tool:'read_file'});
  await refresh.flush(r,1,true);
  assert.equal(refresh.clearToWrite(r),false,'reads cannot unlock a failed batch');
  refresh.observe(a.evidenceRow(tool==='run'?success:{tool,state:'finished',result_sha256:success.result_sha256}));
  await refresh.flush(r,2,true);
  assert.equal(refresh.clearToWrite(r),true,tool);
 }
});

test('回执不完整、超时、中断或不确定时，后续独立成功也要等完整答复',async t=>{
 const {a,r,refresh}=await project(t);
 for(const change of [{uncertain:true},{interrupted:true},{timeout:true},{timeout:undefined},
  {result_sha256:undefined},{result_sha256:'invalid'},{state:'failed'},{code:-9},{tool:'write_file'}]){
  refresh.observe(a.evidenceRow({...success,code:1,...change}));
  await refresh.flush(r,0,true);
  refresh.observe({...success,code:1});
  await refresh.flush(r,1,true);
  refresh.observe(success);
  await refresh.flush(r,2,true);
  assert.equal(refresh.clearToWrite(r),false,JSON.stringify(change));
  refresh.finishTurn();
  refresh.observe(success);
  await refresh.flush(r,3,true);
  assert.equal(refresh.clearToWrite(r),true);
 }
});

for(const failedFirst of [true,false])test('同批成败混合只刷新输入，暂缓提前写回，失败先到 '+failedFirst,async t=>{
 const {r,put,refresh,summary,apply}=await project(t);
 const failed={...success,code:1};
 put('from-host.txt');
 for(const row of failedFirst?[failed,success]:[success,failed])refresh.observe(row);
 await refresh.flush(r,0);
 assert.equal(summary().state,'queued');
 await apply(async q=>({ok:true,added:true,next:Buffer.from(q.data,'base64').length}));
 assert.equal(refresh.clearToWrite(r),false);
 refresh.observe(success);
 await refresh.flush(r,3000);
 assert.equal(refresh.clearToWrite(r),false);
 refresh.finishTurn();
 refresh.observe(success);
 await refresh.flush(r,6000);
 assert.equal(refresh.clearToWrite(r),true);
});
