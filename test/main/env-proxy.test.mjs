import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import http,{createServer} from 'node:http'
import {fileURLToPath} from 'node:url'
import {fixture} from '../qa/fixture.mjs'

const ip='127.0.0.1'
const synthetic=label=>'fixture-'+label+':placeholder'
const proxyWith=(route,label)=>route.replace('http://','http://'+synthetic(label)+'@')
const listen=async s=>{s.listen(0,ip);await once(s,'listening');return 'http://'+ip+':'+s.address().port}

if(process.argv[2]==='--proxy-child'){
 const [kind,baseURL]=process.argv.slice(3)
 assert.match(baseURL,/^http:\/\/127\.0\.0\.1:\d+$/)
 const native=globalThis.fetch
 if(kind==='removed-auth')process.env.HTTP_PROXY=process.env.HTTPS_PROXY=process.argv[5]
 if(kind==='changed-auth'||kind==='added-auth')process.env.HTTP_PROXY=process.env.HTTPS_PROXY=proxyWith(process.argv[5],'next')
 if(kind==='before-remove'){delete process.env.HTTP_PROXY;delete process.env.HTTPS_PROXY}
 if(kind==='before-replace')process.env.HTTP_PROXY=process.env.HTTPS_PROXY=baseURL
 if(kind==='custom-start')http.setGlobalProxyFromEnv({HTTP_PROXY:process.argv[5],HTTPS_PROXY:process.argv[5]})
 if(kind==='https-only')http.setGlobalProxyFromEnv({HTTPS_PROXY:process.argv[5],NO_PROXY:'*'})
 if(kind==='fixed'||kind==='fixed-proxy'){
  process.env.NO_PROXY=kind==='fixed'?ip:'none.invalid'
  http.setGlobalProxyFromEnv(process.env)
 }
 if(kind==='explicit-bypass'){
  const Env=globalThis[Symbol.for('undici.globalDispatcher.1')].constructor
  const selected=new Env({noProxy:'*'})
  for(const i of [1,2])globalThis[Symbol.for('undici.globalDispatcher.'+i)]=selected
 }
 const f=await fixture([
  "export {config} from './src/policy.ts'",
  "export {connect} from './src/gateway.ts'",
  "export {legacyTransport} from './src/transport/env-proxy.ts'",
  "export {connections} from './src/providers/client.ts'"
 ].join(';'))
 const target=kind==='mixed'?baseURL.replace('http:','https:'):baseURL
 let attempts=0
 try{
  if(kind==='drop'&&process.versions.undici?.startsWith('7.')){
   // Foreign client factories, listeners and concurrency policies belong to the caller.
   const Env=globalThis[Symbol.for('undici.globalDispatcher.1')].constructor
   const custom=url=>({endpoint:url,connect:async()=>{throw Error('no network')},close:async()=>{},destroy:async()=>{}})
   for(const settings of [{clientFactory:custom},{maxOrigins:1},{bodyTimeout:1000},{}]){
    const dispatcher=new Env(settings)
    if(!Object.keys(settings).length)dispatcher.on('connect',()=>{})
    try{
     const spy=f.api.legacyTransport(async(_,opts)=>{assert.ok(opts.dispatcher===dispatcher);return new Response('ok')})
     assert.equal(await (await spy(baseURL,{dispatcher})).text(),'ok')
    }finally{await dispatcher.destroy()}
   }
  }
  globalThis.fetch=(url,opts)=>{
   assert.equal(String(url),target+'/v1/responses')
   attempts++
   return native(url,opts)
  }
  f.api.config.providers.demo.baseURL=baseURL+'/v1'
  const client=await f.api.connect('demo')
  const {request}=f.api.connections.get(client)
  const call=()=>request(target+'/v1/responses',{method:'POST',body:'{}',redirect:'error',signal:AbortSignal.timeout(2500)})
  if(kind==='fixed')process.env.NO_PROXY=''
  if(kind==='fixed-proxy')process.env.NO_PROXY=ip
  if(['direct','https-only','fixed','explicit-bypass'].includes(kind))assert.equal(await (await call()).text(),'synthetic')
  else if(kind==='changed'){
   process.env.NO_PROXY=ip
   assert.equal(await (await call()).text(),'synthetic')
   process.env.NO_PROXY=''
   await assert.rejects(call(),e=>e.name!=='TimeoutError')
  }else if(kind==='custom'){
   const {Agent,setGlobalDispatcher}=await import('undici')
   const agent=new Agent({allowH2:false})
   try{
    setGlobalDispatcher(agent)
    assert.equal(await (await call()).text(),'synthetic')
   }finally{await agent.destroy()}
  }else if(kind==='407')await assert.rejects(call(),e=>e.status===407&&!e.transient)
  else await assert.rejects(call(),e=>e.name!=='TimeoutError')
  assert.equal(attempts,kind==='changed'?2:1)
 }finally{globalThis.fetch=native;f.close()}
}else test('Legacy provider proxy CONNECT stays within one attempt, preserving Node routing and explicit dispatchers',{timeout:45000},async t=>{
 if(!process.allowedNodeEnvironmentFlags.has('--use-env-proxy'))return t.skip('Node has no built-in environment proxy')
 const sockets=new Set()
 const origin=createServer((req,res)=>{counts.origin++;req.resume();res.end('synthetic')})
 origin.on('connect',(_,socket)=>{counts.foreign++;socket.end('HTTP/1.1 407 Denied\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')})
 const proxy=createServer((req,res)=>{counts.forward++;res.writeHead(407);res.end()})
 let counts,kind
 for(const server of [origin,proxy])server.on('connection',socket=>{
  sockets.add(socket)
  socket.on('error',()=>{})
  socket.once('close',()=>sockets.delete(socket))
 })
 t.after(()=>{
  for(const socket of sockets)socket.destroy()
  origin.close();proxy.close()
 })
 const base=await listen(origin),route=await listen(proxy)
 proxy.on('connect',(req,socket)=>{
  counts.connect++
  if(req.url!==new URL(base).host)counts.foreign++
  if(kind.endsWith('-auth')){
   const expected=kind==='added-auth'?undefined:'Basic '+Buffer.from(synthetic('first')).toString('base64')
   if(req.headers['proxy-authorization']!==expected)counts.foreign++
  }
  // Bound the negative control on Node versions that reconnect internally.
  if(counts.connect>=8)proxy.close()
  if(!['407','custom-start'].includes(kind)&&counts.connect<4)return socket.destroy()
  socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
 })
 const run=async(name,expect,flags=['--use-env-proxy'],extra={})=>{
  counts={origin:0,connect:0,forward:0,foreign:0}
  kind=expect
  const env={HTTP_PROXY:route,HTTPS_PROXY:route,NO_PROXY:'',...extra}
  for(const k of ['PATH','SystemRoot','WINDIR','TEMP','TMP','TMPDIR','ComSpec','PATHEXT'])if(process.env[k])env[k]=process.env[k]
  const child=spawn(process.execPath,[...flags,fileURLToPath(import.meta.url),'--proxy-child',kind,base,route],{env,windowsHide:true,stdio:'ignore'})
  const timer=setTimeout(()=>child.kill(),6000)
  const [code]=await once(child,'exit').finally(()=>clearTimeout(timer))
  assert.equal(code,0,name)
  assert.deepEqual(counts,{origin:Number(['direct','custom','changed','https-only','fixed','explicit-bypass'].includes(kind)),connect:Number(!['direct','custom','https-only','fixed','explicit-bypass'].includes(kind)),forward:0,foreign:0},name)
 }
 await run('proxy variables alone','direct',[])
 await run('explicit no proxy','direct',undefined,{NO_PROXY:ip})
 await run('disabled overrides environment','direct',['--no-use-env-proxy'],{NODE_USE_ENV_PROXY:'1'})
 await run('dispatcher changed after connect','custom')
 if(process.versions.undici?.startsWith('7.')){
  await run('programmatic bypass remains direct','explicit-bypass')
  if(process.versions.undici.split('.')[1]>=28)
   await run('the unused SOCKS route cannot disable HTTPS protection','mixed',undefined,{HTTP_PROXY:base.replace('http:','socks5:')})
  await run('mixed wildcard does not bypass','drop',undefined,{NO_PROXY:'none,*'})
  await run('legacy bare wildcard suffix','direct',undefined,{NO_PROXY:'*.127.0.0.1'})
 }
 for(const kind of ['original-auth','removed-auth','changed-auth','added-auth']){
  const original=kind==='added-auth'?route:proxyWith(route,'first')
  await run(kind,kind,undefined,{HTTP_PROXY:original,HTTPS_PROXY:original})
 }
 await run('removed before import keeps startup proxy','before-remove')
 await run('replacement before import keeps startup proxy','before-replace')
 if(typeof http.setGlobalProxyFromEnv==='function'){
  await run('custom proxy installed before import','custom-start',undefined,{HTTP_PROXY:base,HTTPS_PROXY:base})
  await run('custom HTTPS proxy keeps explicit bypass','https-only')
  await run('explicit NO_PROXY stays fixed after the environment changes','fixed')
  await run('environment changes cannot bypass a fixed proxy','fixed-proxy')
 }
 await run('one fetch, one failed handshake','drop')
 await run('option from NODE_OPTIONS','drop',[],{NODE_OPTIONS:'--use-env-proxy'})
 await run('NO_PROXY updated during client lifetime','changed')
 await run('proxy authentication rejected','407')
})
