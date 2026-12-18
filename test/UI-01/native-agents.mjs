import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {ptyFixture,until} from './pty-fixture.mjs'

function collaboration(name,args){
 return {type:'function_call',id:'fc_'+randomUUID(),call_id:'call_'+randomUUID(),namespace:'collaboration',name,
  arguments:JSON.stringify(args),status:'completed'}
}
function respond(output){
 const done={id:'resp_'+randomUUID(),model:'gpt-6.3-astra',object:'response',created_at:1,status:'completed',output,
  usage:{input_tokens:12,output_tokens:5,total_tokens:17,cost_usd:0.001}}
 const events=[{type:'response.created',response:{...done,status:'in_progress',output:[]}}]
 for(const [output_index,item] of output.entries()){
  events.push({type:'response.output_item.added',output_index,item:{...item,status:'in_progress',arguments:''}},
   {type:'response.function_call_arguments.delta',item_id:item.id,output_index,delta:item.arguments},
   {type:'response.output_item.done',output_index,item})
 }
 events.push({type:'response.completed',response:done})
 return new Response(events.map((event,sequence_number)=>'event: '+event.type+'\ndata: '+JSON.stringify({...event,sequence_number})+'\n\n').join(''),
  {headers:{'content-type':'text/event-stream'}})
}

for(const seats of [2,1])test('CLI 原生分工共享站点并发和用量，工具与最终答复准确回到原线程 · '+seats+' 席',{timeout:35000},async t=>{
 const seen=new Map(),receipts={},trace=[],completed=[],started=[]
 let active=0,peak=0,escaped=false,observedSlots=0
 const f=await ptyFixture(t,false,async(n,answer,body)=>{
  if(/"_relay_permit"\s*:\s*"[a-f0-9]{32}"/.test(body.input.map(row=>row.input??row.arguments??'').join('\n')))escaped=true
  observedSlots=Math.max(observedSlots,f.api.scheduling(f.record()).provider_budget.occupied)
  const meta=JSON.parse(body.client_metadata['x-codex-turn-metadata'])
  const name=meta.agent_name,turn=(seen.get(name)??0)+1
  seen.set(name,turn)
  trace.push([name,turn])
  active++;peak=Math.max(active,peak)
  try{
   if(name==='/root'){
    if(turn===1)return respond(['a','b'].map(task_name=>collaboration('spawn_agent',{task_name,message:'打开 '+task_name+'.txt 并交回内容'})))
    const inputs=JSON.stringify(body.input.filter(row=>row.type==='agent_message'))
    if(turn<=5&&(!inputs.includes('RESULT-A')||!inputs.includes('RESULT-B')))
     return respond([collaboration('wait_agent',{timeout_ms:10000})])
    return answer(inputs.includes('RESULT-A')&&inputs.includes('RESULT-B')?'PARENT-REPLY':'MISSING-REPLY')
   }
   const suffix=name.slice(-1)
   if(turn===1){
    started.push(name)
    await delay(started.length===1?600:75)
    completed.push(name)
    return answer('',{type:'custom_tool_call',id:'ctc_'+randomUUID(),call_id:'call_'+randomUUID(),
     status:'completed',namespace:'functions',name:'exec',input:'text(await tools.mcp__box__read_file({path:"'+suffix+'.txt"}))'})
   }
   receipts[suffix]=JSON.stringify(body.input.findLast(x=>x.type==='custom_tool_call_output')?.output)
   return answer('RESULT-'+suffix.toUpperCase())
  }finally{active--}
 })
 fs.writeFileSync(path.join(f.api.state,'scheduler.json'),JSON.stringify({sites:{fixture:{concurrency:seats}}}))
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'agents-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 for(const suffix of ['a','b'])fs.writeFileSync(path.join(folder,suffix+'.txt'),'data-'+suffix)
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(s=>s.provider==='fixture')
 const compute={agents:{max_threads:2,max_depth:1,concurrency:3}}
 f.api.localWorkspace({op:'save',folder,provider:'fixture',bundle:'agents',mode:'auto',access:seats===2?'read':'exec',compute,destination,
  expected_version:0,operation_id:randomUUID()})
 const {job}=f.api.projectIntent({bundle:'agents',task:'派两个代理分别读取文件，等待两个结果，然后答复。',timeout:65})
 const files=f.api.inputs(job),r=f.api.create(randomUUID(),job,'fixture',files)
 f.track(r.id)
 assert.equal(f.api.requestAutoStart(r,files),true)
 try{await until(()=>['answered','interrupted','failed'].includes(f.record().status),24000)}
 finally{
  const record=f.record()
  t.diagnostic(JSON.stringify({trace,peak,started,completed,receipts,agents:record.context.agents,status:record.status,
   error:record.error,reasons:record.activity,pending:record.context.terminal?.pending}))
 }
 const record=f.record()
 assert.equal(record.status,'answered')
 assert.equal(record.result.answer,'PARENT-REPLY')
 assert.equal(record.reply,1)
 assert.equal(peak,seats)
 assert.equal(observedSlots,seats)
 assert.equal(escaped,false)
 assert.deepEqual(completed,seats===2?started.toReversed():started)
 assert.match(receipts.a,/data-a/)
 assert.match(receipts.b,/data-b/)
 assert.equal(record.context.agents.peak,seats)
 assert.equal(record.context.agents.active,0)
 assert.equal(record.context.agents.queued,0)
 assert.equal(record.context.agents.threads.length,2)
 for(const row of record.context.agents.threads){
  assert.equal(row.turns,2)
  assert.equal(row.status,'done')
  assert.equal(row.used,34)
 }
 assert.equal(record.meter.used,17*(trace.length+(record.meter.titles??0)))
 assert.equal(record.meter.turns,trace.length)
 assert.equal(f.api.scheduling(record).provider_budget.occupied,0)
})

test('取消父任务会关闭子代理传输并释放额外站点席位',{timeout:25000},async t=>{
 let started=0,aborted=0
 const f=await ptyFixture(t,false,async(n,answer,body)=>{
  const name=JSON.parse(body.client_metadata['x-codex-turn-metadata']).agent_name
  if(n===1)return respond(['a','b'].map(task_name=>collaboration('spawn_agent',{task_name,message:'并行检查'})))
  if(name==='/root')return respond([collaboration('wait_agent',{timeout_ms:10000})])
  throw Error('Unexpected child request')
 })
 const simulate=globalThis.ptySimulate
 globalThis.ptySimulate=async(url,init)=>{
  if(init.body){
   const body=JSON.parse(init.body)
   const raw=body.client_metadata?.['x-codex-turn-metadata']
   if(raw&&JSON.parse(raw).thread_source==='subagent'){
    started++
    try{await delay(15000,undefined,{signal:init.signal})}
    catch(error){if(init.signal.aborted)aborted++;throw error}
    throw Error('Expected cancellation')
   }
  }
  return simulate(url,init)
 }
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'agent-cancel-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'sample.txt'),'abc')
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(s=>s.provider==='fixture')
 const compute={agents:{max_threads:2,max_depth:1,concurrency:2}}
 f.api.localWorkspace({op:'save',folder,provider:'fixture',bundle:'agent-cancel',mode:'auto',access:'read',compute,destination,
  expected_version:0,operation_id:randomUUID()})
 const {job}=f.api.projectIntent({bundle:'agent-cancel',task:'派两个子任务。',timeout:55})
 const files=f.api.inputs(job),r=f.api.create(randomUUID(),job,'fixture',files)
 f.track(r.id)
 assert.equal(f.api.requestAutoStart(r,files),true)
 await until(()=>started===2,12000)
 assert.equal(f.api.scheduling(f.record()).provider_budget.occupied,2)
 f.api.requestStop(r.id,'cancel')
 await until(()=>aborted===2&&!f.record().pid,5000)
 const record=f.record()
 assert.equal(record.status,'cancelled')
 assert.equal(record.context.agents.active,0)
 assert.equal(record.context.agents.threads.filter(t=>t.status==='cancelled').length,2)
 assert.equal(f.api.scheduling(record).provider_budget.occupied,0)
})

test('子代理中断后立即续作，另一条流断线重试，两条回执各自归属且旧片段不回传',{timeout:35000},async t=>{
 const seen=new Map(),trace=[]
 let cancelled=0,stale=false
 const f=await ptyFixture(t,false,async(n,answer,body)=>{
  const name=JSON.parse(body.client_metadata['x-codex-turn-metadata']).agent_name
  const turn=(seen.get(name)??0)+1
  seen.set(name,turn)
  trace.push([name,turn])
  const history=JSON.stringify(body.input)
  if(history.includes('INCOMPLETE-PAYLOAD'))stale=true
  if(name==='/root'){
   if(turn===1)return respond(['a','b'].map(task_name=>collaboration('spawn_agent',{task_name,message:'检查子任务 '+task_name})))
   if(turn===2){
    await until(()=>seen.has('/root/a')&&seen.has('/root/b'),5000)
    return respond([collaboration('interrupt_agent',{target:'/root/a'})])
   }
   if(turn===3)return respond([collaboration('followup_task',{target:'/root/a',message:'继续 A 的新请求'})])
   const inputs=JSON.stringify(body.input.filter(row=>row.type==='agent_message'))
   if(inputs.includes('RESULT-A2')&&inputs.includes('RESULT-B2'))return answer('BOTH-OK')
   if(turn>=8)return answer('MISSING')
   return respond([collaboration('wait_agent',{timeout_ms:10000})])
  }
  if(turn===1){
   const marker=new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"INCOMPLETE-PAYLOAD"}\n\n')
   return new Response(new ReadableStream({
    start(controller){
     controller.enqueue(marker)
     if(name==='/root/b')controller.close()
    },
    cancel(){if(name==='/root/a')cancelled++}
   }),{headers:{'content-type':'text/event-stream'}})
  }
  return answer(name==='/root/a'?'RESULT-A2':'RESULT-B2')
 },[],1,undefined,{
  // Delay only the idle HTTP reader to simulate a busy worker. The PTY
  // thread can receive the follow-up before the old socket notices EOF.
  'client.py':source=>source.replace('replies.get(timeout=.15 if parallel else 10)','replies.get(timeout=2 if parallel else 10)')
 })
 fs.writeFileSync(path.join(f.api.state,'scheduler.json'),JSON.stringify({sites:{fixture:{concurrency:3}}}))
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'agent-stream-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'sample.txt'),'abc')
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(s=>s.provider==='fixture')
 const compute={agents:{max_threads:2,max_depth:1,concurrency:3}}
 f.api.localWorkspace({op:'save',folder,provider:'fixture',bundle:'agent-stream',mode:'auto',access:'read',compute,destination,
  expected_version:0,operation_id:randomUUID()})
 const {job}=f.api.projectIntent({bundle:'agent-stream',task:'两条任务并行，继续中断的子代理。',timeout:55})
 const files=f.api.inputs(job),r=f.api.create(randomUUID(),job,'fixture',files)
 f.track(r.id)
 assert.equal(f.api.requestAutoStart(r,files),true)
 try{
  await until(()=>['answered','interrupted','failed'].includes(f.record().status),24500)
  const done=f.record()
  assert.equal(done.status,'answered')
  assert.equal(done.result.answer,'BOTH-OK')
  assert.equal(cancelled,1)
  assert.equal(stale,false)
  assert.equal(seen.get('/root/a'),2)
  assert.equal(seen.get('/root/b'),2)
  assert.equal(done.meter.retries,1)
  assert.equal(done.context.agents.threads.length,2)
  assert.ok(done.context.agents.threads.every(x=>x.status==='done'&&x.used===17))
  assert.equal(done.context.agents.active,0)
  assert.equal(f.api.scheduling(done).provider_budget.occupied,0)
 }finally{
  const {status,context,error,activity}=f.record()
  t.diagnostic(JSON.stringify({trace,status,agents:context.agents,error,activity,cancelled,stale,errors:f.errors}))
 }
})

test('两层子代理暂停和继续，浏览器离线重开后保留同一终端、任务树与用量',{timeout:45000},async t=>{
 const latch=Promise.withResolvers(),trace=[]
 let nested=0
 t.after(()=>latch.resolve())
 const f=await ptyFixture(t,false,async(n,answer,body)=>{
  const name=JSON.parse(body.client_metadata['x-codex-turn-metadata']).agent_name
  trace.push(name)
  const turn=trace.filter(i=>i===name).length
  const inputs=JSON.stringify(body.input.filter(row=>row.type==='agent_message'))
  if(name==='/root/a/b'){
   nested++
   await latch.promise
   return answer('NESTED-OK')
  }
  if(turn===1)return respond([collaboration('spawn_agent',{task_name:name==='/root'?'a':'b',message:'继续递归核对'})])
  if(inputs.includes(name==='/root'?'CHILD-OK':'NESTED-OK'))return answer(name==='/root'?'PARENT-OK':'CHILD-OK')
  if(turn>=5)return answer('MISSING')
  return respond([collaboration('wait_agent',{timeout_ms:10000})])
 })
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'agents-pause-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'sample.txt'),'abc')
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(s=>s.provider==='fixture')
 const compute={agents:{max_threads:2,max_depth:2,concurrency:2}}
 f.api.localWorkspace({op:'save',folder,provider:'fixture',bundle:'agents-pause',mode:'auto',access:'read',compute,destination,
  expected_version:0,operation_id:randomUUID()})
 const {job}=f.api.projectIntent({bundle:'agents-pause',task:'派两个子任务，第二个从第一个发起。',timeout:60})
 const files=f.api.inputs(job),r=f.api.create(randomUUID(),job,'fixture',files)
 f.track(r.id)
 assert.equal(f.api.requestAutoStart(r,files),true)
 try{
  await until(()=>nested||f.record().status==='interrupted'||f.record().status==='failed',10000)
  assert.equal(nested,1)
  const pid=f.pid()
  const first=await f.open('暂停')
  const stats=first.page.locator('#insights .rwPhase')
  await stats.locator('strong').filter({hasText:'等待站点响应'}).waitFor({state:'attached'})
  assert.match(await stats.textContent(),/USD 0\.00\d/)
  assert.equal(await first.page.locator('#insights .agentTree li').count(),2)
  await first.page.click('#tabs [data-arg=terminal]')
  await until(()=>first.seen.sockets>0)
  await first.page.click('#pause')
  await until(()=>f.record().activity.some(s=>s.includes('已暂停新请求')))
  await first.context.setOffline(true)
  first.drop()
  await until(()=>first.seen.failed>0)
  await first.context.close()
  const count=trace.length
  latch.resolve()
  await until(()=>f.record().context.agents.active===0)
  assert.equal(f.record().status,'running')
  assert.equal(f.record().context.agents.threads.length,2)
  const second=await f.open('继续')
  await second.page.locator('#pause').filter({hasText:'继续'}).waitFor()
  assert.equal(trace.length,count)
  assert.equal(f.pid(),pid)
  await second.page.click('#pause')
  await until(()=>['answered','failed','interrupted'].includes(f.record().status),10000)
  const done=f.record()
  assert.equal(done.status,'answered')
  assert.equal(done.result.answer,'PARENT-OK')
  assert.equal(done.reply,1)
  assert.equal(nested,1)
  assert.equal(done.meter.used,17*(trace.length+(done.meter.titles??0)))
  assert.ok(done.context.agents.threads.every(a=>a.status==='done'))
  assert.equal(f.api.scheduling(done).provider_budget.occupied,0)
 }finally{
  latch.resolve()
  const {status,context,error,activity}=f.record()
  t.diagnostic(JSON.stringify({trace,status,agents:context.agents,error,activity,errors:f.errors}))
 }
})

// End to end from trusted worker_run admission to the native child shell.
// No terminal takeover, separate binary registration or user keystroke.
test('自动导入项目后，原生子代理可直接执行已选 Linux 工具，未选文件不进入副本',{timeout:35000},async t=>{
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'native-tool-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.mkdirSync(path.join(folder,'tools/bin'),{recursive:true})
 fs.copyFileSync('/usr/bin/true',path.join(folder,'tools/bin','smoke-bin'))
 fs.writeFileSync(path.join(folder,'tools/bin','smoke-test'),'#!/bin/sh\nsmoke-bin && test ! -e excluded.txt && echo LOCAL_CLI_PASS\n')
 fs.writeFileSync(path.join(folder,'excluded.txt'),'OUTSIDE_SCOPE')
 let childReceipt='',issued=false,complete=false,waits=0
 const f=await ptyFixture(t,false,async(n,answer,body)=>{
  const {agent_name}=JSON.parse(body.client_metadata['x-codex-turn-metadata'])
  if(agent_name==='/root'){
   if(!issued){
    issued=true
    return respond([collaboration('spawn_agent',{task_name:'builder',message:'Run the selected project tool.'})])
   }
   if(!complete&&waits++<4)return respond([collaboration('wait_agent',{timeout_ms:10000})])
   return answer('Project checked')
  }
  if(agent_name!=='/root/builder')throw Error('unexpected child')
  const receipt=body.input.findLast(x=>x.type==='custom_tool_call_output')
  if(!receipt)return answer('',{type:'custom_tool_call',id:'ctc_'+randomUUID(),call_id:'call_'+randomUUID(),
    status:'completed',namespace:'functions',name:'exec',input:'text(await tools.exec_command({cmd:"smoke-test"}))'})
  childReceipt=JSON.stringify(receipt.output)
  complete=true
  return answer('Builder done')
 })
 const run=f.api.prepareRun({folder,bundle:'project-tools',task:'Use the local CLI',timeout:70,
  selected_files:['tools/bin/smoke-test','tools/bin/smoke-bin'],compute:{agents:{max_threads:1}}})
 assert.equal(run.auto_start_requested,true)
 f.track(run.job_id)
 await until(()=>['answered','interrupted','failed'].includes(f.record().status),26000)
 const r=f.record()
 assert.equal(r.status,'answered',r.error||r.activity.join(' | '))
 assert.equal(r.context.appliedCompute.workspace_cli,true)
 assert.equal(r.context.appliedCompute.packages,false)
 assert.equal(r.context.agents.threads[0]?.status,'done')
 assert.equal(r.context.agents.active,0)
 assert.match(childReceipt,/LOCAL_CLI_PASS/)
 assert.equal(fs.existsSync(path.join(f.work,'excluded.txt')),false)
 assert.equal(fs.readFileSync(path.join(folder,'excluded.txt'),'utf8'),'OUTSIDE_SCOPE')
 assert.equal(f.api.scheduling(r).provider_budget.occupied,0)
 assert.deepEqual(f.errors,[])
})
