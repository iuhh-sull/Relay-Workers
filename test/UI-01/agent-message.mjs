import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {ptyFixture,until} from './pty-fixture.mjs'
import {syntheticCall,assertDeniedReceipt} from '../demo/official-cli.mjs'

test('自动项目从主端插话、答复后追问和保存结束后原编号唤醒，拒绝快捷命令',{timeout:35000},async t=>{
 const response=Promise.withResolvers()
 const write=syntheticCall('write_file',{path:'base.txt',text:'unexpected write'})
 let denied
 const f=await ptyFixture(t,false,async(n,answer,body)=>{
  if(n===1)await response.promise
  if(n===8)return answer('',write)
  if(n===9)denied=body
  return answer('REPLY_NO_'+n)
 },[],2)
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-steer-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'base.txt'),'seed')
 const provider='fixture',bundle='agent-project'
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(x=>x.provider===provider)
 const save=(expected_version,access='exec',mode='auto')=>f.api.localWorkspace({
  op:'save',provider,bundle,folder,access,mode,destination,expected_version,operation_id:randomUUID()})
 save(0)
 const {job}=f.api.projectIntent({bundle,task:'Read the project',timeout:90})
 const files=f.api.inputs(job),r=f.api.create(randomUUID(),job,provider,files)
 f.track(r.id)
 const send=text=>f.api.followProject(r.id,text,randomUUID(),f.record().event)
 const pending=()=>f.api.messages(r.id)[0]
 try{
  assert.equal(f.api.requestAutoStart(r,files),true)
  await until(()=>f.requests.length===1)
  const pid=f.pid()
  await assert.rejects(send('/exit'),/普通文本/)
  const first=await send('先只看第一个文件')
  assert.equal(first.queued,true)
  await until(()=>pending()?.delivery_id,4200,'当前轮未插话')
  response.resolve()
  await until(()=>f.requests.length===2&&f.record().status==='answered'&&!pending(),7000)
  assert.equal(f.requests[1],'先只看第一个文件')
  assert.equal(f.pid(),pid)
  fs.writeFileSync(path.join(folder,'base.txt'),'host edit')
  save(1,'exec','commands')
  assert.equal(f.api.allowedTools(f.record()).run,'confirm')
  save(2,'read')
  assert.equal(f.api.allowedTools(f.record()).write_file,false)
  assert.equal(f.api.allowedTools(f.record()).run,'off')
  assert.match((await send('继续检查另一个文件')).workspace_notice,/原副本/)
  await until(()=>f.requests.length===3&&f.record().status==='answered'&&!pending(),6500)
  assert.equal(f.requests[2],'继续检查另一个文件')
  assert.equal(fs.readFileSync(path.join(f.work,'base.txt'),'utf8'),'seed')
  assert.equal(f.pid(),pid)
  f.api.requestStop(r.id,'finish',f.record().event)
  await until(()=>f.record().status==='completed'&&!f.record().pid)
  await send('从原任务继续')
  await until(()=>f.requests.length===4&&f.record().status==='answered'&&!pending(),9000)
  assert.equal(f.record().id,r.id)
  assert.notEqual(f.pid(2),pid)
  assert.equal(f.requests.length,4)
  assert.match(f.requests[3],/从原任务继续/)
  assert.equal(fs.readFileSync(path.join(f.work,'base.txt'),'utf8'),'seed')
  // An existing task may still take text on its sealed copy. Neither a
  // stricter grant nor a new grant with the same name can attach host files.
  const resumed=f.pid(2)
  const followCopy=async(message,count,notice)=>{
   const receipt=await send(message)
   assert.match(receipt.workspace_notice,notice)
   await until(()=>f.requests.length===count&&f.record().status==='answered'&&!pending(),9000)
   assert.equal(f.api.messageReceipt(r.id,receipt.operation_id).state,'accepted')
   assert.equal(f.requests.at(-1),message)
   assert.equal(f.pid(2),resumed)
   assert.equal(f.api.automaticExecution(f.record()),false)
   assert.equal(fs.readFileSync(path.join(f.work,'base.txt'),'utf8'),'seed')
   assert.equal(fs.existsSync(path.join(f.work,'later.txt')),false)
   assert.equal(fs.readFileSync(path.join(folder,'base.txt'),'utf8'),'host edit')
   assert.equal(f.api.allowedTools(f.record()).write_file,false)
   assert.equal(f.api.allowedTools(f.record()).run,'off')
  }
  save(3,'read','confirm')
  fs.writeFileSync(path.join(folder,'later.txt'),'outside old copy')
  await followCopy('Check only the old copy',5,/原副本.*同步已关闭/)
  f.api.localWorkspace({op:'revoke',bundle,expected_version:4,operation_id:randomUUID()})
  await followCopy('After revocation',6,/授权已撤销.*同步已关闭/)
  save(5)
  await followCopy('Same name, new grant',7,/授权已撤销.*同步已关闭/)
  await send('Verify write protection')
  await until(()=>f.requests.length===9&&f.record().status==='answered'&&!pending(),9000)
  // A PTY reopened read-only never declares the write tool.
  assertDeniedReceipt(denied,write.call_id,'undeclared')
  assert.equal(fs.readFileSync(path.join(f.work,'base.txt'),'utf8'),'seed')
  assert.equal(fs.readFileSync(path.join(folder,'base.txt'),'utf8'),'host edit')
  assert.deepEqual(f.errors,[])
 }catch(error){
  const d=f.record()
  t.diagnostic(JSON.stringify({requests:f.requests,status:d.status,activity:d.activity.slice(-4),pending:pending(),error:d.error,errors:f.errors}))
  throw error
 }finally{response.resolve()}
})

test('仅命令确认项目可在本次工具直接打开项目设置，主端在原会话继续并按新授权检索',{timeout:35000},async t=>{
 const capabilities=[]
 const f=await ptyFixture(t,false,async(n,answer,body)=>{
  const tools=[...(body.tools??[]),...body.input.filter(i=>i.type==='additional_tools').flatMap(i=>i.tools??[])]
  capabilities.push(tools.some(t=>t.type==='web_search'||t.type==='web_search_preview'))
  return answer('TEST_REPLY_'+n)
 })
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'public-search-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'public.py'),'print(42)')
 const provider='fixture',bundle='approved-search'
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(s=>s.provider===provider)
 f.api.localWorkspace({op:'save',folder,provider,bundle,mode:'commands',access:'exec',destination,
  expected_version:0,operation_id:randomUUID()})
 const {job}=f.api.projectIntent({bundle,task:'Check a public Blender example'})
 const files=f.api.inputs(job),r=f.api.create(randomUUID(),job,provider,files)
 f.track(r.id)
 const {page}=await f.open('工作区公开搜索')
 const click=selector=>page.locator(selector).click()
 const tools=async()=>{
  await click('#taskSettings')
  await click('#taskOptions [data-do=taskTools]')
  await page.waitForSelector('#modal[open] select[name=web_search]')
 }
 const field='#fields select[name=web_search]'
 await tools()
 assert.equal(await page.isDisabled(field),true)
 await click('#fields [data-do=workspace][data-arg="edit/approved-search"]')
 await page.waitForSelector('#workSearch')
 assert.ok(!await page.isChecked('#workSearch'))
 await page.check('#workSearch')
 assert.match(await page.innerText('#workSearchHint'),/无法撤回/)
 await click('#submit')
 await page.waitForSelector('#modal',{state:'hidden'})
 assert.equal(f.api.localWorkspace({op:'list'}).items[0].public_search,true)
 await click('#content [data-do=confirm]')
 await click('#submit')
 await until(()=>f.record().status==='answered',12000)
 const pid=f.pid()
 assert.deepEqual(capabilities,[false])
 await page.selectOption('#language','en')
 await tools()
 assert.equal(await page.isEnabled(field),true)
 assert.equal(await page.inputValue(field),'false')
 await page.selectOption(field,'true')
 await page.check('#toolConsent input')
 await click('#submit')
 await page.waitForFunction(()=>document.querySelector('#toolConsent')?.hidden===true&&
   document.querySelector('#fields select[name=web_search]')?.value==='true')
 const send=async message=>f.api.followProject(r.id,message,randomUUID(),f.record().event)
 await send('Check the public Blender API documentation')
 await until(()=>capabilities.length===2&&f.record().status==='answered'&&!f.api.messages(r.id).length,8000)
 assert.deepEqual(capabilities,[false,true])
 assert.equal(f.record().job.command_review,true)
 assert.equal(f.pid(),pid)
 assert.deepEqual(f.errors,[])
})

test('刚派单就追问，终端就绪后自动投递，一次调用拿到送达回执，同文重试只送一次',{timeout:25000},async t=>{
 const f=await ptyFixture(t,false,async(n,answer)=>answer('CONFIRMED_'+n))
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-start-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'base.txt'),'starting')
 const provider='fixture',bundle='startup-messages'
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(s=>s.provider===provider)
 f.api.localWorkspace({op:'save',folder,provider,bundle,mode:'auto',access:'read',destination,
  expected_version:0,operation_id:randomUUID()})
 const {job}=f.api.projectIntent({bundle,task:'Read this project'})
 const files=f.api.inputs(job),r=f.api.create(randomUUID(),job,provider,files)
 f.track(r.id)
 assert.equal(f.api.requestAutoStart(r,files),true)
 const send=()=>f.api.followProject(r.id,'Use the first file only',undefined,undefined,6000)
 const [a,b]=await Promise.all([send(),send()])
 assert.equal(a.operation_id,b.operation_id)
 assert.equal(a.state,'accepted')
 assert.equal(b.delivered,true)
 await until(()=>f.record().status==='answered'&&f.requests.length===2)
 const replay=await send()
 assert.equal(replay.deduplicated,true)
 assert.equal(replay.operation_id,a.operation_id)
 assert.equal(replay.state,'accepted')
 assert.equal(f.requests.filter(v=>v==='Use the first file only').length,1)
 assert.deepEqual(f.api.messages(r.id),[])
 assert.deepEqual(f.errors,[])
})
