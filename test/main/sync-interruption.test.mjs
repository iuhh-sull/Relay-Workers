import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID,createHash} from 'node:crypto'
import {inflateSync} from 'node:zlib'
import {fixture} from '../qa/fixture.mjs'

async function scenario(t){
 const f=await fixture(`
  export {prepareRun} from './src/application/run.ts'
  export {save} from './src/task-policy.ts'
  export {localCollection,finishCollection} from './src/application/collection.ts'
  export {syncWorkspace,syncAuthorizedProject,applyWorkspaceSync,workspaceSyncSummary,workspaceSyncInfo,workspaceDelta} from './src/runtime/workspace-sync.ts'
  export {getLocal,setLocal} from './src/permissions/live-tools.ts'
  export {recordInput} from './src/permissions/copy-report.ts'
 `)
 t.after(f.close)
 const a=f.api,folder=fs.mkdtempSync(path.join(import.meta.dirname,'sync-project-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 const put=(name,data)=>fs.writeFileSync(path.join(folder,name),data)
 put('a.py','initial')
 const {job_id:id}=a.prepareRun({folder,task:'offline sync'})
 const read=()=>a.read(id)
 const r=read()
 r.status='answered';r.pid=process.pid
 r.context.toolRuntime={terminal:'desk',workspaceSync:2}
 a.persist(r)
 const base=a.snapshot(read()),copy=new Map(base)
 const ordered=[],blocks=new Map()
 const ask=async q=>{
  if(q.op==='digest'){
   const bytes=copy.get(q.name)
   return bytes?{sha256:createHash('sha256').update(bytes).digest('hex')}:{unavailable:true}
  }
  const bytes=Buffer.from(q.data,'base64')
  const data=q.offset?Buffer.concat([blocks.get(q.name),bytes]):bytes
  if(!q.sha256){blocks.set(q.name,data);return {next:data.length}}
  ordered.push(q.name)
  if(copy.has(q.name)&&!copy.get(q.name).equals(data)&&!q.previous_sha256)return {conflict:true,next:data.length}
  copy.set(q.name,data)
  return {ok:true,added:!q.previous_sha256,refreshed:!!q.previous_sha256,next:data.length}
 }
 const apply=(request,addInputs=()=>{})=>a.applyWorkspaceSync(read(),base,{syncCheckpoint:'offline',ask:request,addInputs})
 const sync=()=>a.syncWorkspace({job_id:id,revision:r.revision,operation_id:randomUUID()})
 const status=()=>a.workspaceSyncSummary(read())
 return {a,id,put,read,base,copy,ask,ordered,apply,sync,status,folder}
}

test('增量刷新只向支持的桥发送变更字节，丢回执只查摘要，旧桥仍收全文',async t=>{
 const {a,id,put,read,base,copy,ask,sync,status}=await scenario(t)
 const old=Buffer.from('print("example")\n'.repeat(2048))
 const name='file.py'
 const run=async(data,enabled,drop=false)=>{
  put(name,data)
  assert.equal(sync().state,'queued')
  const calls=[]
  await a.applyWorkspaceSync(read(),base,{syncCheckpoint:'local',syncDelta:enabled,addInputs(){},ask:async q=>{
   calls.push(q)
   if(q.op!=='sync_delta')return ask(q)
   const current=copy.get(name)
   const rebuilt=Buffer.concat([current.subarray(0,q.prefix_bytes),Buffer.from(q.data,'base64'),
    current.subarray(current.length-q.suffix_bytes)])
   assert.equal(q.previous_sha256,createHash('sha256').update(current).digest('hex'))
   assert.equal(q.sha256,createHash('sha256').update(rebuilt).digest('hex'))
   assert.equal(q.size,rebuilt.length)
   copy.set(name,rebuilt)
   if(drop)throw Error('reply lost')
   return {ok:true,refreshed:true,next:rebuilt.length}
  }})
  assert.equal(status().state,'done')
  assert.ok(copy.get(name).equals(data))
  assert.ok(a.snapshot(read()).get(name).equals(data))
  return calls
 }
 assert.equal((await run(old,true))[0].op,'sync_put')
 const changed=Buffer.from(old)
 changed[11]=90
 const sent=await run(changed,true,true)
 assert.deepEqual(sent.map(q=>q.op),['sync_delta','digest'])
 assert.equal(Buffer.from(sent[0].data,'base64').length,1)
 assert.equal((await run(old,false))[0].op,'sync_put')
 const insert=Buffer.concat([old.subarray(0,16),Buffer.from('新增'),old.subarray(16)])
 assert.equal(Buffer.from((await run(insert,true))[0].data,'base64').length,6)
 assert.equal((await run(old,true))[0].data,'')
 assert.equal((await run(Buffer.from('/* alternate */\n'.repeat(2048)+'!'),true))[0].op,'sync_put')
})

test('密集分散修改仅在接收端支持时使用稀疏差量，丢回执先核对',async t=>{
 const {a,read,base,put,copy,ask,apply,sync,status}=await scenario(t)
 const name='spaced.txt'
 const old=Buffer.from('abcdefghijklmnopqrstuvwxyz012345'.repeat(8192))
 put(name,old)
 sync()
 await apply(ask)
 const changed=Buffer.from(old)
 for(let i=0;i<changed.length;i+=64)changed[i]=33+i%59
 async function update(next,syncSparse){
  put(name,next)
  sync()
  const calls=[]
  await a.applyWorkspaceSync(read(),base,{syncCheckpoint:'sparse',syncDelta:true,syncRanges:true,syncSparse,
   addInputs(){},ask:async q=>{
    calls.push(q)
    if(q.xor_zlib!==1)return ask(q)
    const data=inflateSync(Buffer.from(q.data,'base64'),{maxOutputLength:next.length})
    assert.equal(data.length,q.size)
    for(let i=0;i<data.length;i++)data[i]^=copy.get(name)[i]
    assert.ok(data.equals(next))
    copy.set(name,data)
    throw Error('lost ack')
   }})
  assert.equal(status().state,'done')
  assert.ok(copy.get(name).equals(next))
  assert.ok(a.snapshot(read()).get(name).equals(next))
  return calls
 }
 const sent=await update(changed,true)
 assert.deepEqual(sent.map(q=>q.op),['sync_delta','digest'])
 assert.equal(sent[0].xor_zlib,1)
 assert.ok(Buffer.byteLength(JSON.stringify(sent[0]))<changed.length/10)
 assert.equal((await update(old,false))[0].op,'sync_put')
 assert.equal((await update(Buffer.alloc(old.length,42),true))[0].op,'sync_put')
})

test('分散插删使用同一旧版的非重叠区间，接收端可逐字节还原',async t=>{
 const {a,id,put,read,base,copy,ask,apply,sync}=await scenario(t)
 const name='spread.py'
 const old=Buffer.from(Array.from({length:4000},(_,n)=>'row = '+n+' # 测试\n').join(''))
 put(name,old)
 sync()
 await apply(ask)
 const after=Buffer.concat([Buffer.from('#'),old.subarray(1,8000),Buffer.from('你好'),
  old.subarray(8000,16000),old.subarray(16004,old.length-1),Buffer.from('!')])
 put(name,after)
 sync()
 const calls=[]
 await a.applyWorkspaceSync(read(),base,{syncCheckpoint:'multi',syncDelta:true,syncRanges:true,addInputs(){},ask:async q=>{
  calls.push(q)
  if(!q.copies)return ask(q)
  const pieces=[],literals=Buffer.from(q.data,'base64')
  let end=0,pos=0
  for(const [src,dst,n] of q.copies){
   pieces.push(literals.subarray(pos,pos+dst-end),old.subarray(src,src+n))
   pos+=dst-end;end=dst+n
  }
  copy.set(name,Buffer.concat([...pieces,literals.subarray(pos)]))
  return {ok:true,refreshed:true,next:q.size}
 }})
 assert.equal(calls[0].op,'sync_delta')
 assert.ok(calls[0].copies.length>1&&calls[0].copies.length<=64)
 assert.ok(Buffer.byteLength(JSON.stringify(calls[0]))<after.length/10)
 assert.ok(copy.get(name).equals(after))
 assert.ok(a.snapshot(read()).get(name).equals(after))
})

test('同步中断仅发布已收到项，同号回执不倒退，重开后只补缺项',async t=>{
 const {a,id,read,put,copy,base,ask,ordered,apply,sync,status}=await scenario(t)
 for(const file of ['b.py','c.py','d.py'])put(file,'pass')
 const op=randomUUID(),expected=read().event
 const retry=()=>a.syncAuthorizedProject(read(),op,expected)
 assert.equal(retry().state,'queued')
 assert.equal(retry().unsent,3)
 await apply(async q=>{
  if(q.op!=='digest'&&ordered.length===1)throw Error('lost')
  return ask(q)
 })
 assert.equal(status().state,'failed')
 assert.equal(status().added,1)
 assert.equal(status().unknown,1)
 assert.equal(status().unsent,1)
 assert.equal(retry().state,'failed')
 assert.equal(retry().unsent,1)
 assert.equal(retry().unknown,1)
 assert.doesNotMatch(JSON.stringify(retry()),/\.py/)
 assert.equal(base.size,2)
 assert.equal(copy.size,2)
 a.closeStorage()
 assert.equal(a.snapshot(read()).size,2)
 assert.equal(sync().state,'queued')
 await apply(ask)
 assert.equal(status().state,'done')
 assert.equal(status().added,2)
 assert.equal(status().unknown,0)
 assert.equal(ordered.length,3)
 assert.equal(new Set(ordered).size,3)
 assert.equal(a.snapshot(read()).size,4)
 assert.equal(retry().state,'failed')
 assert.equal(retry().added,1)
})

test('最后分块送达但回执丢失，仅按摘要核对，不重放写入',async t=>{
 const {a,id,read,put,base,ask,ordered,apply,status}=await scenario(t)
 put('a.py',Buffer.alloc(2*1024*1024+1,120))
 const q={job_id:id,revision:read().revision,operation_id:randomUUID()}
 a.syncWorkspace(q)
 let probes=0
 await apply(async request=>{
  const result=await ask(request)
  if(request.op==='digest')probes++
  if(request.sha256)throw Error('lost final ack')
  return result
 })
 assert.equal(probes,1)
 assert.equal(ordered.length,1)
 assert.equal(status().state,'done')
 assert.equal(status().refreshed,1)
 assert.equal(a.syncWorkspace(q).state,'done')
 assert.equal(a.syncWorkspace(q).unsent,undefined)
 assert.equal(base.get('a.py').length,2097153)
 assert.equal(a.snapshot(read()).get('a.py').length,2097153)
})

test('快照发布后登记终端失败，重启仍保留已确认的刷新',async t=>{
 const {a,read,put,base,ask,apply,sync,status}=await scenario(t)
 put('a.py','refreshed')
 sync()
 await apply(ask,()=>{throw Error('local registration')})
 assert.equal(status().state,'failed')
 assert.equal(status().refreshed,1)
 assert.equal(base.get('a.py').length,9)
 a.closeStorage()
 assert.equal(a.snapshot(read()).get('a.py').toString(),'refreshed')
})

test('未核对投递的文件不能当作助手新增写回，无关文件仍可合并',async t=>{
 const {a,read,put,ask,copy,apply,sync,folder}=await scenario(t)
 const r=read()
 a.localCollection({op:'set',bundle:r.job.bundle,mode:'merge',operation_id:randomUUID(),expected_version:0})
 put('sent.py','host')
 sync()
 await apply(async q=>{
  if(q.op==='digest')throw Error('disconnected')
  await ask(q)
  throw Error('lost')
 })
 fs.unlinkSync(path.join(folder,'sent.py'))
 copy.set('other.py',Buffer.from('new'))
 const job=read(),before=a.snapshot(job)
 job.reply=1;job.result={...a.save(job.id,before,copy,job.job,[],1),answer:'ready'}
 a.finishCollection(job,before)
 assert.equal(fs.existsSync(path.join(folder,'sent.py')),false)
 assert.equal(fs.readFileSync(path.join(folder,'other.py'),'utf8'),'new')
 assert.equal(job.result.collection.merged,1)
 assert.equal(job.result.collection.conflicts,1)
})

test('送达不明后双方继续修改，重新同步保持冲突和原基线',async t=>{
 const {a,read,put,ask,copy,apply,sync,status,folder}=await scenario(t)
 put('b.py','expected')
 sync()
 await apply(async q=>{
  if(q.op==='digest')throw Error('offline')
  await ask(q)
  throw Error('lost')
 })
 put('b.py','host edit')
 copy.set('b.py',Buffer.from('worker edit'))
 sync()
 await apply(ask)
 assert.equal(status().conflicts,1)
 assert.equal(status().unknown,1)
 assert.equal(status().added,0)
 assert.equal(a.snapshot(read()).has('b.py'),false)
 assert.equal(copy.get('b.py').toString(),'worker edit')
 assert.equal(fs.readFileSync(path.join(folder,'b.py'),'utf8'),'host edit')
})

test('原终端离线后同号不排队，离线新操作重新取当前获准原件',async t=>{
 const {a,id,read,put,sync,status}=await scenario(t)
 put('b.py','queued')
 const q={job_id:id,revision:read().revision,operation_id:randomUUID()}
 assert.equal(a.syncWorkspace(q).state,'queued')
 const r=read()
 r.pid=undefined;r.status='sleeping';r.context.restorable=true
 a.persist(r)
 a.closeStorage()
 assert.equal(a.syncWorkspace(q).state,'failed')
 assert.equal(status().state,'failed')
 assert.equal(a.snapshot(read()).has('b.py'),false)
 put('b.py','fresh')
 assert.equal(sync().state,'done')
 assert.equal(a.snapshot(read()).get('b.py').toString(),'fresh')
 assert.equal(a.syncWorkspace(q).state,'failed')
})

test('收到首项回执后发布前离线，空同步不能解除未发布前缀的写回保护',async t=>{
 const {a,id,read,put,sync,copy,status,folder}=await scenario(t)
 const r=read(),key='workspace:sync:'+id
 a.localCollection({op:'set',bundle:r.job.bundle,mode:'merge',operation_id:randomUUID(),expected_version:0})
 for(const file of ['one.py','two.py'])put(file,'host')
 const q={job_id:id,revision:r.revision,operation_id:randomUUID()}
 assert.equal(a.syncWorkspace(q).unsent,2)
 // Restore the durable cut just after a final block was acknowledged.
 // There is no inflight name and no published layer at this point.
 const item=a.getLocal(a.store(),key)
 const [first,second]=a.workspaceLayer(id,item.layer).keys()
 a.transaction(s=>{
  a.setLocal(s,key,{...item,state:'applying'})
  a.setLocal(s,key+':cursor',{operation:item.operation,added:1,refreshed:0,unsent:1})
 })
 copy.set(first,Buffer.from('host'))
 const offline=read()
 offline.pid=undefined;offline.status='sleeping';offline.context.restorable=true
 a.persist(offline)
 a.closeStorage()
 assert.equal(status().unknown,1)
 for(const file of [first,second])fs.unlinkSync(path.join(folder,file))
 assert.equal(sync().unknown,1)
 assert.equal(a.syncWorkspace(q).unknown,1)
 assert.equal(status().unknown,1)
 copy.set(second,Buffer.from('worker'))
 const job=read(),before=a.snapshot(job)
 job.reply=1;job.result={...a.save(job.id,before,copy,job.job,[],1),answer:'ready'}
 a.finishCollection(job,before)
 assert.equal(fs.existsSync(path.join(folder,first)),false)
 assert.equal(fs.readFileSync(path.join(folder,second),'utf8'),'worker')
 assert.equal(job.result.collection.merged,1)
 assert.equal(job.result.collection.conflicts,1)
})

test('容量不预支可能被跳过或冲突的缩小项，确定离线刷新才释放额度',async t=>{
 const {a,read}=await scenario(t)
 const base=new Map([['a.py',Buffer.alloc(1024*1024,97)]])
 const capacity={files:2,file_mib:1,total_mib:1}
 for(const [live,sensitive,limited] of [[true,false,1],[false,true,1],[false,false,0]]){
  const job=read()
  if(!live)job.pid=undefined
  const files=new Map([['a.py',Buffer.from('small')],['b.py',Buffer.alloc(4096,98)]])
  if(sensitive)a.recordInput(files,'a.py',{file:'a.py',reason:'credentials'})
  const delta=a.workspaceDelta(job,base,files,capacity)
  assert.equal(delta.limited,limited)
  assert.equal(files.has('b.py'),limited===0)
  assert.equal(delta.refresh.length,1)
 }
})
