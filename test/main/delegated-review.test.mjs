import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {fixture} from '../qa/fixture.mjs'

test('worker_run defers sensitive copies to the local user, including narrower reuse',async t=>{
 const f=await fixture(`
  export {prepareRun} from './src/application/run.ts';
  export {localWorkspace} from './src/application/workspaces.ts';
  export {access} from './src/permissions/task.ts';
  export {pendingAutoStart} from './src/permissions/auto-start.ts';
 `)
 t.after(f.close)
 const a=f.api,folder=fs.mkdtempSync(path.join(import.meta.dirname,'review-case-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'main.py'),'print(42)')
 fs.writeFileSync(path.join(folder,'settings.py'),'password="demo123"')
 const bundle='demo-check'
 function pend(q){
  const r=a.prepareRun(q)
  assert.equal(r.review_required,1)
  assert.equal(a.prepareRun(q).job_id,r.job_id)
  assert.equal(a.pendingAutoStart(r.job_id),false)
  assert.doesNotMatch(JSON.stringify(r),/demo123/)
  const record=a.read(r.job_id)
  assert.equal(a.snapshot(record).size,0)
  return {job_id:r.job_id,revision:record.revision,expected_version:record.event}
 }
 function approve(q,include){
  const req={...q,bundle,operation_id:randomUUID()}
  const {copy_review:{proof,expires,items}}=a.localWorkspace(req)
  assert.match(items[0].lines[0].text,/demo123/)
  const res=a.localWorkspace({...req,copy_choice:{proof,expires,include}})
  assert.equal(res.job_id,q.draft.job_id)
  return a.read(res.job_id)
 }
 const draft=pend({task:'Check files',folder,bundle,operation_id:'review-case'})
 const destination=a.localWorkspace({op:'list'}).sites[0].destination
 const r=approve({op:'save',expected_version:0,draft,provider:'demo',destination,
  folder,assistant_id:'default',access:'exec',mode:'auto'},[])
 assert.deepEqual([...a.snapshot(r).keys()],['main.py'])
 const again=pend({task:'Check again',bundle,access:'read',operation_id:'review-case-2'})
 const next=approve({op:'use',expected_version:1,draft:again},[0])
 assert.equal(a.access(next.job),'read')
 assert.equal(a.snapshot(next).size,2)
})
