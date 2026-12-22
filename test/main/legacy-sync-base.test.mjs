import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {collectionScenario} from '../qa/collection-scenario.mjs'

// The old sync writer kept the previous collection receipt untouched. Restore
// that receipt as saved before the sync, then reopen the same store.
function legacyReceipt({a,id},keepPin=false){
 const key='collection:'+id,s=a.store()
 const row=s.db.prepare('SELECT value FROM meta WHERE key=?').get(key)
 const receipt=s.vault.open(key,row.value)
 if(keepPin)assert.equal(receipt.base_layers,0)
 else delete receipt.base_layers
 return ()=>{
  s.db.prepare('UPDATE meta SET value=? WHERE key=?').run(s.vault.seal(key,receipt),key)
  a.closeStorage()
 }
}

test('父任务旧版未确认写入与同步同毫秒，子任务不得把用户退回当成可写依据',async t=>{
 const {a,id,answer,inspect,inherit,refresh,put,host,copy,mode}=await collectionScenario(t)
 mode('review',1)
 answer(id,{'source.py':'v2'})
 const child=inherit()
 answer(child,{'source.py':'v4','fresh.py':'ok'})
 mode('merge',2)
 const now=Date.now()
 const clock=t.mock.method(Date,'now',()=>now)
 try{
  assert.equal(a.collectResult({op:'collect',job_id:id}).merged,1)
  const {db,vault}=a.store(),key='merge-undo:'+id+':'+inspect().undo.batch
  const log=vault.open(key,db.prepare('SELECT value FROM meta WHERE key=?').get(key).value)
  assert.equal(log.at,now)
  delete log.entries[0].done
  delete log.entries[0].prepared
  db.prepare('UPDATE meta SET value=? WHERE key=?').run(vault.seal(key,log),key)
  copy.set('source.py',Buffer.from('v1'))
  await refresh('v3')
 }finally{clock.mock.restore()}
 put('source.py','v2')
 a.closeStorage()
 const result=a.collectResult({op:'collect',job_id:child})
 assert.equal(host('fresh.py'),'ok')
 assert.equal(host('source.py'),'v2')
 assert.equal(result.conflicts,1)
})

for(const rollback of [false,true])
test('旧版未确认写入不能压过同路径后续同步，用户退回='+rollback,async t=>{
 const x=await collectionScenario(t)
 const {a,id,answer,inspect,refresh,put,host,copy}=x
 assert.equal(answer(id,{'source.py':'v2'}).merged,1)
 const {db,vault}=a.store(),key='merge-undo:'+id+':'+inspect().undo.batch
 const log=vault.open(key,db.prepare('SELECT value FROM meta WHERE key=?').get(key).value)
 delete log.entries[0].prepared
 delete log.entries[0].done
 db.prepare('UPDATE meta SET value=? WHERE key=?').run(vault.seal(key,log),key)
 copy.set('source.py',Buffer.from('v1'))
 await refresh('v3')
 a.closeStorage()
 if(rollback)put('source.py','v2')
 const result=answer(id,{'source.py':'v4','fresh.py':'ok'})
 assert.equal(host('source.py'),rollback?'v2':'v4')
 assert.equal(host('fresh.py'),'ok')
 assert.equal(result.conflicts,rollback?1:0)
})

for(const keepPin of [false,true])
test('an old write receipt cannot displace a later accepted sync with '+(keepPin?'a stale layer pin':'no layer pin'),async t=>{
 const x=await collectionScenario(t)
 const {a,id,answer,inspect,put,host,undo,refresh,read}=x
 assert.equal(answer(id,{'source.py':'v2'}).merged,1)
 const restore=legacyReceipt(x,keepPin)
 await refresh('v2')
 await refresh('v3')
 restore()
 put('source.py','v2')
 const result=answer(id,{'source.py':'v4','fresh.py':'new'})
 assert.equal(host('source.py'),'v2')
 assert.equal(host('fresh.py'),'new')
 assert.equal(result.conflicts,1)
 assert.equal(inspect().conflicts,1)
 a.closeStorage()
 const local=inspect(),item=local.items.find(x=>x.file==='source.py')
 const merge={op:'resolve',job_id:id,file:'source.py',reply:local.reply,manifest:local.manifest,
  host_sha256:item.host_sha256,confirmed:true,operation_id:randomUUID()}
 assert.equal(a.localCollection(merge).merged,true)
 assert.equal(host('source.py'),'v4')
 undo(inspect().undo.batch)
 assert.equal(host('source.py'),'v2')
 assert.equal(inspect().undone,1)
 assert.equal(read().reply,2)
})

test('a pre-upgrade merge after the last sync stays the baseline for the next answer',async t=>{
 const x=await collectionScenario(t)
 await x.refresh('v2')
 assert.equal(x.answer(x.id,{'source.py':'v3'}).merged,1)
 legacyReceipt(x)()
 assert.equal(x.answer(x.id,{'source.py':'v4'}).merged,1)
 assert.equal(x.host('source.py'),'v4')
})

test('undo of a separate batch cannot advance a stale sync pin without checking other files',async t=>{
 const x=await collectionScenario(t)
 x.answer(x.id,{'source.py':'v2'})
 x.answer(x.id,{'independent.py':'new'})
 const batch=x.inspect().undo.batch
 const restore=legacyReceipt(x,true)
 await x.refresh('v2')
 await x.refresh('v3')
 restore()
 assert.deepEqual(x.undo(batch).restored,['independent.py'])
 x.put('source.py','v2')
 assert.equal(x.answer(x.id,{'source.py':'v4'}).conflicts,1)
 assert.equal(x.host('source.py'),'v2')
})
