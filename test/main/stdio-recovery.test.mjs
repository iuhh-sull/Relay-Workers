import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import {once} from 'node:events'
import {createInterface} from 'node:readline'
import {randomUUID} from 'node:crypto'
import {sandbox,until,desk} from '../demo/helpers.mjs'

test('正式主端 stdio 对单行错误、超限、参数脱敏和版本冲突逐项返回，后续请求可用',{timeout:90000},async t=>{
 const ctx=sandbox(t)
 ctx.env.RELAY_MCP_PROFILE='full'
 fs.mkdirSync(path.join(ctx.root,'CodexWorkersV2'),{recursive:true})
 fs.copyFileSync('test/fixtures/profiles.json',path.join(ctx.root,'CodexWorkersV2','profiles.json'))
 const {post,server}=await desk(t,ctx,false)
 const child=spawn(process.execPath,[server],{cwd:ctx.root,env:ctx.env,stdio:['pipe','pipe','pipe']})
 const done=once(child,'close')
 t.after(async()=>{
  if(child.stdin.writable)child.stdin.end()
  const timer=setTimeout(()=>child.kill(),5000)
  try{await done}finally{clearTimeout(timer)}
 })
 const wire=[]
 let log=''
 child.stderr.on('data',b=>{log+=String(b)})
 createInterface({input:child.stdout}).on('line',line=>wire.push(JSON.parse(line)))
 let seq=0
 const send=async(method,params,timeout)=>{
  const id=++seq
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')
  const reply=await until(()=>wire.find(x=>x.id===id),timeout)
  assert.ok(reply.result,JSON.stringify(reply.error))
  return reply.result
 }
 const call=async(name,args={},error=false,timeout)=>{
  const result=await send('tools/call',{name,arguments:args},timeout)
  assert.equal(!!result.isError,error,result.content?.[0]?.text?.slice(0,120))
  return JSON.parse(result.content[0].text)
 }
 await send('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'standalone-test',version:'1.0'}})
 child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\nnot-json\n'+'x'.repeat(8388615)+'\n')
 assert.equal((await send('tools/list',{})).tools.length,40)
 assert.ok(wire.some(x=>x.error?.message==='message_too_large'))
 const invalid=await call('worker_wait',{seconds:86,misspelled:'sensitive-value'},true)
 assert.deepEqual(new Set(invalid.issues.map(x=>x.path)),new Set(['seconds','job_id','$']))
 assert.match(invalid.message,/85/)
 assert.match(invalid.message,/misspelled/)
 const failed=await call('worker_spawn',{task:'sensitive-value',role:'sensitive-value',provider:'xingchi',
  approved_providers:['xingchi'],classification:'sensitive-value'},true)
 assert.ok(failed.issues.some(x=>x.path==='classification'&&x.values.includes('public')))
 assert.ok(failed.roles.includes('general'))
 assert.ok(failed.providers[0].default_model)
 const {id}=await post('new',{task:'public test',provider:'xingchi',role:'general',access:'text'})
 const q={job_id:id},before=await call('worker_status',q)
 for(const expected_version of [undefined,0]){
  const r=await call('worker_enqueue',{...q,message:'sensitive-value',expected_version,operation_id:randomUUID()},true)
  assert.equal(r.code,'VERSION')
  assert.equal(r.current_event,before.event)
  assert.equal(r.status,before.status)
  assert.ok(r.retry_hint)
 }
 assert.equal((await call('worker_status',q)).event,before.event)
 const entry=await call('worker_enqueue',{job_id:id,message:'test queue',expectedVersion:before.event,operationId:randomUUID()})
 assert.ok(entry.message_id)
 const wrong=await call('worker_enqueue',{job_id:id,message:'test queue',operationId:'one',operation_id:'another',expectedVersion:0},true)
 assert.match(wrong.message,/冲突/)
 const unknown=await call('worker_health',{provider:'unknown-local-site'},true)
 assert.ok(unknown.available_providers.includes('xingchi'))
 assert.doesNotMatch(JSON.stringify(unknown),/https:|unknown-local-site/)
 // A cold sandbox check can include wslpath (10s), info (30s), diagnostics (8s) and close (2s).
 const report=await call('worker_health',{},false,55000)
 assert.deepEqual(report.providers,[])
 if(process.platform==='darwin')assert.equal(report.sandbox.distro_error,'macos_vm_required')
 else if(process.platform!=='win32'&&process.platform!=='linux')assert.equal(report.sandbox.distro_error,'platform_unsupported')
 assert.doesNotMatch(JSON.stringify(wire)+log,/sensitive-value/)
 await post('cancel',{id})
 child.stdin.end()
 assert.equal((await done)[0],0)
})
