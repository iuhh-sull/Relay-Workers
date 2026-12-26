import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fixture} from '../qa/fixture.mjs';

const stamp=()=>({expected_version:0,operation_id:randomUUID()});
const file='settings.ts';
async function masked(t,remember=false){
 const f=await fixture(`
  export {prepareRun} from './src/application/run.ts';
  export {localWorkspace} from './src/application/workspaces.ts';
  export {localCollection,finishCollection,collectAfterCommand} from './src/application/collection.ts';
  export {recentMerge} from './src/application/merge-undo.ts';
  export {takeAutoStarts} from './src/permissions/auto-start.ts';
  export {syncAuthorizedProject,syncWorkspace,refreshBeforeTurn,workspaceSyncSummary} from './src/runtime/workspace-sync.ts';
  export {save} from './src/task-policy.ts';
 `);
 t.after(f.close);
 const folder=fs.mkdtempSync(path.join(path.dirname(f.tmp),'relay-masked-'));
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true,maxRetries:5}));
 const a=f.api,bundle='workspace',target=path.join(folder,file);
 const value='demo-'+randomUUID().slice(0,16),source='const apiKey = "'+value+'";\r\nconst count = 1;\r\n';
 fs.writeFileSync(target,source);
 const {destination}=a.localWorkspace({op:'list'}).sites[0];
 const request={op:'save',folder,bundle,provider:'demo',assistant_id:'default',access:'write',mode:'auto',destination,task:'Update count',...stamp()};
 const {proof,expires,items}=a.localWorkspace(request).copy_review;
 assert.equal(items[0].protectable,true);
 const choice={proof,expires,include:[],protect:[0],remember};
 for(const extra of [{include:[0]},{protect:[0,0]},{protect:[1]}])
  assert.throws(()=>a.localWorkspace({...request,copy_choice:{...choice,...extra}}),/核对范围/);
 const receipt=a.localWorkspace({...request,copy_choice:choice});
 const [r]=a.takeAutoStarts();
 assert.equal(receipt.job_id,r.id);
 const before=a.snapshot(r),view=before.get(file).toString();
 assert.ok(view.includes('[relay-protected-')&&!view.includes(value));
 assert.equal(receipt.bytes,Buffer.byteLength(view));
 assert.ok(!JSON.stringify([r,receipt]).includes(value));
 a.localCollection({op:'set',bundle,mode:'merge',...stamp()});
 function finish(content,clone){
  const after=new Map(before);
  after.set(file,Buffer.from(content));
  if(clone)after.set('clone.ts',Buffer.from(view));
  r.reply=1;
  r.result={...a.save(r.id,before,after,r.job,[],1),answer:'ready'};
  r.status='answered';
  a.finishCollection(r,before);
  a.persist(r);
  assert.ok(!JSON.stringify(r.result).includes(value));
  return r.result.collection;
 }
 const undo=()=>a.localCollection({op:'undo',job_id:r.id,batch:a.recentMerge(r.id).batch,confirmed:true,operation_id:randomUUID()});
 return {a,r,folder,target,value,source,view,finish,undo};
}

test('masked input, automatic merge and reversal preserve original host bytes',async t=>{
 const {target,source,view,finish,undo}=await masked(t);
 assert.equal(finish(view.replace('count = 1','count = 2')).merged,1);
 assert.equal(fs.readFileSync(target,'utf8'),source.replace('count = 1','count = 2'));
 undo();
 assert.equal(fs.readFileSync(target,'utf8'),source);
});

test('a missing masked original can be kept absent for this undo batch only',async t=>{
 const {a,r,target,view,finish,undo}=await masked(t);
 assert.equal(finish(view.replace('count = 1','count = 2')).merged,1);
 fs.unlinkSync(target);
 const report=undo();
 assert.deepEqual(report.missing,[file]);
 assert.equal(report.keepable[0].file,file);
 const keep=()=>a.localCollection({op:'undo',job_id:r.id,batch:report.batch,confirmed:true,
  operation_id:randomUUID(),keep_local:report.keepable});
 fs.writeFileSync(target,'local version');
 assert.throws(keep);
 assert.equal(fs.readFileSync(target,'utf8'),'local version');
 fs.unlinkSync(target);
 assert.deepEqual(keep().kept,[file]);
 assert.equal(a.recentMerge(r.id),undefined);
 assert.equal(fs.existsSync(target),false);
});

test('masked merge and undo round-trip a new import above the protected line',async t=>{
 const {target,view,source,finish,undo}=await masked(t);
 const pre='import {limit} from "./limits";\r\n// header\r\n';
 assert.equal(finish(pre+view.replace('count = 1','count = 2')).merged,1);
 assert.equal(fs.readFileSync(target,'utf8'),pre+source.replace('count = 1','count = 2'));
 undo();
 assert.equal(fs.readFileSync(target,'utf8'),source);
});

test('missing or copied markers do not touch the host or prepare an undo batch',async t=>{
 const {a,r,folder,target,source,view,finish}=await masked(t);
 const summary=finish(view.split('\n').slice(1).join('\n'),true);
 assert.equal(summary.conflicts,2);
 assert.equal(fs.readFileSync(target,'utf8'),source);
 assert.equal(fs.existsSync(path.join(folder,'clone.ts')),false);
 assert.equal(a.recentMerge(r.id),undefined);
});

test('rotated host values take precedence over masked output',async t=>{
 const {target,value,source,view,finish}=await masked(t);
 const rotated=source.replace(value,'demo-'+randomUUID().slice(0,16));
 fs.writeFileSync(target,rotated);
 assert.equal(finish(view.replace('count = 1','count = 2')).conflicts,1);
 assert.equal(fs.readFileSync(target,'utf8'),rotated);
});

test('unchanged masked input skips re-review but changes stay local until a fresh decision',async t=>{
 const {a,r,target,value,source}=await masked(t);
 const refresh=()=>{const job=a.read(r.id);return a.syncAuthorizedProject(job,randomUUID(),job.event)};
 const same=refresh();
 assert.equal(same.review_required??0,0);
 assert.equal(same.refreshed,0);
 const rotated='demo-'+randomUUID().slice(0,16);
 fs.writeFileSync(target,source.replace(value,rotated));
 const changed=refresh();
 assert.equal(changed.review_required,1);
 assert.ok(!JSON.stringify(changed).includes(rotated));
 const input={job_id:r.id,revision:a.read(r.id).revision,operation_id:randomUUID()};
 const {proof,expires,items}=a.syncWorkspace(input).copy_review;
 assert.equal(items[0].protectable,true);
 const accepted=a.syncWorkspace({...input,copy_choice:{proof,expires,include:[],protect:[0],remember:true}});
 assert.equal(accepted.refreshed,1);
 const next=a.snapshot(a.read(r.id)).get(file);
 assert.ok(next.includes('[relay-protected-')&&!next.includes(rotated));
 const run=a.prepareRun({bundle:'workspace',task:'Review recent edit'});
 assert.equal(run.review_required,undefined);
 assert.deepEqual(a.snapshot(a.read(run.job_id)).get(file),next);
});

test('local opt-in reuses an identical masked copy through workbench and worker_run, never a rotated secret',async t=>{
 const {a,view,target,value,source}=await masked(t,true);
 const q={bundle:'workspace',task:'Review config'};
 const run=a.prepareRun(q);
 assert.equal(run.review_required,undefined);
 const local=a.localWorkspace({...q,op:'use',expected_version:1,operation_id:randomUUID()});
 for(const job of [local,run])assert.equal(a.snapshot(a.read(job.job_id)).get(file).toString(),view);
 fs.writeFileSync(target,source.replace(value,'demo-'+randomUUID().slice(0,16)));
 assert.equal(a.prepareRun(q).review_required,1);
});

test('one-off masking without memory does not authorize another task',async t=>{
 const {a}=await masked(t);
 assert.equal(a.prepareRun({bundle:'workspace',task:'Review config'}).review_required,1);
});

test('masked command writes never echo into a fresh review and can be undone after interruption',async t=>{
 const {a,r,source,view,target,undo}=await masked(t);
 a.localCollection({op:'set',bundle:'workspace',mode:'merge',after_command:true,workspace_version:1,expected_version:1,operation_id:randomUUID()});
 r.status='running';r.pid=process.pid;r.context.toolRuntime={terminal:'desk',workspaceSync:2};
 a.persist(r);
 const inputs=a.snapshot(r),after=new Map(inputs);
 after.set(file,Buffer.from(view.replace('count = 1','count = 2')));
 const summary=await a.collectAfterCommand(r,inputs,async()=>after,()=>true);
 assert.equal(summary.merged,1);
 await a.refreshBeforeTurn(r);
 assert.equal(a.workspaceSyncSummary(r).review_required??0,0);
 assert.equal(a.workspaceSyncSummary(r).operation,undefined);
 delete r.pid;r.status='interrupted';
 a.persist(r);
 undo();
 assert.equal(fs.readFileSync(target,'utf8'),source);
});

test('incremental delivery holds a new copy of a protected value in a plain comment',async t=>{
 const {a,r,folder,value}=await masked(t)
 fs.writeFileSync(path.join(folder,'alias.txt'),'// '+value+'\n')
 fs.writeFileSync(path.join(folder,'safe.txt'),'plain text')
 const item=a.syncAuthorizedProject(r,randomUUID(),a.read(r.id).event)
 assert.equal(item.review_required,1)
 const files=a.snapshot(a.read(r.id))
 assert.equal(files.has('alias.txt'),false)
 assert.equal(files.get('safe.txt').toString(),'plain text')
 assert.ok(!JSON.stringify(item).includes(value))
})

test('incremental scans stop before publishing unchecked aliases, then recover at the limit',async t=>{
 const {a,r,folder,value,view}=await masked(t)
 const put=(name,text)=>fs.writeFileSync(path.join(folder,name),text)
 const sync=()=>{const job=a.read(r.id);return a.syncAuthorizedProject(job,randomUUID(),job.event)}
 const table=Array.from({length:128},(_,i)=>'password = "demo-table-'+i+'"')
 put('table.py',table.join('\n'))
 put('notes.txt','x'.repeat(2*1024*1024-6)+value)
 put('safe.txt','ordinary')
 assert.throws(sync,/128/)
 assert.equal((await a.refreshBeforeTurn(a.read(r.id))).state,'failed')
 assert.deepEqual([...a.snapshot(a.read(r.id)).keys()],[file])
 put('table.py',table.slice(1).join('\n'))
 assert.equal(sync().review_required,2)
 const files=a.snapshot(a.read(r.id))
 assert.equal(files.get(file).toString(),view)
 assert.equal(files.has('notes.txt'),false)
 assert.equal(files.get('safe.txt').toString(),'ordinary')
 // No new filenames or changed credential source. An existing ordinary
 // file now contains the secret, and repeated scans must retain its old copy.
 fs.unlinkSync(path.join(folder,'table.py'))
 fs.unlinkSync(path.join(folder,'notes.txt'))
 put('safe.txt','// '+value)
 for(let i=0;i<2;i++){
  assert.equal(sync().review_required,1)
  assert.equal(a.snapshot(a.read(r.id)).get('safe.txt').toString(),'ordinary')
 }
})
