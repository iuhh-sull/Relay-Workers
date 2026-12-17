import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {ptyFixture,until} from './pty-fixture.mjs'

test('保存并结束的任务可在工作台原编号接续，显式发送前不启动 CLI、不请求站点',{timeout:38000},async t=>{
 const run=cmd=>({type:'custom_tool_call',name:'exec',namespace:'functions',status:'completed',
  id:'ctc_'+randomUUID(),call_id:'call_'+randomUUID(),input:'text(await tools.exec_command('+JSON.stringify({cmd})+'))'})
 const read=run('cat input.txt result.txt')
 let receipt
 const f=await ptyFixture(t,false,async(n,answer,body)=>{
  if(n===1)return answer('',run('printf "SAVED_RESULT\\n" > result.txt'))
  if(n===3)return answer('',read)
  if(n===4)receipt=body.input.find(x=>x.type==='custom_tool_call_output'&&x.call_id===read.call_id)?.output
  return answer('REPLY_NO_'+n)
 },[],2)
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-reopen-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'input.txt'),'ORIGINAL_COPY\n')
 const provider='fixture',bundle='reopen-copy'
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(x=>x.provider===provider)
 f.api.localWorkspace({op:'save',provider,bundle,folder,access:'exec',mode:'auto',destination,
  expected_version:0,operation_id:randomUUID()})
 const {job}=f.api.projectIntent({bundle,task:'Create a result file',timeout:90,max_turns:2})
 const files=f.api.inputs(job),r=f.api.create(randomUUID(),job,provider,files)
 f.track(r.id)
 assert.equal(f.api.requestAutoStart(r,files),true)
 await until(()=>f.record().status==='answered',12000)
 const pid=f.pid(),{page}=await f.open('原任务接续')
 const post=(route,q)=>page.evaluate(async({route,q})=>{
  const res=await fetch(route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(q)})
  return {status:res.status,body:await res.json()}
 },{route,q})
 const detail=async()=>(await post('detail',{id:r.id})).body
 try{
  assert.equal((await detail()).can_reopen,false)
  assert.equal((await post('close',{id:r.id,expected_version:f.record().event})).status,200)
  const db=f.api.store().db
  const lease=()=>db.prepare('SELECT 1 FROM leases WHERE job=?').get(r.id)
  await until(()=>f.record().status==='completed'&&!lease())
  const limited=f.record()
  assert.equal(limited.context.restorable,false)
  const initial=await detail()
  assert.equal(initial.can_reopen,false)
  assert.deepEqual(initial.reopen_limits,['max_turns'])
  assert.equal(initial.reopen_blocked,'原任务轮数已用完')
  const q={action:'local_reopen',job_id:r.id,expected_version:limited.event,revision:limited.revision,operation_id:randomUUID()}
  assert.equal((await post('action',q)).status,400)
  assert.deepEqual(f.errors.splice(0),[['action',400]])
  await page.selectOption('#language','en')
  await page.locator('#banner').filter({hasText:'The task has reached its turn limit'}).waitFor()
  await page.click('#banner [data-do=processSettings]')
  const field=page.locator('#processSettings [name=max_turns]')
  assert.equal(await field.getAttribute('min'),String(limited.meter.turns+1))
  assert.equal(await page.locator('#processSettings input').count(),1)
  const form=(await post('action',{action:'local_process_settings',job_id:r.id,op:'get'})).body
  const settings={...q,operation_id:randomUUID(),action:'local_process_settings',op:'raise_limits',settings_token:form.settings_token}
  for(const limits of [{max_turns:2},{max_turns:0},{max_turns:8,timeout:600}]){
   assert.equal((await post('action',{...settings,limits})).status,400)
   assert.deepEqual(f.errors.splice(0),[['action',400]])
  }
  assert.equal(f.record().event,limited.event)
  await field.fill('8')
  await page.click('#submit')
  await until(()=>f.record().revision===limited.revision+1,4000,'未保存新的轮数上限')
  const saved=f.record()
  assert.deepEqual(saved.meter,limited.meter)
  assert.deepEqual(saved.job,{...limited.job,max_turns:8})
  assert.equal(saved.status,'completed')
  assert.equal(saved.context.deadline,limited.context.deadline)
  assert.equal(saved.context.restorable,false)
  assert.equal((await detail()).can_reopen,true)
  assert.equal(f.requests.length,2)
  await page.selectOption('#language','zh')
  q.expected_version=saved.event
  q.revision=saved.revision
  assert.equal((await post('action',{...q,expected_version:saved.event-1})).status,400)
  assert.deepEqual(f.errors.splice(0),[['action',400]])
  // Simulate a previous release's queued draft during shutdown. An uncertain
  // delivery must prevent a reopen, and no delivery may be acknowledged.
  const delivery=randomUUID()
  db.prepare("INSERT INTO deliveries VALUES(?,?,?,?,?,?,'uncertain')").run(delivery,r.id,randomUUID(),0,process.pid,saved.event)
  assert.equal((await detail()).can_reopen,false)
  assert.equal((await post('action',q)).status,400)
  assert.equal(f.record().event,saved.event)
  db.prepare('DELETE FROM deliveries WHERE id=?').run(delivery)
  assert.deepEqual(f.errors.splice(0),[['action',400]])
  // The Linux fixture reuses the same image folder. Remove generated files
  // so that the new terminal must use the sealed copy, not the old directory.
  for(const leaf of ['input.txt','result.txt'])fs.unlinkSync(path.join(f.work,leaf))
  fs.writeFileSync(path.join(folder,'input.txt'),'NEW_HOST_CONTENT\n')
  // The synthetic delivery was removed directly in the fixture, without an
  // SSE event. Reload to exercise reopening a previously saved session.
  await page.reload({waitUntil:'domcontentloaded'})
  await page.locator('[data-do=reopen]').waitFor()
  const response=page.waitForResponse(res=>res.url()===f.base+'action'&&res.request().postDataJSON().action==='local_reopen')
  await page.click('[data-do=reopen]')
  const result=await response,params=result.request().postDataJSON()
  assert.ok(result.ok(),await result.text())
  const reply=await result.json()
  assert.deepEqual(reply,{ok:true,job_id:r.id,operation_id:params.operation_id})
  assert.deepEqual(await post('action',params),{status:200,body:reply})
  const reopened=f.record()
  assert.equal(reopened.event,saved.event+1)
  assert.equal(reopened.status,'sleeping')
  assert.equal(reopened.context.restorable,true)
  assert.equal(reopened.context.deadline,saved.context.deadline)
  for(const key of ['id','reply','revision','generation','interactions','job','meter','staged','result'])
   assert.deepEqual(reopened[key],saved[key],key)
  assert.equal(f.api.readCheckpoint(r.id).reason,'reopen')
  assert.equal(lease(),undefined)
  assert.equal(f.pid(),pid)
  assert.equal(f.requests.length,2)
  await page.locator('#send').filter({hasText:'唤醒并发送'}).waitFor()
  await page.fill('#message','Read the saved input and result')
  await page.press('#message','Enter')
  await until(()=>f.record().reply===2,11000,'未在原任务中收到第二次答复')
  assert.notEqual(f.pid(2),pid)
  assert.equal(f.requests.length,4)
  assert.ok(receipt)
  assert.match(JSON.stringify(receipt),/ORIGINAL_COPY.*SAVED_RESULT/)
  assert.deepEqual(f.errors,[])
 }catch(error){
  const d=f.record()
  t.diagnostic(JSON.stringify({status:d.status,error:d.error,activity:d.activity.slice(-5),requests:f.requests.length,
   errors:f.errors,notice:await page.innerText('#notice'),banner:await page.innerText('#banner'),terminal:d.context.terminal,receipt}))
  throw error
 }
})
