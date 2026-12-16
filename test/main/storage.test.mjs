import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {desk,sandbox,mcp} from '../demo/helpers.mjs'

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
 await post('storage',{op:'apply',...plan,preview:preview.preview,distro:'changed'},400)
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

test('跨文件系统复制有数据的任务，重启后读取，盘标记或配置异常不回写默认库',{timeout:35000},async t=>{
 const host=sandbox(t)
 const second=fs.mkdtempSync(path.join(process.platform==='linux'?'/tmp':host.root,'relay-storage-'))
 t.after(()=>fs.rmSync(second,{recursive:true,force:true}))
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
