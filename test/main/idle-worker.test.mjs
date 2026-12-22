import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {fixture,sha} from '../qa/fixture.mjs'

test('后台校验休眠及唤醒副本，只传变更并拒绝过期队列和损坏成果',async t=>{
 const f=await fixture(`
  import {isMainThread} from 'node:worker_threads'
  import {serveDeskIO} from './src/application/desk-worker.js'
  if(!isMainThread)serveDeskIO()
  export {enableDeskIO,closeIdleWorkers} from './src/runtime/desk-io.js'
  export {prepareWake,verifySessionCopy,bindingFingerprint} from './src/runtime/idle.js'
  export {save} from './src/task-policy.js'
 `)
 const {api}=f
 t.after(async()=>{await api.closeIdleWorkers();f.close()})
 const bytes=Buffer.alloc(65536,7)
 const source=new Map([['kept.bin',{length:bytes.length,sha256:sha(bytes),text:false,*chunks(){yield bytes}}],
  ['remove.txt',Buffer.from('remove')],['change.txt',Buffer.from('before')]])
 const job=api.jobInput.parse({task:'Check the current copy',provider:'demo',approved_providers:['demo'],
  classification:'approved-copy',workspace:'isolated-copy',tools:['filesystem']})
 const r=api.create(randomUUID(),job,'demo',source)
 const after=new Map(source)
 after.delete('remove.txt')
 after.set('change.txt',Buffer.from('after'))
 after.set('new.bin',Buffer.alloc(16384,1))
 r.context.binding=api.bindingFingerprint(r)
 r.context.restorable=true
 r.status='answered';r.reply=1;r.summary='saved'
 r.result={...api.save(r.id,source,after,r.job,[],1),answer:r.summary}
 api.persist(r)
 api.enqueue(r.id,'next')
 const saved=api.read(r.id)
 api.enableDeskIO(new URL(f.url))
 const slept=await api.verifySessionCopy(saved,source)
 assert.equal(slept.get('kept.bin'),source.get('kept.bin'))
 assert.equal(slept.has('remove.txt'),false)
 assert.equal(slept.get('change.txt').toString(),'after')
 const {base,files}=await api.prepareWake(saved,r.revision,'next')
 assert.equal(files.get('kept.bin'),base.get('kept.bin'))
 assert.equal(typeof files.get('kept.bin').chunks,'function')
 assert.deepEqual(files.get('new.bin'),after.get('new.bin'))
 const pending=api.prepareWake(saved,r.revision,'next')
 api.enqueue(r.id,'later')
 await assert.rejects(pending,/版本冲突/)
 fs.writeFileSync(path.join(r.result.folder,'files','change.txt'),'wrong')
 await assert.rejects(api.prepareWake(api.read(r.id),r.revision,'next'),/产物已变更/)
 assert.deepEqual(api.messages(r.id).map(x=>x.message),['next','later'])
})
