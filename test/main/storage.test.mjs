import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {desk,sandbox,mcp,temporaryRoot,until} from '../demo/helpers.mjs'
import {pathToFileURL} from 'node:url'

test('关闭工作台时等待已开始的调度，保留待确认任务并释放桌面标记',{timeout:45000},async t=>{
 const host=sandbox(t)
 const hook=path.join(host.root,'delay-schedule.mjs')
 // Hold one real scheduler tick open while the shutdown request arrives.
 fs.writeFileSync(hook,`
  import {Worker,isMainThread} from 'node:worker_threads'
  import fs from 'node:fs'
  if(isMainThread){
   const post=Worker.prototype.postMessage
   Worker.prototype.postMessage=function(msg,...args){
    if(msg?.work?.op!=='schedule')return post.call(this,msg,...args)
    fs.writeFileSync('tick','started')
    setTimeout(()=>{
     fs.writeFileSync('tick','resumed')
     post.call(this,msg,...args)
    },1200)
   }
  }
 `)
 const {post,state,server}=await desk(t,host,false,false,['--import',pathToFileURL(hook).href])
 const call=await mcp(t,host,server)
 const provider=(await call('worker_list')).providers[0].id
 const job=await call('worker_spawn',{task:'offline schedule',classification:'public',provider,approved_providers:[provider]})
 const tick=path.join(host.root,'tick')
 await until(()=>fs.existsSync(tick)&&fs.readFileSync(tick,'utf8')==='started')
 assert.equal((await post('shutdown')).ok,true)
 assert.equal(fs.readFileSync(tick,'utf8'),'resumed')
 await until(()=>!fs.existsSync(path.join(state,'desk.json')))
 assert.equal((await call('worker_status',{job_id:job.job_id})).status,'awaiting_confirmation')
})

test('已启动的工作台和 MCP 一起切换保存位置，复制 WAL、快照、收件目录、成果与监测，保留原件和控制目录',{timeout:45000},async t=>{
 const host=sandbox(t)
 const {post,state,server}=await desk(t,host,false)
 const call=await mcp(t,host,server)
 const current=await post('storage',{op:'get'})
 assert.equal(current.folder,state)
 assert.equal(current.version,0)
 const {providers,inbox}=await call('worker_list')
 const provider=providers[0].id
 const spawn=task=>call('worker_spawn',{task,classification:'public',provider,approved_providers:[provider]})
 const prior=await spawn('offline before')
 const key=prior.job_id
 await post('action',{action:'local_monitor',op:'save',options:{enabled:true,public_checks:false,interval_seconds:30,days:3,max_events:1000},expected_version:0})
 await post('action',{action:'local_monitor',op:'mark',kind:'502'})
 const extra=['inbox/public/a.txt','reviewed/public.json','jobs/'+key+'/turns/1/output.txt']
 for(const name of extra){
  const filename=path.join(state,name)
  fs.mkdirSync(path.dirname(filename),{recursive:true})
  fs.writeFileSync(filename,name)
 }
 const plan={folder:path.join(host.root,'其他盘','Relay 任务'),distro:'Ubuntu-Test',expected_version:0}
 const preview=await post('storage',{op:'preview',...plan})
 assert.ok(preview.move&&preview.files>=5&&preview.bytes>0&&preview.free_bytes>0)
 assert.ok(!fs.existsSync(plan.folder))
 const stale=await post('storage',{op:'apply',...plan,preview:preview.preview,distro:'changed'},400)
 assert.match(stale.error,/预览已失效/)
 const applied=await post('storage',{op:'apply',...plan,preview:preview.preview})
 assert.equal(applied.version,1)
 assert.equal((await post('storage',{op:'get'})).distro,'Ubuntu-Test')
 for(const name of [...extra,'jobs/'+key+'/snapshot.json']){
  assert.deepEqual(fs.readFileSync(path.join(state,name)),fs.readFileSync(path.join(plan.folder,name)))
 }
 for(const name of ['desk.json','state.key','storage.json']){
  assert.ok(fs.existsSync(path.join(state,name)))
  assert.ok(!fs.existsSync(path.join(plan.folder,name)))
 }
 assert.equal((await post('detail',{id:key})).task,'offline before')
 const view=await post('action',{action:'local_monitor',op:'get'})
 assert.ok(view.config.enabled&&view.rows.some(row=>row.kind==='502'))
 const after=await call('worker_list')
 assert.equal(after.inbox,path.join(plan.folder,'inbox'))
 assert.notEqual(after.inbox,inbox)
 const next=await spawn('offline after')
 assert.equal((await post('detail',{id:next.job_id})).task,'offline after')
 assert.ok(!fs.existsSync(path.join(state,'jobs',next.job_id)))
 const original=new DatabaseSync(path.join(state,'relay.sqlite'),{readOnly:true})
 try{assert.equal(original.prepare('select count(*) n from tasks').get().n,1)}finally{original.close()}
 const call2=await mcp(t,host,server)
 assert.equal((await call2('worker_status',{job_id:prior.job_id})).status,'awaiting_confirmation')
 assert.equal((await call2('worker_list')).jobs.length,2)
 const newDistro={...plan,expected_version:1,distro:'Ubuntu-24.04'}
 const only=await post('storage',{op:'preview',...newDistro})
 assert.equal(only.move,false)
 assert.equal((await post('storage',{op:'apply',...newDistro,preview:only.preview})).version,2)
 assert.equal((await post('storage',{op:'get'})).distro,newDistro.distro)
 assert.equal((await call('worker_list')).jobs.length,2)
 if(process.platform!=='win32'){
  fs.renameSync(plan.folder,plan.folder+'-offline')
  try{
   assert.match(await call('worker_list',{},true),/未切回默认盘/)
   assert.match((await post('list',{},400)).error,/未切回默认盘/)
   assert.ok(!fs.existsSync(plan.folder))
  }finally{fs.renameSync(plan.folder+'-offline',plan.folder)}
  assert.equal((await call('worker_list')).jobs.length,2)
 }
})
test('目录嵌套、链接、非空目标、预览后变更和活动终端不切换，原数据仍可读',async t=>{
 const host=sandbox(t)
 const {post,state}=await desk(t,host,false)
 const storage=(folder,status=400)=>post('storage',{op:'preview',folder,distro:'',expected_version:0},status)
 const target=path.join(host.root,'copy')
 for(const f of [path.join(state,'nested'),host.root,'relative'])await storage(f)
 const {preview}=await storage(target,200)
 fs.mkdirSync(target)
 fs.writeFileSync(path.join(target,'mine'),'x')
 await post('storage',{op:'apply',folder:target,distro:'',expected_version:0,preview},400)
 assert.equal(fs.readFileSync(path.join(target,'mine'),'utf8'),'x')
 const folder=path.join(host.root,'clean')
 if(process.platform!=='win32'){
  const link=path.join(host.root,'reference')
  fs.symlinkSync(host.root,link)
  await storage(path.join(link,'changed'))
 }
 const waiting=path.join(state,'jobs','8a1693ca-45a5-44fc-9ef5-23bc955be813','waiting.pid')
 fs.mkdirSync(path.dirname(waiting),{recursive:true})
 fs.writeFileSync(waiting,String(process.pid))
 assert.match((await storage(folder)).error,/终端/)
 assert.equal((await post('storage',{op:'get'})).folder,state)
 assert.equal((await post('list')).jobs.length,0)
})

test('迁移等待已开始的调度，拒绝并发切换与文件任务，失败后恢复接单',async t=>{
 const {fixture}=await import('../qa/fixture.mjs')
 const prior=globalThis.fetch
 const homes=['LOCALAPPDATA','APPDATA','HOME','TMPDIR','USERPROFILE'].map(k=>[k,process.env[k]])
 t.after(()=>{
  globalThis.fetch=prior
  for(const [key,value] of homes)if(value===undefined)delete process.env[key];else process.env[key]=value
 })
 const f=await fixture(`
  import {isMainThread} from 'node:worker_threads'
  import {serveDeskIO} from './src/application/desk-worker.js'
  if(!isMainThread)serveDeskIO()
  export {collectTask} from './src/interfaces/workflow.js'
  export {agentFeedback} from './src/interfaces/feedback.js'
  export {enableDeskIO,closeIdleWorkers,deskIO,diskBusy,withStorageChange} from './src/runtime/desk-io.js'
  export {migrationActive} from './src/application/storage.js'
 `)
 const {api}=f
 t.after(async()=>{await api.closeIdleWorkers();f.close()})
 const job_id=f.make().id
 const replay={job_id,op:'inspect',operation_id:'timing-replay-1'}
 const receipt=async()=>{
  const {timing_ms,...value}=await api.collectTask(replay)
  assert.equal(value.original_receipt,undefined)
  return JSON.parse(JSON.stringify(value))
 }
 const inspectTimes=async()=>{
  const args={job_id,op:'inspect'}
  const out=api.agentFeedback('worker_collect',await api.collectTask(args),args)
  assert.equal(out.job_id,job_id)
  const t=out.timing_ms
  assert.deepEqual(Object.keys(t).sort(),['collect','queue','sync','total','worker'])
  assert.ok(Object.values(t).every(n=>Number.isSafeInteger(n)&&n>=0))
  assert.ok(t.total>=t.queue+t.worker+t.sync+t.collect)
  return t
 }
 const firstReceipt=await receipt()
 const direct=await inspectTimes()
 assert.equal(direct.queue+direct.worker+direct.sync,0)
 api.enableDeskIO(new URL(f.url))
 const summary=inspectTimes()
 assert.equal(api.diskBusy(),false,'读取无项目的摘要无需后台线程')
 assert.equal((await summary).worker,0)
 const page=await api.collectTask({job_id,op:'inspect',offset:2,limit:1})
 assert.equal(page.offset,2)
 assert.deepEqual(page.items,[])
 await assert.rejects(api.collectTask({job_id,op:'inspect',expected_version:999999}),/版本已变化/)
 const repeated=receipt()
 assert.equal(api.diskBusy(),true,'操作回执需要后台线程')
 assert.deepEqual(await repeated,firstReceipt)
 for(const extra of [{job:{...api.read(job_id).job,bundle:'demo'}},{result:{manifest_sha256:'a'.repeat(64)}},
   {context:{workspaceVersion:1}}]){
  const project=f.make()
  Object.assign(project,extra)
  api.persist(project)
  const pending=api.collectTask({job_id:project.id,op:'inspect'})
  assert.equal(api.diskBusy(),true,'涉及工作区或清单时需要后台线程')
  await pending
 }
 const collect=api.collectTask({job_id,op:'collect'})
 assert.equal(api.diskBusy(),true,'执行收取需要后台线程')
 await collect
 await Promise.all([inspectTimes(),inspectTimes(),inspectTimes()])
 const inspect=()=>api.deskIO({op:'collect',q:{job_id,op:'inspect'}})
 // Start both in one event-loop turn, before the worker can reply.
 const tick=api.deskIO({op:'schedule'})
 const change=api.withStorageChange(async()=>{
  assert.equal(api.diskBusy(),false)
  assert.equal(api.migrationActive(),true)
  return 'done'
 })
 assert.equal(api.migrationActive(),true)
 assert.throws(inspect,/正在迁移/)
 await assert.rejects(inspectTimes(),/正在迁移/)
 await assert.rejects(api.withStorageChange(async()=>assert.fail()),/正在迁移/)
 await tick
 assert.equal(await change,'done')
 assert.equal(api.migrationActive(),false)
 const file=inspect()
 await assert.rejects(api.withStorageChange(async()=>assert.fail()),/文件正在处理/)
 assert.equal((await file).job_id,job_id)
 await assert.rejects(api.withStorageChange(async()=>{throw Error('cancelled')}),/cancelled/)
 assert.equal(api.migrationActive(),false)
 assert.equal((await inspect()).job_id,job_id)
})

test('跨文件系统复制有数据的任务，重启后读取，盘标记或配置异常不回写默认库',{timeout:35000},async t=>{
 const host=sandbox(t)
 // Remove the second store only after every desk and MCP client has closed SQLite.
 const second=temporaryRoot(process.env.RELAY_TEST_SECOND_VOLUME||(process.platform==='linux'?'/tmp':host.root),'relay-storage-')
 const folder=path.join(second,'磁盘 2','RW')
 const {post,state,stop,server}=await desk(t,host,false)
 const call=await mcp(t,host,server)
 const provider=(await call('worker_list')).providers[0].id
 const code='api_key = os.getenv("API_KEY")\npassword = ""\nsk_sort_order = 2\nurl = "http://127.0.0.1:8000"\n'
 const {id}=await post('new',{task:'review public fixture',provider,role:'general',access:'read',
  files:[{file:'example.py',data:Buffer.from(code).toString('base64')}]})
 const before=await post('detail',{id})
 const large=path.join(state,'jobs',id,'sample.bin')
 fs.writeFileSync(large,Buffer.alloc(5*1024*1024,42))
 const db=new DatabaseSync(path.join(state,'relay.sqlite'))
 try{
  db.prepare('INSERT INTO leases VALUES (?,?,?,?)').run(id,provider,process.pid,'test')
  const reject=await post('storage',{op:'preview',folder,distro:'',expected_version:0},400)
  assert.match(reject.error,/助手运行/)
  db.prepare('DELETE FROM leases WHERE job=?').run(id)
 }finally{db.close()}
 const q={folder,distro:'',expected_version:0}
 const {preview}=await post('storage',{...q,op:'preview'})
 await post('storage',{...q,preview,op:'apply'})
 assert.deepEqual(fs.readFileSync(path.join(folder,'jobs',id,'sample.bin')),fs.readFileSync(large))
 t.diagnostic(fs.statSync(state).dev!==fs.statSync(folder).dev?'已跨设备复制':'当前测试环境为同一设备')
 await stop()
 const restarted=await desk(t,host,false)
 assert.deepEqual((await restarted.post('detail',{id})).inputs,before.inputs)
 const status=()=>call('worker_status',{job_id:id})
 const tag=path.join(folder,'.relay-workers-data')
 const pointer=path.join(state,'storage.json')
 const original=fs.readFileSync(tag)
 const settings=fs.readFileSync(pointer)
 fs.writeFileSync(tag,'mismatch')
 try{
  const fresh=await mcp(t,host,server)
  assert.match(await fresh('worker_list',{},true),/未切回默认盘/)
  assert.match(await call('worker_list',{},true),/未切回默认盘/)
 }finally{fs.writeFileSync(tag,original)}
 assert.equal((await status()).job_id,id)
 fs.renameSync(pointer,pointer+'.saved')
 try{
  assert.match(await call('worker_list',{},true),/storage.json/)
  const fresh=await mcp(t,host,server)
  assert.match(await fresh('worker_list',{},true),/storage.json/)
 }finally{fs.renameSync(pointer+'.saved',pointer)}
 fs.writeFileSync(pointer,'{')
 try{assert.match(await call('worker_list',{},true),/storage.json/)}
 finally{fs.writeFileSync(pointer,settings)}
 assert.equal((await status()).job_id,id)
})
