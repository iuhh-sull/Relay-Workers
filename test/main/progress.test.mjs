import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fixture} from '../qa/fixture.mjs';

async function setup(t){
 const f=await fixture(`
  export * from './src/runtime/progress.js';
  export * from './src/application/recovery-files.js';
  export {previewRebuild} from './src/application/rebuild.js';`);
 t.after(f.close);
 const {api}=f;
 const base=new Map([['old.md',Buffer.from('base')],['unchanged.md',Buffer.from('untouched')]]);
 const r=api.create(randomUUID(),api.jobInput.parse({
  task:'生成结果',classification:'public',approved_providers:['demo'],provider:'demo',
  workspace:'isolated-copy',tools:['filesystem']
 }),'demo',base);
 r.status='running';
 const copy=value=>new Map([['result.csv',Buffer.from(value)],['unchanged.md',base.get('unchanged.md')]]);
 await api.freezeWork(r,base,async()=>copy('saved'),[]);
 api.persist(r);
 return {...f,r,base,copy};
}
const version=r=>({id:r.id,revision:r.revision,expected_version:r.event});
const stamp=(api,r)=>({...version(r),point:api.recoveryFilesInfo(r).point});

test('新工具还没有回执时只允许取回前一份副本，不能凭旧副本发起恢复',async t=>{
 const {api,r,base}=await setup(t);
 api.retireWork(r);
 r.context.terminal={uncertain:true,pending:['no-receipt']};
 r.interactions=3;
 r.status='interrupted';
 api.persist(r);
 const row=api.read(r.id);
 assert.equal(row.context.workPoint,undefined);
 assert.equal(api.recoveryFilesInfo(row).uncertain,true);
 assert.throws(()=>api.thawWork(row,base));
 assert.throws(()=>api.previewRebuild(version(row)));
 const req=stamp(api,row);
 const list=api.recoveryFiles(req);
 assert.deepEqual(list.changes.map(x=>[x.file,x.status]).sort(),[['old.md','deleted'],['result.csv','added']]);
 const {file,sha256}=list.changes.find(x=>x.status==='added');
 assert.equal(api.recoveryFile({...req,file,sha256}).data.toString(),'saved');
 for(const changed of [{revision:2},{provider:'other'},{staged:'x'},{job:{...row.job,tools:[]}},
     {context:{...row.context,included:[]}}]){
  assert.throws(()=>api.savedFiles({...row,...changed},base),/不符/);
 }
 assert.equal(api.read(r.id).event,row.event);
});

test('子进程写入新文件后在数据库提交前退出，两次轮换均能恢复最后成功的一份',async t=>{
 const {api,tmp,url,r,base,copy}=await setup(t);
 let live=r;
 for(const value of ['saved','next']){
  if(value==='next'){
   live.status='running';
   await api.freezeWork(live,base,async()=>copy(value),[]);
   api.persist(live);
  }
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
   import * as api from ${JSON.stringify(url)};
   const r=api.read(${JSON.stringify(r.id)});
   r.pid=process.pid;
   api.retireWork(r);
   r.interactions=(r.interactions??0)+1;
   api.persist(r);
   await api.freezeWork(r,api.snapshot(r),async()=>new Map([['result.csv',Buffer.from('not-committed')]]),[]);
   process.exit(17);
  `],{cwd:tmp,env:{LOCALAPPDATA:tmp,HOME:tmp,USERPROFILE:tmp,TMPDIR:tmp},timeout:10000});
  assert.equal(child.status,17,child.stderr.toString());
  assert.equal(api.recoverOrphans().tasks,1);
  live=api.read(r.id);
  assert.equal(live.status,'interrupted');
  assert.equal(live.context.workPoint,undefined);
  const q=stamp(api,live),{changes}=api.recoveryFiles(q);
  const {file,sha256}=changes.find(x=>x.status==='added');
  assert.equal(api.recoveryFile({...q,file,sha256}).data.toString(),value);
  assert.throws(()=>api.previewRebuild(version(live)));
  for(const name of ['progress.enc','progress.next.enc']){
   assert.doesNotMatch(fs.readFileSync(path.join(api.dir(r.id),name),'utf8'),/result\.csv|not-committed/);
  }
 }
});

test('采集失败时保留上份变更，已撤回的变更不再显示，禁止将过期副本用来重建',async t=>{
 const {api,r,base}=await setup(t);
 api.retireWork(r);
 r.interactions=4;
 await assert.rejects(api.freezeWork(r,base,async()=>{throw Error('读取失败')},[]),/读取失败/);
 r.status='interrupted';api.persist(r);
 const q=stamp(api,r);
 assert.equal(api.recoveryFiles(q).changes.length,2);
 assert.throws(()=>api.thawWork(r,base));
 await api.freezeWork(r,base,async()=>base,[]);
 api.persist(r);
 assert.equal(api.recoveryFilesInfo(r),undefined);
 api.retireWork(r);
 api.persist(r);
 assert.equal(api.recoveryFilesInfo(api.read(r.id)),undefined);
 assert.throws(()=>api.recoveryFiles(q));
});
