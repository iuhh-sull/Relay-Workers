import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {randomUUID} from 'node:crypto'
import {spawn,execFileSync,spawnSync} from 'node:child_process'
import {sandbox,desk,plugin,until} from '../demo/helpers.mjs'

const protocol=JSON.parse(fs.readFileSync(path.join(plugin,'modules.json'),'utf8')).protocols.panel
const server=path.join(plugin,'demo.mjs')
function setup(t){
 const home=sandbox(t)
 const dir=path.join(home.root,'CodexWorkersV2-Demo')
 fs.mkdirSync(dir)
 const marker=path.join(dir,'desk.json'),lock=path.join(dir,'desk-start.lock')
 return {home,marker,lock,read:()=>JSON.parse(fs.readFileSync(marker,'utf8')),
  run:cmd=>execFileSync(process.execPath,[server,cmd],{cwd:home.root,env:home.env,timeout:30000,encoding:'utf8'}).trim()}
}
async function closedPort(){
 const socket=createServer()
 socket.listen(0,'127.0.0.1')
 await once(socket,'listening')
 const {port}=socket.address()
 socket.close()
 await once(socket,'close')
 return port
}
function deceased(){
 const child=spawnSync(process.execPath,['-e',''],{timeout:5000})
 assert.equal(child.status,0)
 assert.throws(()=>process.kill(child.pid,0),{code:'ESRCH'})
 return child.pid
}
for(const launch of ['desk','panel'])test(launch+' 接管 PID 存活但回环端口已关闭的残留工作台',async t=>{
 const {home,marker,read,run}=setup(t)
 const stale={instance:randomUUID(),pid:process.pid,port:await closedPort(),entry:server,protocol}
 fs.writeFileSync(marker,JSON.stringify(stale))
 const live=await desk(t,home,true,launch==='panel')
 if(launch==='panel')t.after(async()=>{
  // This test supplied its own stale marker, so the helper does not own the replacement.
  await live.post('shutdown')
  await until(()=>!fs.existsSync(marker))
 })
 const current=read()
 assert.notEqual(current.instance,stale.instance)
 assert.notEqual(current.pid,process.pid)
 assert.equal(run('panel'),live.base)
 run('desk')
 assert.deepEqual(read(),current)
})
test('立即收回刚退出的启动锁，保留存活进程持有的新锁',async t=>{
 const {home,lock,marker,run}=setup(t)
 fs.writeFileSync(lock,String(process.pid))
 run('desk')
 assert.equal(fs.existsSync(marker),false)
 assert.equal(fs.readFileSync(lock,'utf8'),String(process.pid))
 fs.writeFileSync(lock,String(deceased()))
 const live=await desk(t,home)
 assert.equal(fs.existsSync(lock),false)
 assert.equal(run('panel'),live.base)
})
test('切换工作台时仍为旧协议保留归档',async t=>{
 const {home,marker,read}=setup(t)
 const previous={instance:randomUUID(),pid:process.pid,port:await closedPort(),protocol:protocol-1}
 fs.writeFileSync(marker,JSON.stringify(previous))
 await desk(t,home)
 assert.equal(read().protocol,protocol)
 const archived=path.join(path.dirname(marker),'desk-'+process.pid+'.json')
 assert.deepEqual(JSON.parse(fs.readFileSync(archived,'utf8')),previous)
})
test('并行启动遇到同一把已失效的锁时只留下一个工作台',async t=>{
 const {home,lock,marker,read}=setup(t)
 fs.writeFileSync(lock,String(deceased()))
 const children=Array.from({length:3},()=>spawn(process.execPath,[server,'desk'],{
  env:home.env,cwd:home.root,stdio:'ignore'}))
 const exited=c=>c.exitCode!==null||c.signalCode!==null
 t.after(async()=>Promise.all(children.map(async c=>{
  if(!exited(c)){const stopped=once(c,'exit');c.kill();await stopped}
 })))
 await until(()=>fs.existsSync(marker)&&children.filter(exited).length===2,20000)
 const owner=children.find(c=>!exited(c))
 assert.equal(read().pid,owner.pid)
 assert.ok(children.filter(exited).every(c=>c.exitCode===0))
 assert.equal(fs.existsSync(lock),false)
})
test('超过原有锁有效期后 PID 复用仍可启动',async t=>{
 const {home,lock}=setup(t)
 fs.writeFileSync(lock,String(process.pid))
 const old=new Date(Date.now()-30000)
 fs.utimesSync(lock,old,old)
 await desk(t,home)
 assert.equal(fs.existsSync(lock),false)
})
