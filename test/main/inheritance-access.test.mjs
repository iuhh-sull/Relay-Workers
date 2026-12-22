import assert from 'node:assert/strict'
import {test} from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {fixture} from '../qa/fixture.mjs'

async function setup(t){
 const f=await fixture(`
  export {config,save} from './src/task-policy.ts'
  export {localWorkspace} from './src/application/workspaces.ts'
  export {prepareRun} from './src/application/run.ts'
  export {finishCollection} from './src/application/collection.ts'
  export {pendingAutoStart} from './src/permissions/auto-start.ts'
  export {workspace} from './src/permissions/workspaces.ts'
 `)
 t.after(f.close)
 const a=f.api,folder=fs.mkdtempSync(path.join(import.meta.dirname,'inherit-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 const put=(file,text)=>fs.writeFileSync(path.join(folder,file),text)
 put('main.py','original')
 put('other.py','separate')
 a.config.roles.reviewer='Read only'
 const bundle=path.basename(folder),site=a.localWorkspace({op:'list'}).sites[0]
 const save={op:'save',folder,bundle,mode:'auto',provider:site.provider,assistant_id:'default',
  access:'exec',destination:site.destination,operation_id:randomUUID(),expected_version:0}
 const run=q=>a.prepareRun({task:'Inspect copy',operation_id:randomUUID(),...q})
 function answer(r,content){
  const before=a.snapshot(r),after=new Map(before)
  after.set('main.py',Buffer.from(content))
  r.reply=(r.reply??0)+1
  r.result={...a.save(r.id,before,after,r.job,[],r.reply),answer:'ready'}
  r.status='answered'
  a.finishCollection(r,before)
  a.persist(r)
 }
 return {a,put,bundle,save,run,answer}
}
test('a read-only source keeps its effective access and selected paths under a development grant',async t=>{
 const {a,bundle,save,run,answer,put}=await setup(t)
 a.localWorkspace(save)
 const source=a.read(run({bundle,access:'read',selected_files:['main.py']}).job_id)
 answer(source,'copy')
 put('new.py','local')
 const child=a.read(run({inherit_from:source.id}).job_id)
 assert.equal(a.access(child.job),'read')
 assert.equal(a.workspace(bundle).access,'exec')
 assert.deepEqual(child.job.selected_files,[{file:'main.py'}])
 assert.deepEqual([...a.snapshot(child).keys()],['main.py'])
 assert.throws(()=>run({inherit_from:source.id,access:'exec'}))
 assert.throws(()=>run({inherit_from:source.id,selected_files:['main.py','new.py']}))
 const fresh=a.read(run({bundle}).job_id)
 assert.equal(a.access(fresh.job),'exec')
 assert.equal(a.snapshot(fresh).size,3)
})

test('approval belongs to one task and the next reviewer confirms the inherited copy locally',async t=>{
 const {a,bundle,save,run,answer,put}=await setup(t)
 const body='password = '+JSON.stringify('fixture-'+randomUUID())
 put('partial.ini',body)
 const initial={...save,task:'Inspect source',role:'reviewer'}
 function approve(q,preview,include=[0]){
  const {proof,expires}=preview
  return a.localWorkspace({...q,copy_choice:{proof,expires,include,unavailable:[]}})
 }
 const source=a.read(approve(initial,a.localWorkspace(initial).copy_review).job_id)
 answer(source,'copied version')
 put('main.py','host version')
 put('partial.ini','safe content')
 const request={inherit_from:source.id,role:'reviewer'}
 function pending(exact=false){
  const r=run(exact?{...request,selected_files:['main.py','other.py','partial.ini']}:request)
  assert.equal(r.review_required,1)
  assert.ok(!JSON.stringify(r).includes(body))
  const d=a.read(r.job_id)
  assert.equal(a.snapshot(d).size,0)
  assert.equal(a.pendingAutoStart(d.id),false)
  assert.equal(a.store().db.prepare('SELECT count(*) AS n FROM leases WHERE job=?').get(d.id).n,0)
  const q={op:'use',bundle,expected_version:1,operation_id:randomUUID(),draft:{job_id:d.id,revision:d.revision,expected_version:d.event}}
  const preview=a.localWorkspace(q).copy_review
  assert.equal(preview.minimum,exact?1:0)
  assert.ok(preview.items[0].lines[0].text===body)
  return {q,preview}
 }
 const skipped=pending()
 const {q,preview}=pending(true)
 assert.throws(()=>approve(q,skipped.preview))
 assert.throws(()=>approve(q,preview,[]))
 const partial=a.read(approve(skipped.q,skipped.preview,[]).job_id)
 assert.equal(partial.context.inheritance.source_id,source.id)
 assert.equal(a.snapshot(partial).has('partial.ini'),false)
 assert.equal(a.snapshot(partial).get('main.py').toString(),'copied version')
 assert.equal(a.snapshot(source).has('partial.ini'),true)
 const result=approve(q,preview)
 assert.ok(!JSON.stringify(result).includes(body))
 const child=a.read(result.job_id),copy=a.snapshot(child)
 assert.equal(child.context.inheritance.source_id,source.id)
 assert.equal(a.access(child.job),'read')
 assert.equal(copy.get('main.py').toString(),'copied version')
 assert.ok(copy.get('partial.ini').toString()===body)
 const stale=pending()
 answer(source,'next version')
 assert.throws(()=>approve(stale.q,stale.preview))
 assert.equal(a.snapshot(a.read(stale.q.draft.job_id)).size,0)
})
