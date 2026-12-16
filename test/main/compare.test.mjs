import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fixture} from '../qa/fixture.mjs';

async function setup(t){
 const f=await fixture(`
   export {save} from './src/task-policy.js';
   export {localCompare} from './src/application/compare.js';
   export {reviewedText} from './src/artifacts/transfer.js';`);
 t.after(f.close);
 const {api}=f;
 const files=rows=>new Map(Object.entries(rows).map(([k,v])=>[k,Buffer.from(v)]));
 function create(initial,updated,excluded){
  const base=files(initial),next=files(updated);
  if(excluded)next.excluded={restricted:1,limits:0,unreadable:0};
  const task=api.jobInput.parse({provider:'demo',approved_providers:['demo'],classification:'approved-copy',
   workspace:'isolated-copy',tools:['filesystem'],task:'独立处理'});
  const r=api.create(randomUUID(),task,'demo',base);
  r.reply=1;
  r.status='answered';
  r.result={...api.save(r.id,base,next,r.job,[],1),answer:'独立完成'};
  api.persist(r);
  return {job_id:r.id,reply:1,expected_version:r.event};
 }
 return {api,create,compare:api.localCompare};
}
test('三方比较区分同改、分歧、不同基线、单方删除、独立新增和路径冲突，不写回',async t=>{
 const {api,create,compare}=await setup(t);
 const base={'公共.ts':'原始','区分.txt':'原始','diff.txt':'起始','delete.md':'原始','other':'相同','both':'相同'};
 const a={'公共.ts':'相同','区分.txt':'方案 A','diff.txt':'相同','other':'相同','new.txt':'新建','Case.md':'A'};
 const b={'公共.ts':'相同','区分.txt':'方案 B','diff.txt':'相同','delete.md':'原始','other':'变更','case.md':'B'};
 const left=create(base,a),right=create({...base,'diff.txt':'另一基线'},b);
 const q={left,right};
 const result=compare(q);
 assert.deepEqual(Object.fromEntries(result.rows.map(r=>[r.file,r.state])),{
  '公共.ts':'same','区分.txt':'conflict','diff.txt':'different_base','delete.md':'left_only','other':'right_only',
  'both':'same','new.txt':'left_only','Case.md':'path'});
 assert.equal(result.applied,false);
 assert.equal(result.left.verified,undefined);
 assert.equal(result.right.decision,undefined);
 const diff=compare({...q,file:'区分.txt'}).details;
 assert.match(diff.patch,/^-方案 A$/m);
 assert.match(diff.patch,/^\+方案 B$/m);
 assert.match(diff.patch,/No newline at end of file/);
 assert.throws(()=>compare({...q,file:'Case.md'}));
 assert.throws(()=>compare({...q,file:'未选择的文件'}));
 assert.throws(()=>compare({...q,right:left}));
 assert.deepEqual(compare(q),result);
 const source=api.read(left.job_id);
 assert.equal(source.event,left.expected_version);
 assert.equal(api.snapshot(source).get('区分.txt').toString(),'原始');
 assert.equal(api.read(right.job_id).event,right.expected_version);
});
test('不完整清单和二进制保守展示，拒绝被替换的成果与过期快照',async t=>{
 const {api,create,compare}=await setup(t);
 const left=create({}, {'model.bin':[0,1,2]});
 const right=create({}, {'model.bin':[0,1,3]});
 const partial=create({'model.bin':[0,1,2]}, {},true);
 const q={left,right,file:'model.bin'};
 assert.match(compare(q).details.reason,/二进制/);
 assert.equal(compare({left,right:partial}).rows[0].state,'unknown');
 assert.throws(()=>compare({...q,right:partial}));
 assert.throws(()=>compare({...q,left:{...left,reply:9}}));
 const folder=api.read(left.job_id).result.folder;
 const file=path.join(folder,'files','model.bin');
 fs.writeFileSync(file,Buffer.from([0,7,9]));
 assert.throws(()=>compare(q),/变更/);
 api.enqueue(right.job_id,'后续要求');
 assert.throws(()=>compare({left:right,right:partial}),/已更新/);
});
test('Windows 文本保留 CRLF 和原始哈希，单独的回车不能伪造材料显示',async t=>{
 const {api}=await setup(t);
 assert.equal(api.reviewedText('第一行\r\n第二行\r\n'),'第一行\r\n第二行\r\n');
 for(const unsafe of ['前缀\r后缀','前缀\r','xx\u202e123','\x1b[A'])assert.throws(()=>api.reviewedText(unsafe));
});
