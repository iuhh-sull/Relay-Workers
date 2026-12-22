import test from 'node:test'
import {strict as assert} from 'node:assert'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {fixture} from '../qa/fixture.mjs'

async function setup(t){
 const f=await fixture(`
  export {bindingFingerprint} from './src/runtime/idle.js'
  export {freezeWork} from './src/runtime/progress.js'
  export {saveTurn} from './src/runtime/copy-io.js'
  export * from './src/application/recovery-policy.js'
  export * from './src/application/recovery-auto.js'
 `)
 t.after(f.close)
 const {api}=f
 const base=new Map([['model.txt',Buffer.from('base')]])
 const saved=new Map(base).set('model.txt',Buffer.from('edited')).set('fix.py',Buffer.from('done'))
 const make=async({orphan=false,partial=false,uncertain=false,delivery=false,over}={})=>{
  const job=api.jobInput.parse({task:'Resume edits',provider:'demo',approved_providers:['demo'],
   classification:'approved-copy',workspace:'isolated-copy',tools:['filesystem','shell'],token_budget:40000,max_turns:60})
  const r=api.create(randomUUID(),job,'demo',base)
  Object.assign(r,{status:'running',reply:3,generation:2,interactions:10})
  Object.assign(r.meter,{used:4500,turns:12,tools:4})
  if(over!==undefined)Object.assign(r.meter,{used:job.token_budget+over,turns:job.max_turns})
  r.context.binding=api.bindingFingerprint(r)
  if(partial){
   r.result={...await api.saveTurn(r,base,saved,[],4),partial:true,answer:'incomplete'}
   r.context.savedInterruption=r.result.manifest_sha256
   r.context.recoveryCause='disconnected'
  }else await api.freezeWork(r,base,async()=>saved,[])
  api.persist(r)
  if(delivery){
   r.context.terminal={pending:[],uncertain:false,halted:false}
   r.status='answered';api.persist(r)
   api.enqueue(r.id,'continue')
   const d=api.claimMessage(r.id,r.generation)
   api.settleMessage(r.id,d.delivery_id,'uncertain')
  }
  if(orphan)r.pid=999999999
  else r.status='interrupted'
  r.context.terminal={pending:uncertain?['exec_1']:[],uncertain,halted:partial}
  api.persist(r)
  return api.read(r.id)
 }
 return {api,make}
}
test('A clean disconnect or dead worker resumes the same job once and preserves the copy, queued message and budget',async t=>{
 const {api,make}=await setup(t)
 for(const opts of [{orphan:true},{partial:true}]){
  const r=await make(opts)
  if(opts.orphan)assert.equal(api.recoverOrphans(api.requestRecovery).tasks,1)
  assert.equal(api.requestRecovery(r.id).state,'pending')
  const event=api.read(r.id).event
  assert.equal(api.requestRecovery(r.id).state,'pending')
  assert.equal(api.read(r.id).event,event)
  const mid=api.enqueue(r.id,'next message')
  let count=0,launch
  const run=()=>api.takeRecoveries(()=>false,prepared=>{count++;launch=prepared.launch})
  await Promise.all([run(),run()])
  assert.equal(count,1,JSON.stringify(api.eventsSince(r.id,event)))
  try{
   assert.equal(launch.r.id,r.id)
   assert.equal(launch.r.provider,r.provider)
   assert.equal(launch.r.model,r.model)
   assert.equal(launch.r.context.lastRecovery.mode,'autonomous')
   assert.equal(launch.files.get('fix.py').toString(),'done')
   assert.equal(launch.files.get('model.txt').toString(),'edited')
   assert.deepEqual(launch.r.meter,r.meter)
   assert.equal(api.messages(r.id)[0].id,mid)
   assert.doesNotMatch(launch.prompt,/next message/)
   if(opts.partial)assert.equal(launch.r.context.exportOffset,1)
  }finally{launch.release()}
 }
})
test('Automatic recovery pauses for unknown results while explicit continue can resume the saved copy',async t=>{
 const {api,make}=await setup(t)
 api.localRecoveryPolicy({op:'save',mode:'autonomous'})
 for(const opts of [{uncertain:true,partial:true},{delivery:true},{pause:true},{providerLimit:true}]){
  const r=await make(opts)
  if(opts.pause)fs.writeFileSync(path.join(api.dir(r.id),'pause'),'')
  if(opts.providerLimit){r.limit={kind:'quota',retry_after:60};api.persist(r)}
  assert.equal(api.requestRecovery(r.id).state,'review')
  const explicit=!!(opts.uncertain||opts.delivery)
  assert.equal(api.requestRecovery(r.id,true).state,explicit?'pending':'review')
  if(explicit){
   let launch
   await api.takeRecoveries(()=>false,prepared=>launch=prepared.launch)
   assert.ok(launch)
   launch.release()
  }else await assert.rejects(api.recoverSameSite(r.id))
 }
 assert.equal(api.store().db.prepare('SELECT count(*) n FROM leases').get().n,0)
})
test('Token and turn reminders do not block automatic or explicit recovery or reset usage',async t=>{
 const {api,make}=await setup(t)
 for(const explicit of [false,true]){
  const r=await make({over:Number(explicit)})
  assert.equal(api.requestRecovery(r.id,explicit).state,'pending')
  assert.equal(api.requestRecovery(r.id,explicit).state,'pending')
  const launches=[]
  await api.takeRecoveries(()=>false,p=>launches.push(p.launch))
  assert.equal(launches.length,1,JSON.stringify(api.recoveryInfo(api.read(r.id))))
  try{
   assert.deepEqual(launches[0].r.meter,r.meter)
   assert.equal(launches[0].files.get('model.txt').toString(),'edited')
  }finally{launches[0].release()}
 }
 assert.equal(api.store().db.prepare('SELECT count(*) n FROM leases').get().n,0)
})
test('Settings persist, disabling recovery withdraws queued launches, explicit safe continuation works in manual mode',async t=>{
 const {api,make}=await setup(t)
 const r=await make()
 const prior=api.recoveryPolicy()
 assert.equal(prior.mode,'autonomous')
 assert.equal(api.requestRecovery(r.id).state,'pending')
 api.localRecoveryPolicy({op:'save',expected_version:prior.version,mode:'manual'})
 assert.throws(()=>api.localRecoveryPolicy({op:'save',expected_version:prior.version,mode:'safe'}))
 api.closeStorage()
 assert.equal(api.localRecoveryPolicy({op:'get'}).mode,'manual')
 assert.equal(api.requestRecovery(r.id).state,'disabled')
 await api.takeRecoveries(()=>false,()=>assert.fail('unexpected launch'))
 assert.equal(api.requestRecovery(r.id,true).state,'pending')
 let launch
 await api.takeRecoveries(()=>false,p=>launch=p.launch)
 assert.equal(launch.r.context.lastRecovery.mode,'manual')
 launch.release()
})
test('A damaged checkpoint and a failed terminal launch pause instead of looping or leaking a lease',async t=>{
 const {api,make}=await setup(t)
 const r=await make()
 assert.equal(api.requestRecovery(r.id).state,'pending')
 const point=path.join(api.dir(r.id),'progress.enc')
 const contents=fs.readFileSync(point,'utf8')
 fs.writeFileSync(point,(contents[0]==='A'?'B':'A')+contents.slice(1))
 let launched=false
 await api.takeRecoveries(()=>false,()=>launched=true)
 assert.equal(launched,false)
 assert.equal(api.requestRecovery(r.id).state,'review')
 assert.ok(api.recoveryInfo(r).previous_error)
 const second=await make()
 assert.equal(api.requestRecovery(second.id).state,'pending')
 await api.takeRecoveries(()=>false,()=>{throw new Error('no terminal')})
 const after=api.read(second.id)
 assert.equal(after.status,'interrupted')
 assert.equal(after.pid,undefined)
 assert.equal(api.requestRecovery(second.id).state,'review')
 assert.equal(api.store().db.prepare('SELECT count(*) n FROM leases').get().n,0)
})

test('Explicit continue resumes uncertain work from the saved copy and archives the unconfirmed message without replay',async t=>{
 const {api,make}=await setup(t)
 const r=await make({uncertain:true,delivery:true})
 assert.equal(api.recoveryInfo(r).can_owner_resume,true)
 assert.equal(api.requestRecovery(r.id,true).state,'pending')
 assert.deepEqual(api.messages(r.id),[])
 let launch
 await api.takeRecoveries(()=>false,prepared=>launch=prepared.launch)
 assert.ok(launch)
 try{
  assert.equal(launch.r.context.lastRecovery.mode,'manual')
  assert.deepEqual(api.messages(r.id),[])
  assert.match(launch.prompt,/不得重放原命令/)
  assert.doesNotMatch(launch.prompt,/"continue"/)
  assert.equal(launch.files.get('fix.py').toString(),'done')
 }finally{launch.release()}
})

test('连续无进展会暂停后台循环，明确继续可重新启动同站会话',async t=>{
 const {api,make}=await setup(t)
 const r=await make()
 r.context.stalls=2
 r.context.lastHandoff={generation:r.generation,at:r.interactions,reason:'rebuild'}
 r.context.awaitingInput=true
 api.persist(r)
 assert.equal(api.requestRecovery(r.id).state,'review')
 assert.equal(api.requestRecovery(r.id,true).state,'pending')
 let launch
 await api.takeRecoveries(()=>false,result=>{launch=result.launch})
 assert.ok(launch)
 try{
  assert.equal(launch.r.context.stalls,0)
  assert.equal(launch.r.context.awaitingInput,undefined)
  assert.equal(launch.r.meter.used,r.meter.used)
 }finally{launch.release()}
})
