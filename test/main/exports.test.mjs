import test from 'node:test';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fixture} from '../qa/fixture.mjs';
import {unzipSync} from "fflate";

async function setup(t){
 const f=await fixture(`
  export {save} from './src/task-policy.js';
  export {collectCopy} from './src/artifacts/collect.js';
  export {describe} from './src/application/workbench.js';
  export {recoveryFilesInfo,recoveryFiles,recoveryArchive} from './src/application/recovery-files.js';
  export {freezeWork,thawWork} from './src/runtime/progress.js';
  export {exportedArchive,exportedArtifact,followupCopy,review} from './src/artifacts/review.js';`);
 t.after(f.close);
 const {api}=f;
 const base=new Map([['first.md',Buffer.from('before')]]);
 const r=api.create(randomUUID(),api.jobInput.parse({
  task:'制作一套示例',classification:'public',approved_providers:['demo'],provider:'demo',
  workspace:'isolated-copy',tools:['filesystem']
 }),'demo',base);
 r.status='running';
 return {api,r,base};
}

test('回收普通成果，跳过缓存、未授权文件、不可读文件及超限项，不把清单不全当作删除',async t=>{
 const {api,r,base}=await setup(t);
 const requests=[];
 const files=await api.collectCopy(async q=>{
  if(q.op==='list')return {files:[
   ['first.md',99],['model.csv',3],['.cache/test.log',100],['.hidden',90],
   ['output.dll',10],['big.bin',33554433],['binary',2],['model.CSV',3],
  ]};
  requests.push(q.name);
  if(q.name==='first.md')return {unavailable:true};
  return {data:Buffer.from(q.name==='model.csv'?'1,2':'MZ').toString('base64')};
 }, new Set(base.keys()));
 assert.deepEqual(requests,['first.md','model.csv','binary']);
 assert.deepEqual([...files.keys()],['model.csv']);
 assert.deepEqual(files.excluded,{restricted:4,limits:1,unreadable:1});
 await api.freezeWork(r,base,async()=>files,[]);
 r.status='interrupted';
 api.persist(r);
 const point=api.recoveryFilesInfo(r);
 const detail=api.describe(r.id,false);
 assert.match(detail.rebuild.blocked,/未回收/);
 assert.equal(point.excluded.unreadable,1);
 assert.throws(()=>api.thawWork(r,base),/未回收/);
 const changes=api.recoveryFiles({id:r.id,revision:r.revision,expected_version:r.event,point:point.point});
 assert.deepEqual(changes.changes.map(c=>c.file),['model.csv']);
 r.result={...api.save(r.id,base,files,r.job,[],1),answer:'已完成一部分'};
 r.status='answered';r.reply=1;api.persist(r);
 assert.deepEqual(r.result.artifacts.map(x=>x.file),['model.csv']);
 const report=api.review(r,[],['model.csv']);
 assert.equal(report.verified,false);
 assert.ok(report.unverified.some(s=>/未回收/.test(s)));
 assert.throws(()=>api.followupCopy(r),/未回收/);
 const entry=r.result.artifacts[0];
 assert.equal(api.exportedArtifact(r,{reply:1,file:entry.file,sha256:entry.sha256}).data.toString(),'1,2');
});

test('普通成果核对单件 32 MiB、累计 64 MiB 边界，原件经最终摘要核对后不重复传输',async t=>{
 const {api}=await setup(t);
 const size=32*1024*1024,bytes=Buffer.alloc(size,7),data=bytes.toString('base64');
 const base=new Map([['input.bin',bytes]]);
 const {createHash}=await import('node:crypto');
 const reads=[];
 const files=await api.collectCopy(async q=>{
  if(q.op==='list')return {files:[['input.bin',size],['a.bin',size],['big.bin',size+1],['b.bin',size],['extra',1]],unchanged:[0]};
  reads.push([q.op,q.name]);
  if(q.op==='digest')return {sha256:createHash('sha256').update(bytes).digest('hex')};
  return {data};
 },new Set(base.keys()),base);
 assert.equal(files.excluded.limits,2);
 assert.equal(files.get('input.bin'),bytes);
 assert.equal(files.get('b.bin').length,size);
 assert.deepEqual(reads,[['digest','input.bin'],['get','a.bin'],['get','b.bin']]);
});
test('变更项合计 500/501 边界包含删除，截断时已传回的文件仍可取回',async t=>{
 const {api}=await setup(t);
 const copy=(count,base=new Map())=>api.collectCopy(async q=>q.op==='list'?
  {files:Array.from({length:count},(_,i)=>['item-'+i+'.txt',0])}:{data:''},new Set(base.keys()),base);
 const before=new Map([['old.txt',Buffer.from('old')]]);
 assert.equal((await copy(499,before)).excluded,undefined);
 assert.equal((await copy(500)).excluded,undefined);
 for(const clipped of [await copy(501),await copy(500,before)]){
  assert.equal(clipped.size,500);
  assert.equal(clipped.excluded.limits,1);
 }
});
test('工作台从密封清单加载全部 65 项，末项同样可下载，清单发生变化时停止展示',async t=>{
 const {api,r,base}=await setup(t);
 const after=new Map(base);
 for(let i=0;i<65;i++)after.set('samples/doc-'+i+'.md',Buffer.from('生成 '+i));
 r.result={...api.save(r.id,base,after,r.job,[],1),answer:'结果已保存'};
 r.status='answered';r.reply=1;api.persist(r);
 assert.equal(r.result.artifacts.length,50);
 const all=api.describe(r.id,false);
 assert.equal(all.files.length,65);
 const last=all.files.at(-1);
 const request={reply:all.reply,file:last.file,sha256:last.sha256};
 assert.equal(api.exportedArtifact(r,request).data.toString(),'生成 64');
 fs.appendFileSync(path.join(r.result.folder,'manifest.json'),' ');
 assert.throws(()=>api.exportedArtifact(r,request),/清单/);
 const d=api.describe(r.id,false);
 assert.equal(d.files,undefined);
 assert.match(d.export_error,/清单/);
});

test('中断时的封存产物仅能用当前事件和中断清单下载，不会计为已答复',async t=>{
 const {api,r,base}=await setup(t);
 r.result={...api.save(r.id,base,new Map([['first.md',Buffer.from('draft')]]),r.job,[],1),partial:true};
 r.status='interrupted';api.persist(r);
 const d=api.describe(r.id,false);
 assert.equal(d.ready,false);
 assert.equal(d.reply,0);
 const {file,sha256}=d.files[0];
 const req={reply:d.reply,file,sha256};
 assert.throws(()=>api.exportedArtifact(r,req));
 const partial={...req,partial:true,expected_version:d.event,manifest:d.partial_manifest};
 assert.equal(api.exportedArtifact(r,partial).data.toString(),'draft');
 for(const change of [{manifest:'invalid'},{expected_version:d.event-1},{reply:1},{sha256:'0'.repeat(64)}])
  assert.throws(()=>api.exportedArtifact(r,{...partial,...change}));
 assert.equal(api.read(r.id).event,d.event);
 assert.equal(api.review(r).answered,false);
});

test('变更包按本轮回执生成，保留中文目录、删除清单与遗漏警示，只收录发生变化的文件',async t=>{
 const {api,r,base}=await setup(t);
 const after=new Map([['结果/模型.json',Buffer.from('{"n":7}')],['结果/empty.txt',Buffer.alloc(0)]]);
 r.result={...api.save(r.id,base,after,r.job,[],1),answer:'交付完成'};
 r.status='answered';r.reply=1;api.persist(r);
 const d=api.describe(r.id,false);
 const request={id:r.id,expected_version:d.event,manifest:d.manifest,reply:1};
 const a=api.exportedArchive(r,request);
 assert.equal(a.hash,api.exportedArchive(r,request).hash);
 assert.equal(a.hash,(await import('node:crypto')).createHash('sha256').update(a.data).digest('hex'));
 const result=unzipSync(a.data);
 assert.deepEqual(Object.keys(result).sort(),['files/结果/empty.txt','files/结果/模型.json','manifest.json']);
 const manifest=JSON.parse(Buffer.from(result['manifest.json']).toString());
 assert.equal(manifest.partial,false);
 assert.equal(manifest.source,d.manifest);
 assert.deepEqual(manifest.changes,d.files);
 assert.equal(manifest.changes[0].status,'deleted');
 assert.equal(Buffer.from(result['files/结果/模型.json']).toString(),'{"n":7}');
 for(const change of [{id:randomUUID()},{reply:2},{manifest:'0'.repeat(64)},{expected_version:d.event-1},{partial:true},{paths:[]}]){
  assert.throws(()=>api.exportedArchive(r,{...request,...change}));
 }
 fs.appendFileSync(path.join(r.result.folder,'files','结果','模型.json'),'changed');
 assert.throws(()=>api.exportedArchive(r,request));
 assert.equal(api.read(r.id).event,d.event);
});

test('中断封存清单及独立检查点仅打包已回收变更，输入、测试、聊天与待核对动作不在包内',async t=>{
 const {api,r,base}=await setup(t);
 const files=new Map(base);
 files.set('samples/a.csv',Buffer.from('1,2,3'));
 files.excluded={restricted:0,limits:1,unreadable:0};
 await api.freezeWork(r,base,async()=>files,[{tool:'run',stdout:'只保留在本地'}]);
 r.status='interrupted';api.persist(r);
 const info=api.recoveryFilesInfo(r);
 const stamp={id:r.id,expected_version:r.event,point:info.point,revision:r.revision};
 const first=api.recoveryArchive(stamp);
 const zip=unzipSync(first.data);
 const saved=JSON.parse(Buffer.from(zip['manifest.json']).toString());
 assert.equal(saved.partial,true);
 assert.equal(saved.kind,'recovery');
 assert.equal(saved.excluded.limits,1);
 assert.deepEqual(Object.keys(zip).sort(),['files/samples/a.csv','manifest.json']);
 assert.equal(Buffer.from(first.data).includes('只保留在本地'),false);
 r.result={...api.save(r.id,base,files,r.job,[],1),partial:true};
 api.persist(r);
 assert.throws(()=>api.recoveryArchive(stamp));
 const d=api.describe(r.id,false);
 const partial={id:r.id,expected_version:d.event,manifest:d.manifest,reply:0};
 assert.throws(()=>api.exportedArchive(r,partial));
 const second=api.exportedArchive(r,{...partial,partial:true});
 const again=unzipSync(second.data);
 const meta=JSON.parse(Buffer.from(again['manifest.json']).toString());
 assert.equal(meta.kind,'interrupted');
 assert.equal(meta.partial,true);
 assert.deepEqual(meta.excluded,files.excluded);
 assert.deepEqual(Object.keys(again).sort(),Object.keys(zip).sort());
});
