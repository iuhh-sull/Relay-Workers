import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import {ptyFixture,until} from './pty-fixture.mjs'

test('工作台仅自动接续用户指定的一条消息，队列可撤回，休眠后发送一次即唤醒',{timeout:35000},async t=>{
 const first=Promise.withResolvers()
 // Keep the actual idle transition, wake procedure and CLI. Shorten only the timer.
 const idle={name:'short-idle',setup(b){
  b.onLoad({filter:/\/src\/context\/continuity\.ts$/},args=>({loader:'ts',
   contents:fs.readFileSync(args.path,'utf8').replace('idle_minutes*60000','1200')}))
 }}
 const f=await ptyFixture(t,false,async(n,answer)=>{
  if(n===1)await first.promise
  return answer('REPLY_NO_'+n)
 },[idle],2)
 const {page}=await f.open('答复后发送')
 const post=(route,q)=>page.evaluate(async({route,q})=>{
  const result=await fetch(route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(q)})
  return result.json()
 },{route,q})
 const queue=(payload)=>post('action',{job_id:f.id,operation_id:randomUUID(),expected_version:f.record().event,...payload})
 const lookup=operation_id=>post('action',{action:'local_message_receipt',job_id:f.id,operation_id})
 const draft=async(text,label)=>{
  await page.fill('#message',text)
  const button=page.locator('#send:visible, #afterReply:visible').filter({hasText:label})
  await button.waitFor()
  const pending=page.waitForResponse(r=>r.url()===f.base+'draft')
  await button.click()
  const response=await pending
  assert.ok(response.ok(),await response.text())
  return {receipt:await response.json(),params:response.request().postDataJSON()}
 }
 try{
  await page.click('#content [data-do=confirm]')
  await page.click('#submit')
  await until(()=>f.requests.length===1)
  await page.click('#tabs [data-arg=chat]')
  const original=f.pid()
  const withdrawn=await draft('这条不发','答复后发送')
  assert.equal(withdrawn.receipt.state,'queued')
  assert.equal(withdrawn.receipt.delivered,false)
  await page.click('#queueCount')
  await page.locator('#queue').filter({hasText:'答复后自动发送'}).waitFor()
  await page.click('#queue [data-do=remove]')
  await page.click('#submit')
  await until(()=>!f.api.messages(f.id).length)
  assert.equal((await post('draft',withdrawn.params)).state,'removed')
  await page.selectOption('#language','en')
  const scheduled=await draft('继续核对第二步','Send after reply')
  assert.equal(scheduled.params.after_reply,true)
  assert.equal(scheduled.receipt.delivered,false)
  const manual=await queue({action:'worker_enqueue',message:'保留的 MCP 草稿'})
  assert.equal(manual.state,'queued')
  assert.equal((await post('draft',scheduled.params)).message_id,scheduled.receipt.message_id)
  assert.equal(f.requests.length,1)
  first.resolve()
  await until(()=>f.record().reply===2,9000,'第二条未自动到达')
  assert.equal(f.pid(),original)
  assert.equal(f.requests[1],scheduled.params.text)
  assert.equal((await lookup(scheduled.params.operation_id)).state,'accepted')
  assert.equal((await lookup(manual.operation_id)).state,'queued')
  assert.deepEqual(f.api.messages(f.id).map(m=>m.id),[manual.message_id])
  await queue({action:'worker_queue',op:'remove',message_id:manual.message_id})
  await until(()=>f.record().status==='sleeping',7000,'终端未进入空闲休眠')
  await page.locator('#send').filter({hasText:'Wake and send'}).waitFor()
  const wake=await draft('唤醒并检查结果','Wake and send')
  assert.equal(wake.params.messageId,undefined)
  await until(()=>f.record().reply===3,9000,'未在原任务中接续')
  assert.notEqual(f.pid(2),original)
  assert.equal((await lookup(wake.params.operation_id)).state,'accepted')
  assert.ok(f.requests[2].includes(wake.params.text))
  assert.equal(f.requests.length,3)
  assert.deepEqual(f.api.messages(f.id),[])
  assert.deepEqual(f.errors,[])
 }catch(error){
  t.diagnostic(JSON.stringify({status:f.record().status,errors:f.errors,activity:f.record().activity.slice(-4),
   button:await page.innerText('#send'),notice:await page.innerText('#notice'),queue:f.api.messages(f.id),requests:f.requests.length}))
  throw error
 }finally{first.resolve()}
})
