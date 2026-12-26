import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fixture} from '../qa/fixture.mjs';

async function project(t,enabled=true){
 const f=await fixture(`
  export {localWorkspace} from './src/application/workspaces.ts';
  export {collectAfterCommand,localCollection,finishCollection} from './src/application/collection.ts';
  export {recentMerge} from './src/application/merge-undo.ts';
  export {refreshBeforeTurn,workspaceSyncSummary} from './src/runtime/workspace-sync.ts';
  export {CommandRefresh} from './src/runtime/command-refresh.ts';
  export {save} from './src/task-policy.ts';
 `);
 t.after(f.close);
 const a=f.api,folder=fs.mkdtempSync(path.join(path.dirname(f.tmp),'relay-live-')),bundle='workspace';
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true,maxRetries:5}));
 const target=path.join(folder,'main.js');
 fs.writeFileSync(target,'initial');
 fs.writeFileSync(path.join(folder,'keep.js'),'keep');
 const {destination}=a.localWorkspace({op:'list'}).sites[0];
 const {job_id}=a.localWorkspace({op:'save',folder,bundle,provider:'demo',assistant_id:'default',
  access:'exec',mode:'auto',destination,task:'Change code',expected_version:0,operation_id:randomUUID()});
 const r=a.read(job_id);
 r.pid=process.pid;r.status='running';r.context.toolRuntime={terminal:'desk',workspaceSync:2};
 a.persist(r);
 const setting=(after_command,expected_version,options={})=>a.localCollection({op:'set',bundle,mode:'merge',
  workspace_version:1,after_command,expected_version,operation_id:randomUUID(),...options});
 setting(enabled,0);
 const base=a.snapshot(r),files=new Map(base);
 const update=value=>files.set('main.js',Buffer.from(value));
 const live=(read=async()=>files,ok=()=>true)=>a.collectAfterCommand(r,base,read,ok);
 const content=()=>fs.readFileSync(target,'utf8');
 const answer=()=>{
  r.reply=1;
  r.result={...a.save(r.id,base,files,r.job,[],1),answer:'finished'};
  r.status='answered';
  a.finishCollection(r,base);
  delete r.pid;
  a.persist(r);
  return r.result.collection;
 };
 const undo=()=>a.localCollection({op:'undo',job_id:r.id,batch:a.recentMerge(r.id).batch,confirmed:true,operation_id:randomUUID()});
 return {a,r,folder,files,setting,live,update,target,content,answer,undo};
}

test('command changes are visible before an answer, do not echo, and support undo in reverse order',async t=>{
 const {a,r,live,update,content,answer,undo}=await project(t);
 update('first');
 assert.equal((await live()).merged,1);
 assert.equal(content(),'first');
 assert.equal(a.read(r.id).reply??0,0);
 assert.equal(a.read(r.id).result,undefined);
 await a.refreshBeforeTurn(r);
 assert.equal(a.workspaceSyncSummary(r).operation,undefined);
 update('second');
 assert.equal((await live()).merged,1);
 assert.equal(content(),'second');
 update('initial');
 assert.equal((await live()).merged,1);
 assert.equal(content(),'initial');
 assert.equal(answer().pending,0);
 undo();assert.equal(content(),'second');
 undo();assert.equal(content(),'first');
 undo();assert.equal(content(),'initial');
});

test('a mixed request stays local until an independent successful command, then undo restores the host',async t=>{
 const {a,r,update,live,content,answer,undo}=await project(t);
 const refresh=new a.CommandRefresh();
 const run={tool:'run',state:'finished',code:0,timeout:false,result_sha256:'a'.repeat(64)};
 const flush=async()=>{
  const scan=refresh.flush(r,0,true);
  assert.ok(scan);
  await scan;
  await live(undefined,()=>refresh.clearToWrite(r));
 };
 update('incomplete');
 refresh.observe({...run,code:7});
 refresh.observe({tool:'edit_file',state:'finished',result_sha256:run.result_sha256});
 await flush();
 assert.equal(content(),'initial');
 assert.equal(a.recentMerge(r.id),undefined);
 update('fixed');
 refresh.observe(run);
 await flush();
 assert.equal(content(),'fixed');
 assert.equal(a.read(r.id).result,undefined);
 assert.equal(answer().pending,0);
 undo();
 assert.equal(content(),'initial');
});

test('an IDE removal holds the same path and aliases but unrelated edits still reach the host',async t=>{
 const {a,r,folder,live,update,content,files}=await project(t);
 const removed=path.join(folder,'keep.js');
 fs.unlinkSync(removed);
 const refresh=new a.CommandRefresh();
 refresh.observe({tool:'run',state:'finished',code:0,timeout:false,result_sha256:'a'.repeat(64)});
 await refresh.flush(r);
 assert.equal(a.workspaceSyncSummary(r).missing_count,1);
 files.delete('keep.js');
 files.set('KEEP.js',Buffer.from('worker'));
 update('unrelated edit');
 const result=await live(undefined,()=>refresh.clearToWrite(r));
 assert.equal(content(),'unrelated edit');
 assert.equal(result.merged,1);
 assert.equal(result.conflicts,1);
 assert.equal(fs.existsSync(removed),false);
 assert.equal(fs.existsSync(path.join(folder,'KEEP.js')),false);
});

for(const missing of [false,true])test('explicitly retaining a local conflict advances only the reviewed undo batch, missing='+missing,async t=>{
 const {a,r,live,update,content,folder,files,answer,undo}=await project(t);
 const local=path.join(folder,'keep.js');
 update('first');
 await live();
 files.set('keep.js',Buffer.from('second'));
 await live();
 answer();
 const {batch}=a.recentMerge(r.id);
 const request=keep_local=>({op:'undo',job_id:r.id,batch,confirmed:true,operation_id:randomUUID(),keep_local});
 assert.throws(()=>a.localCollection(request([{file:'keep.js',proof:'0'.repeat(64)}])));
 assert.equal(fs.readFileSync(local,'utf8'),'second');
 if(missing)fs.unlinkSync(local);
 else fs.writeFileSync(local,'local');
 const partial=undo();
 assert.deepEqual(partial.skipped,['keep.js']);
 assert.equal(partial.keepable?.[0]?.file,'keep.js');
 const stale=request(partial.keepable);
 fs.writeFileSync(local,'newer');
 assert.throws(()=>a.localCollection(stale));
 assert.equal(a.recentMerge(r.id).batch,batch);
 if(missing)fs.unlinkSync(local);
 const keep=request(undo().keepable);
 const result=a.localCollection(keep);
 assert.deepEqual(result.kept,['keep.js']);
 assert.deepEqual(a.localCollection(keep),result);
 assert.notEqual(a.recentMerge(r.id).batch,batch);
 assert.throws(()=>a.localCollection(request(keep.keep_local)));
 assert.equal(content(),'first');
 assert.deepEqual(undo().restored,['main.js']);
 assert.equal(content(),'initial');
 if(missing)assert.equal(fs.existsSync(local),false);
 else assert.equal(fs.readFileSync(local,'utf8'),'newer');
});

test('ordinary merge does not capture live copies and stale authorization blocks writes',async t=>{
 const {a,r,live,setting,update,content,files}=await project(t,false);
 update('working');
 let reads=0;
 await live(async()=>{reads++;return files});
 assert.equal(reads,0);
 setting(true,1);
 await live(async()=>{setting(false,2);return files});
 assert.equal(content(),'initial');
 assert.equal(a.recentMerge(r.id),undefined);
});

test('edited host, partial snapshots, active commands and lost owner block intermediate writes',async t=>{
 const {a,r,live,update,content,files,target}=await project(t);
 update('worker');
 files.excluded={limits:1};
 await live();
 delete files.excluded;
 assert.equal(content(),'initial');
 await live(undefined,()=>false);
 assert.equal(content(),'initial');
 r.context.terminal={uncertain:true};
 await live();
 delete r.context.terminal;
 assert.equal(content(),'initial');
 fs.writeFileSync(target,'IDE');
 assert.equal((await live()).conflicts,1);
 assert.equal(content(),'IDE');
 const changed=a.read(r.id);
 changed.pid=process.pid+1;
 a.persist(changed);
 await assert.rejects(live(),/任务或工作区已变化/);
 assert.equal(a.recentMerge(r.id),undefined);
});

test('earlier merge and deletion settings do not imply command deletion',async t=>{
 const {setting,files,live,target,content,answer}=await project(t);
 assert.throws(()=>setting(true,1,{delete_after_command:true}));
 assert.throws(()=>setting(false,1,{delete_files:true,delete_after_command:true}));
 setting(true,1,{delete_files:true});
 files.delete('main.js');
 await live();
 assert.equal(content(),'initial');
 assert.equal(answer().merged,1);
 assert.equal(fs.existsSync(target),false);
});

const streamDeletes={delete_files:true,delete_after_command:true};
test('opted-in command deletion reaches the IDE, does not block new writes and can be undone',async t=>{
 const {a,r,setting,files,live,target,content,answer,undo}=await project(t);
 assert.equal(setting(true,1,streamDeletes).delete_after_command,true);
 files.delete('main.js');
 assert.equal((await live()).merged,1);
 assert.equal(fs.existsSync(target),false);
 assert.equal(a.read(r.id).result,undefined);
 await a.refreshBeforeTurn(r);
 assert.equal(a.workspaceSyncSummary(r).missing_count??0,0);
 assert.equal((await live()).changed,0);
 files.set('keep.js',Buffer.from('next'));
 assert.equal((await live()).merged,1);
 assert.equal(answer().pending,0);
 undo();undo();
 assert.equal(content(),'initial');
});

test('the next turn ignores confirmed removals but still reports independent IDE deletions',async t=>{
 const {a,r,setting,files,live,folder,answer}=await project(t);
 setting(true,1,streamDeletes);
 files.delete('main.js');
 assert.equal((await live()).merged,1);
 assert.equal(answer().pending,0);
 r.status='running';
 r.pid=process.pid;
 r.previous={reply:r.reply,result:r.result};
 r.result=undefined;
 a.persist(r);
 await a.refreshBeforeTurn(r);
 assert.equal(a.workspaceSyncSummary(r).missing_count??0,0);
 fs.writeFileSync(path.join(folder,'main.js'),'initial');
 await a.refreshBeforeTurn(r);
 assert.equal(a.workspaceSyncSummary(r).conflicts,1);
 assert.equal(fs.readFileSync(path.join(folder,'main.js'),'utf8'),'initial');
 fs.unlinkSync(path.join(folder,'main.js'));
 fs.unlinkSync(path.join(folder,'keep.js'));
 await a.refreshBeforeTurn(r);
 assert.equal(a.workspaceSyncSummary(r).missing_count,1);
});

test('an undone host version does not count as an echo of the latest turn',async t=>{
 const {a,r,live,update,content,answer,undo}=await project(t);
 update('first');
 assert.equal((await live()).merged,1);
 update('second');
 assert.equal(answer().merged,1);
 undo();
 assert.equal(content(),'first');
 r.status='running';r.pid=process.pid;
 r.previous={reply:r.reply,result:r.result};
 r.result=undefined;
 a.persist(r);
 await a.refreshBeforeTurn(r);
 assert.equal(a.workspaceSyncSummary(r).state,'queued');
 assert.equal(content(),'first');
});

test('command deletion checks snapshot, new grants, IDE edits and replacement names',async t=>{
 const {setting,files,live,content,target,folder}=await project(t);
 setting(true,1,streamDeletes);
 files.delete('main.js');
 files.excluded={unreadable:1};
 await live();
 delete files.excluded;
 assert.equal(content(),'initial');
 await live(async()=>{setting(true,2,{delete_files:true});return files});
 assert.equal(content(),'initial');
 setting(true,3,streamDeletes);
 files.set('MAIN.js',Buffer.from('initial'));
 await live();
 assert.equal(content(),'initial');
 files.delete('MAIN.js');
 fs.writeFileSync(path.join(folder,'keep.js'),'host');
 files.set('keep.js',Buffer.from('worker'));
 assert.equal((await live()).conflicts,1);
 assert.equal(content(),'initial');
 files.set('keep.js',Buffer.from('keep'));
 fs.writeFileSync(target,'user');
 assert.equal((await live()).conflicts,1);
 assert.equal(content(),'user');
});

test('additions can arrive early, by default deletions wait for a complete answer',async t=>{
 const {live,folder,files,answer}=await project(t);
 files.set('new.js',Buffer.from('new'));
 files.delete('keep.js');
 assert.equal((await live()).merged,1);
 assert.equal(fs.readFileSync(path.join(folder,'new.js'),'utf8'),'new');
 assert.equal(fs.readFileSync(path.join(folder,'keep.js'),'utf8'),'keep');
 assert.equal(answer().pending,1);
});

for(const status of ['closed','cancelled','failed'])test('local command undo remains available after '+status,async t=>{
 const {a,r,live,update,content,undo}=await project(t);
 update('intermediate');
 assert.equal((await live()).merged,1);
 r.status=status;
 delete r.pid;
 a.persist(r);
 const page=a.localCollection({op:'inspect',job_id:r.id});
 assert.equal(page.recovery_only,true);
 assert.equal(page.undo.files.length,1);
 undo();
 assert.equal(content(),'initial');
});
