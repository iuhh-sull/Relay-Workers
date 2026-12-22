import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {fixture} from '../qa/fixture.mjs'

async function setup(t){
 const native=globalThis.fetch
 const f=await fixture([
  "export {localSites} from './src/application/sites.ts'",
  "export {closeWindows} from './src/transport/window.ts'",
  "export {shared} from './src/transport/circuit.ts'",
  "export {config} from './src/task-policy.ts'",
  "export {destination} from './src/config/site-access.ts'",
  "export {magpieCandidates,isMagpieImage,probeMagpie} from './src/runtime/magpie-host.ts'",
  "export {magpieInfo,retryMagpie,startMagpie} from './src/application/magpie-start.ts'"
 ].join('\n'))
 const a=f.api,list=()=>a.localSites({op:'list'})
 const change=fields=>a.localSites({operation_id:randomUUID(),expected_hash:list().registry_hash,...fields})
 const register=(fields={})=>change({op:'register',provider:'magpie',model:'tiny',
   baseURL:'http://127.0.0.1:3425/v1',endpoint_scope:'loopback',auth_mode:'none',
   upstream_gateway:true,confirmed_local:true,...fields})
 const info=(id='magpie')=>list().sites.find(s=>s.provider===id)?.magpie
 t.after(()=>{a.closeWindows();a.shared.close();f.close();globalThis.fetch=native})
 const count={probe:0,prepare:0,launch:0,pause:0}
 const host={
  async probe(){count.probe++;return count.launch?'listening':'closed'},
  async prepare(){count.prepare++;return ()=>{count.launch++;return 1234}},
  async pause(){count.pause++},
  alive:()=>true
 }
 return {a,list,change,register,info,count,host,...f}
}

test('只有登记的本机 Magpie 自动检查，普通网关同端口和手配站点不启动',async t=>{
 const {a,list,change,register,info,host,count}=await setup(t)
 register({provider:'lite'})
 register({provider:'magpie',baseURL:'https://example.net/v1',endpoint_scope:'public',auth_mode:'vault'})
 assert.equal(info('lite'),undefined)
 assert.equal(info('magpie'),undefined)
 assert.throws(()=>register({provider:'other-api',baseURL:'https://example.org/v1',endpoint_scope:'public',auth_mode:'vault',magpie_autostart:true}),/仅本机/)
 assert.throws(()=>change({op:'magpie',provider:'magpie',enabled:true}),/仅本机/)
 assert.throws(()=>change({op:'magpie',provider:'lite',enabled:true,command:'example'}))
 await assert.rejects(a.retryMagpie({provider:'lite',expected_hash:list().registry_hash}),/联动/)
 a.config.providers['local-magpie']={baseURL:'http://127.0.0.1:3425/v1',backend:'codex',secret:'LOCAL',endpoint_scope:'loopback'}
 await a.startMagpie(undefined,host)
 assert.equal(count.probe,0)
})

test('旧站点按名称识别，开关和自定义站点持久化，不变更目标或重新授权任务',async t=>{
 const {a,change,list,register,info,host,count,url}=await setup(t)
 register()
 register({provider:'custom',baseURL:'http://[::1]:3433/v1',magpie_autostart:false})
 assert.deepEqual(info(),{enabled:true,status:'idle'})
 assert.deepEqual(info('custom'),{enabled:false,status:'disabled'})
 const fingerprint=a.destination(a.config.providers.magpie)
 const draft=a.create(randomUUID(),a.jobInput.parse({task:'draft',provider:'magpie',classification:'public',approved_providers:['magpie']}),'magpie',new Map())
 const expected_hash=list().registry_hash
 const request={op:'magpie',provider:'magpie',enabled:false,operation_id:randomUUID(),expected_hash}
 const r=change(request)
 assert.equal(r.enabled,false)
 assert.deepEqual(change(request),r)
 assert.notEqual(r.registry_hash,expected_hash)
 assert.throws(()=>change({...request,operation_id:randomUUID()}),/已变更/)
 await assert.rejects(a.retryMagpie({provider:'magpie',expected_hash}),/已变更/)
 assert.equal(a.read(draft.id).status,'awaiting_confirmation')
 assert.equal(a.destination(a.config.providers.magpie),fingerprint)
 await a.startMagpie(undefined,host)
 assert.equal(count.probe,0)
 change({op:'magpie',provider:'custom',enabled:true})
 const other=await import(url+'?reload')
 try{
  await other.startMagpie(undefined,host)
  assert.equal(count.launch,1)
  assert.equal(info().status,'disabled')
  assert.equal(info('custom').status,'listening')
 }finally{other.closeWindows();other.shared.close();other.closeStorage()}
})

test('工作台与 MCP 并发只启动一次。存活但端口尚未打开的进程不会重复启动',async t=>{
 const {a,register,info,host,count,url}=await setup(t)
 register()
 const other=await import(url+'?mcp')
 const barrier=Promise.withResolvers()
 try{
  const first=a.startMagpie(undefined,{...host,pause:()=>barrier.promise})
  for(let n=0;n<12&&!count.launch;n++)await Promise.resolve()
  assert.equal(info().status,'starting')
  await Promise.all([other.startMagpie(undefined,host),other.startMagpie('magpie',host),a.startMagpie(undefined,host)])
  assert.equal(count.launch,1)
  barrier.resolve()
  await first
  assert.equal(info().status,'listening')
  await a.startMagpie('magpie',{...host,probe:async()=>'closed'})
  assert.equal(count.launch,1)
  assert.equal(info().status,'unavailable')
 }finally{barrier.resolve();other.closeWindows();other.shared.close();other.closeStorage()}
})

test('真实回环 TCP 检查不发送任何数据，避开工作台端口，拒绝移交回环地址或命令',async t=>{
 const {a,register,list,info}=await setup(t)
 let connections=0,bytes=0
 const listener=createServer(socket=>{connections++;socket.on('data',b=>{bytes+=b.length})})
 listener.listen(0,'127.0.0.1')
 await once(listener,'listening')
 t.after(()=>listener.close())
 listener.unref()
 const port=listener.address().port,baseURL='http://127.0.0.1:'+port+'/v1'
 register({baseURL})
 assert.equal(connections,0)
 assert.equal(await a.probeMagpie(baseURL,port),'unknown')
 assert.throws(()=>a.probeMagpie('http://localhost:3425/v1'))
 const q={provider:'magpie',expected_hash:list().registry_hash}
 await assert.rejects(a.retryMagpie({...q,baseURL}))
 await assert.rejects(a.retryMagpie({...q,executable:'magpie'}))
 assert.equal(connections,0)
 await a.retryMagpie(q)
 assert.equal(info().status,'listening')
 assert.equal(connections,1)
 assert.equal(bytes,0)
 assert.doesNotMatch(JSON.stringify(info()),/127\.0|pid|PATH/)
})

test('失效、取消联动、暂停、缺软件与未知端口状态不会启动或传出诊断细节',async t=>{
 const {a,register,info,change,host,count}=await setup(t)
 register()
 for(const status of ['missing','unverified','unsupported']){
  await a.startMagpie('magpie',{...host,prepare:async()=>status})
  assert.equal(info().status,status)
 }
 await a.startMagpie('magpie',{...host,prepare:async()=>{throw Error('synthetic-private-path')}})
 assert.equal(info().status,'failed')
 assert.doesNotMatch(JSON.stringify(info()),/synthetic/)
 await a.startMagpie('magpie',{...host,probe:async()=>'unknown'})
 assert.equal(info().status,'unknown')
 await a.startMagpie('magpie',{...host,prepare:async()=>{
  change({op:'magpie',provider:'magpie',enabled:false})
  return host.prepare()
 }})
 assert.equal(info().status,'disabled')
 change({op:'magpie',provider:'magpie',enabled:true})
 await a.startMagpie('magpie',{...host,prepare:async()=>{
  fs.writeFileSync(path.join(a.state,'scheduler.json'),JSON.stringify({sites:{magpie:{paused:true}}}))
  return host.prepare()
 }})
 assert.equal(info().status,'paused')
 await assert.rejects(a.startMagpie('magpie',host),/恢复站点/)
 assert.equal(count.launch,0)
})

test('Windows 候选只接受本机绝对路径，校验 Go 程序身份，跳过同名应用',async t=>{
 const {a,tmp}=await setup(t)
 const env={Path:'.;relative;\\\\server\\apps;C:\\tools;D:\\bin\\..\\bin;"E:\\More Apps"'}
 assert.deepEqual(a.magpieCandidates(env,'C:\\User Apps\\magpie.exe'),['C:\\User Apps\\magpie.exe','C:\\tools\\magpie.exe','E:\\More Apps\\magpie.exe'])
 const file=path.join(tmp,'magpie.exe')
 const pe=Buffer.alloc(1024)
 pe.write('MZ')
 pe.writeUInt32LE(128,60)
 pe.write('PE\0\0',128)
 pe.writeUInt16LE(1,134)
 pe.write('.data\0',152)
 pe.writeUInt32LE(512,168)
 pe.writeUInt32LE(512,172)
 pe.write('\xff Go buildinf:',512,'latin1')
 pe.write('path\tgithub.com/other/magpie\n',576)
 fs.writeFileSync(file,pe)
 assert.equal(a.isMagpieImage(file),false)
 pe.write('path\tgithub.com/yetone/magpie\n',576)
 fs.writeFileSync(file,pe)
 assert.equal(a.isMagpieImage(file),true)
 fs.writeFileSync(file,'path\tgithub.com/yetone/magpie\n')
 assert.equal(a.isMagpieImage(file),false)
})
