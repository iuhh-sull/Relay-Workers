import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {build} from 'esbuild'

test('恢复卡片中英文窄屏、消息核对和策略保存，重复点击只发一次恢复请求',async t=>{
 const pkg=path.resolve('development/tools/browser/node_modules')
 const {default:binary}=await import(path.join(pkg,'@sparticuz/chromium/build/esm/index.js'))
 const {chromium}=await import(path.join(pkg,'playwright-core/index.mjs'))
 const browser=await chromium.launch({executablePath:await binary.executablePath(),headless:true,
   args:binary.args.filter(s=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content)/.test(s))})
 t.after(()=>browser.close())
 const page=await browser.newPage({viewport:{width:320,height:680}})
 page.setDefaultTimeout(3500)
 const source=await build({platform:'browser',bundle:true,write:false,stdin:{resolveDir:process.cwd(),contents:`
 import {recoveryCard,recoveryFlow} from './frontend/components/recovery-flow'
 import {setLocale} from './frontend/components/i18n'
 const d={job_id:'abc',provider:'demo',model:'Example',live:false,status:'interrupted',event:6,
  recovery:{mode:'safe',saved:true,pending:0,uncertain:false,messages:0,can_recover:true,attempts:0}}
 window.draw=(lang,uncertain=false,owner=false)=>{
  setLocale(lang)
  d.queue=uncertain?[{id:'m',message:'draft',delivery_state:'uncertain',delivery_id:'del'}]:[]
  d.recovery.can_owner_resume=owner||!uncertain
  d.recovery.uncertain=owner
  d.recovery.messages=d.queue.length
  d.recovery.can_recover=!uncertain
  document.querySelector('#banner').innerHTML=recoveryCard(d)
 }
 window.flow=recoveryFlow({current:()=>d,guard(){},warn(){},refresh(){},dialog(title,html,caption,save){
  document.querySelector('#fields').innerHTML=html
  window.save=save
 }})
 `}})
 const calls=[]
 await page.route('**/*',async route=>{
  const req=route.request()
  if(req.method()==='GET')return route.fulfill({contentType:'text/html',body:'<div id="banner"></div><div id="fields"></div>'})
  const data=req.postDataJSON()
  calls.push(data)
  if(req.url().endsWith('/recover'))return route.fulfill({json:{id:'abc',ok:true,version:7}})
  return route.fulfill({json:data.op==='get'?{version:1,mode:'safe',reconnect:true,same_site:true,reconcile:true,save_copy:true,resume:true}:
   {...data,version:2}})
 })
 await page.goto('https://panel.invalid/')
 for(const file of ['frontend/style.css','frontend/components/recovery-flow.css'])
  await page.addStyleTag({content:fs.readFileSync(file,'utf8')})
 await page.addScriptTag({content:source.outputFiles[0].text})
 for(const lang of ['zh','en']){
  await page.evaluate(lang=>window.draw(lang),lang)
  const card=page.locator('.recoveryCard')
  assert.equal(await card.locator('[data-arg=start]').count(),1)
  assert.equal(await card.evaluate(el=>el.scrollWidth<=el.clientWidth),true)
  if(lang==='en')assert.doesNotMatch(await card.innerText(),/[\u3400-\u9fff]/)
  await page.evaluate(lang=>window.draw(lang,true),lang)
  assert.equal(await card.locator('[data-do=resolveDelivery][data-arg=m]').count(),1)
  assert.equal(await card.locator('[data-arg=start]').count(),0)
  await page.evaluate(lang=>window.draw(lang,true,true),lang)
  assert.equal(await card.locator('[data-arg=start]').count(),1)
  assert.match(await card.innerText(),/不会自动重放|will not be replayed/)
 }

 await page.evaluate(()=>Promise.all([window.flow('start'),window.flow('start')]))
 assert.deepEqual(calls,[{id:'abc'}])
 await page.evaluate(()=>window.flow('settings'))
 await page.check('[value=manual]')
 await page.click('#recoverySettings summary')
 assert.ok(await page.isDisabled('[name=reconnect]'))
 await page.check('[value=autonomous]')
 await page.uncheck('[name=save_copy]')
 await page.evaluate(()=>window.save())
 assert.deepEqual(calls.at(-1),{action:'local_recovery_policy',op:'save',expected_version:1,mode:'autonomous',
  reconnect:true,same_site:true,reconcile:true,save_copy:false,resume:true})
})
