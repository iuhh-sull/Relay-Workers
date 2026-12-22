import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {collectionScenario} from '../qa/collection-scenario.mjs'

async function refreshed(t,version){
 const s=await collectionScenario(t)
 const {id,answer,inspect,host,refresh,writes}=s
 assert.equal(answer(id,{'source.py':'r2'}).merged,1)
 assert.equal(host('source.py'),'r2')
 const before=inspect()
 assert.ok(before.undo.batch)
 await refresh('r2')
 if(version==='r3')await refresh('r3')
 writes.length=0
 return {...s,before}
}

for(const version of ['r2','r3']){
 test(`original answer can be inspected and its batch checked after sync to ${version}`,async t=>{
  const {inspect,before,host,writes,undo}=await refreshed(t,version)
  const current=inspect()
  assert.equal(current.manifest,before.manifest)
  assert.equal(current.reply,before.reply)
  assert.equal(current.undo.batch,before.undo.batch)
  assert.equal(host('source.py'),version)
  assert.deepEqual(writes,[])
  const result=undo(current.undo.batch)
  if(version==='r2'){
   assert.deepEqual(result.restored,['source.py'])
   assert.equal(host('source.py'),'v1')
  }else{
   assert.deepEqual(result.conflicts,['source.py'])
   assert.equal(host('source.py'),'r3')
   assert.deepEqual(writes,[])
  }
 })

 test(`resume and read-only handoff use the current ${version} copy before any new inspection`,async t=>{
  const {a,id,read,inherit,host,writes}=await refreshed(t,version)
  assert.equal(a.verifiedCopy(read()).get('source.py').toString(),version)
  const child=read(inherit(id,'read'))
  assert.equal(a.snapshot(child).get('source.py').toString(),version)
  assert.equal(host('source.py'),version)
  assert.deepEqual(writes,[])
 })
}

test('collecting an earlier answer cannot undo a later refresh and user rollback',async t=>{
 const {a,id,put,host,writes}=await refreshed(t,'r3')
 put('source.py','r2')
 a.collectResult({op:'collect',job_id:id,operation_id:randomUUID()})
 assert.equal(host('source.py'),'r2')
 assert.deepEqual(writes,[])
})
