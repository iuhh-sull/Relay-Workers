import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fixture} from '../qa/fixture.mjs';

const f=await fixture(`
 export {prepareRun} from './src/application/run.ts';
 export {localCollection,finishCollection} from './src/application/collection.ts';
 export {workspaceSyncSummary,syncAuthorizedProject} from './src/runtime/workspace-sync.ts';
 export {save} from './src/task-policy.ts';
`);
after(f.close);
const a=f.api;
const run=q=>a.read(a.prepareRun({task:'Review these project files',operation_id:randomUUID(),...q}).job_id);
function project(t,files,options={}){
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'scope-'));
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
 const local=file=>path.join(folder,file);
 const put=(file,text)=>{
  fs.mkdirSync(path.dirname(local(file)),{recursive:true});
  fs.writeFileSync(local(file),text);
 };
 for(const [file,text] of Object.entries(files))put(file,text);
 const r=run({folder,...options});
 return {r,local,put,bundle:r.job.bundle,sync:()=>{const state=a.read(r.id);return a.syncAuthorizedProject(state,randomUUID(),state.event)}};
}
function answer(r,edits){
 const base=a.snapshot(r),next=new Map(base);
 for(const [file,text] of Object.entries(edits))next.set(file,Buffer.from(text));
 r.reply=(r.reply??0)+1;
 r.result={...a.save(r.id,base,next,r.job,[],r.reply),answer:'done'};
 r.status='answered';
 a.finishCollection(r,base);
 a.persist(r);
 return r.result.collection;
}
const merge=bundle=>a.localCollection({op:'set',bundle,mode:'merge',operation_id:randomUUID(),expected_version:0});

test('新增文件的同步、写回和继承使用同一套目录白名单与排除规则',t=>{
 const {r,local,put,bundle,sync}=project(t,{'src/main.py':'initial','src/.relayignore':'private/\n'},
  {include:'src/**/*.py',ignore:'src/generated/'});
 put('src/lib/new.py','ok');
 put('src/generated/cache.py','generated');
 put('src/private/item.py','ignored');
 put('src/a.txt','other');
 put('outside/other.py','outside');
 assert.equal(sync().added,1);
 const updated=a.read(r.id);
 assert.deepEqual([...a.snapshot(updated).keys()].sort(),['src/lib/new.py','src/main.py']);
 merge(bundle);
 const result=answer(updated,{'src/lib/out.py':'ok','src/private/out.py':'blocked',
  'src/generated/out.py':'blocked','src/readme.txt':'blocked','outside/more.py':'blocked'});
 assert.equal(result.merged,1,JSON.stringify(result));
 assert.equal(fs.readFileSync(local('src/lib/out.py'),'utf8'),'ok');
 for(const name of ['src/private/out.py','src/generated/out.py','src/readme.txt','outside/more.py'])
  assert.equal(fs.existsSync(local(name)),false);
 assert.equal(result.can_inherit,false);
 assert.throws(()=>run({inherit_from:r.id,access:'read'}));
 // Removing a repository exclusion is not new permission to export.
 fs.unlinkSync(local('src/.relayignore'));
 assert.throws(sync,/忽略规则/);
 const review=a.localCollection({op:'collect',job_id:r.id});
 assert.equal(review.complete,false);
 assert.equal(fs.existsSync(local('src/private/out.py')),false);
});

test('新任务继承须核对未改动的原文件，逐文件范围不能被后续新增文件扩大',t=>{
 const {r,put,bundle}=project(t,{'src/a.txt':'A','src/b.txt':'B'});
 const limited=run({bundle,selected_files:['src/a.txt']});
 assert.equal(answer(limited,{'src/a.txt':'edited'}).can_inherit,true);
 const child=run({inherit_from:limited.id,access:'read'});
 assert.deepEqual(child.job.selected_files,[{file:'src/a.txt'}]);
 assert.equal(!!a.workspaceSyncSummary(child)?.available,false);
 assert.throws(()=>a.syncAuthorizedProject(child,randomUUID(),child.event));
 assert.equal(answer(r,{'src/a.txt':'edited'}).can_inherit,true);
 put('src/.gitignore','b.txt\n');
 assert.throws(()=>run({inherit_from:r.id,access:'read'}),/忽略规则/);
 put('src/.gitignore','a.txt\n');
 assert.throws(()=>run({inherit_from:limited.id,access:'read'}),/文件清单/);
});

test('锁定输入的文件名和哈希，保留任务内编辑并阻止更改后跨任务复用',t=>{
 const {r,put,sync,bundle}=project(t,{'a.txt':'A','b.txt':'B'},{lock_manifest:true});
 assert.equal(!!a.workspaceSyncSummary(r)?.available,false);
 put('later.txt','excluded');
 assert.throws(sync);
 assert.equal(answer(r,{}).can_inherit,true);
 assert.deepEqual([...a.snapshot(run({inherit_from:r.id,access:'read'})).keys()].sort(),['a.txt','b.txt']);
 assert.equal(answer(r,{'a.txt':'changed'}).can_inherit,false);
 assert.throws(()=>run({inherit_from:r.id,access:'read'}),/文件清单/);
 const subset=run({bundle,selected_files:['a.txt']});
 assert.equal(answer(subset,{}).can_inherit,true);
 assert.equal(a.snapshot(run({inherit_from:subset.id,selected_files:['a.txt'],access:'read'})).size,1);
 put('b.txt','changed locally');
 assert.throws(()=>run({bundle}),/SHA-256/);
});

test('宿主目录联接下的新增文件不写回，不携带到下一单',t=>{
 const {r,local,bundle}=project(t,{'seed.txt':'seed','private/old.txt':'private'},{ignore:'private/'});
 fs.symlinkSync(local('private'),local('link'),'junction');
 merge(bundle);
 assert.equal(answer(r,{'link/out.txt':'worker'}).can_inherit,false);
 assert.equal(fs.existsSync(local('private/out.txt')),false);
 assert.throws(()=>run({inherit_from:r.id,access:'read'}),/文件清单/);
});
