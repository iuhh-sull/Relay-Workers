import {test,after} from 'node:test'
import {spawnSync} from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {build} from 'esbuild'
import {testTemp} from '../temp.mjs'

const base=testTemp('collection-'),out=path.join(base,'bundle','collection.mjs')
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
 "export * from './src/application/collection.ts'",
 "export {workflowStatus} from './src/interfaces/workflow.ts'",
 "export {store} from './src/storage/database.ts'",
 "export {localWorkspace} from './src/application/workspaces.ts'",
 "export {projectIntent} from './src/application/project-intent.ts'",
 "export {prepareRun} from './src/application/run.ts'",
 "export {inputs,save} from './src/task-policy.ts'",
 "export {snapshot,prepareJob,stageJob,create,read,persist,closeStorage} from './src/state.ts'"
 ].join('\n')}})
fs.writeFileSync(path.join(base,'bundle','profiles.json'),JSON.stringify({providers:{
 fixture:{backend:'codex',model:'model',secret:'FIXTURE_KEY',baseURL:'https://test.example.org/v1'}
},roles:{general:'Review the task'}}))
api=await import(pathToFileURL(out))
const task='Update the code and handoff'
const stamp=(expected_version=0)=>({expected_version,operation_id:randomUUID()})
function fixture(extra={}){
 const folder=fs.mkdtempSync(path.join(base,'project-')),bundle=path.basename(folder)
 const local=name=>path.join(folder,name)
 fs.writeFileSync(local('source.py'),'v1')
 fs.writeFileSync(local('handoff.md'),'v1')
 const site=api.localWorkspace({op:'list'}).sites[0]
 const setup={op:'save',folder,bundle,mode:'auto',provider:'fixture',assistant_id:'default',access:'write',
  destination:site.destination,...extra}
 api.localWorkspace({...setup,...stamp()})
 const {job}=api.projectIntent({task,bundle})
 const r=api.create(randomUUID(),job,job.provider,api.inputs(job))
 const setting=(mode,version=0)=>api.localCollection({op:'set',bundle,mode,...stamp(version)})
 const check=(q={})=>api.collectResult({job_id:r.id,...q})
 return {r,job,folder,local,setup,setting,bundle,check}
}
function answer(r,changes,excluded){
 const before=api.snapshot(r),after=new Map(before)
 for(const [file,text] of Object.entries(changes))if(text===null)after.delete(file)
 else after.set(file,Buffer.from(text))
 if(excluded)after.excluded=excluded
 r.reply=(r.reply??0)+1
 r.result={...api.save(r.id,before,after,r.job,[],r.reply),answer:'ready'}
 r.status='answered'
 api.finishCollection(r,before)
 api.persist(r)
 return r.result.collection
}
test('回收按完整清单核对，默认仅任务库，开启后多轮改动、回退、分页与操作重试一致',()=>{
 const {r,setting,local,bundle,check}=fixture()
 assert.equal(api.localCollection({op:'get',bundle}).mode,'review')
 const changes={'source.py':'v2','handoff.md':'v2','test/sample.py':'pass'}
 for(let i=0;i<55;i++)changes['out/'+i+'.js']='done'
 const initial=answer(r,changes)
 assert.equal(initial.changed,58,JSON.stringify(initial))
 assert.equal(initial.collected,58)
 assert.equal(initial.pending,58)
 assert.equal(initial.complete,false)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 assert.equal(setting('merge').version,1)
 assert.throws(()=>setting('review'))
 assert.equal(check({op:'inspect'}).merged,0)
 const fields={limit:5,offset:50,operation_id:randomUUID()}
 const result=check(fields)
 assert.equal(result.items.length,5)
 assert.equal(result.has_more,true)
 assert.equal(result.complete,true,JSON.stringify(result))
 assert.equal(result.merged,58)
 assert.ok(result.last_full_sync)
 assert.deepEqual(check(fields),JSON.parse(JSON.stringify(result)))
 assert.equal(fs.readFileSync(local('out/54.js'),'utf8'),'done')
 assert.equal(fs.readFileSync(local('test/sample.py'),'utf8'),'pass')
 assert.equal(api.collectionSummary(api.read(r.id)).merged,58)
 changes['source.py']='v3'
 assert.equal(answer(r,changes).complete,true)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v3')
 changes['source.py']='v1'
 assert.equal(answer(r,changes).complete,true)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 fs.writeFileSync(path.join(r.result.folder,'files','test','sample.py'),'corrupted')
 assert.throws(()=>check())
 const stale=api.collectionSummary(api.read(r.id))
 assert.equal(stale.complete,false)
 assert.equal(stale.can_inherit,false)
 assert.ok(stale.last_full_sync)
})
test('写前备份不可用时只保留受影响项和未确认的新增项，补回备份后可继续撤销',()=>{
 const {r,setting,local}=fixture()
 setting('merge')
 assert.equal(answer(r,{'source.py':'v2','handoff.md':'done','new.py':'new'}).merged,3)
 const view=()=>api.localCollection({job_id:r.id,op:'inspect'}).undo
 const {batch,files}=view(),{db}=api.store()
 const key='merge-undo:'+r.id+':'+batch+':'+files.indexOf('source.py')
 const move=db.prepare('UPDATE meta SET key=? WHERE key=?')
 assert.equal(move.run(key+':saved',key).changes,1)
 const request={op:'undo',job_id:r.id,batch,confirmed:true,operation_id:randomUUID()}
 const result=api.localCollection(request)
 assert.deepEqual(result.unavailable,['source.py'])
 assert.deepEqual(result.skipped.slice().sort(),['new.py','source.py'])
 assert.deepEqual(result.restored,['handoff.md'])
 assert.deepEqual(view().files.sort(),['new.py','source.py'])
 assert.equal(move.run(key,key+':saved').changes,1)
 assert.deepEqual(api.localCollection(request),result)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v2')
 assert.equal(fs.readFileSync(local('new.py'),'utf8'),'new')
 const retry=api.localCollection({...request,operation_id:randomUUID(),remove_additions:true})
 assert.equal(retry.unavailable,undefined)
 assert.deepEqual(retry.restored.sort(),['new.py','source.py'])
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 assert.equal(view(),undefined)
})
test('本机撤销逐项核对，后续编辑保留，新增文件需确认，同一答复不自动重放',()=>{
 const {r,setting,local,check}=fixture()
 setting('merge')
 const bytes=Buffer.from([0,12,34,255])
 assert.equal(answer(r,{'source.py':'v2','handoff.md':'done','new.bin':bytes}).merged,3)
 const view=()=>api.localCollection({job_id:r.id,op:'inspect'})
 const {batch,additions,bytes:size}=view().undo
 assert.equal(additions,1)
 assert.equal(size,4)
 assert.equal(check({op:'inspect'}).undo,undefined)
 fs.writeFileSync(local('handoff.md'),'mine')
 const request={op:'undo',job_id:r.id,operation_id:randomUUID(),confirmed:true,batch}
 assert.throws(()=>check(request))
 assert.throws(()=>api.localCollection({...request,batch:randomUUID()}))
 const result=api.localCollection(request)
 assert.deepEqual(result.restored,['source.py'])
 assert.deepEqual(result.skipped.sort(),['handoff.md','new.bin'])
 assert.deepEqual(result.conflicts,['handoff.md'])
 assert.deepEqual(api.localCollection(request).restored,result.restored)
 assert.deepEqual(fs.readFileSync(local('new.bin')),bytes)
 assert.deepEqual(api.localCollection({...request,operation_id:randomUUID(),remove_additions:true}).restored,['new.bin'])
 check()
 assert.equal(fs.existsSync(local('new.bin')),false)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 assert.equal(fs.readFileSync(local('handoff.md'),'utf8'),'mine')
})

test('撤销按任务和成果版本跨重启保留，独立变更继续合并，只能在本机逐项重新应用',()=>{
 const {r,setting,local,check,setup}=fixture()
 setting('merge')
 const old={'source.py':'v2','add.bin':Buffer.from([0,1,255])}
 const view=()=>api.localCollection({job_id:r.id,op:'inspect'})
 const undo=batch=>({op:'undo',job_id:r.id,batch,confirmed:true,remove_additions:true,operation_id:randomUUID()})
 assert.equal(answer(r,old).merged,2)
 assert.equal(api.workflowStatus(r).collection.review_hint,undefined)
 const collectId={operation_id:randomUUID()}
 assert.equal(check(collectId).merged,2)
 const request=undo(view().undo.batch)
 assert.deepEqual(api.localCollection(request).restored.sort(),['add.bin','source.py'])
 assert.equal(check().merged,0)
 r.status='sleeping'
 api.persist(r)
 api.closeStorage()
 const awake=api.read(r.id)
 assert.equal(awake.status,'sleeping')
 const next=answer(awake,{...old,'other.py':'another','other.md':'unrelated'})
 assert.equal(next.merged,2)
 assert.equal(next.pending,2)
 assert.equal(next.undone,2)
 assert.equal(next.complete,false)
 const status=api.workflowStatus(awake)
 assert.equal(status.next,'worker_collect')
 assert.equal(status.collection.pending,2)
 assert.equal(status.collection.pending_excluding_undone,0)
 assert.match(status.collection.review_hint,/仅在「重新应用」可用时/)
 assert.doesNotMatch(status.collection.review_hint,/冲突/)
 assert.equal(api.collectionSummary(awake).review_hint,undefined)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 assert.equal(fs.existsSync(local('add.bin')),false)
 assert.equal(fs.readFileSync(local('other.md'),'utf8'),'unrelated')
 assert.equal(fs.readFileSync(local('other.py'),'utf8'),'another')
 assert.deepEqual(api.localCollection(request).restored.sort(),['add.bin','source.py'])
 assert.equal(check(collectId).undone,2)
 const wider=api.localWorkspace({...setup,public_search:true,...stamp(1)})
 assert.deepEqual(wider.writeback_paused,['answer'])
 assert.equal(check().undone,2)
 const publicItem=check().items.find(x=>x.file==='add.bin')
 assert.equal(publicItem.undone,true)
 assert.equal(publicItem.reapply,undefined)
 assert.equal(publicItem.host_sha256,undefined)
 const change=view().items.find(x=>x.file==='add.bin')
 const q={op:'resolve',job_id:r.id,reply:awake.reply,manifest:awake.result.manifest_sha256,
  file:'add.bin',host_sha256:change.host_sha256,confirmed:true,operation_id:randomUUID()}
 assert.equal(change.reapply,request.batch)
 assert.throws(()=>api.localCollection(q))
 assert.throws(()=>api.localCollection({...q,reapply:randomUUID()}))
 q.reapply=change.reapply
 assert.throws(()=>check(q))
 assert.equal(api.localCollection(q).merged,true)
 assert.deepEqual(fs.readFileSync(local('add.bin')),old['add.bin'])
 const second=undo(view().undo.batch)
 assert.deepEqual(api.localCollection(second).restored,['add.bin'])
 assert.throws(()=>api.localCollection({...q,operation_id:randomUUID()}))
 assert.equal(fs.existsSync(local('add.bin')),false)
 // Explicit local reapplication above does not reactivate automatic merging.
 assert.equal(api.localCollection({op:'get',bundle:setup.bundle}).mode,'review')
 setting('merge',2)
 const latest=answer(awake,{...old,'source.py':'v3','other.py':'another','other.md':'unrelated'})
 assert.equal(latest.undone,1)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v3')
 assert.equal(fs.existsSync(local('add.bin')),false)
})
test('同一工作区仅扩权后允许撤销旧批次，撤权再导入不能沿用恢复点',()=>{
 const {r,setting,setup,bundle,local,check}=fixture()
 const view=()=>api.localCollection({job_id:r.id,op:'inspect'})
 const undo=batch=>api.localCollection({op:'undo',job_id:r.id,batch,confirmed:true,operation_id:randomUUID()})
 setting('merge')
 const edit={'source.py':'v2'}
 assert.equal(answer(r,edit).merged,1)
 const first=view().undo.batch
 const wider=api.localWorkspace({...setup,public_search:true,...stamp(1)})
 assert.deepEqual(wider.writeback_paused,['answer'])
 assert.equal(view().undo.batch,first)
 assert.deepEqual(undo(first).restored,['source.py'])
 assert.equal(answer(r,edit).undone,1)
 assert.equal(check().merged,0)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 assert.equal(answer(r,{'source.py':'v3'}).merged,0)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 setting('merge',2)
 assert.equal(answer(r,{'source.py':'v3'}).merged,1)
 const second=view().undo.batch
 api.localWorkspace({op:'revoke',bundle,...stamp(2)})
 api.localWorkspace({...setup,public_search:true,...stamp(3)})
 assert.throws(()=>undo(second))
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v3')
})
test('连续撤销不同批次后保留旧版本决定，后改冲突与另一个副本独立',()=>{
 const {r,job,setting,local}=fixture()
 const other=api.create(randomUUID(),job,job.provider,api.inputs(job))
 setting('merge')
 const view=()=>api.localCollection({job_id:r.id,op:'inspect'})
 const undo=batch=>api.localCollection({op:'undo',job_id:r.id,batch,confirmed:true,operation_id:randomUUID(),remove_additions:true})
 const v2={'source.py':'v2'}
 answer(r,v2)
 const first=view().undo.batch
 const both={...v2,'next.py':'next'}
 answer(r,both)
 const second=view().undo.batch
 assert.deepEqual(undo(second).restored,['next.py'])
 api.closeStorage()
 assert.equal(view().undo.batch,first)
 assert.deepEqual(undo(first).restored,['source.py'])
 assert.equal(view().undo,undefined)
 fs.writeFileSync(local('source.py'),'mine')
 const state=answer(api.read(r.id),both)
 assert.equal(state.merged,0)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'mine')
 assert.equal(fs.existsSync(local('next.py')),false)
 const item=view().items.find(x=>x.file==='source.py')
 const q={op:'resolve',job_id:r.id,file:'source.py',manifest:view().manifest,reply:view().reply,
  host_sha256:item.host_sha256,reapply:item.reapply,confirmed:true,operation_id:randomUUID()}
 fs.writeFileSync(local('source.py'),'newer')
 assert.throws(()=>api.localCollection(q))
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'newer')
 assert.equal(answer(other,{'next.py':'next'}).merged,1)
 assert.equal(fs.readFileSync(local('next.py'),'utf8'),'next')
})
test('撤销一批中的部分文件后，下一轮同名旧成果仍由本人决定',()=>{
 const {r,setting,local,check}=fixture()
 setting('merge')
 const files={'source.py':'v2','add.py':'added'}
 answer(r,files)
 const {batch}=api.localCollection({job_id:r.id,op:'inspect'}).undo
 const first=api.localCollection({op:'undo',job_id:r.id,batch,confirmed:true,operation_id:randomUUID()})
 assert.deepEqual(first.restored,['source.py'])
 assert.deepEqual(first.skipped,['add.py'])
 assert.equal(answer(api.read(r.id),files).undone,1)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 assert.equal(fs.readFileSync(local('add.py'),'utf8'),'added')
 const second=api.localCollection({op:'undo',job_id:r.id,batch,confirmed:true,operation_id:randomUUID(),remove_additions:true})
 assert.deepEqual(second.restored,['add.py'])
 assert.equal(check().undone,2)
 assert.equal(fs.existsSync(local('add.py')),false)
})
test('两个副本共用写前版本时，后写者报告冲突；用户删除后撤销不重建',()=>{
 const {r,job,setting,local}=fixture()
 const second=api.create(randomUUID(),job,job.provider,api.inputs(job))
 setting('merge')
 assert.equal(answer(r,{'source.py':'first'}).merged,1)
 assert.equal(answer(second,{'source.py':'second'}).conflicts,1)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'first')
 fs.unlinkSync(local('source.py'))
 const {batch}=api.localCollection({job_id:r.id,op:'inspect'}).undo
 const result=api.localCollection({job_id:r.id,op:'undo',batch,operation_id:randomUUID(),confirmed:true})
 assert.deepEqual(result.missing,['source.py'])
 assert.equal(fs.existsSync(local('source.py')),false)
})
test('旧版中断后刷新本机确认，旧请求不重复替换或撤销，远程不显示确认字段',()=>{
 const {r,setting,local,check}=fixture()
 setting('merge')
 const file=local('source.py')
 assert.equal(answer(r,{'source.py':'v2'}).merged,1)
 const view=()=>api.localCollection({op:'inspect',job_id:r.id})
 const {batch}=view().undo
 const {db,vault}=api.store(),key='merge-undo:'+r.id+':'+batch
 const original=db.prepare('SELECT value FROM meta WHERE key=?').get(key).value
 const log=vault.open(key,original)
 delete log.entries[0].prepared
 delete log.entries[0].done
 db.prepare('UPDATE meta SET value=? WHERE key=?').run(vault.seal(key,log),key)
 api.closeStorage()
 const undo={op:'undo',job_id:r.id,batch,confirmed:true,operation_id:randomUUID()}
 assert.throws(()=>api.localCollection(undo),/核对/)
 assert.equal(fs.readFileSync(file,'utf8'),'v2')
 const refreshed=view().undo.batch
 assert.notEqual(refreshed,batch)
 fs.writeFileSync(file,'v1')
 const page=view(),item=page.items[0]
 assert.equal(item.review,batch)
 assert.equal(check({op:'inspect'}).items[0].review,undefined)
 const replace={op:'resolve',job_id:r.id,reply:page.reply,manifest:page.manifest,file:item.file,
  host_sha256:item.host_sha256,confirmed:true,operation_id:randomUUID()}
 assert.throws(()=>api.localCollection(replace),/核对/)
 assert.equal(fs.readFileSync(file,'utf8'),'v1')
 const confirm={...replace,operation_id:randomUUID(),review:item.review}
 assert.equal(api.localCollection(confirm).merged,true)
 assert.equal(fs.readFileSync(file,'utf8'),'v2')
 const back=()=>api.localCollection({...undo,batch:view().undo.batch,operation_id:randomUUID()})
 assert.deepEqual(back().restored,['source.py'])
 assert.equal(view().undo.batch,refreshed)
 assert.deepEqual(back().already,['source.py'])
 assert.equal(api.localCollection(confirm).merged,true)
 assert.equal(fs.readFileSync(file,'utf8'),'v1')
})
test('写前备份和替换之间同号重查只核对，不能阻断首个写入',t=>{
 const {r,setting,check,local}=fixture()
 answer(r,{'source.py':'v2'})
 setting('merge')
 const q={op:'collect',operation_id:randomUUID()}
 const {db}=api.store(),exec=db.exec.bind(db)
 let page,entered=false
 const hook=t.mock.method(db,'exec',(sql,...args)=>{
  const result=exec(sql,...args)
  if(sql==='COMMIT'&&!entered&&db.prepare('SELECT 1 FROM meta WHERE key=?').get('merge-undo:'+r.id+':head')){
   entered=true
   page=check(q)
   assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
  }
  return result
 })
 let result
 try{result=check(q)}finally{hook.mock.restore()}
 assert.ok(entered)
 assert.equal(page.merged,0)
 assert.equal(result.merged,1)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v2')
})
test('临时文件关闭后遭原地修改，发布和清理均不得覆盖修改',t=>{
 const {r,setting,local}=fixture()
 setting('merge')
 let fd,temp
 const open=fs.openSync,close=fs.closeSync
 const one=t.mock.method(fs,'openSync',(file,...args)=>{
  const handle=open(file,...args)
  if(!temp&&typeof file==='string'&&path.dirname(file)===path.dirname(local('add.py'))&&
     /^\.relay-.*\.tmp$/.test(path.basename(file))){fd=handle;temp=file}
  return handle
 })
 const two=t.mock.method(fs,'closeSync',handle=>{
  close(handle)
  if(fd===handle){fd=undefined;fs.writeFileSync(temp,'owner edit')}
 })
 try{answer(r,{'add.py':'result'})}finally{two.mock.restore();one.mock.restore()}
 assert.ok(temp)
 assert.equal(fs.existsSync(local('add.py')),false)
 assert.equal(fs.readFileSync(temp,'utf8'),'owner edit')
})
test('新增结果写回后临时路径被替换，清理不能删除替换文件',t=>{
 const {r,setting,local}=fixture()
 setting('merge')
 let replaced
 const copy=fs.copyFileSync
 const mock=t.mock.method(fs,'copyFileSync',(from,to,...args)=>{
  copy(from,to,...args)
  if(to!==local('add.py'))return
  fs.renameSync(from,local('moved.tmp'))
  fs.writeFileSync(from,'owner')
  replaced=from
 })
 try{answer(r,{'add.py':'result'})}finally{mock.mock.restore()}
 assert.ok(replaced)
 assert.equal(fs.readFileSync(local('add.py'),'utf8'),'result')
 assert.equal(fs.readFileSync(replaced,'utf8'),'owner')
})
test('撤销落盘后提交中断，同号只提示核对，新号经确认后允许撤销',t=>{
 const {r,setting,local}=fixture()
 setting('merge')
 assert.equal(answer(r,{'source.py':'v2'}).merged,1)
 const file=local('source.py'),{batch}=api.localCollection({op:'inspect',job_id:r.id}).undo
 const q={op:'undo',job_id:r.id,batch,confirmed:true,operation_id:randomUUID()}
 const {db}=api.store(),exec=db.exec.bind(db)
 const mock=t.mock.method(db,'exec',(sql,...args)=>{
  if(sql==='COMMIT'&&fs.readFileSync(file,'utf8')==='v1')throw Error('interrupted before commit')
  return exec(sql,...args)
 })
 try{assert.throws(()=>api.localCollection(q),/interrupted before commit/)}finally{mock.mock.restore()}
 assert.equal(fs.readFileSync(file,'utf8'),'v1')
 fs.writeFileSync(file,'v2')
 api.closeStorage()
 assert.throws(()=>api.localCollection(q),/核对/)
 assert.equal(fs.readFileSync(file,'utf8'),'v2')
 assert.deepEqual(api.localCollection({...q,operation_id:randomUUID()}).restored,['source.py'])
})
test('替换后回执中断，原件退回时自动回收保持冲突，仍可明确解决',t=>{
 const {r,setting,local,check}=fixture()
 answer(r,{'source.py':'v2'})
 setting('merge')
 const file=local('source.py'),rename=fs.renameSync
 let hit=false
 const fault=t.mock.method(fs,'renameSync',(a,b)=>{
  rename(a,b)
  if(b===file){hit=true;throw Error('interrupted after rename')}
 })
 try{assert.equal(check().complete,false)}finally{fault.mock.restore()}
 assert.ok(hit)
 assert.equal(fs.readFileSync(file,'utf8'),'v2')
 fs.writeFileSync(file,'v1')
 api.closeStorage()
 const view=()=>api.localCollection({job_id:r.id,op:'inspect'})
 assert.equal(check({op:'collect',operation_id:randomUUID()}).conflicts,1)
 assert.equal(fs.readFileSync(file,'utf8'),'v1')
 const page=view()
 assert.equal(page.undo.unconfirmed,1)
 const q={op:'resolve',job_id:r.id,reply:page.reply,manifest:page.manifest,file:'source.py',
  host_sha256:page.items[0].host_sha256,confirmed:true,operation_id:randomUUID()}
 assert.equal(api.localCollection(q).merged,true)
 assert.equal(fs.readFileSync(file,'utf8'),'v2')
})
test('手动替换后回执中断，同号不能重复落盘，新确认仍可用',t=>{
 const {r,local}=fixture()
 answer(r,{'source.py':'v2'})
 const file=local('source.py'),rename=fs.renameSync
 fs.writeFileSync(file,'manual')
 const page=api.localCollection({job_id:r.id,op:'inspect'})
 const q={op:'resolve',job_id:r.id,reply:page.reply,manifest:page.manifest,file:'source.py',
  host_sha256:page.items[0].host_sha256,confirmed:true,operation_id:randomUUID()}
 const fault=t.mock.method(fs,'renameSync',(a,b)=>{
  rename(a,b)
  if(b===file)throw Error('interrupted after rename')
 })
 try{assert.throws(()=>api.localCollection(q))}finally{fault.mock.restore()}
 assert.equal(fs.readFileSync(file,'utf8'),'v2')
 fs.writeFileSync(file,'manual')
 api.closeStorage()
 assert.throws(()=>api.localCollection(q),/核对/)
 assert.equal(fs.readFileSync(file,'utf8'),'manual')
 assert.equal(api.localCollection({...q,operation_id:randomUUID()}).merged,true)
 assert.equal(fs.readFileSync(file,'utf8'),'v2')
})
for(const damage of ['missing','loop','invalid']){
 test('另一个进程改变旧记录后，核对和撤销不能越过异常批次 '+damage,()=>{
  const {r,setting,local}=fixture()
  setting('merge')
  const inspect=()=>api.localCollection({job_id:r.id,op:'inspect'})
  const ids=[]
  for(const text of ['v2','v3','v4']){
   answer(r,{'source.py':text})
   ids.push(inspect().undo.batch)
  }
  const {db,vault}=api.store(),prefix='merge-undo:'+r.id+':'
  const key=prefix+ids[damage==='missing'?0:1]
  const old=db.prepare('SELECT value FROM meta WHERE key=?').get(key).value
  const changed=damage==='missing'?null:damage==='invalid'?'invalid':
   vault.seal(key,{...vault.open(key,old),previous:ids[2]})
  const writer=spawnSync(process.execPath,['-e',`
   const [path,key,value]=JSON.parse(require('node:fs').readFileSync(0,'utf8'))
   const db=new (require('node:sqlite').DatabaseSync)(path)
   const change=value===null?db.prepare('DELETE FROM meta WHERE key=?').run(key):
    db.prepare('UPDATE meta SET value=? WHERE key=?').run(value,key)
   db.close()
   if(change.changes!==1)process.exitCode=2
  `],{input:JSON.stringify([db.prepare('PRAGMA database_list').get().file,key,changed]),windowsHide:true})
  assert.equal(writer.status,0)
  const undo=()=>api.localCollection({op:'undo',job_id:r.id,batch:ids[2],confirmed:true,operation_id:randomUUID()})
  assert.throws(inspect)
  api.closeStorage()
  assert.throws(inspect)
  assert.throws(undo)
  assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v4')
 })
}

test('旧批次缺少计数时，写入无关成果后仍能核对最早的文件',()=>{
 const {r,setting,local}=fixture()
 setting('merge')
 const inspect=()=>api.localCollection({job_id:r.id,op:'inspect'})
 assert.equal(answer(r,{'source.py':'v2'}).merged,1)
 const first=inspect().undo.batch
 const {db,vault}=api.store(),prefix='merge-undo:'+r.id+':'
 const save=(name,value)=>db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)')
  .run(prefix+name,vault.seal(prefix+name,value))
 const log=vault.open(prefix+first,db.prepare('SELECT value FROM meta WHERE key=?').get(prefix+first).value)
 delete log.entries[0].prepared
 delete log.entries[0].done
 delete log.earlier_unconfirmed
 save(first,log)
 const next=randomUUID()
 save(next,{...log,id:next,previous:first,batches:2,entries:[{...log.entries[0],file:'handoff.md',done:true}]})
 save('head',next)
 fs.writeFileSync(local('source.py'),'v1')
 const review=()=>inspect().items.find(i=>i.file==='source.py').review
 assert.equal(review(),first)
 answer(api.read(r.id),{'source.py':'v2','independent.py':'new'})
 api.closeStorage()
 assert.equal(fs.readFileSync(local('independent.py'),'utf8'),'new')
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 assert.equal(review(),first)
 assert.equal(inspect().undo.earlier_unconfirmed,1)
})

test('连续写前中断后保留未确认总数，重启查看无需打开旧批次',t=>{
 const {r,local}=fixture()
 const file='source.py',host=local(file)
 answer(r,{[file]:'v2'})
 fs.writeFileSync(host,'manual')
 const inspect=()=>api.localCollection({job_id:r.id,op:'inspect'})
 const {reply,manifest,items}=inspect()
 const request={op:'resolve',job_id:r.id,reply,manifest,file,host_sha256:items[0].host_sha256,confirmed:true}
 const resolve=()=>api.localCollection({...request,operation_id:randomUUID()})
 const rename=fs.renameSync
 const fault=t.mock.method(fs,'renameSync',(a,b)=>{
  if(b===host)throw Error('interrupted before rename')
  return rename(a,b)
 })
 for(let i=0;i<6;i++)assert.throws(resolve)
 fault.mock.restore()
 const latest=inspect().undo.batch
 api.closeStorage()
 const {vault}=api.store(),open=vault.open.bind(vault),prefix='merge-undo:'+r.id+':'
 const opened=new Set()
 t.mock.method(vault,'open',(key,...args)=>{
  if(key.startsWith(prefix)&&/^[0-9a-f-]{36}$/.test(key.slice(prefix.length)))opened.add(key)
  return open(key,...args)
 })
 const {undo}=inspect()
 assert.equal(undo.unconfirmed,1)
 assert.equal(undo.earlier_unconfirmed,5)
 assert.equal(fs.readFileSync(host,'utf8'),'manual')
 assert.deepEqual([...opened],[prefix+latest])
})

test('写回后回执中断，重启能逐批核对，恢复点按已撤销项释放',t=>{
 const {r,setting,local,check}=fixture()
 setting('merge')
 const view=()=>api.localCollection({job_id:r.id,op:'inspect'}).undo
 const undo=batch=>api.localCollection({op:'undo',job_id:r.id,operation_id:randomUUID(),confirmed:true,batch})
 const rename=fs.renameSync
 const fault=t.mock.method(fs,'renameSync',(a,b)=>{
  rename(a,b)
  if(b===local('source.py'))throw Error('simulated interruption after rename')
 })
 assert.equal(answer(r,{'source.py':'v2'}).complete,false)
 fault.mock.restore()
 api.closeStorage()
 const first=view()
 assert.equal(first.unconfirmed,1)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v2')
 assert.equal(answer(r,{'source.py':'v3'}).complete,true)
 const second=view()
 assert.equal(second.batches,2)
 assert.equal(second.earlier_unconfirmed,1)
 assert.ok(second.stored_bytes>first.stored_bytes)
 assert.throws(()=>undo(first.batch))
 assert.deepEqual(undo(second.batch).restored,['source.py'])
 assert.equal(view().batch,first.batch)
 assert.equal(view().stored_bytes,first.stored_bytes)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v2')
 assert.deepEqual(undo(first.batch).restored,['source.py'])
 assert.equal(view(),undefined)
 check()
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
})
test('写前恢复点保存失败不落盘，重试可恢复空文件，撤权后拒绝撤销',()=>{
 const {r,setting,local,bundle,check}=fixture()
 setting('merge')
 const {db}=api.store()
 db.exec("CREATE TEMP TRIGGER deny_backup BEFORE INSERT ON meta WHEN NEW.key GLOB 'merge-undo:*' BEGIN SELECT RAISE(ABORT,'mock full'); END")
 try{
  assert.equal(answer(r,{'source.py':''}).complete,false)
  assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
  assert.equal(api.localCollection({job_id:r.id,op:'inspect'}).undo,undefined)
 }finally{db.exec('DROP TRIGGER deny_backup')}
 assert.equal(check().complete,true)
 assert.equal(fs.statSync(local('source.py')).size,0)
 const merge=()=>api.localCollection({job_id:r.id,op:'inspect'}).undo
 const undo=batch=>api.localCollection({job_id:r.id,op:'undo',operation_id:randomUUID(),confirmed:true,batch})
 const early=merge()
 answer(r,{'source.py':'again'})
 assert.deepEqual(undo(merge().batch).restored,['source.py'])
 assert.equal(fs.statSync(local('source.py')).size,0)
 api.localWorkspace({op:'revoke',bundle,...stamp(1)})
 assert.throws(()=>undo(early.batch))
 assert.equal(fs.statSync(local('source.py')).size,0)
})
test('答复持久化前离线中断仍能从本机恢复，未完成的答复不可继续合并',()=>{
 const {r,setting,local,check}=fixture()
 setting('merge')
 const before=api.snapshot(r),after=new Map(before)
 after.set('source.py',Buffer.from('saved'))
 r.reply=1
 r.result={...api.save(r.id,before,after,r.job,[],r.reply),answer:'ready'}
 r.status='answered'
 api.finishCollection(r,before)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'saved')
 const stopped=api.read(r.id)
 stopped.status='interrupted'
 api.persist(stopped)
 api.closeStorage()
 const page=api.localCollection({job_id:r.id,op:'inspect'})
 assert.equal(page.recovery_only,true)
 assert.equal(check().complete,false)
 assert.equal(check().undo,undefined)
 const undo={op:'undo',job_id:r.id,batch:page.undo.batch,confirmed:true,operation_id:randomUUID()}
 assert.deepEqual(api.localCollection(undo).restored,['source.py'])
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 assert.equal(api.localCollection({job_id:r.id,op:'inspect'}).undo,undefined)
})
test('遗漏清单不把上次写回新增项误判为本轮删除，也不生成完整补丁提示',()=>{
 const {r,setting,local,check}=fixture()
 setting('merge')
 assert.equal(answer(r,{'new.py':'extra'}).complete,true)
 const result=answer(r,{'source.py':'updated'},{restricted:0,limits:1,unreadable:0})
 assert.equal(result.complete,false)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'v1')
 assert.equal(fs.readFileSync(local('new.py'),'utf8'),'extra')
 assert.equal(check().items.some(i=>i.status==='deleted'),false)
 assert.ok(r.result.patchSkipped>0)
})
test('本机冲突不覆盖，文档等代码，删除不自动执行，不完整清单禁止自动合并或继承',()=>{
 const {r,setting,local,job,check}=fixture()
 setting('merge')
 fs.writeFileSync(local('source.py'),'local')
 const conflict=answer(r,{'source.py':'worker','handoff.md':'new','test.py':'pass'})
 assert.equal(conflict.conflicts,1)
 assert.equal(conflict.pending,2)
 assert.equal(conflict.complete,false)
 const counts=api.workflowStatus(r).collection
 assert.equal(counts.pending_excluding_undone,2)
 assert.match(counts.review_hint,/核对冲突/)
 assert.doesNotMatch(counts.review_hint,/重新应用|source\.py|handoff\.md/)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'local')
 assert.equal(fs.readFileSync(local('handoff.md'),'utf8'),'v1')
 assert.equal(fs.readFileSync(local('test.py'),'utf8'),'pass')
 fs.writeFileSync(local('source.py'),'worker')
 const synced=check()
 assert.equal(synced.complete,true)
 assert.equal(fs.readFileSync(local('handoff.md'),'utf8'),'new')
 const lost=answer(r,{'source.py':'updated','handoff.md':'updated','test.py':'pass'},
  {restricted:0,limits:1,unreadable:0})
 assert.equal(lost.omitted,1)
 assert.equal(lost.complete,false)
 assert.equal(lost.can_inherit,false)
 assert.equal(lost.last_full_sync,synced.last_full_sync)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'worker')
 assert.throws(()=>api.inheritedFiles(r.id,job))
 const deleted=answer(r,{'source.py':null,'test.py':'pass'})
 assert.equal(deleted.complete,false)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'worker')
})
test('新任务继承原始工作副本与未合并变更，撤权后不能用同名工作区继续写回',()=>{
 const {r,setting,local,job,bundle,setup,check}=fixture()
 const first=answer(r,{'source.py':'new','handoff.md':'updated','test.py':'pass'})
 assert.equal(first.can_inherit,true)
 assert.throws(()=>api.inheritedFiles(r.id,{...job,selected_files:[{file:'source.py'}]}))
 const files=api.inheritedFiles(r.id,job)
 assert.equal(files.get('source.py').toString(),'new')
 const entry=api.prepareJob(randomUUID(),job,job.provider,files)
 api.markInheritance(entry,r.id,files)
 api.stageJob(entry,files,()=>api.persist(entry))
 setting('merge')
 const second=answer(entry,{'test.py':'test 2'})
 assert.equal(second.merged,3,JSON.stringify(second))
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'new')
 assert.equal(fs.readFileSync(local('test.py'),'utf8'),'test 2')
 assert.equal(fs.readFileSync(local('handoff.md'),'utf8'),'updated')
 api.localWorkspace({op:'revoke',bundle,...stamp(1)})
 api.localWorkspace({...setup,...stamp(2)})
 assert.equal(api.localCollection({op:'get',bundle}).mode,'review')
 assert.throws(()=>api.inheritedFiles(r.id,job))
 assert.equal(check().complete,false)
 assert.equal(fs.readFileSync(local('test.py'),'utf8'),'test 2')
})
test('遵守本单授权、忽略规则、链接和清单完整性，关闭自动合并不会被 MCP 提权',()=>{
 const {r,setting,local,check}=fixture({file_scope:['source.py']})
 setting('merge')
 const summary=answer(r,{'source.py':'new','outside.py':'keep'})
 assert.equal(summary.complete,false)
 assert.equal(fs.existsSync(local('outside.py')),false)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'new')
 fs.writeFileSync(local('.relayignore'),'source.py\n')
 assert.equal(answer(r,{'source.py':'ignore'}).complete,false)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'new')
 fs.writeFileSync(local('.relayignore'),'')
 fs.linkSync(local('source.py'),local('alias'))
 assert.equal(answer(r,{'source.py':'alias'}).complete,false)
 assert.equal(fs.readFileSync(local('alias'),'utf8'),'new')
 assert.throws(()=>check({op:'set',mode:'merge'}))
 fs.writeFileSync(path.join(r.result.folder,'files','source.py'),'altered')
 assert.throws(()=>check())
})
test('只有本机核对可处理指定冲突，文件在操作前再次变化则保留本机版本',()=>{
 const {r,local,check}=fixture()
 fs.writeFileSync(local('source.py'),'workstation edit')
 answer(r,{'source.py':'worker change','handoff.md':'notes'})
 const args={job_id:r.id,op:'inspect'}
 const get=()=>api.localCollection(args)
 const item=get().items.find(c=>c.file==='source.py')
 assert.equal(item.conflict,true)
 assert.match(item.host_sha256,/^[a-f0-9]{64}$/)
 assert.equal(check({op:'inspect'}).items.find(c=>c.file==='source.py').host_sha256,undefined)
 const resolve={op:'resolve',file:'source.py',job_id:r.id,reply:r.reply,
  manifest:r.result.manifest_sha256,confirmed:true,host_sha256:item.host_sha256,operation_id:randomUUID()}
 assert.throws(()=>api.collectResult(resolve))
 assert.throws(()=>api.localCollection({...resolve,confirmed:false}))
 fs.writeFileSync(local('source.py'),'one more edit')
 assert.throws(()=>api.localCollection(resolve))
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'one more edit')
 resolve.host_sha256=get().items.find(c=>c.file==='source.py').host_sha256
 const receipt=api.localCollection(resolve)
 assert.equal(receipt.merged,true)
 assert.deepEqual(api.localCollection(resolve),receipt)
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'worker change')
 assert.equal(fs.readFileSync(local('handoff.md'),'utf8'),'v1')
 const undo={op:'undo',job_id:r.id,batch:get().undo.batch,operation_id:randomUUID(),confirmed:true}
 assert.deepEqual(api.localCollection(undo).restored,['source.py'])
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'one more edit')
})
test('继承保留原单文件限制，不能偷带新增文件或在来源已切换到下一轮时提交',()=>{
 const {bundle}=fixture({access:'exec'})
 const {job}=api.projectIntent({bundle,task,selected_files:[{file:'source.py'}]})
 const {job:read}=api.projectIntent({bundle,task,access:'read'})
 const r=api.create(randomUUID(),job,job.provider,api.inputs(job))
 assert.equal(answer(r,{'source.py':'v2','extra.py':'out of scope'}).can_inherit,false)
 assert.throws(()=>api.inheritedFiles(r.id,read))
 answer(r,{'source.py':'v2'})
 const inherit=()=>{
  const files=api.inheritedFiles(r.id,read)
  const child=api.prepareJob(randomUUID(),read,read.provider,files)
  return {files,child}
 }
 const first=inherit()
 api.markInheritance(first.child,r.id,first.files)
 assert.deepEqual(first.child.job.selected_files,[{file:'source.py'}])
 assert.equal(first.child.job.file_access,'read')
 const next=inherit()
 answer(r,{'source.py':'v3'})
 assert.throws(()=>api.markInheritance(next.child,r.id,next.files))
})
test('实际派单入口使用上一轮完整副本，新建只读任务不把本机旧代码混入交接资料',()=>{
 const {r,local}=fixture({access:'exec'})
 answer(r,{'source.py':'new','handoff.md':'ready','tests/check.py':'check'})
 fs.writeFileSync(local('source.py'),'independent local change')
 const q={task,inherit_from:r.id,access:'read',operation_id:randomUUID()}
 const first=api.prepareRun(q),child=api.read(first.job_id)
 assert.equal(api.prepareRun(q).job_id,first.job_id)
 assert.equal(child.context.inheritance.source_id,r.id)
 assert.equal(child.job.file_access,'read')
 const files=api.snapshot(child)
 assert.equal(files.get('source.py').toString(),'new')
 assert.equal(files.get('handoff.md').toString(),'ready')
 assert.equal(files.get('tests/check.py').toString(),'check')
 assert.equal(fs.readFileSync(local('source.py'),'utf8'),'independent local change')
 fs.writeFileSync(local('.relayignore'),'tests/\n')
 assert.throws(()=>api.prepareRun({...q,operation_id:randomUUID()}))
})
