import {test,after} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {build} from 'esbuild'
import {testTemp} from '../temp.mjs'

const base=testTemp('lineage-'),out=path.join(base,'bundle','lineage.mjs')
const old=process.env.LOCALAPPDATA
process.env.LOCALAPPDATA=path.join(base,'control')
let api
after(()=>{
 api?.closeStorage()
 if(old===undefined)delete process.env.LOCALAPPDATA
 else process.env.LOCALAPPDATA=old
 fs.rmSync(base,{recursive:true,force:true})
})
await build({platform:'node',format:'esm',bundle:true,outfile:out,packages:'external',
 stdin:{resolveDir:process.cwd(),contents:[
 "export {localCollection,finishCollection,collectResult} from './src/application/collection.ts'",
 "export {store} from './src/storage/database.ts'",
 "export {setLocal} from './src/permissions/live-tools.ts'",
 "export {requireActive} from './src/permissions/active.ts'",
 "export {syncWorkspace,applyWorkspaceSync,workspaceSyncSummary} from './src/runtime/workspace-sync.ts'",
 "export {localWorkspace} from './src/application/workspaces.ts'",
 "export {localHistory} from './src/application/history.ts'",
 "export {head} from './src/sessions/events.ts'",
 "export {prepareRun} from './src/application/run.ts'",
 "export {save} from './src/task-policy.ts'",
 "export {snapshot,read,persist,closeStorage} from './src/state.ts'"
 ].join('\n')}})
fs.writeFileSync(path.join(base,'bundle','profiles.json'),JSON.stringify({providers:{
 fixture:{backend:'codex',model:'model',secret:'FIXTURE_KEY',baseURL:'https://test.example.org/v1'}
},roles:{general:'Review the task'}}))
api=await import(pathToFileURL(out))
const stamp=()=>({operation_id:randomUUID()})
const view=r=>api.localCollection({job_id:r.id,op:'inspect'})
const undo=r=>api.localCollection({op:'undo',job_id:r.id,batch:view(r).undo.batch,confirmed:true,remove_additions:true,...stamp()})
function answer(r,changes={}){
 const before=api.snapshot(r),after=new Map(before)
 for(const [file,text] of Object.entries(changes))after.set(file,Buffer.from(text))
 r.reply=(r.reply??0)+1
 r.result={...api.save(r.id,before,after,r.job,[],r.reply),answer:'ready'}
 r.status='answered'
 api.finishCollection(r,before)
 api.persist(r)
 return r.result.collection
}
function fixture(merged=true){
 const folder=fs.mkdtempSync(path.join(base,'project-')),bundle=path.basename(folder)
 const local=file=>path.join(folder,file)
 fs.writeFileSync(local('source.py'),'v1')
 const destination=api.localWorkspace({op:'list'}).sites[0].destination
 api.localWorkspace({op:'save',folder,bundle,mode:'auto',provider:'fixture',assistant_id:'default',access:'write',
  destination,expected_version:0,...stamp()})
 api.localCollection({op:'set',bundle,mode:'merge',expected_version:0,...stamp()})
 const run=parent=>api.read(api.prepareRun({task:'Update the code',bundle,access:'write',
  ...parent?{inherit_from:parent.id}:{},...stamp()}).job_id)
 const parent=run()
 if(merged)assert.equal(answer(parent,{'source.py':'v2','new.py':'new'}).merged,2)
 return {parent,run,local}
}
function purge(r){
 const done=api.read(r.id)
 done.status='completed'
 delete done.pid
 api.persist(done)
 const q={job_id:r.id,expected_version:api.head(api.store(),r.id).seq,confirmed:true}
 const {record_version}=api.localHistory({op:'delete',record_version:0,...q})
 assert.equal(api.localHistory({op:'purge',record_version,...q}).cleanup,false)
}
const records=r=>api.store().db.prepare('SELECT key FROM meta WHERE key GLOB ?').all('merge-undo:'+r.id+':*')
function legacyChild(child){
 delete child.context.inheritance.lineage
 delete child.context.inheritance.unverified
 api.persist(child)
 return child
}
test('旧版错误提升的只读权限在删除父任务后仍不可启动或继续继承',()=>{
 const {parent,run,local}=fixture()
 const child=legacyChild(run(parent))
 const prior=api.read(parent.id)
 prior.job.file_access='read'
 api.persist(prior)
 const check=()=>{
  assert.throws(()=>api.requireActive(api.read(child.id)),/来源/)
  assert.throws(()=>run(child))
  assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v2')
 }
 check()
 purge(parent)
 api.closeStorage()
 check()
})
test('升级前已删来源无法证明权限，历史可查，同项目独立任务可写',()=>{
 const {parent,run,local}=fixture()
 undo(parent)
 api.localCollection({op:'set',bundle:parent.job.bundle,mode:'review',expected_version:1,...stamp()})
 const child=run(parent)
 answer(child,{'independent.py':'fresh'})
 child.context.inheritance.source_id=randomUUID()
 legacyChild(child)
 api.localCollection({op:'set',bundle:parent.job.bundle,mode:'merge',expected_version:2,...stamp()})
 api.closeStorage()
 const old=api.read(child.id)
 assert.equal(old.result.answer,'ready')
 assert.throws(()=>api.requireActive(old),/来源/)
 assert.throws(()=>run(old))
 const result=api.collectResult({job_id:child.id,op:'collect',...stamp()})
 assert.equal(result.undone??0,0)
 assert.equal(result.writable,false)
 assert.equal(result.merged,0)
 assert.equal(result.items.filter(item=>item.conflict).length,2)
 assert.ok(result.items.every(item=>!item.reapply))
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 assert.equal(fs.existsSync(local('new.py')),false)
 assert.equal(fs.existsSync(local('independent.py')),false)
 assert.equal(answer(run(),{'independent.py':'fresh'}).merged,1)
 assert.equal(fs.readFileSync(local('independent.py'),'utf8'),'fresh')
})
for(const order of ['keep','oldest','youngest']){
 test('旧版两代继承仍保留撤销决定 '+order,()=>{
  const {parent,run,local}=fixture()
  assert.equal(undo(parent).restored.length,2)
  const child=legacyChild(run(parent))
  answer(child)
  const grand=legacyChild(run(child))
  if(order==='oldest'){purge(parent);purge(child)}
  if(order==='youngest'){purge(child);purge(parent)}
  api.closeStorage()
  const result=answer(api.read(grand.id),{'unrelated.py':'yes'})
  assert.equal(fs.existsSync(local('new.py')),false)
  assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
  assert.equal(fs.readFileSync(local('unrelated.py'),'utf8'),'yes')
  assert.equal(result.undone,2)
  purge(grand)
  if(order!=='keep')assert.equal(records(parent).length,0)
 })
}
test('旧版待核对路径可在删除来源后保留，其他成果仍可合并',()=>{
 const {parent,run,local}=fixture()
 api.localCollection({op:'set',bundle:parent.job.bundle,mode:'review',expected_version:1,...stamp()})
 answer(api.read(parent.id),{'source.py':'v2','new.py':'new','sent.py':'arrived'})
 api.setLocal(api.store(),'workspace:sync:'+parent.id,{state:'failed',operation:randomUUID(),unverified:['sent.py']})
 const child=legacyChild(run(parent))
 assert.deepEqual(child.context.inheritance.bases,[['sent.py',null]])
 purge(parent)
 api.closeStorage()
 api.localCollection({op:'set',bundle:parent.job.bundle,mode:'merge',expected_version:2,...stamp()})
 const result=answer(api.read(child.id),{'unrelated.py':'safe'})
 assert.equal(fs.existsSync(local('sent.py')),false)
 assert.equal(fs.readFileSync(local('unrelated.py'),'utf8'),'safe')
 assert.equal(result.conflicts,1)
})


for(const remove of [false,true]){
 test('旧版已派出两代，父任务后补同步不能清掉旧副本待核对状态，清理来源 '+remove,async()=>{
  const {parent,run,local}=fixture(false)
  parent.status='answered'
  parent.pid=process.pid
  parent.context.toolRuntime={terminal:'desk',workspaceSync:2}
  api.persist(parent)
  const base=api.snapshot(parent)
  async function sync(lost){
   api.syncWorkspace({job_id:parent.id,revision:parent.revision,...stamp()})
   await api.applyWorkspaceSync(api.read(parent.id),base,{syncCheckpoint:'test',ask:async q=>{
    if(lost)throw Error('no reply')
    assert.equal(q.name,'source.py')
    return {ok:true,identical:true,next:Buffer.from(q.data,'base64').length}
   },addInputs(){}})
   return api.workspaceSyncSummary(api.read(parent.id))
  }
  fs.writeFileSync(local('source.py'),'arrived')
  assert.equal((await sync(true)).unknown,1)
  fs.writeFileSync(local('source.py'),'v1')
  api.localCollection({op:'set',bundle:parent.job.bundle,mode:'review',expected_version:1,...stamp()})
  answer(api.read(parent.id),{'source.py':'arrived'})
  const middle=legacyChild(run(parent))
  answer(middle)
  const child=legacyChild(run(middle))
  fs.writeFileSync(local('source.py'),'arrived')
  assert.equal((await sync(false)).unknown,0)
  fs.writeFileSync(local('source.py'),'v1')
  if(remove){purge(middle);purge(parent)}
  api.closeStorage()
  api.localCollection({op:'set',bundle:parent.job.bundle,mode:'merge',expected_version:2,...stamp()})
  const result=answer(api.read(child.id),{'fresh.py':'ok'})
  assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
  assert.equal(result.conflicts,1)
  assert.equal(result.merged,1)
  assert.equal(fs.readFileSync(local('fresh.py'),'utf8'),'ok')
 })
 for(const keep of [false,true]){
  test('派出后父任务才写回，保留新版 '+keep+' 清理来源 '+remove,()=>{
   const {parent,run,local}=fixture(false)
   api.localCollection({op:'set',bundle:parent.job.bundle,mode:'review',expected_version:1,...stamp()})
   answer(api.read(parent.id),{'source.py':'v3'})
   const child=run(parent)
   api.localCollection({op:'set',bundle:parent.job.bundle,mode:'merge',expected_version:2,...stamp()})
   assert.equal(api.collectResult({op:'collect',job_id:parent.id,...stamp()}).merged,1)
   if(!keep)fs.writeFileSync(local('source.py'),'v1')
   if(remove)purge(parent)
   api.closeStorage()
   const result=answer(api.read(child.id),keep?{'source.py':'v4','fresh.py':'ok'}:{'fresh.py':'ok'})
   assert.equal(fs.readFileSync(local('source.py'),'utf8'),keep?'v4':'v1')
   assert.equal(result.conflicts,keep?0:1)
   assert.equal(fs.readFileSync(local('fresh.py'),'utf8'),'ok')
  })
 }
}

for(const step of ['inspect','back','purge','late']){
 test('并发检查与父任务确认退回版本不能让早先派出的副本重写原件 '+step,t=>{
  const {parent,run,local}=fixture(false)
  const set=(mode,expected_version)=>api.localCollection({op:'set',bundle:parent.job.bundle,mode,expected_version,...stamp()})
  set('review',1)
  answer(parent,{'source.py':'v2'})
  const child=run(parent)
  set('merge',2)
  const accept=()=>assert.equal(api.collectResult({op:'collect',job_id:parent.id,...stamp()}).merged,1)
  if(step==='inspect'){
   let nested=false
   const original=fs.lstatSync
   const hook=t.mock.method(fs,'lstatSync',(file,...args)=>{
    if(file===local('source.py')&&!nested){
     nested=true
     accept()
     fs.writeFileSync(file,'v1')
    }
    return original(file,...args)
   })
   const inspection=view(parent)
   hook.mock.restore()
   assert.equal(nested,true)
   assert.equal(inspection.conflicts,1)
  }else{
   accept()
   assert.equal(answer(api.read(parent.id),{'source.py':'v1'}).merged,1)
   if(step==='purge')purge(parent)
  }
  api.closeStorage()
  assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
  const result=answer(api.read(child.id),{'fresh.py':'ok'})
  assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
  assert.equal(result.conflicts,1)
  assert.equal(result.merged,1)
  assert.equal(fs.readFileSync(local('fresh.py'),'utf8'),'ok')
  if(step==='late'){
   const grand=run(child)
   assert.equal(answer(grand,{'another.py':'yes'}).conflicts,1)
   assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
   assert.equal(fs.readFileSync(local('another.py'),'utf8'),'yes')
  }
 })
}

test('文件改名成功后本人马上退回，子任务在父任务最终核对前也不能再写入',t=>{
 const {parent,run,local}=fixture(false)
 const set=(mode,expected_version)=>api.localCollection({op:'set',bundle:parent.job.bundle,mode,expected_version,...stamp()})
 set('review',1)
 answer(parent,{'source.py':'v2'})
 const child=run(parent)
 answer(child,{'fresh.py':'yes'})
 set('merge',2)
 const collect=r=>api.collectResult({op:'collect',job_id:r.id,...stamp()})
 const rename=fs.renameSync,stat=fs.lstatSync
 let wrote=false,ran=false,result
 t.mock.method(fs,'renameSync',(from,to)=>{
  const value=rename(from,to)
  if(to===local('source.py'))wrote=true
  return value
 })
 t.mock.method(fs,'lstatSync',(path,...args)=>{
  if(wrote&&!ran&&path===local('source.py')&&!api.store().db.isTransaction){
   ran=true
   fs.writeFileSync(local('source.py'),'v1')
   result=collect(child)
  }
  return stat(path,...args)
 })
 collect(parent)
 assert.equal(ran,true)
 assert.equal(result.conflicts,1)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 assert.equal(fs.readFileSync(local('fresh.py'),'utf8'),'yes')
})

test('父任务重新应用之后本人退回，已派出的子任务不代替本人再应用',()=>{
 const {parent,run,local}=fixture()
 const {batch}=undo(parent)
 const child=run(parent)
 reapply(parent,'source.py',batch)
 fs.writeFileSync(local('source.py'),'v1')
 api.closeStorage()
 const result=answer(api.read(child.id),{'fresh.py':'ok'})
 assert.equal(result.conflicts,1)
 assert.equal(result.undone,1)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 assert.equal(fs.existsSync(local('new.py')),false)
 assert.equal(fs.readFileSync(local('fresh.py'),'utf8'),'ok')
})

test('删除父任务历史仍阻止子任务恢复已撤销的改动，最后一个后代删除后清理决定',()=>{
 const {parent,run,local}=fixture()
 assert.deepEqual(undo(parent).restored.sort(),['new.py','source.py'])
 const child=run(parent)
 purge(parent)
 api.closeStorage()
 const result=answer(api.read(child.id))
 assert.equal(result.merged,0)
 assert.equal(result.undone,2)
 const explicit=api.collectResult({job_id:child.id,op:'collect',...stamp()})
 assert.equal(explicit.merged,0)
 assert.equal(explicit.undone,2)
 assert.equal(explicit.items.find(item=>item.file==='new.py').reapply,undefined)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 assert.equal(fs.existsSync(local('new.py')),false)
 assert.equal(records(parent).length,2)
 purge(child)
 assert.deepEqual(records(parent),[])
})

const decision=(r,file)=>view(r).items.find(item=>item.file===file)?.reapply
function reapply(r,file,batch){
 const item=view(r).items.find(item=>item.file===file)
 assert.equal(item.reapply,batch)
 assert.equal(api.localCollection({op:'resolve',job_id:r.id,reply:r.reply,manifest:r.result.manifest_sha256,
  file,host_sha256:item.host_sha256,reapply:batch,confirmed:true,...stamp()}).merged,true)
}

test('子任务重应用只放行本分支的同一批次，父任务再次撤销后两代均重新受保护',()=>{
 const {parent,run,local}=fixture()
 const {batch}=undo(parent)
 const child=run(parent),sibling=run(parent)
 assert.equal(answer(child).undone,2)
 assert.equal(answer(sibling).undone,2)
 const grandchild=run(child)
 assert.equal(answer(grandchild).undone,2)
 reapply(child,'new.py',batch)
 assert.equal(fs.readFileSync(local('new.py'),'utf8'),'new')
 fs.unlinkSync(local('new.py'))
 api.closeStorage()
 assert.equal(decision(child,'new.py'),undefined)
 assert.equal(decision(grandchild,'new.py'),undefined)
 assert.equal(decision(grandchild,'source.py'),batch)
 assert.equal(decision(parent,'new.py'),batch)
 assert.equal(decision(sibling,'new.py'),batch)
 reapply(parent,'new.py',batch)
 const second=undo(parent)
 assert.notEqual(second.batch,batch)
 for(const r of [child,sibling,grandchild])assert.equal(decision(r,'new.py'),second.batch)
 purge(child)
 purge(parent)
 assert.equal(records(child).length,1)
 assert.equal(records(parent).length,2)
 purge(sibling)
 assert.equal(decision(grandchild,'new.py'),second.batch)
 purge(grandchild)
 assert.deepEqual(records(child),[])
 assert.deepEqual(records(parent),[])
})

test('继承后撤销，显式收回不重放原批次，新文件和真实新版仍可合并',()=>{
 const {parent,run,local}=fixture()
 const child=run(parent)
 assert.equal(undo(parent).restored.length,2)
 assert.equal(answer(child,{'other.py':'unrelated'}).merged,1)
 api.collectResult({job_id:child.id,op:'collect',...stamp()})
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 assert.equal(fs.existsSync(local('new.py')),false)
 assert.equal(fs.readFileSync(local('other.py'),'utf8'),'unrelated')
 const next=run(parent)
 assert.equal(answer(next,{'source.py':'v3'}).undone,1)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v3')
})

test('旧版已清除来源仅有无关摘要，未获证明的继承文件仍须核对',()=>{
 const {parent,run,local}=fixture(false)
 const set=(mode,expected_version)=>api.localCollection({op:'set',bundle:parent.job.bundle,mode,expected_version,...stamp()})
 set('review',1)
 answer(parent,{'source.py':'v2','from-parent.py':'new','other.py':'existing'})
 const child=run(parent)
 fs.writeFileSync(local('other.py'),'existing')
 assert.equal(view(parent).merged,1)
 purge(parent)
 const key='inheritance:confirmed:'+parent.id,{db,vault}=api.store()
 const saved=vault.open(key,db.prepare('SELECT value FROM meta WHERE key=?').get(key).value)
 assert.equal(saved.length,1)
 const legacy=saved.map(row=>row.slice(0,3))
 db.prepare('UPDATE meta SET value=? WHERE key=?').run(vault.seal(key,legacy),key)
 set('merge',2)
 api.closeStorage()
 const result=answer(api.read(child.id),{'child-only.py':'own'})
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 assert.equal(fs.existsSync(local('from-parent.py')),false)
 assert.equal(fs.readFileSync(local('child-only.py'),'utf8'),'own')
 assert.equal(result.conflicts,2)
})

for(const lost of [true,false])
test('删除没有写回记录的来源，区分新版空证明和旧版无证明 '+lost,()=>{
 const {parent,run,local}=fixture(false)
 const mode=(mode,expected_version)=>api.localCollection({op:'set',bundle:parent.job.bundle,mode,expected_version,...stamp()})
 mode('review',1)
 answer(parent,{'source.py':'v2','from-parent.py':'new'})
 const child=run(parent)
 const key='inheritance:confirmed:'+parent.id
 purge(parent)
 const db=api.store().db
 if(lost)db.prepare('DELETE FROM meta WHERE key=?').run(key)
 mode('merge',2)
 api.closeStorage()
 const r=api.read(child.id)
 const summary=answer(r,{'child-only.py':'own'})
 assert.equal(fs.readFileSync(local('child-only.py'),'utf8'),'own')
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),lost?'v1':'v2')
 assert.equal(fs.existsSync(local('from-parent.py')),!lost)
 assert.equal(summary.conflicts,lost?2:0)
 if(lost){
  const page=view(r),item=page.items.find(item=>item.file==='source.py')
  assert.equal(api.localCollection({op:'resolve',job_id:r.id,reply:page.reply,manifest:page.manifest,
   file:item.file,host_sha256:item.host_sha256,confirmed:true,...stamp()}).merged,true)
  assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v2')
  assert.equal(fs.existsSync(local('from-parent.py')),false)
 }
 purge(r)
 assert.equal(api.store().db.prepare('SELECT 1 FROM meta WHERE key=?').get(key),undefined)
})

test('旧版父任务写回原版本后中断，删除历史不允许后代恢复旧成果',()=>{
 const {parent,run,local}=fixture(false)
 const set=(mode,expected_version)=>api.localCollection({op:'set',bundle:parent.job.bundle,mode,expected_version,...stamp()})
 set('review',1)
 answer(parent,{'source.py':'v2'})
 const child=run(parent)
 fs.writeFileSync(local('source.py'),'v2')
 assert.equal(view(parent).merged,1)
 const {db,vault}=api.store(),receipt='collection:'+parent.id
 const before=db.prepare('SELECT value FROM meta WHERE key=?').get(receipt).value
 set('merge',2)
 assert.equal(answer(parent,{'source.py':'v1'}).merged,1)
 const key='merge-undo:'+parent.id+':'+view(parent).undo.batch
 const log=vault.open(key,db.prepare('SELECT value FROM meta WHERE key=?').get(key).value)
 delete log.entries[0].done
 delete log.entries[0].prepared
 const back=db.prepare('UPDATE meta SET value=? WHERE key=?')
 back.run(vault.seal(key,log),key)
 back.run(before,receipt)
 purge(parent)
 api.closeStorage()
 const result=answer(api.read(child.id),{'fresh.py':'ok'})
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 assert.equal(fs.readFileSync(local('fresh.py'),'utf8'),'ok')
 assert.equal(result.conflicts,1)
})
test('旧版未确认批次在升级和删除来源后仍保护手动退回的文件',()=>{
 const {parent,run,local}=fixture(false)
 const bundle=parent.job.bundle
 api.localCollection({op:'set',bundle,mode:'review',expected_version:1,...stamp()})
 assert.equal(answer(parent,{'source.py':'v2','new.py':'new'}).merged,0)
 const child=run(parent)
 api.localCollection({op:'set',bundle,mode:'merge',expected_version:2,...stamp()})
 assert.equal(api.collectResult({job_id:parent.id,op:'collect'}).merged,2)
 const key='merge-undo:'+parent.id+':'+view(parent).undo.batch
 const {db,vault}=api.store()
 const log=vault.open(key,db.prepare('SELECT value FROM meta WHERE key=?').get(key).value)
 for(const e of log.entries){delete e.done;delete e.prepared}
 db.prepare('UPDATE meta SET value=? WHERE key=?').run(vault.seal(key,log),key)
 db.prepare('DELETE FROM meta WHERE key=?').run('collection:'+parent.id)
 fs.writeFileSync(local('source.py'),'v1')
 fs.unlinkSync(local('new.py'))
 api.closeStorage()
 purge(parent)
 const result=answer(child,{'other.py':'ok'})
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 assert.equal(fs.existsSync(local('new.py')),false)
 assert.equal(fs.readFileSync(local('other.py'),'utf8'),'ok')
 assert.equal(result.conflicts,2)
})
test('第二项写入失败后重启，逐项核对恢复点且保留用户后续编辑',t=>{
 const {run,local}=fixture()
 const r=run(),rename=fs.renameSync,writes=[]
 const fault=t.mock.method(fs,'renameSync',(a,b)=>{
  if([local('source.py'),local('new.py')].includes(b)){
   writes.push(path.basename(b))
   if(writes.length===2)throw Error('fixture second rename')
  }
  rename(a,b)
 })
 assert.equal(answer(r,{'source.py':'v3','new.py':'v3'}).merged,1)
 fault.mock.restore()
 assert.equal(writes.length,2)
 const [first,second]=writes
 const previous={'source.py':'v2','new.py':'new'}
 assert.equal(fs.readFileSync(local(first),'utf8'),'v3')
 assert.equal(fs.readFileSync(local(second),'utf8'),previous[second])
 api.closeStorage()
 assert.equal(view(r).undo.unconfirmed,1)
 fs.writeFileSync(local(first),'later edit')
 const partial=undo(r)
 assert.deepEqual(partial.conflicts,[first])
 assert.deepEqual(partial.already,[second])
 assert.equal(fs.readFileSync(local(first),'utf8'),'later edit')
 assert.deepEqual(view(r).undo.files,[first])
 fs.writeFileSync(local(first),'v3')
 assert.deepEqual(undo(r).restored,[first])
 assert.equal(fs.readFileSync(local(first),'utf8'),previous[first])
})
