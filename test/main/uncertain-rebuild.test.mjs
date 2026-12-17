import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {fixture,sha} from '../qa/fixture.mjs'

test('第 40 轮未核实执行只在本机确认后接续一次，保留队列、预算和旧成果',{timeout:25000},async t=>{
 const f=await fixture(`
  export {bindingFingerprint} from './src/runtime/idle.js'
  export {freezeWork,retireWork} from './src/runtime/progress.js'
  export {saveTurn} from './src/runtime/copy-io.js'
  export {approveRebuild,previewRebuild,checkRebuildFiles,rebuildReceipt} from './src/application/rebuild.js'
  export {artifactFolder,sealedArtifacts} from './src/artifacts/review.js'
 `)
 t.after(f.close)
 const {api}=f
 for(const source of ['previous','partial']){
  const base=new Map([['input.txt',Buffer.from('base')]])
  if(source==='previous')for(let i=0;i<3004;i++)base.set('project/module-'+i+'/large-file-list-item.txt',Buffer.from('sample'))
  const job=api.jobInput.parse({task:'Continue checking saved work',provider:'demo',approved_providers:['demo'],
   classification:'approved-copy',workspace:'isolated-copy',tools:['filesystem','shell'],token_budget:50000,max_turns:50})
  const r=api.create(randomUUID(),job,'demo',base)
  Object.assign(r,{status:'running',reply:2,generation:1,interactions:79})
  Object.assign(r.meter,{used:12000,turns:39,tools:18})
  r.context.binding=api.bindingFingerprint(r)
  const saved=new Map(base).set('result.txt',Buffer.from('before recovery'))
  const execution_id='a'.repeat(32),pending=['call_missing',execution_id]
  const evidence=[{tool:'run',state:'started',execution_id,command:'NEVER_REPLAY',stdout:'PRIVATE_OUTPUT'}]
  if(source==='previous'){
   await api.freezeWork(r,base,async()=>saved,[])
   api.retireWork(r)
   assert.ok(r.context.localPoint)
  }else{
   const output=await api.saveTurn(r,base,saved,evidence,r.reply+1)
   r.result={...output,partial:true,evidence,answer:'PARTIAL_ANSWER'}
   assert.equal(api.sealedArtifacts(r)[0].file,'result.txt')
  }
  Object.assign(r,{status:'interrupted',interactions:80,error:'TRANSPORT_FAILURE',partial_text:'UNFINISHED_STREAM'})
  r.meter.turns=40
  r.context.terminal={uncertain:true,pending,halted:true}
  api.persist(r)
  api.enqueue(r.id,'DO_NOT_DEQUEUE')
  const original=api.read(r.id),queue=api.messages(r.id)
  const leases=()=>api.store().db.prepare('SELECT count(*) AS n FROM leases WHERE job=?').get(r.id).n
  const q={id:r.id,revision:r.revision,expected_version:original.event}
  const plan=api.previewRebuild(q)
  assert.equal(plan.source,source)
  assert.equal(plan.review,true)
  assert.equal(plan.uncertain,true)
  assert.equal(plan.pending,pending.length)
  assert.match(plan.prompt,/不得重放原命令/)
  assert.doesNotMatch(plan.prompt,/NEVER_REPLAY|PRIVATE_OUTPUT|PARTIAL_ANSWER|UNFINISHED_STREAM|TRANSPORT_FAILURE|DO_NOT_DEQUEUE|call_missing/)
  assert.equal(plan.files.length,saved.size)
  if(source==='previous'){
   assert.equal(plan.files.length,3006)
   assert.ok(Buffer.byteLength(JSON.stringify(plan.files.map(x=>x.file)))>72000)
   assert.ok(Buffer.byteLength(plan.prompt)<72000)
   assert.match(plan.prompt,/3006/)
   assert.doesNotMatch(plan.prompt,/large-file-list-item/)
  }
  const action={...q,proof:plan.proof,operation_id:randomUUID()}
  assert.throws(()=>api.checkRebuildFiles(action),/先核对/)
  assert.throws(()=>api.approveRebuild(action),/先核对/)
  assert.equal(leases(),0)
  assert.deepEqual(api.read(r.id),original)
  assert.deepEqual(api.messages(r.id),queue)
  const approved={...action,reviewed:true}
  const checked=api.checkRebuildFiles(approved)
  const {launch,receipt}=api.approveRebuild(approved,checked)
  try{
   assert.equal(leases(),1)
   assert.deepEqual(api.approveRebuild(approved),{receipt})
   assert.deepEqual(api.rebuildReceipt(approved),receipt)
   assert.equal(leases(),1)
   assert.throws(()=>api.approveRebuild({...approved,operation_id:randomUUID()}))
   assert.equal(launch.r.id,r.id)
   assert.equal(launch.r.status,'running')
   assert.equal(launch.r.provider,r.provider)
   assert.deepEqual(launch.r.job,original.job)
   assert.deepEqual(launch.r.meter,original.meter)
   assert.deepEqual(launch.r.context.terminal.pending,[])
   assert.equal(launch.r.context.terminal.uncertain,false)
   assert.equal(launch.r.context.recoveryReview.replayed,false)
   assert.deepEqual(launch.r.context.recoveryReview.pending,pending)
   const audit=api.factsSince(r.id,0,'recovery').filter(x=>x.data?.operation===approved.operation_id)
   assert.equal(audit.length,1)
   assert.equal(audit[0].event,receipt.version)
   assert.deepEqual(audit[0].data,launch.r.context.recoveryReview)
   assert.deepEqual(launch.evidence,[])
   assert.equal(launch.prompt,plan.prompt)
   assert.equal(launch.files.get('result.txt').toString(),'before recovery')
   assert.deepEqual(api.messages(r.id),queue)
   const next=new Map(launch.files).set('result.txt',Buffer.from('after recovery')).set('new.txt',Buffer.from('new'))
   const out=await api.saveTurn(launch.r,base,next,[],r.reply+1)
   assert.equal(fs.readFileSync(path.join(out.folder,'files/new.txt'),'utf8'),'new')
   if(source==='partial'){
    assert.equal(out.storageTurn,r.reply+2)
    assert.notEqual(out.folder,r.result.folder)
    assert.equal(fs.readFileSync(path.join(r.result.folder,'files/result.txt'),'utf8'),'before recovery')
    assert.equal(sha(fs.readFileSync(path.join(r.result.folder,'manifest.json'))),r.result.manifest_sha256)
    const resumed={...launch.r,reply:r.reply+1,result:out}
    assert.equal(api.artifactFolder(resumed),out.folder)
    assert.equal(api.sealedArtifacts(resumed).length,2)
   }
  }finally{launch.release()}
  assert.equal(leases(),0)
  const currentLease=api.lease(r.id)
  try{
   launch.release()
   assert.equal(leases(),1,'过期租约不得释放新租约')
  }finally{currentLease()}
  assert.deepEqual(api.approveRebuild(approved),{receipt})
  assert.equal(leases(),0)
 }
})
