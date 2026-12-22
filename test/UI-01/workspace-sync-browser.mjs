import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {ptyFixture,until} from './pty-fixture.mjs'

test('工作台同步新增和安全刷新，保留原任务、官方 CLI 和双方不同修改',{timeout:30000},async t=>{
 const f=await ptyFixture(t)
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-hot-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 const file=(where,name)=>path.join(where,name)
 fs.writeFileSync(file(folder,'original.txt'),'first')
 fs.writeFileSync(file(folder,'both.txt'),'first')
 fs.writeFileSync(file(folder,'unchanged.txt'),'first')
 const provider='fixture',bundle='live-copy'
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(x=>x.provider===provider)
 const save={op:'save',provider,bundle,folder,access:'exec',public_search:true,mode:'auto',destination}
 f.api.localWorkspace({...save,operation_id:randomUUID(),expected_version:0})
 const {job}=f.api.projectIntent({bundle,task:'Read the project',timeout:90})
 const files=f.api.inputs(job),r=f.api.create(randomUUID(),job,provider,files)
 f.track(r.id)
 assert.equal(f.api.requestAutoStart(r,files),true)
 await until(()=>f.record().status==='answered',12000)
 const pid=f.pid()
 const {page}=await f.open('同步文件')
 const blob=Buffer.alloc(2*1024**2+23,77)
 fs.writeFileSync(file(folder,'original.txt'),'changed on host')
 fs.writeFileSync(file(f.work,'both.txt'),'worker edit')
 fs.writeFileSync(file(folder,'both.txt'),'host edit')
 fs.writeFileSync(file(f.work,'keep.txt'),'keep worker output')
 fs.writeFileSync(file(folder,'keep.txt'),'other version on host')
 fs.writeFileSync(file(folder,'new.txt'),'new file')
 fs.writeFileSync(file(folder,'empty.txt'),'')
 fs.writeFileSync(file(folder,'model.bin'),blob)
 f.api.localWorkspace({...save,operation_id:randomUUID(),expected_version:1})
 const detail=()=>page.evaluate(async id=>await (await fetch('./detail',{method:'POST',
  headers:{'content-type':'application/json'},body:JSON.stringify({id})})).json(),r.id)
 try{
  await page.locator('[data-do=syncWorkspace]:visible').first().click()
  await until(()=>f.record().context.workspaceLayers?.length===1,9000)
  const d=await detail()
  assert.equal(d.workspace_sync.state,'done')
  assert.equal(d.workspace_sync.added,3)
  assert.equal(d.workspace_sync.refreshed,1)
  assert.deepEqual(d.workspace_sync.conflicts.toSorted(),['both.txt','keep.txt'])
  assert.deepEqual(fs.readFileSync(file(f.work,'model.bin')),blob)
  assert.equal(fs.readFileSync(file(f.work,'new.txt'),'utf8'),'new file')
  assert.equal(fs.statSync(file(f.work,'empty.txt')).size,0)
  assert.equal(fs.readFileSync(file(f.work,'original.txt'),'utf8'),'changed on host')
  assert.equal(fs.readFileSync(file(folder,'original.txt'),'utf8'),'changed on host')
  assert.equal(fs.readFileSync(file(f.work,'unchanged.txt'),'utf8'),'first')
  assert.equal(fs.readFileSync(file(f.work,'both.txt'),'utf8'),'worker edit')
  assert.equal(fs.readFileSync(file(folder,'both.txt'),'utf8'),'host edit')
  assert.equal(fs.readFileSync(file(f.work,'keep.txt'),'utf8'),'keep worker output')
  assert.equal(fs.readFileSync(file(folder,'keep.txt'),'utf8'),'other version on host')
  assert.equal(f.pid(),pid)
  assert.equal(f.record().id,r.id)
  assert.equal(f.requests.length,1)
  assert.equal(f.record().status,'answered')
  assert.equal(f.api.readCheckpoint(r.id).record.context.workspaceLayers.length,1)
  assert.deepEqual(f.errors,[])
 }catch(error){
  const d=await detail()
  t.diagnostic(JSON.stringify({errors:f.errors,activity:d.activity,sync:d.workspace_sync,scope:d.scope_conflict,notice:await page.innerText('#notice')}))
  throw error
 }
})
