import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {ptyFixture,until} from './pty-fixture.mjs'
import {eventFrames} from '../demo/official-cli.mjs'

// Feed a message to the actual terminal before the model's first response.
// The next simulated request reveals if it arrived before the first answer.
for(const started of [false,true])test(started?
 '原生 PTY 在命令已启动时插话，下一次请求同时保留命令回执和用户消息':
 '原生 PTY 在第一轮响应未完成时插话，跳过旧工具并在下个请求收到新的用户消息',{timeout:29000},async t=>{
 const ready=Promise.withResolvers()
 const message='请改用第二个方案'
 const task='Perform a simple local check.'
 const id='call_'+randomUUID()
 const cmd=started?'touch started.txt && sleep 3 && printf NATIVE_STEER_OK | tee finished.txt':'printf NATIVE_STEER_OK > stale-request.txt'
 const command={type:'custom_tool_call',id:'ctc_'+randomUUID(),name:'exec',namespace:'functions',
  status:'completed',call_id:id,input:'// @exec: {"yield_time_ms": 8500}\ntext(await tools.exec_command('+JSON.stringify({cmd,yield_time_ms:6500})+'))'}
 const calls=[]
 let waitId
 const f=await ptyFixture(t,false,async(n,answer,body)=>{
  const rows=body.input.map(x=>({type:x.role??x.type,
    target:x.role==='user'&&JSON.stringify(x.content).includes(message)||undefined,
    result:(x.call_id===id&&x.type==='custom_tool_call_output'||waitId&&x.call_id===waitId&&x.type==='function_call_output')?
     JSON.stringify(x.output).slice(0,800):undefined}))
  calls.push(rows)
  if(n===1){await ready.promise;return answer('',command)}
  // Native steering may yield an active command early, even if the
  // original tool requested a much longer yield_time_ms.
  const cell=n===2&&/Script running with cell ID ([\w-]+)/.exec(rows.find(r=>r.result)?.result??'')
  if(cell){
   waitId='call_'+randomUUID()
   return eventFrames({type:'function_call',name:'wait',id:'fc_'+randomUUID(),status:'completed',call_id:waitId,
    arguments:JSON.stringify({cell_id:cell[1],yield_time_ms:6000})},body.model)
  }
  return answer('FINISHED_'+n)
 })
 const r=f.api.submitDesk({provider:'fixture',access:'exec',task})
 f.track(r.id)
 const {page}=await f.open('原生插话')
 const post=(route,body)=>page.evaluate(async({route,body})=>{
  const res=await fetch('./'+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  return {status:res.status,body:await res.json()}
 },{route,body})
 const rows=page.locator('#xterm .xterm-rows')
 try{
  await page.click('#content [data-do=confirm]')
  await page.click('#submit')
  await until(()=>calls.length===1)
  const pid=f.pid(),owner=randomUUID()
  let sent
  if(started){
   await page.locator('#composer.cli #message').waitFor({state:'visible',timeout:4500})
   assert.equal(await page.locator('#console').isVisible(),true)
   await page.fill('#message',message)
   await page.locator('#send').filter({hasText:'立即补充'}).waitFor()
   ready.resolve()
   await until(()=>fs.existsSync(path.join(f.work,'started.txt')),6000,'CLI 没有启动测试命令')
   assert.equal(fs.existsSync(path.join(f.work,'finished.txt')),false)
   const pending=page.waitForResponse(r=>r.url()===f.base+'draft')
   await page.press('#message','Enter')
   const response=await pending
   sent=response.request().postDataJSON()
   assert.equal(sent.steer_now,true)
   assert.equal(response.status(),200,await response.text())
   assert.equal((await response.json()).state,'claimed')
  }else{
   const lease=await post('control',{id:r.id,owner,op:'acquire'})
   assert.equal(lease.status,200)
   const scope={id:r.id,owner,generation:lease.body.generation}
   const keys=await post('keys',{...scope,input:'\x1b[200~'+message+'\x1b[201~\r'})
   assert.equal(keys.status,200)
   await rows.filter({hasText:message}).waitFor({timeout:3600})
   await delay(350)
   assert.equal(f.record().status,'running')
   assert.equal(calls.length,1)
   assert.equal((await post('control',{...scope,op:'release'})).status,200)
  }
  ready.resolve()
  await until(()=>calls.length>1||['failed','interrupted'].includes(f.record().status),10000)
  await until(()=>f.record().status==='answered'||['failed','interrupted'].includes(f.record().status),8500)
  await delay(500)
  assert.equal(f.pid(),pid)
  assert.equal(f.record().status,'answered')
  assert.equal(calls.length,waitId?3:2)
  assert.equal(fs.existsSync(path.join(f.work,'stale-request.txt')),false)
  if(started){
   assert.equal((await post('draft',sent)).body.state,'accepted')
   assert.deepEqual(f.api.messages(r.id),[])
   assert.equal(fs.readFileSync(path.join(f.work,'finished.txt'),'utf8'),'NATIVE_STEER_OK')
   assert.equal(f.record().result.evidence.filter(e=>e.tool==='run'&&e.state==='finished'&&e.code===0).length,1)
  }
  assert.equal(calls[1].some(x=>x.result),started)
  assert.equal(calls.at(-1).some(x=>x.result?.includes('NATIVE_STEER_OK')),started)
  assert.equal(calls[1].filter(x=>x.target).length,1)
  assert.deepEqual(f.errors,[])
 }finally{
  ready.resolve()
  const state=f.record()
  t.diagnostic('result '+JSON.stringify({status:state.status,reply:state.reply,activity:state.activity.slice(-5),error:state.error,
   errors:f.errors,calls:calls.map(c=>c.slice(-8))}))
 }
})
