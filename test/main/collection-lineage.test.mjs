import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import {collectionScenario} from '../qa/collection-scenario.mjs'

async function setup(t,inheritFirst=false){
 const s=await collectionScenario(t)
 const {id,answer,host,file,inspect,inherit,undo,writes}=s
 assert.equal(answer(id,{'source.py':'v2','new.py':'added'}).merged,2)
 assert.equal(host('source.py'),'v2')
 assert.equal(host('new.py'),'added')
 const batch=inspect().undo.batch
 const child=inheritFirst?inherit():undefined
 assert.deepEqual(undo(batch).restored.sort(),['new.py','source.py'])
 const unchanged=()=>{
  assert.equal(host('source.py'),'v1')
  assert.equal(fs.existsSync(file('new.py')),false)
 }
 unchanged()
 writes.length=0
 return {...s,child,unchanged}
}

for(const early of [false,true]){
 test(`undo ${early?'after':'before'} handoff protects the inherited versions, not unrelated work`,async t=>{
  const {answer,inherit,child,host,unchanged,writes}=await setup(t,early)
  const next=child??inherit()
  const result=answer(next,early?{'other.py':'independent'}:{})
  unchanged()
  assert.equal(result.merged,Number(early))
  assert.deepEqual(writes,early?['other.py']:[])
  if(early)assert.equal(host('other.py'),'independent')
  answer(inherit(next),{'fresh.py':'new'})
  unchanged()
  assert.equal(host('fresh.py'),'new')
 })
}

for(const access of ['write','read']){
 test(`bulk collection cannot restore undone files through a ${access} handoff`,async t=>{
  const {a,id,mode,inherit,answer,unchanged,writes}=await setup(t)
  assert.equal(mode('review',1).version,2)
  const job_id=inherit(id,access)
  assert.equal(answer(job_id).merged,0)
  unchanged()
  assert.equal(mode('merge',2).version,3)
  const result=a.collectResult({op:'collect',job_id,operation_id:randomUUID()})
  unchanged()
  assert.deepEqual(writes,[])
  assert.equal(result.writable,access==='write')
  assert.equal(result.merged,0)
 })
}

test('a new revision of an inherited change is compared against the restored original',async t=>{
 const {inherit,answer,host,file,writes}=await setup(t)
 const result=answer(inherit(),{'source.py':'v3'})
 assert.equal(result.merged,1)
 assert.equal(host('source.py'),'v3')
 assert.equal(fs.existsSync(file('new.py')),false)
 assert.deepEqual(writes,['source.py'])
})

test('an independent task can submit the same bytes after undo',async t=>{
 const {start,answer,host,writes}=await setup(t)
 const result=answer(start(),{'source.py':'v2','new.py':'added'})
 assert.equal(result.merged,2)
 assert.equal(host('source.py'),'v2')
 assert.equal(host('new.py'),'added')
 assert.deepEqual(writes.sort(),['new.py','source.py'])
})

test('local reapply belongs to the child and can be undone without releasing the parent',async t=>{
 const {a,id,inherit,answer,inspect,writes,unchanged,mode,host}=await setup(t)
 mode('review',1)
 const job_id=inherit()
 answer(job_id)
 const local=inspect(job_id)
 const held=local.items.find(item=>item.file==='source.py')
 assert.equal(held.undone,true)
 assert.ok(held.reapply)
 const remote=a.collectResult({op:'inspect',job_id}).items.find(item=>item.file==='source.py')
 assert.equal(remote.reapply,undefined)
 assert.equal(remote.host_sha256,undefined)
 const request={op:'resolve',job_id,file:'source.py',reply:local.reply,manifest:local.manifest,
  host_sha256:held.host_sha256,confirmed:true,operation_id:randomUUID(),reapply:held.reapply}
 assert.equal(a.localCollection(request).merged,true)
 assert.equal(host('source.py'),'v2')
 assert.deepEqual(writes,['source.py'])
 const batch=inspect(job_id).undo.batch
 const result=a.localCollection({op:'undo',job_id,batch,confirmed:true,operation_id:randomUUID()})
 assert.deepEqual(result.restored,['source.py'])
 unchanged()
 writes.length=0
 mode('merge',2)
 for(const source of [job_id,id]){
  const receipt=a.collectResult({op:'collect',job_id:source,operation_id:randomUUID()})
  assert.equal(receipt.merged,0)
  unchanged()
 }
 assert.deepEqual(writes,[])
})
