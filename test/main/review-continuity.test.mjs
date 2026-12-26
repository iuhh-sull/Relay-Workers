import assert from 'node:assert/strict'
import {setImmediate as tick} from 'node:timers/promises'
import {test} from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {fixture} from '../qa/fixture.mjs'
async function scenario(t){
 const f=await fixture(`
 export {workflowStatus} from './src/interfaces/workflow.ts';
 export {pendingAutoStart} from './src/permissions/auto-start.ts';
 export {prepareRun} from './src/application/run.ts';
 export {config} from './src/task-policy.ts';
 export {localWorkspace} from './src/application/workspaces.ts';
 export {workspace} from './src/permissions/workspaces.ts';
 export {access} from './src/permissions/task.ts';
 export {workspaceSyncInfo,syncWorkspace,applyWorkspaceSync,syncAuthorizedProject,refreshForMessage,messageSyncResult} from './src/runtime/workspace-sync.ts';
 `)
 t.after(f.close)
 const a=f.api,folder=fs.mkdtempSync(path.join(import.meta.dirname,'sup-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 const put=(name,data)=>fs.writeFileSync(path.join(folder,name),data)
 put('main.py','print(1)')
 a.config.roles.reviewer='Review only'
 let bundle='example-run'
 const r=a.prepareRun({task:'offline sample',folder,bundle})
 return {a,put,folder,bundle,id:r.job_id}
}
test('reviewer confirms under an exec grant without escalation and replay returns current state',async t=>{
 const {a,put,bundle}=await scenario(t)
 put('example.py','password="demo123"')
 for(const opts of [{access:'read'},{role:'reviewer'},{role:'reviewer',selected_files:['example.py']}]){
  const req={task:'check',bundle,operation_id:randomUUID(),...opts}
  const p=a.prepareRun(req),d=a.read(p.job_id)
  assert.equal(p.review_required,1)
  assert.equal(a.pendingAutoStart(d.id),false)
  assert.equal(a.snapshot(d).size,0)
  const q={op:'use',bundle,expected_version:1,operation_id:randomUUID(),draft:{job_id:d.id,revision:d.revision,expected_version:d.event}}
  const {copy_review:c}=a.localWorkspace(q)
  const choose=include=>a.localWorkspace({...q,copy_choice:{expires:c.expires,proof:c.proof,include}})
  assert.equal(c.minimum,opts.selected_files?1:0)
  if(opts.selected_files)assert.throws(()=>choose([]),/指定文件/)
  choose(opts.selected_files?[0]:[])
  const current=a.read(d.id),again=a.prepareRun(req)
  assert.equal(a.access(current.job),'read')
  assert.equal(a.workspace(bundle).access,'exec')
  assert.deepEqual([...a.snapshot(current).keys()],opts.selected_files?['example.py']:['main.py'])
  assert.equal(again.job_id,d.id)
  assert.equal(again.duplicate,true)
  assert.equal(again.review_required,undefined)
  assert.equal(again.project_proposed,false)
  if(!opts.selected_files){
   current.status='sleeping';current.pid=undefined;current.context.restorable=true;a.persist(current)
   const sync={job_id:d.id,revision:current.revision,operation_id:randomUUID()}
   assert.equal(a.syncWorkspace(sync).copy_review,undefined)
   assert.ok(a.syncWorkspace({...sync,operation_id:randomUUID(),review_skipped:true}).copy_review)
  }
  current.status='completed'
  current.activity=['同一工具连续三次失败','done']
  assert.equal(a.workflowStatus(current).blocker,undefined)
 }
})
test('本机放行后只复用同任务已交付版本，自动同步、主端及其他任务不能放行变化的内容',async t=>{
 const {a,put,bundle,id}=await scenario(t),r=a.read(id)
 r.status='sleeping';r.pid=undefined;r.context.restorable=true;a.persist(r)
 const request=()=>({job_id:id,revision:r.revision,operation_id:randomUUID()})
 const content=n=>'password='+JSON.stringify('demo'+n)
 const file='sample.py'
 put(file,content(123))
 const first=request(),{copy_review:c}=a.syncWorkspace(first)
 const approve=(q,review)=>a.syncWorkspace({...q,copy_choice:{expires:review.expires,proof:review.proof,include:[0]}})
 assert.equal(approve(first,c).added,1)
 const delivered=()=>a.snapshot(a.read(id)).get(file).toString()
 assert.equal(delivered(),content(123))

 // A fresh operation with another change must not ask about the accepted bytes again.
 put('ordinary.py','print(2)')
 const repeat=a.syncWorkspace(request())
 assert.equal(repeat.copy_review,undefined)
 assert.equal(repeat.added,1)
 assert.equal(repeat.refreshed,0)
 assert.equal(a.prepareRun({task:'separate review',bundle}).review_required,1)

 put(file,content(456))
 const mid=randomUUID()
 a.refreshForMessage(id,r.revision,mid)
 const automatic=a.messageSyncResult(id,mid),latest=a.read(id)
 const remote=a.syncAuthorizedProject(latest,randomUUID(),latest.event)
 for(const receipt of [automatic,remote]){
  assert.equal(receipt.review_required,1)
  assert.doesNotMatch(JSON.stringify(receipt),/sample\.py|demo456|proof/)
 }
 assert.equal(delivered(),content(123))
 const next=request(),pending=a.syncWorkspace(next).copy_review
 assert.deepEqual(pending.items.map(item=>item.file),[file])
 put(file,content(789))
 assert.throws(()=>approve(next,pending),/重新核对/)
 assert.equal(delivered(),content(123))
})

test('C changing file after a manual skip',async t=>{
 const {a,put,id}=await scenario(t),r=a.read(id)
 r.status='sleeping';r.pid=undefined;r.context.restorable=true;a.persist(r)
 put('example.py','password="demo123"')
 const q={job_id:id,revision:r.revision,operation_id:randomUUID()}
 const {copy_review:c}=a.syncWorkspace(q)
 const done=a.syncWorkspace({...q,copy_choice:{expires:c.expires,proof:c.proof,include:[]}})
 const again=a.syncWorkspace({...q,operation_id:randomUUID()})
 assert.equal(done.state,'done')
 assert.equal(again.copy_review,undefined)
 assert.ok(a.syncWorkspace({...q,operation_id:randomUUID(),review_skipped:true}).copy_review)
 put('example.py','password="demo456"')
 assert.ok(a.syncWorkspace({...q,operation_id:randomUUID()}).copy_review)
})
test('H sequential 24,32,32.5,40 MiB source trees',async t=>{
 const f=await fixture("export {readProjectSource} from './src/permissions/project-source.ts';")
 t.after(f.close)
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'probe-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 f.api.store()
 let count=0
 const gib=1024*1024
 const scan=()=>{
  const start=performance.now(),result=f.api.readProjectSource(folder,{preview:true})
  return {files:result.files.size,bytes:result.bytes,readMiB:result.stats.read_bytes/gib,checked:result.stats.checked,reused:result.stats.reused,ms:Math.round(performance.now()-start)}
 }
 for(const next of [48,63,64,65,80]){
  while(count<next){
   const n=String(count++).padStart(3,'0')
   const body='# '+n+' regression sample\n'
   fs.writeFileSync(path.join(folder,'part'+n+'.py'),body.repeat(Math.ceil(524288/body.length)).slice(0,524288))
  }
  await tick()
  const first=scan()
  await tick()
  const second=scan()
  await tick()
  const third=scan()
  assert.equal(third.files,next)
  assert.equal(third.checked,0)
  if(process.platform==='win32'){
   assert.ok(third.readMiB<=Math.max(0,next/2-32)+0.5)
  }
  t.diagnostic('H'+next+' '+JSON.stringify({first,second,third}))
 }
})
