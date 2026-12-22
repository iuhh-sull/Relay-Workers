import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {collectionScenario} from '../qa/collection-scenario.mjs'
import {sha} from '../qa/fixture.mjs'

const file='source.py'
const content=files=>files.get(file).toString()

async function legacy(t){
 const f=await collectionScenario(t)
 const {a,id,read,answer,sync,refresh}=f
 answer(id,{[file]:'r2'})
 await sync()
 await refresh('r3')
 // Exercise the upgrade path with a saved answer that predates input_layers.
 const row=read()
 delete row.result.input_layers
 a.persist(row)
 a.closeStorage()
 return f
}

test('旧答复已同步两层，重新打开存储后恢复最新副本，历史补丁仍从 v1 改到 r2',async t=>{
 const {a,read}=await legacy(t)
 const row=read()
 assert.equal(content(a.verifiedCopy(row)),'r3')
 const history=a.review(row)
 assert.equal(history.changes[0].base,sha('v1'))
 assert.equal(history.changes[0].sha256,sha('r2'))
 assert.equal(history.patch_sha256,row.result.patch_sha256)
 const patch=fs.readFileSync(path.join(row.result.folder,'changes.patch'),'utf8')
 assert.match(patch,/^-v1$/m)
 assert.match(patch,/^\+r2$/m)
 assert.equal(sha(patch),history.patch_sha256)
})

test('中断恢复保留刷新过的文件并校验旧产物',async t=>{
 const {a,read}=await legacy(t)
 const row=read()
 row.status='interrupted'
 delete row.pid
 const recover=()=>a.interruptedExport(row,a.snapshot(row))
 assert.equal(content(recover()),'r3')
 fs.writeFileSync(path.join(row.result.folder,'files',file),'XX')
 assert.throws(recover,/产物已变更/)
})

test('答复和同步证据分属不同轮次时，同一份清单仍按各轮输入核对',async t=>{
 const {a,id,read,answer,sync,refresh}=await collectionScenario(t)
 answer(id,{[file]:'r2'})
 const first=read().result.manifest_sha256
 await sync()
 await refresh('r3')
 answer(id,{[file]:'r2'})
 const row=read()
 assert.equal(row.result.manifest_sha256,first)
 delete row.result.input_layers
 a.persist(row)
 a.closeStorage()
 assert.equal(content(a.verifiedCopy(read())),'r2')
 assert.equal(a.review(read()).changes[0].base,sha('r3'))
 await sync()
 assert.equal(read().result.input_layers,2)
 assert.equal(content(a.verifiedCopy(read())),'r2')
})

test('同步检查点缺失或损坏时，拒绝回放旧答复且保留副本与原件',async t=>{
 const {a,id,read,host}=await legacy(t)
 const {db}=a.store()
 const cp=a.readCheckpoint(id)
 assert.equal(cp.reason,'workspace_sync')
 db.prepare('UPDATE checkpoints SET sha256=? WHERE job=? AND id=?').run(sha('broken'),id,cp.id)
 assert.throws(()=>a.verifiedCopy(read()),/检查点校验失败/)
 db.prepare('DELETE FROM checkpoints WHERE job=? AND id=?').run(id,cp.id)
 assert.throws(()=>a.verifiedCopy(read()),/同步检查点/)
 assert.equal(content(a.snapshot(read())),'r3')
 assert.equal(host(file),'r3')
})

test('同版同步后查看旧补丁和对比，其他任务仍按自己的基线核对',async t=>{
 const {a,id,read,answer,start,sync}=await collectionScenario(t)
 const other=start()
 answer(id,{[file]:'r2'})
 await sync()
 answer(other,{})
 const stamp=job_id=>({job_id,expected_version:read(job_id).event,reply:read(job_id).reply})
 const pair=a.localCompare({left:stamp(id),right:stamp(other),file})
 assert.equal(pair.rows[0].left.baseline,sha('v1'))
 assert.equal(pair.rows[0].left.sha256,sha('r2'))
 assert.equal(pair.rows[0].right.sha256,sha('v1'))
 assert.equal(content(a.verifiedCopy(read())),'r2')
 const row=read()
 delete row.result.patch_sha256
 assert.equal(a.review(row).changes[0].base,sha('v1'))
 fs.appendFileSync(path.join(row.result.folder,'changes.patch'),'changed')
 assert.throws(()=>a.verifiedCopy(read()),/补丁哈希不一致/)
 assert.throws(()=>a.verifiedCopy(row),/补丁与回收文件不一致/)
})
