import test from 'node:test'
import fs from 'node:fs'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {collectionScenario} from '../qa/collection-scenario.mjs'

const file='source.py'
const clean=receipt=>assert.doesNotMatch(JSON.stringify(receipt),/host_sha256|reapply|W08-MARK/)
for(const op of ['inspect','collect']){
 test('same '+op+' after a host edit reports current conflicts without replaying the write',async t=>{
  const {a,id,mode,answer,host,put,writes,read}=await collectionScenario(t)
  mode('review',1)
  answer(id,{[file]:'r2'})
  if(op==='collect')mode('merge',2)
  const q={job_id:id,op,operation_id:randomUUID(),expected_version:read().event}
  const first=a.collectResult(q)
  assert.equal(first.merged,Number(op==='collect'))
  assert.equal(first.conflicts,0)
  assert.equal(host(file),op==='collect'?'r2':'v1')
  writes.length=0
  const same=a.collectResult(q)
  assert.deepEqual(same,JSON.parse(JSON.stringify(first)))
  put(file,'W08-MARK')
  const replay=a.collectResult(q)
  const current=a.collectResult({op:'inspect',job_id:id})
  assert.equal(host(file),'W08-MARK')
  assert.deepEqual(writes,[])
  assert.equal(current.conflicts,1)
  assert.equal(replay.conflicts,current.conflicts)
  assert.equal(replay.merged,current.merged)
  assert.equal(replay.original_receipt.merged,first.merged)
  assert.equal(replay.original_receipt.conflicts,0)
  assert.equal(replay.original_receipt.reply,first.reply)
  assert.equal(replay.original_receipt.op,op)
  assert.ok(!('items' in replay.original_receipt))
  clean(replay)
  assert.throws(()=>a.collectResult({...q,op:op==='inspect'?'collect':'inspect'}))
 })
}
test('replay uses current answer after an undo and a new turn, never a second apply',async t=>{
 const {a,id,mode,answer,host,inspect,undo,writes,read}=await collectionScenario(t)
 mode('review',1)
 answer(id,{[file]:'r2'})
 mode('merge',2)
 const q={job_id:id,op:'collect',operation_id:randomUUID(),expected_version:read().event}
 const first=a.collectResult(q)
 assert.equal(first.merged,1)
 undo(inspect().undo.batch)
 assert.equal(host(file),'v1')
 writes.length=0
 const undone=a.collectResult(q)
 assert.equal(undone.undone,1)
 assert.equal(undone.original_receipt.merged,1)
 clean(undone)
 mode('review',3)
 answer(id,{[file]:'r3'})
 mode('merge',4)
 const latest=a.collectResult(q)
 assert.equal(latest.reply,first.reply+1)
 assert.equal(latest.original_receipt.reply,first.reply)
 assert.equal(latest.merged,0)
 assert.deepEqual(writes,[])
 assert.equal(host(file),'v1')
 clean(latest)
})

test('the same counts do not hide a changed conflict on the requested page',async t=>{
 const {a,id,mode,answer,host,put,writes,file}=await collectionScenario(t)
 mode('review',1)
 answer(id,{'source.py':'r2','other.py':'added'})
 put('other.py','W08-MARK')
 const q={op:'inspect',job_id:id,operation_id:randomUUID(),limit:1}
 const first=a.collectResult(q)
 assert.equal(first.conflicts,1)
 assert.equal(first.has_more,true)
 writes.length=0
 fs.unlinkSync(file('other.py'))
 put('source.py','W08-MARK')
 const replay=a.collectResult(q)
 assert.equal(replay.conflicts,first.conflicts)
 assert.equal(replay.items[0].file,first.items[0].file)
 assert.notEqual(!!replay.items[0].conflict,!!first.items[0].conflict)
 assert.deepEqual(writes,[])
 assert.equal(host('source.py'),'W08-MARK')
 clean(replay)
})
test('local replay refreshes the host proof after undo, without disclosing it remotely',async t=>{
 const {a,id,answer,host,put,inspect,undo,writes}=await collectionScenario(t)
 answer(id,{[file]:'r2'})
 undo(inspect().undo.batch)
 const q={op:'inspect',job_id:id,operation_id:randomUUID()}
 const first=a.localCollection(q)
 assert.ok(first.items[0].reapply)
 assert.ok(first.items[0].host_sha256)
 writes.length=0
 put(file,'W08-MARK')
 const replay=a.localCollection(q)
 assert.equal(replay.items[0].host_sha256,inspect().items[0].host_sha256)
 assert.notEqual(replay.items[0].host_sha256,first.items[0].host_sha256)
 clean(replay.original_receipt)
 clean(a.collectResult({...q,operation_id:randomUUID()}))
 assert.deepEqual(writes,[])
 assert.equal(host(file),'W08-MARK')
})
