import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import {createServer} from 'node:http'
import {fixture} from '../qa/fixture.mjs'

const extra=`
 export {config} from './src/policy.ts';
 export {localSites} from './src/application/sites.ts';
 export {submitDesk} from './src/application/submissions.ts';
 export {advanceRoute} from './src/runtime/direct-route.ts';
 export {leaseProbe} from './src/orchestration/leases.ts';
 export {deskAction,describe} from './src/application/workbench.ts';
 export {loopbackTransport} from './src/transport/public-http.ts';
 export {publicEndpoint,loopbackEndpoint,endpointFor} from './src/config/endpoint.ts';
 export {destination} from './src/config/site-access.ts';
 export {activeIssue} from './src/permissions/active.ts';
 export {connect,currentDeskPort,catalog,health,metric} from './src/gateway.ts';
 export {interactiveRelay} from './src/relay.ts';
 export {runtime,recover} from './src/transport/retry.ts';
 export {Failure} from './src/limits.ts';
 export {closeWindows} from './src/transport/window.ts';
 export {shared} from './src/transport/circuit.ts';
 export {usageDetails} from './src/interfaces/usage.ts';
 export {preview} from './src/attend.ts';
`
async function setup(t){
 const fetch=globalThis.fetch
 const {api:a,close}=await fixture(extra)
 t.after(()=>{a.closeWindows();a.shared.close();close();globalThis.fetch=fetch})
 const hits=[]
 let respond=(_req,resp)=>{resp.end('{"data":[{"id":"tiny"}]}')}
 const server=createServer(async(req,res)=>{
  res.setHeader('content-type','application/json')
  const parts=[]
  for await(const chunk of req)parts.push(chunk)
  const body=Buffer.concat(parts).toString()
  hits.push({url:req.url,auth:req.headers.authorization,body})
  respond(req,res)
 })
 server.listen(0,'127.0.0.1');await once(server,'listening')
 const port=server.address().port,baseURL='http://127.0.0.1:'+port+'/v1'
 t.after(()=>{server.close();server.closeAllConnections()})
 globalThis.fetch=(url,options)=>{
  if(new URL(url).origin!=='http://127.0.0.1:'+port)throw Error('仅限测试网关')
  return fetch(url,options)
 }
 const site=()=>a.localSites({op:'list'})
 const add=(q={})=>a.localSites({op:'register',provider:'mock',model:'tiny',baseURL,endpoint_scope:'loopback',
  upstream_gateway:true,auth_mode:'none',confirmed_local:true,operation_id:randomUUID(),expected_hash:site().registry_hash,...q})
 const job=(q={})=>a.create(randomUUID(),a.jobInput.parse({task:'local-gateway 示例',classification:'public',
  model:'tiny',provider:'mock',approved_providers:['mock'],...q}),'mock',new Map())
 const waits=[]
 let now=Date.now()
 a.runtime.now=()=>now
 a.runtime.random=()=>0
 a.runtime.sleep=async(ms,signal)=>{
  signal.throwIfAborted()
  if(waits.length>120)throw Error('等待次数异常')
  waits.push(ms);now+=ms
 }
 return {a,add,site,job,hits,baseURL,port,waits,answer:fn=>{respond=fn}}
}

test('本机网关只接受显式回环字面量和端口，保持公开 HTTPS 默认范围',async t=>{
 const {a}=await setup(t)
 for(const value of ['http://127.0.0.1:3425/v1','http://[::1]:3425/v1','http://127.0.0.1:80','http://[::1]:65535/api/x']){
  assert.equal(a.loopbackEndpoint(value+'/'),value)
  assert.equal(a.endpointFor(value,'loopback'),value)
  assert.throws(()=>a.publicEndpoint(value))
 }
 for(const value of ['http://localhost:3425/v1','http://127.0.0.1/v1','http://127.0.0.2:3425/v1','http://0.0.0.0:3425/v1',
  'http://127.1:3425','http://127.0.0.1:0','http://127.0.0.1:65536','http://192.168.1.10:3425/v1',
  'http://169.254.169.254:80/v1','https://api.example.org/v1','https://127.0.0.1:3425','http://[::ffff:127.0.0.1]:3425',
  'http://[fe80::1]:12','http://10.0.0.2:699','http://172.16.0.4:65535','http://user@127.0.0.1:3425',
  ...['/v1/responses/','/models','/chat/completions','/a/../b','/%2e%2e','/v1?a=0','/#x','/space here','/v1\n',
   '/sk-'+'X'.repeat(40)].map(s=>'http://127.0.0.1:3425'+s)])
  assert.throws(()=>a.loopbackEndpoint(value),value)
 for(const value of ['https://127.0.0.1:3425/v1','https://[::1]:3425/v1','https://10.0.0.2:699'])assert.throws(()=>a.publicEndpoint(value))
})

test('回环传输拒绝其他路径、工作台自环及重定向，登记不发请求',async t=>{
 const {a,baseURL,port,add,hits,answer}=await setup(t)
 add()
 assert.equal(hits.length,0)
 const send=a.loopbackTransport(baseURL,a.currentDeskPort)
 await assert.rejects(send(baseURL+'/admin'),/未授权/)
 const client=await a.connect('mock')
 fs.writeFileSync(path.join(a.state,'desk.json'),JSON.stringify({port}))
 await assert.rejects(send(baseURL+'/models'),/工作台/)
 await assert.rejects(a.catalog(client))
 assert.equal(hits.length,0)
 fs.unlinkSync(path.join(a.state,'desk.json'))
 for(const to of ['https://example.invalid/models','http://192.168.0.1:3333/v1','/v1/other']){
  answer((req,res)=>{res.writeHead(302,{location:to});res.end()})
  const check=await a.health('mock')
  assert.equal(check.ok,false)
  assert.match(check.error,/重定向/)
 }
 assert.equal(hits.length,3)
 assert.equal(a.shared.inspect('mock','tiny',a.runtime.now()).site,null)
})

test('IPv6 回环网关在显式端口和非默认基础路径返回模型目录',async t=>{
 const native=globalThis.fetch
 const {a,add}=await setup(t)
 const paths=[]
 const v6=createServer((req,res)=>{
  paths.push(req.url)
  res.writeHead(200,{'content-type':'application/json'})
  res.end('{"data":[{"id":"v6-tiny"}]}')
 })
 t.after(()=>{v6.close();v6.closeAllConnections()})
 v6.listen(0,'::1')
 try{await once(v6,'listening')}catch(error){
  if(['EAFNOSUPPORT','EADDRNOTAVAIL'].includes(error.code))return t.skip('当前环境没有 IPv6 回环')
  throw error
 }
 const baseURL='http://[::1]:'+v6.address().port+'/proxy/v1'
 globalThis.fetch=(url,init)=>{
  assert.equal(String(url),baseURL+'/models')
  return native(url,init)
 }
 add({baseURL})
 assert.deepEqual(paths,[])
 const result=await a.health('mock')
 assert.equal(result.ok,true,result.error)
 assert.equal(result.models[0].id,'v6-tiny')
 assert.deepEqual(paths,['/proxy/v1/models'])
})

test('不兼容的 Responses 接口给出可操作提示，已计费的 Chat 回答不重复发送',async t=>{
 const {a,add,answer,job,hits}=await setup(t)
 add()
 const client=await a.connect('mock')
 const chat={object:'chat.completion',choices:[{message:{content:'example-message'}}],usage:{total_tokens:43}}
 for(const [status,contentType,payload] of [
  [404,'application/json','{"error":{"message":"not found"}}'],
  [200,'application/json',JSON.stringify(chat)],
  [200,'text/event-stream','data: '+JSON.stringify({...chat,object:'chat.completion.chunk'})+'\n\ndata: [DONE]\n\n']
 ]){
  const record=job()
  const relay=a.interactiveRelay(record,client,new AbortController().signal)
  answer((req,res)=>{res.writeHead(status,{'content-type':contentType});res.end(payload)})
  const body=Buffer.from(JSON.stringify({model:'tiny',store:false,stream:true,input:[{role:'user',content:'示例'}]})).toString('base64')
  await assert.rejects(relay({headers:{},body}),error=>{
   assert.match(error.message,/\/v1\/responses/)
   assert.doesNotMatch(error.message,/example-message/)
   return true
  })
  assert.equal(record.meter.attempts,1)
  if(status===200)assert.equal(record.meter.used,43)
 }
 assert.equal(hits.length,3)
})

test('回环占位鉴权实测目录与 Responses SSE，工具和正文可含 local-gateway',async t=>{
 const {a,add,site,hits,answer,job}=await setup(t)
 const registered=add()
 const row=site().sites.find(s=>s.provider==='mock')
 assert.equal(row.credential_available,null)
 assert.equal(registered.auth_mode,'none')
 assert.equal(row.effective_continuity.retry_limit,1)
 const result=await a.deskAction({action:'local_site_catalog',provider:'mock',confirmed:true,expected_hash:site().registry_hash})
 assert.equal(result.ok,true,JSON.stringify(result))
 assert.equal(result.models[0].id,'tiny')
 const r=job()
 const client=await a.connect('mock')
 const body={model:'tiny',store:false,stream:true,input:[{role:'user',content:'local-gateway demo'}]}
 const completed={status:'completed',model:'tiny',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'local-gateway okay'}]}]}
 answer((req,res)=>{
  res.writeHead(200,{'content-type':'text/event-stream'})
  res.end('data: '+JSON.stringify({type:'response.completed',response:completed})+'\n\n')
 })
 const sent=await a.interactiveRelay(r,client,new AbortController().signal)({headers:{},body:Buffer.from(JSON.stringify(body)).toString('base64')})
 assert.equal(sent.code,200)
 assert.equal(r.summary,'local-gateway okay')
 assert.deepEqual(hits.map(h=>h.url),['/v1/models','/v1/responses'])
 assert.ok(hits.every(h=>h.auth==='Bearer local-gateway'))
 assert.match(hits[1].body,/local-gateway demo/)
 const usage=a.usageDetails(r)
 assert.equal(usage.endpoint_scope,'loopback')
 assert.equal(usage.upstream_gateway,true)
 assert.match(usage.usage_scope,/上游网关/)
 assert.match(a.preview(r),/经本机聚合网关转发/)
 const diagnostics=await a.deskAction({action:'worker_diagnostics',job_id:r.id})
 assert.equal(diagnostics.endpoint_scope,'loopback')
 assert.equal(diagnostics.upstream_gateway,true)
})

test('登记模式、旧指纹、退役槽位、策略变更与目标核对',async t=>{
 const {a,add,site,baseURL,hits,job}=await setup(t)
 assert.throws(()=>add({confirmed_local:undefined}),/确认/)
 assert.throws(()=>add({endpoint_scope:'public',baseURL:'https://example.org/v1'}),/凭据库/)
 const initial=add()
 const old=a.config.providers.mock,hash=a.destination(old)
 for(const variant of [{upstream_gateway:false},{strict_destination:true},{auth_mode:'vault'},{endpoint_scope:'public'},{baseURL:baseURL+'/alt'}])
  assert.notEqual(a.destination({...old,...variant}),hash)
 const profile=a.config.providers.demo
 assert.equal(a.destination(profile),createHash('sha256').update(JSON.stringify([profile.backend,profile.baseURL,profile.secret,false])).digest('hex'))
 const edit=add({op:'edit',auth_mode:'vault',strict_destination:true})
 assert.notEqual(initial.credential_name,edit.credential_name)
 assert.match(edit.credential_name,/^WORKER_MOCK_KEY_[A-F0-9]{16}$/)

 const changed=add({op:'edit',auth_mode:'vault',baseURL:baseURL+'/other'})
 assert.notEqual(changed.credential_name,edit.credential_name)
 const task=job()
 assert.throws(()=>add({op:'edit'}),/仍有活动/)
 a.config.providers.mock.upstream_gateway=false
 assert.match(a.activeIssue(task),/绑定/)
 assert.equal(hits.length,0)
 assert.equal(site().sites.find(x=>x.provider==='mock').auth_mode,'vault')
})

test('网关默认补试 1 次，站点与单任务可覆盖，模型冷却不影响另一模型',async t=>{
 const {a,add,site,hits,answer,job,waits}=await setup(t)
 add()
 const client=await a.connect('mock')
 answer((req,res)=>{res.writeHead(503);res.end('{"error":{"code":"unavailable"}}')})
 const ask=model=>client.responses.create({model,input:'demo',store:false})
 await assert.rejects(ask('tiny'))
 assert.equal(hits.length,2)
 assert.equal(job().context.configSnapshot.continuity.retry_limit,1)
 assert.equal(job({continuity:{retry_limit:0}}).context.configSnapshot.continuity.retry_limit,0)
 a.localSites({op:'save',provider:'mock',expected_hash:site().hash,operation_id:randomUUID(),policy:{continuity:{retry_limit:3}}})
 assert.equal(job().context.configSnapshot.continuity.retry_limit,3)
 assert.equal(job({continuity:{retry_limit:0}}).context.configSnapshot.continuity.retry_limit,0)
 const recover=(name,category)=>a.recover({id:'mock',model:name,signal:new AbortController().signal,retry:{retry_limit:0}},
  async()=>{if(category)throw new a.Failure(category,true,0,false,category==='rate'?429:0)})
 await assert.rejects(recover('tiny','rate'))
 const scope=a.shared.inspect('mock','tiny',a.runtime.now())
 assert.equal(scope.site,null)
 assert.equal(scope.model.phase,'cooldown')
 waits.length=0
 await recover('other')
 assert.equal(waits.length,0)
 for(let i=0;i<3;i++)await assert.rejects(recover('other','network'))
 assert.equal(a.shared.inspect('mock','tiny',a.runtime.now()).site.phase,'cooldown')
 await recover('third')
 assert.ok(waits.reduce((a,b)=>a+b,0)>=30000)
 assert.equal(hits.length,2)
 a.localSites({op:'save',provider:'mock',expected_hash:site().hash,operation_id:randomUUID(),policy:{continuity:{retry_limit:0}}})
 assert.equal((await a.health('mock')).ok,false)
 assert.equal(hits.length,3)
})

test('模拟 DPAPI 只读取本地网关专用槽位，回环占位不触发读取',async t=>{
 const {build}=await import('esbuild')
 const {pathToFileURL}=await import('node:url')
 const {testTemp}=await import('../temp.mjs')
 const tmp=testTemp('mock-vault-')
 const prior={...process.env}
 const names=[]
 t.after(()=>{
  for(const key of ['LOCALAPPDATA','APPDATA','HOME','TMPDIR','USERPROFILE'])if(prior[key])process.env[key]=prior[key];else delete process.env[key]
  delete globalThis.__relayVaultStub
  fs.rmSync(tmp,{recursive:true,force:true})
 })
 for(const key of ['LOCALAPPDATA','APPDATA','HOME','TMPDIR','USERPROFILE'])process.env[key]=tmp
 globalThis.__relayVaultStub=name=>{names.push(name);return 'synthetic-slot-value'}
 const outfile=path.join(tmp,'gateway.mjs')
 await build({stdin:{resolveDir:process.cwd(),contents:`
  export {connect} from './src/gateway.ts'
   export {shared} from './src/transport/circuit.ts'
   export {closeWindows} from './src/transport/window.ts'
  export {localSites} from './src/application/sites.ts'
  export {closeStorage} from './src/state.ts'`},
  outfile,platform:'node',format:'esm',bundle:true,packages:'external',
  plugins:[{name:'fake-vault',setup(b){b.onLoad({filter:/[\\/]src[\\/]gateway\.ts$/},args=>{
   const src=fs.readFileSync(args.path,'utf8')
   const start=src.indexOf('async function credential(name:string)')
   const end=src.indexOf('export function metric(',start)
   assert.ok(start>0&&end>start)
   return {contents:src.slice(0,start)+'async function credential(name:string){return globalThis.__relayVaultStub(name)}\n'+src.slice(end),loader:'ts'}
  })}}]})
 assert.match(fs.readFileSync(outfile,'utf8'),/__relayVaultStub/,'test credential adapter must be installed')
 fs.writeFileSync(path.join(tmp,'profiles.json'),JSON.stringify({providers:{},roles:{general:'test'}}))
 const api=await import(pathToFileURL(outfile))
 try{
  const register=(provider,port,auth_mode)=>api.localSites({op:'register',operation_id:randomUUID(),
   expected_hash:api.localSites({op:'list'}).registry_hash,provider,model:'tiny',baseURL:'http://127.0.0.1:'+port+'/v1',
   auth_mode,endpoint_scope:'loopback',confirmed_local:true})
  register('plain',3425,'none')
  const vault=register('local-secure',3426,'vault')
  assert.equal((await api.connect('plain')).apiKey,'local-gateway')
  assert.deepEqual(names,[])
  assert.equal((await api.connect('local-secure')).apiKey,'synthetic-slot-value')
  assert.deepEqual(names,[vault.credential_name])
 }finally{api.closeWindows();api.shared.close();api.closeStorage()}
})

test('旧手动接力、未勾选、严格模式、聚合网关不自动切站，候选席位与目标变更实时核对',async t=>{
 const {a,add,site,hits}=await setup(t)
 const make=(provider,kind={})=>add({provider,endpoint_scope:'public',auth_mode:'vault',upstream_gateway:false,
   confirmed_local:undefined,baseURL:'https://'+provider+'.example.org/v1',...kind})
 make('first')
 make('strict',{strict_destination:true})
 make('second')
 make('third')
 add()
 const save=providers=>a.deskAction({action:'local_assistant_ceiling',op:'save',assistant_id:'default',expectedVersion:0,
  operationId:randomUUID(),policy:{max_access:'text',public_search:false,allow_whole_bundle:false,providers,default_fallback:true}})
 for(const choices of [['first'],['first','strict'],['first','mock'],null])
  await assert.rejects(save(choices),/2 至 8 个/)
 const task={task:'public',provider:'first',model:'tiny',fallback:true,auto_backups:['second']}
 for(const change of [{fallback:false},{provider:'strict'},{auto_backups:['strict']},{auto_backups:['mock']},
    {auto_backups:['second','second']},{auto_backups:['first']},{backup:'third'}])
  assert.throws(()=>a.submitDesk({...task,...change}))
 assert.equal((await save(['first','second','third'])).policy.default_fallback,true)
 const manual=a.submitDesk({...task,auto_backups:undefined,backup:'second'})
 assert.equal(a.advanceRoute(a.read(manual.id),new Set()),false)
 const {id}=a.submitDesk(task),r=a.read(id)
 const release=a.lease(id)
 try{
  r.status='running';r.pid=process.pid;a.persist(r)
  const original=a.config.providers.second
  a.config.providers.second={...original,manual_model:!original.manual_model}
  assert.equal(a.advanceRoute(r,new Set()),false)
  a.config.providers.second=original
  const hold=[a.leaseProbe('second'),a.leaseProbe('second')]
  try{
   assert.equal(a.advanceRoute(r,new Set()),false)
   assert.equal(a.read(id).provider,'first')
   assert.equal(a.store().db.prepare('SELECT pool FROM leases WHERE job=?').get(id).pool,'first')
  }finally{hold.forEach(fn=>fn())}
  assert.equal(a.advanceRoute(r,new Set()),true)
  assert.equal(a.read(id).provider,'second')
  assert.equal(a.store().db.prepare('SELECT pool FROM leases WHERE job=?').get(id).pool,'second')
  assert.equal(a.advanceRoute(r,new Set(['first'])),false)
  assert.ok(a.factsSince(id,0,'recovery').some(f=>f.data.reason==='approved_fallback'))
  assert.equal(hits.length,0)
 }finally{release()}
})
