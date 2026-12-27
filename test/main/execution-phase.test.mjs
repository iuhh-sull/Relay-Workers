import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {fixture} from '../qa/fixture.mjs'

const f=await fixture(`
 export {ExecutionSignals,executionPhase} from './src/runtime/execution-phase.js'
 export {attemptUsage,recordTiming} from './src/transport/timing.js'
 export {readEvents} from './src/transport/sse.js'
 export {usageDetails} from './src/interfaces/usage.js'
 export {closeWindows} from './src/transport/window.js'
 export {shared} from './src/transport/circuit.js'
 export {liveDetail,liveKey} from './src/application/live-detail.js'
`)
test.after(()=>{f.api.closeWindows();f.api.shared.close();f.close()})
const {ExecutionSignals,executionPhase,attemptUsage,recordTiming,readEvents,usageDetails,status,liveDetail,liveKey}=f.api
const out=await build({stdin:{contents:`
 export {executionPhase} from './frontend/components/execution-phase.ts'
 export {setLocale} from './frontend/components/i18n.ts'
`,resolveDir:process.cwd()},bundle:true,write:false,platform:'browser',format:'esm'})
const ui=await import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].contents).toString('base64'))

test('运行阶段来自实际事件，等待模型不会触发本机无响应。不同线程独立结束，确认和工具优先',async t=>{
 const r=f.make()
 assert.equal(status(r).execution_phase.kind,'approval')
 r.pid=process.pid
 r.status='running'
 r.context.terminal={}
 const current=()=>executionPhase(r)
 let now=1700000000000
 const trace=new ExecutionSignals(r,()=>now)
 t.after(()=>trace.close())
 assert.equal(current().kind,'starting')
 trace.queued=true
 assert.equal(current().kind,'queued')
 trace.queued=false
 const primary=trace.request()
 primary.signal('network')
 now+=300000
 trace.poll('data')
 assert.equal(current().signal_at,now-300000)
 assert.equal(current().unresponsive,undefined)
 const child=trace.request(),phases=[]
 const events=[{type:'response.created'},{type:'response.reasoning_summary_text.delta',delta:'omit-me'},
  {type:'response.output_text.delta',delta:'ok'},
  {type:'response.completed',response:{status:'completed',output:[
   {type:'message',role:'assistant',content:[{type:'output_text',text:'ok'}]}
  ]}}]
 await readEvents(new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')),{
  signal:AbortSignal.timeout(2000),now:()=>now,signalPhase:kind=>{
   child.signal(kind);phases.push(current().kind)
   assert.doesNotMatch(JSON.stringify(current()),/omit-me/)
  }})
 assert.deepEqual(phases,['stream','thinking','responding','stream'])
 child.finish()
 assert.equal(current().kind,'network')
 assert.equal(liveDetail(r,true,liveKey(r,true),r.event).fields.execution_phase.kind,'network')
 r.context.terminal.executing=1
 assert.equal(current().kind,'tools')
 r.context.approval={decision:'prompt'}
 assert.equal(current().kind,'approval')
 delete r.context.approval
 delete r.context.terminal.executing
 trace.poll('timeout')
 assert.equal(current().unresponsive,true)
 assert.equal(current().signal_at,now)
 trace.poll('data')
 assert.equal(current().unresponsive,undefined)
 primary.finish()
 trace.close()
 assert.equal(current().kind,'waiting')
})

test('币种各自累计，缺失、仅估算和真实零分开，任务页中英文显示相同回执',()=>{
 const r=f.make()
 r.status='running'
 r.context.tokens=100
 r.context.capacity=200
 assert.equal(executionPhase(r).total_tokens,undefined)
 for(const item of [{cost_usd:0.003},{cost:0,currency:'CNY'},{cost:0.005,currency:'USD'},
   {cost:1},{cost_usd:-1},{cost:'4',currency:'USD'},{cost:4,currency:'<x>'},{total_tokens:0}]){
  recordTiming(r,{kind:'responses',outcome:'complete',wait_ms:0,...attemptUsage(item,2)})
 }
 const v=executionPhase(r)
 assert.equal(v.total_tokens,0)
 assert.deepEqual(v.charges,[{amount:0.008,currency:'USD',receipts:2},{amount:0,currency:'CNY',receipts:1}])
 assert.deepEqual(usageDetails(r).billing.reported_charges,v.charges)
 const task={status:'running',model:'<model>',usage:r.meter,execution_phase:{...v,kind:'thinking',unresponsive:true}}
 const html=ui.executionPhase(task)
 assert.match(html,/模型推理中/)
 assert.match(html,/100 \/ 200/)
 assert.match(html,/USD 0.008 \(2 笔\)/)
 assert.match(html,/CNY 0 \(1 笔\)/)
 assert.doesNotMatch(html,/<model>/)
 assert.doesNotMatch(ui.executionPhase({...task,paused:true}),/模型推理中|可能停滞/)
 globalThis.document={documentElement:{}}
 try{
  ui.setLocale('en')
  const english=ui.executionPhase(task)
  assert.match(english,/Model reasoning/)
  assert.match(english,/poll timed out/)
  assert.match(english,/USD 0.008 \(2 receipts\)/)
  assert.doesNotMatch(english,/[\u4e00-\u9fff]/)
 }finally{ui.setLocale('zh');delete globalThis.document}
})

test('空闲任务仅排入待唤醒消息时显示提示，正文不进入阶段字段',()=>{
 const r=f.make()
 r.status='sleeping'
 r.context.restorable=true
 r.reply=1
 r.result={answer:'上一轮'}
 f.api.persist(r)
 assert.equal(executionPhase(f.api.read(r.id)).kind,undefined)
 f.api.enqueue(r.id,'PRIVATE-WAKE-MESSAGE')
 const next=f.api.read(r.id)
 assert.equal(next.status,'answered')
 assert.equal(status(next).execution_phase.kind,'waking')
 assert.doesNotMatch(JSON.stringify(executionPhase(next)),/PRIVATE|上一轮/)
 assert.match(ui.executionPhase({status:'answered',usage:r.meter,execution_phase:executionPhase(next)}),/等待唤醒/)
 assert.notEqual(executionPhase({...next,pid:process.pid}).kind,'waking')
 assert.notEqual(executionPhase({...next,result:{...next.result,partial:true}}).kind,'waking')
 f.api.clearMessages(r.id)
 assert.equal(executionPhase(f.api.read(r.id)).kind,undefined)
})

test('等待重试暴露有效时间，实际重试、执行与收取阶段不显示过期倒计时',()=>{
 const r=f.make()
 r.status='queued'
 assert.equal(executionPhase(r).kind,'queued')
 r.status='running'
 assert.equal(executionPhase(r).kind,'waiting')
 r.retry={attempt:2,reason:'PRIVATE',nextAt:1700000005000}
 const retry=executionPhase(r)
 assert.equal(retry.kind,'retry')
 assert.equal(retry.next_retry_at,r.retry.nextAt)
 assert.doesNotMatch(JSON.stringify(retry),/PRIVATE/)
 assert.match(ui.executionPhase({status:'running',usage:r.meter,execution_phase:retry}),/下次重试/)
 r.retry.cause='probe'
 assert.equal(executionPhase(r).kind,'retry')
 assert.equal(executionPhase(r).next_retry_at,undefined)
 delete r.retry.cause
 r.retry.nextAt=-1
 assert.equal(executionPhase(r).next_retry_at,undefined)
 r.retry.nextAt=1700000006000
 r.retry.in_flight=true
 assert.equal(executionPhase(r).kind,'network')
 assert.equal(executionPhase(r).next_retry_at,undefined)
 const active=new ExecutionSignals(r)
 try{
  const stream=active.request()
  stream.signal('retry')
  assert.equal(executionPhase(r).kind,'network')
  stream.signal('responding')
  assert.equal(executionPhase(r).kind,'responding')
 }finally{active.close()}
 delete r.retry
 r.summary='PRIVATE'
 r.context.agents={active:1}
 assert.equal(executionPhase(r).kind,'network')
 r.context.agents={queued:1}
 assert.equal(executionPhase(r).kind,'queued')
 delete r.context.agents
 assert.equal(status(r).execution_phase.kind,'collecting')
 assert.doesNotMatch(JSON.stringify(executionPhase(r)),/PRIVATE/)
 r.result={answer:'ready'}
 assert.notEqual(executionPhase(r).kind,'collecting')
})

test('重试只投影已知范围和原因，探测等待没有倒计时，恢复后不残留',()=>{
 const r=f.make()
 r.status='running'
 const render=()=>ui.executionPhase({status:r.status,usage:r.meter,execution_phase:executionPhase(r)})
 r.retry={attempt:1,nextAt:1700000000000,scope:'site',cause:'probe',reason:'PRIVATE',category:'PRIVATE'}
 assert.equal(executionPhase(r).retry_scope,'site')
 assert.equal(executionPhase(r).retry_cause,'probe')
 assert.match(render(),/站点.*探测/)
 assert.doesNotMatch(render(),/下次重试|PRIVATE/)
 globalThis.document={documentElement:{}}
 try{
  ui.setLocale('en')
  assert.match(render(),/Site.*probe/)
  assert.doesNotMatch(render(),/Next retry|PRIVATE/)
 }finally{ui.setLocale('zh');delete globalThis.document}
 for(const [scope,cause,label] of [['request','backoff',/请求.*退避/],['model','cooldown',/模型.*冷却/],
   ['site','window',/站点.*窗口/],['site','retry_after',/站点.*指定/]]){
  Object.assign(r.retry,{scope,cause})
  assert.match(render(),label)
  assert.match(render(),/下次重试/)
  assert.doesNotMatch(JSON.stringify(executionPhase(r)),/PRIVATE/)
 }
 r.retry.in_flight=true
 assert.equal(executionPhase(r).retry_scope,undefined)
 assert.equal(executionPhase(r).retry_cause,undefined)
 Object.assign(r.retry,{in_flight:false,scope:'PRIVATE',cause:'constructor'})
 assert.doesNotMatch(JSON.stringify(executionPhase(r)),/PRIVATE|constructor|retry_scope|retry_cause/)
 assert.match(render(),/等待站点恢复或解除限流/)
})
