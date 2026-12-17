import test from 'node:test'
import assert from 'node:assert/strict'
import {ptyFixture,until} from './pty-fixture.mjs'

test('浏览器仅调整一单，CLI 收到勾选说明，运行中改预算和技能，等待答复后再保存现场',{timeout:60000},async t=>{
 let release
 const replies=new Promise(resolve=>{release=resolve})
 const f=await ptyFixture(t,false,async(n,answer)=>{await replies;return answer('REPLY_NO_'+n)})
 const {page}=await f.open('本次设置')
 const open=async()=>{
  await page.click('#taskSettings')
  await page.click('#taskOptions [data-do=processSettings]')
  await page.locator('#processSettings').waitFor()
 }
 const save=async()=>{
  await page.click('#submit')
  await page.locator('#processSettings').waitFor({state:'detached'})
 }
 try{
  await open()
  await page.locator('#processSettings details > summary').filter({hasText:'说明与技能'}).click()
  await page.fill('#processSettings [name=agents]','Answer using short paragraphs.')
  await page.click('#addTaskSkill')
  await page.fill('#taskSkills textarea','---\nname: plain-help\ndescription: Use plain language.\n---\nExplain the difficult steps.')
  await save()
  await until(()=>f.record().revision===2)
  await page.click('#content [data-do=confirm]')
  await page.click('#submit')
  await until(()=>f.requests.length>0,14000)
  assert.match(f.requests[0],/Answer using short paragraphs\./)
  assert.match(f.requests[0],/Available skills: plain-help/)
  assert.doesNotMatch(f.requests[0],/Explain the difficult steps/)
  await open()
  await page.fill('#processSettings [name=model]','temporary-model')
  await save()
  await open()
  await page.click('#discardSettings')
  await page.click('#submit')
  await page.locator('#discardSettings').waitFor({state:'detached'})
  await open()
  assert.notEqual(await page.inputValue('#processSettings [name=model]'),'temporary-model')
  await page.locator('#processSettings details > summary').filter({hasText:'预算与空闲休眠'}).click()
  await page.fill('#processSettings [name=max_turns]','20')
  await page.locator('#processSettings details > summary').filter({hasText:'说明与技能'}).click()
  await page.click('#clearProfile')
  await save()
  assert.equal(f.record().revision,2)
  assert.equal(f.record().job.max_turns,0)
  assert.equal(f.record().context.instructionProfile.skills[0].id,'plain-help')
  release()
  await until(()=>f.record().status==='sleeping',12000,'更改技能后未保存现场')
  assert.equal(f.record().job.max_turns,20)
  assert.equal(f.record().revision,3)
  assert.equal(f.record().context.instructionProfile,undefined)
  assert.equal(f.api.readCheckpoint(f.id).reason,'settings')
  assert.equal(f.record().result.answer,'REPLY_NO_1')
  assert.equal(f.requests.length,1)
  assert.deepEqual(f.errors,[])
 }catch(error){
  t.diagnostic(JSON.stringify({status:f.record().status,error:f.record().error,activity:f.record().activity,errors:f.errors,
   form:await page.locator('#formError').textContent()}))
  throw error
 }finally{release()}
})
