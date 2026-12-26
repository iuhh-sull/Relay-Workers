import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {desk,sandbox} from '../demo/helpers.mjs'
import {systemChrome} from './browser.mjs'

test('一键信任保留目录身份，手选说明可恢复，切换站点或地址后重新授权',{timeout:60000},async t=>{
 if(process.env.RELAY_TEST_PLAYWRIGHT)assert.ok(process.env.RELAY_TEST_PLUGIN,'Set RELAY_TEST_PLUGIN to a private test build')
 const env=sandbox(t)
 const {post,base}=await desk(t,env,false)
 const provider='trustfixture',other='trustother'
 const site=async(op,provider,port)=>{
  const {registry_hash}=await post('action',{action:'local_sites',op:'list'})
  await post('action',{action:'local_sites',op,provider,model:'tiny',baseURL:'http://127.0.0.1:'+port+'/v1',
   endpoint_scope:'loopback',auth_mode:'none',confirmed_local:true,operation_id:crypto.randomUUID(),expected_hash:registry_hash})
 }
 await site('register',provider,11995)
 await site('register',other,11996)
 const folder=path.join(env.root,'studio')
 fs.mkdirSync(folder)
 for(const file of ['AGENTS.md','MEMORY.md','example.txt'])fs.writeFileSync(path.join(folder,file),'Local sample\n')
 const modules=path.resolve('development/tools/browser/node_modules')
 let browser,font
 if(process.env.RELAY_TEST_PLAYWRIGHT){
  browser=await systemChrome(env.env)
 }else{
  const {default:binary}=await import(path.join(modules,'@sparticuz/chromium/build/esm/index.js'))
  const {chromium}=await import(path.join(modules,'playwright-core/index.mjs'))
  browser=await chromium.launch({executablePath:await binary.executablePath(),env:env.env,headless:true,
   args:binary.args.filter(v=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content|single-process)/.test(v))})
  font=path.join(modules,'@fontsource/noto-sans-sc')
 }
 t.after(()=>browser.close())
 const page=await browser.newPage({locale:'zh-CN',viewport:{width:1200,height:1060},serviceWorkers:'block'})
 const screenshots=process.env.RELAY_WORKSPACE_SCREENSHOTS
 page.setDefaultTimeout(5500)
 const errors=[],actions=[]
 page.on('pageerror',e=>errors.push(e.message))
 page.on('dialog',async d=>{errors.push('unexpected confirmation');await d.dismiss()})
 await page.route('**/*',route=>{
  const req=route.request(),url=req.url()
  if(!url.startsWith(base)||url===base+'confirm'){errors.push('unexpected request');return route.abort()}
  if(font&&screenshots&&/^files\/noto-sans-sc-[\w-]+\.woff2?$/.test(url.slice(base.length)))
   return route.fulfill({body:fs.readFileSync(path.join(font,url.slice(base.length))),contentType:'font/woff2'})
  if(url===base+'action'){
   const q=req.postDataJSON()
   if(q.action==='local_workspace')actions.push(q.op)
  }
  return route.continue()
 })
 const workspace=arg=>page.click('#workStart [data-do=workspace][data-arg="'+arg+'"]')
 const list=async()=>(await post('action',{action:'local_workspace',op:'list'})).items
 const sent=op=>page.waitForResponse(r=>r.url()===base+'action'&&r.request().postDataJSON().op===op)
 const save=async()=>{
  await page.click('#submit')
  await page.waitForSelector('#modal',{state:'hidden'})
  return (await list())[0]
 }
 const preview=async()=>{
  const [response]=await Promise.all([sent('preview'),page.click('#workPreview')])
  await page.waitForSelector('#workFiles .workPreviewHead')
  await page.waitForSelector('#workPreview:enabled')
  return response.json()
 }
 try{
  await page.goto(base,{waitUntil:'domcontentloaded'})
  if(font&&screenshots)await page.addStyleTag({content:fs.readFileSync(path.join(font,'400.css'),'utf8')+'\n:root {font-family:"Noto Sans SC",sans-serif}'})
  await workspace('start')
  assert.equal(await page.isChecked('#workTrust'),false)
  assert.equal(await page.isChecked('#workSearch'),false)
  assert.equal(await page.inputValue('#workSite'),'')
  assert.ok(await page.isDisabled('#workTrustImport'))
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
  await Promise.all([sent('preview'),note.check()])
  await page.waitForSelector('#workPreview:enabled')
  assert.equal(await page.locator('#workFiles [data-note]:checked').count(),1)
  assert.equal(await page.isChecked('#workSearch'),false)
  const manual=await save()
  assert.deepEqual(manual.notes,['AGENTS.md'])
  assert.equal(manual.public_search,false)
  assert.equal(manual.trust_instructions??false,false)

  await page.setViewportSize({width:1200,height:1060})
  await workspace('current')
  await page.check('#workSearch')
  await page.click('#workOptions>summary')
  await page.check('#workDelegateMask')
  const optedIn=await save()
  assert.deepEqual(optedIn.notes,['AGENTS.md'])
  assert.equal(optedIn.public_search,true)
  assert.equal(optedIn.delegate_mask,true)
  const cleared=async()=>{
   for(const id of ['workTrust','workSearch','workDelegateMask'])assert.equal(await page.isChecked('#'+id),false,id)
   await preview()
   assert.equal(await note.isChecked(),false)
  }
  await workspace('current')
  await preview()
  assert.ok(await note.isChecked())
  await page.selectOption('#workSite',other)
  await cleared()
  await page.check('#workTrust')
  await page.selectOption('#workSite',provider)
  assert.equal(await page.isChecked('#workTrust'),false)
  await page.keyboard.press('Escape')
  await page.waitForSelector('#modal',{state:'hidden'})

  // Editing the URL leaves the same provider name but invalidates the saved destination.
  await site('edit',provider,11997)
  await workspace('current')
  assert.equal(await page.inputValue('#workSite'),'')
  assert.ok(await page.isDisabled('#submit'))
  assert.ok(await page.isDisabled('#workTrustImport'))
  await cleared()
  await page.selectOption('#workSite',provider)
  const rebound=await save()
  assert.notEqual(rebound.destination,optedIn.destination)
  assert.equal(rebound.provider,provider)
  assert.deepEqual(rebound.notes,[])
  assert.equal(rebound.trust_instructions??false,false)
  assert.equal(rebound.public_search,false)
  assert.equal(rebound.delegate_mask??false,false)

  // Full trust and manual notes are mutually exclusive in a saved grant.
  await workspace('current')
  await page.click('#workTrustImport')
  await page.waitForSelector('#modal',{state:'hidden'})
  assert.equal((await list())[0].trust_instructions,true)
  await site('edit',provider,11998)
  await workspace('current')
  assert.equal(await page.inputValue('#workSite'),'')
  await cleared()
  await page.keyboard.press('Escape')
  await page.waitForSelector('#modal',{state:'hidden'})

  for(const locked of [false,true]){
   const swap=path.join(env.root,locked?'pinned':'swap')
   const seed=()=>{
    fs.mkdirSync(swap)
    fs.writeFileSync(path.join(swap,'example.txt'),'same contents')
   }
   seed()
   if(locked)fs.writeFileSync(path.join(swap,'AGENTS.md'),'newly trusted instructions')
   await page.selectOption('#workProject','')
   await workspace('start')
   await page.selectOption('#workSite',provider)
   await page.fill('#workFolder',swap)
   if(locked){
    await page.click('#workOptions>summary')
    await page.check('#workLock')
   }
   const before=await preview()
   assert.ok(before.identity)
   if(locked){
    assert.deepEqual(before.files,['example.txt'])
    assert.ok(before.preview_sha256)
   }else{
    // Same path and bytes, different directory identity.
    fs.renameSync(swap,swap+'-original')
    seed()
   }
   const [response]=await Promise.all([sent('save'),page.click('#workTrustImport')])
   const request=response.request().postDataJSON()
   assert.equal(request.identity,before.identity)
   assert.equal(request.trust_instructions,true)
   assert.equal(request.lock_manifest,locked)
   if(locked)assert.equal(request.preview_sha256,before.preview_sha256)
   assert.ok(!response.ok())
   assert.match((await response.json()).error,locked?/文件与预览不一致/:/原项目文件夹已经更换/)
   await page.locator('#formError').filter({hasText:/\S/}).waitFor()
   assert.deepEqual((await list()).map(w=>w.bundle),[rebound.bundle])
   await page.keyboard.press('Escape')
   await page.waitForSelector('#modal',{state:'hidden'})
  }
  assert.deepEqual(errors,[])
 }catch(error){
  t.diagnostic(JSON.stringify({actions,errors,form:await page.textContent('#formError'),notice:await page.textContent('#notice')}))
  throw error
 }
})
