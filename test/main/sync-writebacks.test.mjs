import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {fixture,sha} from '../qa/fixture.mjs'

async function project(t,extras=[],delegate_mask=false){
 const f=await fixture(`
  export {localWorkspace} from './src/application/workspaces.ts'
  export {collectAfterCommand,localCollection,finishCollection} from './src/application/collection.ts'
  export {getLocal} from './src/permissions/live-tools.ts'
  export {unpublishedSyncFiles} from './src/runtime/workspace-sync-state.ts'
  export {syncWorkspace,syncAuthorizedProject,workspaceSyncSummary,workspaceSyncInfo,refreshBeforeTurn,applyWorkspaceSync} from './src/runtime/workspace-sync.ts'
  export {save} from './src/task-policy.ts'
  export {CommandRefresh} from './src/runtime/command-refresh.ts'
 `)
 t.after(f.close)
 const a=f.api,folder=fs.mkdtempSync(path.join(path.dirname(f.tmp),'relay-sync-')),bundle='sync-receipts'
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true,maxRetries:5}))
 const put=(name,value)=>fs.writeFileSync(path.join(folder,name),value)
 put('main.ts','initial')
 for(const name of extras)put(name,'sample')
 const {destination}=a.localWorkspace({op:'list'}).sites[0]
 const {job_id}=a.localWorkspace({op:'save',folder,bundle,provider:'demo',assistant_id:'default',
  access:'exec',mode:'auto',delegate_mask,destination,task:'Change code',expected_version:0,operation_id:randomUUID()})
 const read=()=>a.read(job_id),r=read(),base=a.snapshot(r),files=new Map(base)
 r.status='running'
 r.pid=process.pid
 r.context.toolRuntime={terminal:'desk',workspaceSync:3}
 a.persist(r)
 a.localCollection({op:'set',bundle,mode:'merge',workspace_version:1,after_command:true,expected_version:0,operation_id:randomUUID()})
 const live=()=>a.collectAfterCommand(read(),base,async()=>files,()=>true)
 const sync=()=>a.syncWorkspace({job_id,revision:read().revision,operation_id:randomUUID()})
 const mcp=()=>{const now=read();return a.syncAuthorizedProject(now,randomUUID(),now.event)}
 const finish=status=>{
  const job=read()
  job.reply=1
  job.result={...a.save(job_id,base,files,job.job,[],1),answer:'finished'}
  job.status='answered'
  a.finishCollection(job,base)
  job.status=status
  if(status==='sleeping')delete job.pid
  a.persist(job)
 }
 return {a,folder,bundle,read,base,files,put,live,sync,mcp,finish}
}

// Match the bridge's compare-before-replace semantics. Record every attempted
// upload, including rejected ones, separately from the read-only digest probe.
function bridge({a,read,base,files}){
 const uploads=[],accepted=[]
 const ask=async q=>{
  const current=files.get(q.name)
  if(q.op==='digest')return current?.length===q.size?{sha256:sha(current)}:{unavailable:true}
  uploads.push(q.name)
  assert.equal(q.op,'sync_put')
  const data=Buffer.from(q.data,'base64'),next=data.length
  assert.equal(sha(data),q.sha256)
  if(current&&sha(current)===q.sha256)return {ok:true,identical:true,next}
  if((current&&sha(current))!==q.previous_sha256)return {conflict:true,next}
  files.set(q.name,data)
  return {ok:true,added:!current,refreshed:!!current,next}
 }
 return {uploads,accepted,async apply(){
  await a.applyWorkspaceSync(read(),base,{syncCheckpoint:'offline',ask,addInputs(input){accepted.push(...input.keys())}})
  const result=a.workspaceSyncSummary(read())
  assert.equal(result.state,'done')
  assert.equal(result.unsent,0)
  assert.equal(result.unknown,0)
  return result
 }}
}

test('旧版终端不接收自身写回的刷新帧，普通新增和刷新仍可送达',async t=>{
 const p=await project(t)
 const {a,read,files,base,put,live,sync,mcp}=p
 const r=read()
 r.context.toolRuntime.workspaceSync=2
 a.persist(r)
 const {apply,uploads}=bridge(p)
 files.set('main.ts',Buffer.from('H1'))
 assert.equal((await live()).merged,1)
 files.set('main.ts',base.get('main.ts'))
 assert.equal(sync().state,'done')
 put('helper.ts','one')
 assert.equal(mcp().unsent,1)
 assert.equal((await apply()).added,1)
 put('helper.ts','two')
 assert.equal(sync().unsent,1)
 assert.equal((await apply()).refreshed,1)
 assert.deepEqual(uploads,['helper.ts','helper.ts'])
 assert.equal(files.get('main.ts').toString(),'initial')
 assert.equal(files.get('helper.ts').toString(),'two')
})

for(const route of ['sync','mcp']){
 test('显式同步只传 IDE 新增文件，保留写回后副本的未提交修改并继续自动刷新：'+route,async t=>{
  const p=await project(t)
  const {a,base,files,read,put,folder,live}=p
  const {apply,uploads,accepted}=bridge(p)
  files.set('main.ts',Buffer.from('H1'))
  assert.equal((await live()).merged,1)
  files.set('main.ts',Buffer.from('H2'))
  put('helper.ts','one')
  assert.equal(p[route]().state,'queued')
  const result=await apply()
  assert.deepEqual([result.added,result.refreshed,result.conflicts],[1,0,0])
  assert.deepEqual(uploads,['helper.ts'])
  assert.deepEqual(accepted,['helper.ts'])
  assert.equal(files.get('main.ts').toString(),'H2')
  assert.equal(fs.readFileSync(path.join(folder,'main.ts'),'utf8'),'H1')
  assert.equal(a.snapshot(read()).get('main.ts').toString(),'initial')
  assert.equal(base.get('main.ts').toString(),'initial')

  const refresh=new a.CommandRefresh()
  assert.ok(refresh.clearToWrite(read()))
  put('helper.ts','two')
  refresh.observe({tool:'write_file',state:'finished',result_sha256:sha('H2')})
  assert.equal((await refresh.flush(read())).state,'queued')
  assert.equal((await apply()).refreshed,1)
  assert.deepEqual(uploads,['helper.ts','helper.ts'])
  assert.equal(files.get('helper.ts').toString(),'two')
  assert.equal((await live()).merged,1)
  assert.equal(fs.readFileSync(path.join(folder,'main.ts'),'utf8'),'H2')
 })

 test('显式同步不得把已写回版本覆盖到主动改回原始基线的副本：'+route,async t=>{
  const p=await project(t)
  const {files,base,live}=p
  const {apply,uploads,accepted}=bridge(p)
  files.set('main.ts',Buffer.from('change!'))
  assert.equal((await live()).merged,1)
  files.set('main.ts',base.get('main.ts'))
  assert.equal(p[route]().state,'queued')
  const result=await apply()
  assert.equal(files.get('main.ts').toString(),'initial')
  assert.deepEqual([result.added,result.refreshed,result.conflicts],[0,0,0])
  assert.deepEqual(uploads,[])
  assert.deepEqual(accepted,[])
 })

 test('显式同步仅推进可验证的写回基线，后续 IDE 改动正常送达，真实同名分歧仍冲突：'+route,async t=>{
  const p=await project(t)
  const {a,files,read,put,live}=p
  const {apply,uploads,accepted}=bridge(p)
  files.set('main.ts',Buffer.from('H1'))
  assert.equal((await live()).merged,1)
  assert.equal(p[route]().state,'queued')
  assert.equal((await apply()).refreshed,1)
  assert.deepEqual(uploads,[])
  assert.deepEqual(accepted,['main.ts'])
  assert.equal(a.snapshot(read()).get('main.ts').toString(),'H1')

  put('main.ts','IDE')
  assert.equal(p[route]().state,'queued')
  assert.equal((await apply()).refreshed,1)
  assert.equal(files.get('main.ts').toString(),'IDE')
  files.set('main.ts',Buffer.from('copy edit'))
  put('main.ts','other edit')
  assert.equal(p[route]().state,'queued')
  assert.equal((await apply()).conflicts,1)
  assert.equal(files.get('main.ts').toString(),'copy edit')
  assert.equal(a.snapshot(read()).get('main.ts').toString(),'IDE')
  assert.deepEqual(a.workspaceSyncInfo(read()).conflicts,['main.ts'])
  assert.equal(new a.CommandRefresh().clearToWrite(read()),false)
 })
}

test('手动同步排队后副本继续改动，无法核对原写回时保持旧基线并拦截真正的 IDE 分歧',async t=>{
 const p=await project(t,['removed.ts'])
 const {a,files,read,put,live,sync,mcp}=p
 const {apply,uploads,accepted}=bridge(p)
 files.set('main.ts',Buffer.from('H1'))
 files.set('removed.ts',Buffer.from('H1'))
 assert.equal((await live()).merged,2)
 put('helper.ts','new')
 assert.equal(sync().state,'queued')
 files.set('main.ts',Buffer.from('copy changed while queued'))
 files.delete('removed.ts')
 assert.equal((await apply()).conflicts,0)
 assert.deepEqual(uploads,['helper.ts'])
 assert.equal(files.has('removed.ts'),false)
 assert.equal(a.snapshot(read()).get('removed.ts').toString(),'sample')
 assert.equal(a.snapshot(read()).get('main.ts').toString(),'initial')

 put('main.ts','new IDE work')
 assert.equal(mcp().state,'queued')
 assert.equal((await apply()).conflicts,1)
 assert.deepEqual(uploads,['helper.ts','main.ts'])
 assert.deepEqual(accepted,['helper.ts'])
 assert.equal(files.get('main.ts').toString(),'copy changed while queued')
 assert.equal(a.snapshot(read()).get('main.ts').toString(),'initial')
})

test('显式同步中断恢复只标记可能写入的路径，摘要探测不能新增或清除旧疑点',async t=>{
 const {a,read,base,files,put,live,sync}=await project(t)
 files.set('main.ts',Buffer.from('H1'))
 assert.equal((await live()).merged,1)
 files.set('main.ts',Buffer.from('H2'))
 put('z-helper.ts','new')
 assert.equal(sync().state,'queued')
 const r=read(),ops=[]
 let pending,prior
 await a.applyWorkspaceSync(r,base,{syncCheckpoint:'offline',addInputs(){},ask:async q=>{
  ops.push(q.op)
  if(q.op==='digest')return {sha256:sha('H2')}
  // Inspect the exact on-disk cursor a recovering owner would see while
  // the helper write is in flight and no new input layer is published.
  const s=a.store(),item=a.getLocal(s,'workspace:sync:'+r.id)
  pending=a.unpublishedSyncFiles(s,r.id,item)
  prior=a.unpublishedSyncFiles(s,r.id,{...item,unverified:['main.ts']})
  return {ok:true,added:true,next:Buffer.from(q.data,'base64').length}
 }})
 assert.deepEqual(ops,['digest','sync_put'])
 assert.deepEqual(pending,['z-helper.ts'])
 assert.deepEqual(prior,['main.ts','z-helper.ts'])
})

test('显式同步回执发布失效时只保留真实写入的疑点，已核对的原文件未被重写',async t=>{
 const {a,read,base,files,put,live,sync}=await project(t)
 files.set('main.ts',Buffer.from('H1'))
 assert.equal((await live()).merged,1)
 put('z-helper.ts','new')
 assert.equal(sync().state,'queued')
 const r=read(),ops=[]
 await a.applyWorkspaceSync(r,base,{syncCheckpoint:'offline',addInputs(){},ask:async q=>{
  ops.push(q.op)
  if(q.op==='digest')return {sha256:sha('H1')}
  // A newer event wins before the owner can publish its layer.
  a.persist(read())
  return {ok:true,added:true,next:Buffer.from(q.data,'base64').length}
 }})
 assert.deepEqual(ops,['digest','sync_put'])
 const syncState=a.getLocal(a.store(),'workspace:sync:'+r.id)
 assert.equal(syncState.state,'failed')
 assert.deepEqual(syncState.unverified,['z-helper.ts'])
 assert.equal(a.snapshot(read()).get('main.ts').toString(),'initial')
})

for(const stage of ['command','answered','sleeping'])test('本任务已写回的新增文件不会被手动或主端同步重复导入：'+stage,async t=>{
 const {a,folder,read,files,put,live,sync,mcp,finish}=await project(t)
 files.set('added.ts',Buffer.from('first'))
 if(stage==='command')assert.equal((await live()).merged,1)
 else finish(stage)
 assert.equal(fs.readFileSync(path.join(folder,'added.ts'),'utf8'),'first')
 for(const action of [sync,mcp]){
  const result=action()
  assert.equal(result.state,'done')
  assert.equal(result.added,0)
  assert.equal(a.workspaceSyncSummary(read()).conflicts,0)
  assert.equal(a.snapshot(read()).has('added.ts'),false)
 }
 if(stage==='command'){
  files.set('added.ts',Buffer.from('second'))
  assert.equal((await live()).merged,1)
  assert.equal(fs.readFileSync(path.join(folder,'added.ts'),'utf8'),'second')
 }else{
  put('added.ts','from IDE')
  assert.deepEqual(sync().conflicts,['added.ts'])
  assert.equal(mcp().conflicts,1)
  assert.equal(fs.readFileSync(path.join(folder,'added.ts'),'utf8'),'from IDE')
 }
})

for(const [target,refresh] of [['added.ts',true],['ADDED.ts',true],['ADDED.ts',false]])for(const phase of ['live','finish']){
 test('保留 IDE 对任务新增文件的删除，其他文件照常写回：'+target+' / '+phase+(refresh?' / MCP':' / direct'),async t=>{
  const {folder,files,live,mcp,finish}=await project(t)
  files.set('added.ts',Buffer.from('first'))
  assert.equal((await live()).merged,1)
  fs.unlinkSync(path.join(folder,'added.ts'))
  const receipt=refresh?mcp():undefined
  files.delete('added.ts')
  files.set(target,Buffer.from('later'))
  files.set('main.ts',Buffer.from('other'))
  if(phase==='live')await live()
  else finish('answered')
  assert.equal(fs.readFileSync(path.join(folder,'main.ts'),'utf8'),'other')
  assert.equal(fs.existsSync(path.join(folder,target)),false)
  if(refresh){
   assert.equal(receipt.missing_count,1)
   assert.doesNotMatch(JSON.stringify(receipt),/added\.ts/i)
  }
 })
}

test('IDE 删除已导入文件后，自动刷新、提前和最终写回仍处理其他文件',async t=>{
 const {a,folder,read,files,live,finish}=await project(t,['removed.ts'])
 const removed=path.join(folder,'removed.ts')
 fs.unlinkSync(removed)
 assert.equal((await a.refreshBeforeTurn(read())).missing_count,1)
 assert.deepEqual(a.workspaceSyncInfo(read()).missing,['removed.ts'])
 files.set('removed.ts',Buffer.from('worker'))
 const remaining=path.join(folder,'main.ts')
 files.set('main.ts',Buffer.from('early'))
 const result=await live()
 assert.equal(result.merged,1)
 assert.equal(result.conflicts,1)
 assert.equal(fs.existsSync(removed),false)
 assert.equal(fs.readFileSync(remaining,'utf8'),'early')
 files.set('main.ts',Buffer.from('final'))
 finish('answered')
 assert.equal(fs.existsSync(removed),false)
 assert.equal(fs.readFileSync(remaining,'utf8'),'final')
})

test('增量同步只复用已在同一工作区记住的确切脱敏版本',async t=>{
 const {a,bundle,read,put,base,mcp}=await project(t)
 const value='demo-'+randomUUID(),file='config.ts',content='const api_key = "'+value+'";\n'
 put(file,content)
 const q={op:'use',bundle,task:'Review the config',expected_version:1,operation_id:randomUUID()}
 const {copy_review:review}=a.localWorkspace(q)
 const approved=a.localWorkspace({...q,copy_choice:{proof:review.proof,expires:review.expires,include:[],protect:[0],remember:true}})
 const expected=a.snapshot(a.read(approved.job_id)).get(file)
 assert.ok(!expected.includes(value))
 put('note.txt','// '+value)
 const receipt=await a.refreshBeforeTurn(read())
 assert.equal(receipt.review_required,1)
 assert.equal(receipt.state,'queued')
 assert.ok(!JSON.stringify(receipt).includes(value))
 const received=[]
 await a.applyWorkspaceSync(read(),base,{syncCheckpoint:'local',addInputs(){},ask:async q=>{
  const bytes=Buffer.from(q.data,'base64')
  received.push([q.name,bytes])
  return {ok:true,added:true,next:bytes.length}
 }})
 assert.deepEqual(received,[[file,expected]])
 assert.deepEqual(a.snapshot(read()).get(file),expected)
 put('note.txt','safe')
 put(file,content.replace(value,'demo-'+randomUUID()))
 const changed=mcp()
 assert.equal(changed.review_required,1)
 assert.ok(!JSON.stringify(changed).includes(file))
 assert.deepEqual(a.snapshot(read()).get(file),expected)
})

test('同步不自动代脱敏，单任务明确跳过优先于其他任务的复用选择',async t=>{
 const {a,bundle,read,put,mcp}=await project(t,[],true)
 const file='settings.ts'
 put(file,'const api_key = "demo-'+randomUUID()+'";')
 assert.equal(mcp().review_required,1)
 const local={job_id:read().id,revision:read().revision,operation_id:randomUUID()}
 const {copy_review:review}=a.syncWorkspace(local)
 const skipped=a.syncWorkspace({...local,copy_choice:{proof:review.proof,expires:review.expires,include:[]}})
 assert.equal(skipped.skipped,1)
 const q={op:'use',bundle,task:'Separate approval',expected_version:1,operation_id:randomUUID()}
 const {copy_review:next}=a.localWorkspace(q)
 a.localWorkspace({...q,copy_choice:{proof:next.proof,expires:next.expires,include:[],protect:[0],remember:true}})
 const result=mcp()
 assert.equal(result.state,'done')
 assert.equal(result.skipped,1)
 assert.equal(result.added,0)
 assert.equal(a.snapshot(read()).has(file),false)
})

test('本机记录全部缺失路径，面板只显示前 100 条，主端只返回数量',async t=>{
 const names=Array.from({length:101},(_,i)=>'sample-'+i+'.txt')
 const {a,read,folder,mcp}=await project(t,names)
 for(const name of names)fs.unlinkSync(path.join(folder,name))
 const receipt=mcp(),r=read()
 assert.equal(receipt.missing_count,names.length)
 assert.doesNotMatch(JSON.stringify(receipt),/sample-/)
 assert.equal(a.workspaceSyncSummary(r).missing,undefined)
 assert.equal(a.workspaceSyncInfo(r).missing.length,100)
 assert.deepEqual(a.getLocal(a.store(),'workspace:sync:'+r.id).missing.sort(),names.sort())
})
