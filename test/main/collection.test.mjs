import {test,after} from 'node:test'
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
test('本机冲突不覆盖，文档等代码，删除不自动执行，不完整清单禁止自动合并或继承',()=>{
 const {r,setting,local,job,check}=fixture()
 setting('merge')
 fs.writeFileSync(local('source.py'),'local')
 const conflict=answer(r,{'source.py':'worker','handoff.md':'new','test.py':'pass'})
 assert.equal(conflict.conflicts,1)
 assert.equal(conflict.pending,2)
 assert.equal(conflict.complete,false)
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
