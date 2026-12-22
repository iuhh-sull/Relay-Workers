import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {fixture,sha} from './fixture.mjs'

// Actual project files, sealed inputs, collection receipts and task store.
// Only the worker reply and the small, single-block file transport are synthetic.
export async function collectionScenario(t){
 const f=await fixture(`
  export {prepareRun} from './src/application/run.ts'
  export {save} from './src/task-policy.ts'
  export {localCollection,collectResult,finishCollection} from './src/application/collection.ts'
  export {syncWorkspace,applyWorkspaceSync,workspaceSyncSummary} from './src/runtime/workspace-sync.ts'
  export {verifiedCopy} from './src/runtime/idle.ts'
  export {review,interruptedExport} from './src/artifacts/review.ts'
  export {localCompare} from './src/application/compare.ts'
 `)
 t.after(f.close)
 const a=f.api
 const folder=fs.mkdtempSync(path.join(path.dirname(f.tmp),'relay-project-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 const file=name=>path.join(folder,name)
 const put=(name,text)=>fs.writeFileSync(file(name),text)
 const host=name=>fs.readFileSync(file(name),'utf8')
 put('source.py','v1')
 const start=()=>a.prepareRun({folder,task:'offline development'}).job_id
 const id=start()
 const read=(job=id)=>a.read(job)
 const r=read()
 r.status='answered'
 r.pid=process.pid
 r.context.toolRuntime={terminal:'desk',workspaceSync:2}
 a.persist(r)
 const base=a.snapshot(read()),copy=new Map(base)
 const mode=(mode,expected_version)=>a.localCollection({op:'set',bundle:r.job.bundle,
  mode,expected_version,operation_id:randomUUID()})
 mode('merge',0)
 const inspect=(job_id=id)=>a.localCollection({op:'inspect',job_id})
 const inherit=(inherit_from=id,access='write')=>a.prepareRun({inherit_from,access,
  task:'continue development',operation_id:randomUUID()}).job_id
 function answer(job,edits={}){
  const row=read(job),before=a.snapshot(row)
  const after=job===id?copy:new Map(before)
  for(const [name,text] of Object.entries(edits))after.set(name,Buffer.from(text))
  row.reply=(row.reply??0)+1
  row.result={...a.save(job,before,after,row.job,[],row.reply),answer:'done'}
  row.status='answered'
  a.finishCollection(row,before)
  a.persist(row)
  assert.equal(row.result.collection.issue,undefined)
  return row.result.collection
 }
 const undo=batch=>a.localCollection({op:'undo',job_id:id,batch,operation_id:randomUUID(),
  confirmed:true,remove_additions:true})
 function deliver(q){
  const old=copy.get(q.name)
  if(q.op==='digest')return old?{sha256:sha(old)}:{unavailable:true}
  const data=Buffer.from(q.data,'base64'),next=data.length
  assert.equal(sha(data),q.sha256)
  if(old?.equals(data))return {ok:true,identical:true,next}
  if(old&&sha(old)!==q.previous_sha256)return {conflict:true,next}
  copy.set(q.name,data)
  return {ok:true,added:!old,refreshed:!!old,next}
 }
 async function sync(send=deliver){
  a.syncWorkspace({job_id:id,revision:read().revision,operation_id:randomUUID()})
  await a.applyWorkspaceSync(read(),base,{syncCheckpoint:'offline',ask:async q=>send(q),addInputs(){}})
  return a.workspaceSyncSummary(read())
 }
 async function refresh(text){
  put('source.py',text)
  assert.equal((await sync()).refreshed,1)
  assert.equal(copy.get('source.py').toString(),text)
  assert.equal(a.snapshot(read()).get('source.py').toString(),text)
  assert.equal(host('source.py'),text)
 }
 // Observe completed replacements and exclusive creates, not just the final bytes.
 const writes=[]
 for(const op of ['renameSync','copyFileSync']){
  const original=fs[op]
  t.mock.method(fs,op,(from,to,...args)=>{
   const result=original(from,to,...args)
   if(path.dirname(to)===folder)writes.push(path.basename(to))
   return result
  })
 }
 return {a,id,read,file,put,host,start,mode,inspect,inherit,answer,undo,deliver,sync,refresh,writes,copy}
}
