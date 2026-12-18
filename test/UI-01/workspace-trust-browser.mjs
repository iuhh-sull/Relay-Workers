import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {desk,sandbox} from '../demo/helpers.mjs'

test('工作区一键信任并保存，重开设置可恢复手选，公开搜索保持关闭',{timeout:30000},async t=>{
 const env=sandbox(t)
 const {post,base}=await desk(t,env,false)
 const {registry_hash}=await post('action',{action:'local_sites',op:'list'})
 const provider='trustfixture'
 await post('action',{action:'local_sites',op:'register',provider,model:'tiny',baseURL:'http://127.0.0.1:11995/v1',
  endpoint_scope:'loopback',auth_mode:'none',confirmed_local:true,operation_id:crypto.randomUUID(),expected_hash:registry_hash})
 const folder=path.join(env.root,'studio')
 fs.mkdirSync(folder)
 for(const file of ['AGENTS.md','MEMORY.md','example.txt'])fs.writeFileSync(path.join(folder,file),'Local sample\n')
 const modules=path.resolve('development/tools/browser/node_modules')
 const {default:binary}=await import(path.join(modules,'@sparticuz/chromium/build/esm/index.js'))
 const {chromium}=await import(path.join(modules,'playwright-core/index.mjs'))
 const browser=await chromium.launch({executablePath:await binary.executablePath(),env:env.env,headless:true,
  args:binary.args.filter(v=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content|single-process)/.test(v))})
 t.after(()=>browser.close())
 const page=await browser.newPage({locale:'zh-CN',viewport:{width:1200,height:1060},serviceWorkers:'block'})
 const screenshots=process.env.RELAY_WORKSPACE_SCREENSHOTS
 const font=path.join(modules,'@fontsource/noto-sans-sc')
 page.setDefaultTimeout(5500)
 const errors=[],actions=[]
 page.on('pageerror',e=>errors.push(e.message))
 page.on('dialog',async d=>{errors.push('unexpected confirmation');await d.dismiss()})
 await page.route('**/*',route=>{
  const req=route.request(),url=req.url()
  if(!url.startsWith(base)||url===base+'confirm'){errors.push('unexpected request');return route.abort()}
  if(screenshots&&/^files\/noto-sans-sc-[\w-]+\.woff2?$/.test(url.slice(base.length)))
   return route.fulfill({body:fs.readFileSync(path.join(font,url.slice(base.length))),contentType:'font/woff2'})
  if(url===base+'action'){
   const q=req.postDataJSON()
   if(q.action==='local_workspace')actions.push(q.op)
  }
  return route.continue()
 })
 const workspace=arg=>page.click('#workStart [data-do=workspace][data-arg="'+arg+'"]')
 const preview=async()=>{
  await page.click('#workPreview')
  await page.waitForSelector('#workFiles .workPreviewHead')
 }
 try{
  await page.goto(base,{waitUntil:'domcontentloaded'})
  if(screenshots)await page.addStyleTag({content:fs.readFileSync(path.join(font,'400.css'),'utf8')+'\n:root {font-family:"Noto Sans SC",sans-serif}'})
  await workspace('start')
  assert.equal(await page.isChecked('#workTrust'),false)
  assert.equal(await page.isChecked('#workSearch'),false)
  await page.selectOption('#workSite',provider)
  await page.fill('#workFolder',folder)
  assert.equal(await page.getAttribute('#workTrustImport','type'),'button')
  assert.equal(await page.innerText('#workTrustImport'),'信任并一键导入')
  await page.fill('#workRequest','核对项目说明')
  assert.equal(await page.innerText('#workTrustImport'),'信任并开始任务')
  await page.selectOption('#workMode','confirm')
  assert.equal(await page.innerText('#workTrustImport'),'信任并导入，稍后核对')
  await page.fill('#workRequest','')
  if(screenshots){
   fs.mkdirSync(screenshots,{recursive:true})
   await page.evaluate(()=>{document.querySelector('#fields').scrollTop=0;return document.fonts.ready})
   await page.locator('#modal').screenshot({path:path.join(screenshots,'import.png')})
  }
  await page.click('#workTrustImport')
  await page.waitForSelector('#workProject')
  assert.deepEqual(actions.filter(op=>['save','preview','use'].includes(op)),['save'])
  await page.selectOption('#language','en')
  await page.setViewportSize({width:390,height:920})
  await workspace('current')
  assert.equal(await page.isChecked('#workTrust'),true)
  assert.equal(await page.isChecked('#workSearch'),false)
  assert.match(await page.locator('#workTrust').evaluate(el=>el.labels[0].innerText),/trust/i)
  await preview()
  assert.equal(await page.locator('#fields').evaluate(el=>el.scrollWidth<=el.clientWidth),true)
  assert.match(await page.innerText('#workFiles'),/Project instructions included · 2/)
  assert.equal(await page.locator('#workFiles [data-note]').count(),0)
  assert.match(await page.textContent('#workFiles'),/AGENTS\.md/)
  await page.uncheck('#workTrust')
  await preview()
  const note=page.locator('#workFiles label').filter({hasText:'AGENTS.md'}).locator('[data-note]')
  await note.check()
  assert.equal(await page.locator('#workFiles [data-note]:checked').count(),1)
  assert.equal(await page.isChecked('#workSearch'),false)
  await page.click('#submit')
  await page.waitForSelector('#modal',{state:'hidden'})
  const {items}=await post('action',{action:'local_workspace',op:'list'})
  assert.deepEqual(items[0].notes,['AGENTS.md'])
  assert.equal(items[0].public_search,false)
  assert.equal(items[0].trust_instructions??false,false)
  assert.deepEqual(errors,[])
 }catch(error){
  t.diagnostic(JSON.stringify({actions,errors,form:await page.textContent('#formError'),notice:await page.textContent('#notice')}))
  throw error
 }
})
