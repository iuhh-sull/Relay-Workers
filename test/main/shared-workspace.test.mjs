import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {fixture} from '../qa/fixture.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const stamp=expected_version=>({expected_version,operation_id:randomUUID()});

async function project(t,enabled=true){
 const f=await fixture(`
  export {localWorkspace} from './src/application/workspaces.ts';
  export {collectAfterCommand,localCollection,finishCollection} from './src/application/collection.ts';
  export {recentMerge} from './src/application/merge-undo.ts';
  export {CommandRefresh} from './src/runtime/command-refresh.ts';
  export {applyWorkspaceSync,workspaceSyncSummary} from './src/runtime/workspace-sync.ts';
  export {save} from './src/task-policy.ts';
 `);
 t.after(f.close);
 const a=f.api,folder=fs.mkdtempSync(path.join(path.dirname(f.tmp),'relay-shared-')),bundle='project';
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true,maxRetries:5}));
 const host=file=>fs.readFileSync(path.join(folder,file),'utf8');
 const edit=(file,text)=>fs.writeFileSync(path.join(folder,file),text);
 edit('left.js','left');
 edit('right.js','right');
 const {destination}=a.localWorkspace({op:'list'}).sites[0];
 const first=a.localWorkspace({op:'save',folder,bundle,provider:'demo',assistant_id:'default',access:'exec',
  mode:'auto',destination,task:'First change',...stamp(0)});
 const second=a.localWorkspace({op:'use',bundle,task:'Second change',...stamp(1)});
 assert.notEqual(first.job_id,second.job_id);
 a.localCollection({op:'set',bundle,mode:'merge',workspace_version:1,after_command:enabled,...stamp(0)});

 function task({job_id}){
  const r=a.read(job_id),refresh=new a.CommandRefresh();
  r.status='running';r.pid=process.pid;r.context.toolRuntime={terminal:'desk',workspaceSync:2};
  a.persist(r);
  const base=a.snapshot(r),copy=new Map(base),received=[];
  // Each PTY checks its own bytes before accepting a host refresh.
  const box={syncCheckpoint:randomUUID(),addInputs(){},async ask(q){
   assert.equal(q.op,'sync_put');
   const bytes=Buffer.from(q.data,'base64'),current=copy.get(q.name);
   assert.equal(hash(bytes),q.sha256);
   received.push(q.name);
   if(current?.equals(bytes))return {ok:true,identical:true,next:bytes.length};
   if((current&&hash(current))!==q.previous_sha256)return {conflict:true,next:bytes.length};
   copy.set(q.name,bytes);
   return {ok:true,added:!current,refreshed:!!current,next:bytes.length};
  }};
  let now=0;
  async function command(duringCapture){
   refresh.observe({tool:'run',state:'finished',code:0,timeout:false,result_sha256:hash('success')});
   const scan=refresh.flush(r,now+=3000);
   await scan;
   await a.applyWorkspaceSync(r,base,box);
   if(scan)return a.collectAfterCommand(r,base,async()=>{
    const captured=new Map(copy);
    await duringCapture?.();
    return captured;
   },()=>refresh.clearToWrite(r));
  }
  function answer(){
   r.reply=1;
   r.result={...a.save(r.id,base,copy,r.job,[],1),answer:'finished'};
   r.status='answered';
   a.finishCollection(r,base);
   delete r.pid;
   a.persist(r);
   return r.result.collection;
  }
  const batch=()=>a.recentMerge(r.id)?.batch;
  const undo=()=>a.localCollection({op:'undo',job_id,batch:batch(),confirmed:true,remove_additions:true,operation_id:randomUUID()});
  return {command,answer,batch,undo,received,edit:(name,text)=>copy.set(name,Buffer.from(text)),
   read:name=>copy.get(name)?.toString(),sync:()=>a.workspaceSyncSummary(r),
   collect:()=>a.localCollection({op:'collect',job_id})};
 }
 return {one:task(first),two:task(second),host,edit,folder};
}

test('同一项目的独立副本只互通获准写回的文件，各自的修改和撤销互不覆盖',async t=>{
 const {one,two,host,folder}=await project(t);
 one.edit('left.js','one');
 one.edit('added.js','added');
 two.edit('right.js','two');
 assert.equal(two.read('left.js'),'left');
 assert.equal((await one.command()).merged,2);
 assert.equal(host('left.js'),'one');
 assert.equal(host('right.js'),'right');
 assert.equal(two.read('added.js'),undefined);
 assert.equal((await two.command()).merged,1);
 assert.deepEqual(two.received.sort(),['added.js','left.js']);
 assert.equal(two.read('left.js'),'one');
 assert.equal(host('right.js'),'two');
 assert.equal(one.read('right.js'),'right');
 assert.equal((await one.command()).changed,0);
 assert.deepEqual(one.received,['right.js']);
 assert.equal(one.read('right.js'),'two');
 assert.equal(one.answer().pending,0);
 assert.equal(two.answer().pending,0);
 assert.deepEqual(one.undo().restored.sort(),['added.js','left.js']);
 assert.equal(fs.existsSync(path.join(folder,'added.js')),false);
 assert.equal(host('left.js'),'left');
 assert.equal(host('right.js'),'two');
 assert.equal(one.collect().undone,2);
 assert.deepEqual(two.undo().restored,['right.js']);
 assert.equal(host('right.js'),'right');
});

test('同一文件并发写回时，后完成的任务保留自己的修改并报告冲突',async t=>{
 const {one,two,host}=await project(t);
 one.edit('left.js','winner');
 two.edit('left.js','other');
 // Both jobs saw the same input. The first writer commits during the second capture.
 const result=await two.command(async()=>{assert.equal((await one.command()).merged,1)});
 assert.equal(result.conflicts,1);
 assert.equal(two.batch(),undefined);
 assert.equal(host('left.js'),'winner');
 assert.equal(await two.command(),undefined);
 assert.equal(two.sync().conflicts,1);
 assert.equal(two.read('left.js'),'other');
 assert.equal(two.answer().conflicts,1);
 assert.equal(host('left.js'),'winner');
 assert.equal(one.answer().pending,0);
 assert.deepEqual(one.undo().restored,['left.js']);
 assert.equal(host('left.js'),'left');
});

test('第二份副本确认刷新后可以接续修改，逆序撤销保留各自基线',async t=>{
 const {one,two,host}=await project(t);
 one.edit('left.js','one');
 await one.command();
 assert.equal((await two.command()).changed,0);
 assert.equal(two.read('left.js'),'one');
 two.edit('left.js','two');
 assert.equal((await two.command()).merged,1);
 assert.equal(host('left.js'),'two');
 assert.equal(one.answer().conflicts,1);
 assert.deepEqual(one.undo().conflicts,['left.js']);
 assert.equal(host('left.js'),'two');
 assert.equal(two.answer().pending,0);
 assert.deepEqual(two.undo().restored,['left.js']);
 assert.equal(host('left.js'),'one');
 assert.deepEqual(one.undo().restored,['left.js']);
 assert.equal(host('left.js'),'left');
});

test('用户在 IDE 保存后两份副本都不会覆盖，撤销也不会替换用户的版本',async t=>{
 const {one,two,host,edit}=await project(t);
 one.edit('left.js','one');
 await one.command();
 await two.command();
 two.edit('left.js','two');
 edit('left.js','IDE');
 assert.equal(await two.command(),undefined);
 assert.equal(two.sync().conflicts,1);
 assert.equal(two.read('left.js'),'two');
 assert.equal(two.answer().conflicts,1);
 assert.equal(one.answer().conflicts,1);
 assert.deepEqual(one.undo().conflicts,['left.js']);
 assert.equal(host('left.js'),'IDE');
});

test('共享项目新增敏感内容时只同步已获准的文件，待核对期间暂缓另一任务写回',async t=>{
 const {one,two,host,edit}=await project(t);
 one.edit('left.js','reviewed code');
 await one.command();
 edit('.env','LOCAL_FIXTURE=test');
 edit('pending.txt','password="demo123"');
 two.edit('right.js','unpublished');
 assert.equal(await two.command(),undefined);
 assert.deepEqual(two.received,['left.js']);
 assert.equal(two.read('left.js'),'reviewed code');
 assert.equal(two.read('.env'),undefined);
 assert.equal(two.read('pending.txt'),undefined);
 assert.ok(two.sync().review_required);
 assert.doesNotMatch(JSON.stringify(two.sync()),/demo123|pending\.txt/);
 assert.equal(two.batch(),undefined);
 assert.equal(host('right.js'),'right');
});

test('未开启命令后写回时，自动工作区也不向另一任务暴露未完成的改动',async t=>{
 const {one,two,host}=await project(t,false);
 one.edit('left.js','draft');
 assert.equal(await one.command(),undefined);
 await two.command();
 assert.equal(host('left.js'),'left');
 assert.equal(two.read('left.js'),'left');
 assert.deepEqual(two.received,[]);
 assert.equal(one.answer().merged,1);
 await two.command();
 assert.equal(two.read('left.js'),'draft');
});
