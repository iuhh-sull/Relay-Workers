import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {ptyFixture,until} from './pty-fixture.mjs'

test('自动项目从主端插话、答复后追问和保存结束后原编号唤醒，拒绝快捷命令',{timeout:35000},async t=>{
 const response=Promise.withResolvers()
 const f=await ptyFixture(t,false,async(n,answer)=>{
  if(n===1)await response.promise
  return answer('REPLY_NO_'+n)
 },[],2)
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-steer-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'base.txt'),'seed')
 const provider='fixture',bundle='agent-project'
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(x=>x.provider===provider)
 f.api.localWorkspace({op:'save',provider,bundle,folder,access:'exec',mode:'auto',destination,
  expected_version:0,operation_id:randomUUID()})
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
  await send('继续检查另一个文件')
  await until(()=>f.requests.length===3&&f.record().status==='answered'&&!pending(),6500)
  assert.equal(f.requests[2],'继续检查另一个文件')
  assert.equal(f.pid(),pid)
  f.api.requestStop(r.id,'finish',f.record().event)
  await until(()=>f.record().status==='completed'&&!f.record().pid)
  await send('从原任务继续')
  await until(()=>f.requests.length===4&&f.record().status==='answered'&&!pending(),9000)
  assert.equal(f.record().id,r.id)
  assert.notEqual(f.pid(2),pid)
  assert.equal(f.requests.length,4)
  assert.match(f.requests[3],/从原任务继续/)
  assert.deepEqual(f.errors,[])
 }catch(error){
  const d=f.record()
  t.diagnostic(JSON.stringify({requests:f.requests,status:d.status,activity:d.activity.slice(-4),pending:pending(),error:d.error,errors:f.errors}))
  throw error
 }finally{response.resolve()}
})
