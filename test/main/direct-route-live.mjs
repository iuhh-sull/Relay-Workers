import {test} from 'node:test'
import assert from 'node:assert/strict'
import {setTimeout as delay} from 'node:timers/promises'
import {randomUUID} from 'node:crypto'
import {load,eventFrames,message,syntheticCall} from '../demo/official-cli.mjs'

// Real official CLI, PTY, MCP and file changes. The two origins below are
// intercepted by the offline fixture. No credentials or external traffic.
test('本单明确授权后，503 仅切到勾选的直连站点，保留执行副本与同轮计数',{timeout:40000},async t=>{
 const cleanup=[],targets=[]
 const {api,requests}=await load({after:fn=>cleanup.push(fn)},'route-test',async(body,n,work,url)=>{
  targets.push(new URL(url).hostname)
  if(n===1)return eventFrames(syntheticCall('write_file',{path:'tiny.txt',text:'route-ok'}),body.model)
  if(n===2)return Response.json({error:{code:'unavailable'}},{status:503})
  if(n===3)return eventFrames(syntheticCall('read_file',{path:'tiny.txt'}),body.model)
  return eventFrames(message('done'),body.model)
 })
 const {id}=api.submitDesk({task:'创建并读取 tiny.txt',access:'write',provider:'xingchi',model:'gpt-6.3-astra',
   operation_id:randomUUID(),auto_backups:['keyruo'],fallback:true,continuity:{retry_limit:0},timeout:28,max_turns:3})
 const read=()=>api.read(id)
 const run=api.attend(id,new api.DeskSession(id,read().revision))
 try{
  for(let i=0;i<230&&!['answered','interrupted','failed'].includes(read().status);i++)await delay(75)
  const r=read()
  assert.equal(r.status,'answered',JSON.stringify([r.error,r.activity.slice(-8),targets]))
  assert.deepEqual(targets,['alpha.example.org','alpha.example.org','beta.example.org','beta.example.org'])
  assert.equal(r.provider,'keyruo')
  assert.equal(r.meter.turns,3)
  assert.equal(r.meter.retries,1)
  assert.equal(r.meter.tools,2)
  assert.deepEqual(requests[1],requests[2])
  const trace=r.timing.recent.filter(s=>s.kind==='responses')
  assert.deepEqual(trace.map(s=>s.provider),['xingchi','xingchi','keyruo','keyruo'])
  assert.deepEqual(trace.map(s=>!!s.switched),[false,false,true,false])
  assert.deepEqual(r.result.evidence.filter(e=>e.state==='finished').map(e=>e.tool),['write_file','read_file'])
  assert.ok(r.activity.some(line=>line.includes('按本单授权自动切站')))
  api.requestStop(id,'finish')
  await run
  assert.equal(read().status,'completed')
 }finally{
  try{
   if(!['completed','failed','cancelled'].includes(read().status))api.requestStop(id,'cancel')
   await run
  }finally{for(const f of cleanup)await f()}
 }
})

test('官方 CLI 通过本机 HTTP 聚合网关执行 Python，后续 503 只补试请求，不重跑工具',{timeout:38000},async t=>{
 const {createServer}=await import('node:http')
 const {once}=await import('node:events')
 const calls=[],cleanup=[],main=[]
 const server=createServer(async(req,res)=>{
  const parts=[]
  for await(const part of req)parts.push(part)
  calls.push([req.url,req.headers.authorization])
  if(req.url==='/v1/models'){
   res.writeHead(200,{'content-type':'application/json'})
   return res.end(JSON.stringify({object:'list',data:[{id:'gpt-6.3-astra',object:'model'}]}))
  }
  const wire=Buffer.concat(parts).toString()
  const body=JSON.parse(wire)
  const title=body.text?.format?.schema?.properties?.title
  if(!title)main.push(wire)
  if(!title&&main.length===2){
   res.writeHead(503,{'content-type':'application/json'})
   return res.end('{"error":{"code":"server_overloaded"}}')
  }
  const reply=title?message('{"title":"gateway"}'):main.length===1?syntheticCall('run',{command:'python3 -c "print(21*2)"',seconds:8}):message('local-gateway okay')
  res.writeHead(200,{'content-type':'text/event-stream'})
  res.end(await eventFrames(reply,body.model).text())
 })
 server.listen(0,'127.0.0.1')
 await once(server,'listening')
 t.after(()=>{server.close();server.closeAllConnections()})
 const origin='http://127.0.0.1:'+server.address().port
 const {api}=await load({after:fn=>cleanup.push(fn)},'loopback',undefined,origin)
 const {registry_hash}=api.localSites({op:'list'})
 api.localSites({op:'register',operation_id:randomUUID(),expected_hash:registry_hash,provider:'mock-a',
  model:'gpt-6.3-astra',baseURL:origin+'/v1',endpoint_scope:'loopback',auth_mode:'none',upstream_gateway:true,confirmed_local:true})
 const {id}=api.submitDesk({task:'local-gateway 使用 Python 计算',access:'exec',provider:'mock-a',operation_id:randomUUID(),timeout:25})
 const read=()=>api.read(id)
 const run=api.attend(id,new api.DeskSession(id,read().revision))
 try{
  for(let i=0;i<230&&!['answered','interrupted','failed'].includes(read().status);i++)await delay(75)
  const r=read()
  assert.equal(r.status,'answered',JSON.stringify([r.error,r.activity.slice(-6),calls]))
  assert.equal(main.length,3)
  assert.equal(main[1]===main[2],true,'重试须保留同一请求')
  assert.equal(calls.filter(([url])=>url==='/v1/models').length,1)
  assert.ok(calls.every(([url,auth])=>['/v1/models','/v1/responses'].includes(url)&&auth==='Bearer local-gateway'))
  assert.equal(r.provider,'mock-a')
  assert.equal(r.meter.turns,2)
  assert.equal(r.meter.retries,1)
  assert.deepEqual(r.timing.recent.filter(s=>s.kind==='responses').map(s=>[s.status,s.attempt]),[[200,1],[503,1],[200,2]])
  assert.equal(r.meter.tools,1)
  assert.equal(r.result.evidence.filter(e=>e.tool==='run'&&e.state==='finished').length,1)
  assert.equal(r.result.evidence.find(e=>e.tool==='run'&&e.state==='finished')?.stdout.trim(),'42')
  assert.equal(r.summary,'local-gateway okay')
  api.requestStop(id,'finish')
  await run
  assert.equal(read().status,'completed')
 }finally{
  try{
   if(!['completed','failed','cancelled'].includes(read().status))api.requestStop(id,'cancel')
   await run
  }finally{for(const f of cleanup)await f()}
 }
})
