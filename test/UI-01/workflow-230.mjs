import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {ptyFixture} from './pty-fixture.mjs'

test('真实工作台首页、双语窄屏、恢复策略、回收预设和持久任务启动',{timeout:44000},async t=>{
 const f=await ptyFixture(t,false,async(n,answer)=>answer('Done\n[RELAY_DONE]'))
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-ui-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'base.txt'),'seed')
 const provider='fixture',bundle='workbench-test'
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(x=>x.provider===provider)
 f.api.localWorkspace({op:'save',folder,provider,bundle,mode:'auto',access:'write',destination,
  expected_version:0,operation_id:randomUUID()})
 const {page}=await f.open('workflow')
 const shot=async name=>{if(process.env.RELAY_UI_EVIDENCE)await page.screenshot({path:path.join(process.env.RELAY_UI_EVIDENCE,name+'.png')})}
 const dismiss=()=>page.locator('#modal footer [data-do=dismiss]').click()
 try{
  await page.locator('[data-do=settings]').first().click()
  await page.locator('[data-do=recoveryFlow][data-arg=settings]').click()
  assert.equal(await page.locator('input[name=recovery_mode]:checked').inputValue(),'autonomous')
  await page.locator('input[name=recovery_mode][value=manual]').check()
  await page.locator('#submit').click()
  await page.locator('#modal').waitFor({state:'hidden'})
  await page.locator('[data-do=settings]').first().click()
  await page.locator('[data-do=recoveryFlow][data-arg=settings]').click()
  assert.equal(await page.locator('input[name=recovery_mode]:checked').inputValue(),'manual')
  await shot('recovery')
  await dismiss()
  await page.locator('button.brand').click()
  await page.locator('#workProject').selectOption(bundle)
  await page.locator('[data-do=workspace][data-arg=manage]').click()
  await page.locator('[data-do=collection][data-arg="policy:'+bundle+'"]').click()
  await page.locator('#fields input[value=merge]').check()
  await page.locator('#submit').click()
  await page.locator('#modal').waitFor({state:'hidden'})
  await page.locator('#language').selectOption('en')
  await page.locator('#persistentTask').check()
  await page.locator('#persistentOptions summary').click()
  await page.locator('#workTask').fill('Confirm that the project is ready')
  await page.locator('#persistentBudget').fill('12000')
  await page.setViewportSize({width:360,height:800})
  const home=page.locator('#workStart')
  await home.waitFor()
  await shot('home-en')
  assert.ok(!/[一-龥]/.test(await home.innerText()),await home.innerText())
  assert.ok(await home.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
  await page.setViewportSize({width:1280,height:800})
  await page.locator('#language').selectOption('zh')
  await page.locator('#persistentTask:checked').waitFor()
  await shot('home-zh')
  page.on('response',async res=>{
   if(res.url()===f.base+'action'&&res.request().postDataJSON().action==='local_workspace'&&res.request().postDataJSON().op==='use'){
    const {job_id}=await res.json()
    if(job_id)f.track(job_id,['awaiting_confirmation','running'])
   }
  })
  await page.locator('[data-do=workspace][data-arg=start]').click()
  await page.locator('#identity .persistent').filter({hasText:'已达成'}).first().waitFor({timeout:14500})
  const id=new URL(page.url()).hash.slice(1),r=f.api.read(id)
  assert.equal(r.job.token_budget,12000)
  assert.equal(r.status,'answered')
  assert.equal(r.job.persistent.max_advances,20)
  await page.locator('#tabs .chosen[data-arg=chat]').waitFor()
  assert.ok(await page.locator('#console').isHidden())
  await page.locator('.taskFocus [data-arg=changes]').first().click()
  await page.locator('.collectionCard').first().waitFor({timeout:2300})
  await shot('result')
  assert.deepEqual(f.errors,[])
 }catch(e){
  t.diagnostic((await page.locator('body').innerText()).slice(-850))
  t.diagnostic(JSON.stringify(f.errors))
  await shot('issue')
  throw e
 }
})
