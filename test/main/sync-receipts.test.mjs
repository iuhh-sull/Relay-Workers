import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import {collectionScenario} from '../qa/collection-scenario.mjs'

for(const previous of [true,false]){
 for(const hostVersion of previous?['r2','r3','r5']:['r3']){
  for(const edited of [true,false]){
   test(`refresh with prior merge=${previous}, host=${hostVersion}, worker edited=${edited}`,async t=>{
    const {id,answer,put,host,refresh,writes}=await collectionScenario(t)
    if(previous){
     assert.equal(answer(id,{'source.py':'r2'}).merged,1)
     assert.equal(host('source.py'),'r2')
     await refresh('r2') // The worker already has these bytes.
    }
    await refresh('r3')
    if(hostVersion!=='r3')put('source.py',hostVersion)
    writes.length=0
    const report=answer(id,edited?{'source.py':'r4'}:{})
    const shouldMerge=edited&&hostVersion==='r3'
    assert.equal(host('source.py'),shouldMerge?'r4':hostVersion)
    assert.deepEqual(writes,shouldMerge?['source.py']:[])
    if(edited){
     assert.equal(report.merged,Number(shouldMerge))
     assert.equal(report.conflicts,Number(!shouldMerge))
    }
   })
  }
 }
}

test('a verified digest advances only the refreshed path',async t=>{
 const {id,answer,host,put,deliver,sync,writes}=await collectionScenario(t)
 assert.equal(answer(id,{'source.py':'r2','other.py':'saved'}).merged,2)
 await sync()
 put('source.py','r3')
 let lost=0,digests=0
 const report=await sync(q=>{
  const reply=deliver(q)
  if(q.op==='digest'){digests++;return reply}
  lost++
  throw Error('reply lost')
 })
 assert.deepEqual([lost,digests,report.refreshed],[1,1,1])
 put('other.py','user edit')
 writes.length=0
 const result=answer(id,{'source.py':'r4','other.py':'worker edit'})
 assert.deepEqual([result.merged,result.conflicts],[1,1])
 assert.equal(host('source.py'),'r4')
 assert.equal(host('other.py'),'user edit')
 assert.deepEqual(writes,['source.py'])
})

test('delivery without acknowledgement or digest stays unsettled across two handoffs',async t=>{
 const {a,id,put,file,host,sync,deliver,copy,answer,inherit,writes}=await collectionScenario(t)
 put('sent.py','incoming')
 let delivered=0,checks=0
 await sync(q=>{
  if(q.op==='digest'){checks++;throw Error('disconnected')}
  deliver(q)
  delivered++
  throw Error('lost')
 })
 assert.deepEqual([delivered,checks],[1,1])
 assert.equal(copy.get('sent.py').toString(),'incoming')
 fs.unlinkSync(file('sent.py'))
 const parent=answer(id,{'other.py':'independent'})
 assert.equal(parent.can_inherit,true)
 assert.deepEqual([parent.conflicts,parent.merged],[1,1])
 assert.equal(host('other.py'),'independent')
 assert.equal(fs.existsSync(file('sent.py')),false)
 writes.length=0
 const child=inherit()
 const report=answer(child)
 assert.equal(fs.existsSync(file('sent.py')),false)
 assert.equal(report.conflicts,1)
 const request={op:'collect',job_id:child,operation_id:randomUUID()}
 for(let i=0;i<2;i++)assert.equal(a.collectResult(request).conflicts,1)
 const descendant=answer(inherit(child),{'fresh.py':'new work'})
 assert.equal(descendant.conflicts,1)
 assert.equal(host('fresh.py'),'new work')
 assert.equal(fs.existsSync(file('sent.py')),false)
 assert.deepEqual(writes,['fresh.py'])
})
