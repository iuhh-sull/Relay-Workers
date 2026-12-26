import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {fixture,sha} from '../qa/fixture.mjs'

async function setup(t){
 const f=await fixture(`
  export {prepareRun} from './src/application/run.ts'
  export {workspace} from './src/permissions/workspaces.ts'
  export {projectOutput} from './src/permissions/project-output.ts'
  export {protectedOutput} from './src/application/protected-output.ts'
  export * from './src/application/merge-undo.ts'
 `)
 t.after(f.close)
 const a=f.api,file='source.py',folder=fs.mkdtempSync(path.join(path.dirname(f.tmp),'journal-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true,maxRetries:5}))
 const dest=path.join(folder,file),data=Buffer.from('before-'+randomUUID())
 fs.writeFileSync(dest,data,{mode:0o640})
 const r=a.read(a.prepareRun({folder,task:'offline test'}).job_id)
 r.result={manifest_sha256:sha(data)}
 const w=a.workspace(r.job.bundle),out=a.protectedOutput(a.projectOutput(w,r.job),a.snapshot(r),w)
 const {hash,mode}=out.inspect(file)
 const prepare=(before=hash)=>a.mergeJournal(r,w,out)(file,before,null,()=>{},()=>{})
 const perform=done=>a.transaction(s=>{done(s);out.removeAddition(file,hash)})
 const view=()=>a.recentMerge(r.id)
 const undo=()=>a.transaction(s=>a.undoMerge(s,r,w,out,view().batch,false))
 const held=()=>a.heldMerge(a.store(),r.id,w,file,null)
 return {a,r,w,out,file,dest,data,hash,mode,prepare,perform,view,undo,held}
}

test('先加密备份再删除，撤销独占恢复内容及权限，保留本任务和继承任务的防重放标志',async t=>{
 const {a,r,w,out,file,dest,data,hash,mode,prepare,perform,view,undo,held}=await setup(t)
 const done=prepare(),{batch,unconfirmed,additions}=view()
 assert.equal(unconfirmed,1)
 assert.equal(additions,0)
 assert.deepEqual(fs.readFileSync(dest),data)
 const key='merge-undo:'+r.id+':'+batch+':0'
 const backup=()=>a.store().db.prepare('SELECT value FROM meta WHERE key=?').get(key)
 assert.ok(backup())
 for(const value of [data.toString(),data.toString('base64')])assert.ok(!String(backup().value).includes(value))
 perform(done)
 assert.equal(view().unconfirmed,0)
 assert.equal(fs.existsSync(dest),false)
 const {result,confirmed}=undo()
 assert.deepEqual(result.restored,[file])
 assert.equal(confirmed.get(file),hash)
 assert.deepEqual(fs.readFileSync(dest),data)
 assert.equal(out.inspect(file).mode,mode)
 assert.equal(view(),undefined)
 assert.equal(backup(),undefined)
 assert.equal(held(),batch)
 const child=randomUUID()
 assert.equal(a.heldMerge(a.store(),child,w,file,null,[r.id]),batch)
 assert.equal(a.heldMerge(a.store(),r.id,w,file,hash),undefined)
 a.transaction(s=>a.releaseMerge(s,child,w,file,null,[r.id]))
 assert.equal(a.heldMerge(a.store(),child,w,file,null,[r.id]),undefined)
 assert.equal(held(),batch)
})

test('没有原件或原件内容已变时拒绝登记删除',async t=>{
 const {dest,prepare,view}=await setup(t)
 fs.unlinkSync(dest)
 assert.throws(()=>prepare(null))
 assert.equal(view(),undefined)
 fs.writeFileSync(dest,'different')
 assert.throws(()=>prepare())
 assert.equal(view(),undefined)
})

test('删除后事务中断，没有回执，保留备份和待核对状态',async t=>{
 const {a,r,out,dest,file,hash,prepare,view,undo,held}=await setup(t)
 const done=prepare(),{batch}=view()
 assert.throws(()=>a.transaction(s=>{
  done(s)
  out.removeAddition(file,hash)
  throw Error('offline interrupted')
 }),/offline interrupted/)
 assert.equal(view().unconfirmed,1)
 assert.deepEqual([...a.interruptedWrites(a.store(),r.id)],[])
 const {result,confirmed}=undo()
 assert.deepEqual(result.skipped,[file])
 assert.deepEqual(result.missing,[file])
 assert.equal(confirmed.size,0)
 assert.equal(fs.existsSync(dest),false)
 assert.equal(view().batch,batch)
 assert.equal(held(),undefined)
})

test('保留删除后同名新文件，也不覆盖创建瞬间被其他进程抢先写入的内容',async t=>{
 const {dest,file,prepare,perform,view,undo,held}=await setup(t)
 perform(prepare())
 fs.writeFileSync(dest,'manual')
 assert.deepEqual(undo().result.conflicts,[file])
 assert.equal(fs.readFileSync(dest,'utf8'),'manual')
 fs.unlinkSync(dest)
 const copy=fs.copyFileSync
 t.mock.method(fs,'copyFileSync',(from,to,flags)=>{
  if(to===dest)fs.writeFileSync(dest,'concurrent',{flag:'wx'})
  return copy(from,to,flags)
 })
 assert.deepEqual(undo().result.skipped,[file])
 assert.equal(fs.readFileSync(dest,'utf8'),'concurrent')
 assert.ok(view())
 assert.equal(held(),undefined)
})

test('预写后未执行删除，确认原件匹配后可撤销预写并阻止重复删除',async t=>{
 const {dest,file,data,prepare,view,undo,held}=await setup(t)
 prepare()
 const {batch}=view()
 assert.deepEqual(undo().result.already,[file])
 assert.deepEqual(fs.readFileSync(dest),data)
 assert.equal(view(),undefined)
 assert.equal(held(),batch)
})

test('加密备份失效则不重建文件，仍保留待核对条目',async t=>{
 const {a,r,dest,file,prepare,perform,view,undo,held}=await setup(t)
 perform(prepare())
 const {batch}=view(),key='merge-undo:'+r.id+':'+batch+':0'
 assert.equal(a.store().db.prepare('UPDATE meta SET value=? WHERE key=?').run('invalid',key).changes,1)
 assert.deepEqual(undo().result.unavailable,[file])
 assert.equal(fs.existsSync(dest),false)
 assert.equal(view().batch,batch)
 assert.equal(held(),undefined)
})
