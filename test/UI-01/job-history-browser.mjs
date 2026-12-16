import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {desk,sandbox,until} from '../demo/helpers.mjs'

test('工作台会话右键、键盘和触摸入口，跨窗口归档、回收、恢复和永久删除',{timeout:60000},async t=>{
 const host=sandbox(t)
 const {post,base,state}=await desk(t,host,false)
 const provider='history-test'
 const {registry_hash}=await post('action',{action:'local_sites',op:'list'})
 await post('action',{action:'local_sites',op:'register',provider,model:'tiny',baseURL:'http://127.0.0.1:11992/v1',
   endpoint_scope:'loopback',auth_mode:'none',confirmed_local:true,operation_id:randomUUID(),expected_hash:registry_hash})
 const make=async (task,cancel=true)=>{
  const {id}=await post('new',{task,provider})
  if(cancel)await post('cancel',{id})
  return id
 }
 const a=await make('测试 A，保留这条历史')
 const b=await make('测试 B，归档后删除 <span>仅作文本</span>')
 const c=await make('测试 C，等待确认',false)
 const dir=id=>path.join(state,'jobs',id)
 const packages=path.resolve('development/tools/browser/node_modules')
 const {default:binary}=await import(path.join(packages,'@sparticuz/chromium/build/esm/index.js'))
 const {chromium}=await import(path.join(packages,'playwright-core/index.mjs'))
 const browser=await chromium.launch({executablePath:await binary.executablePath(),env:host.env,headless:true,
  args:binary.args.filter(x=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content|single-process)/.test(x))})
 t.after(()=>browser.close())
 const ctx=await browser.newContext({locale:'zh-CN',hasTouch:true,viewport:{width:1290,height:810},serviceWorkers:'block'})
 ctx.setDefaultTimeout(5000)
 const errors=[],writes=[]
 const fonts=path.join(packages,'@fontsource/noto-sans-sc')
 await ctx.route('**/*',async route=>{
  const r=route.request()
  if(!r.url().startsWith(base)){errors.push('外部请求');return route.abort()}
  if(process.env.RELAY_HISTORY_SCREENSHOTS){
   const name=r.url().slice(base.length)
   if(/^files\/noto-sans-sc-[\w-]+\.woff2$/.test(name))
    return route.fulfill({body:fs.readFileSync(path.join(fonts,name)),contentType:'font/woff2'})
   if(name==='style.css'){
    const response=await route.fetch()
    const css=[400,500,700].map(n=>fs.readFileSync(path.join(fonts,n+'.css'),'utf8')).join('\n')
    return route.fulfill({response,body:(await response.text())+'\n'+css+'\n:root {font-family:"Noto Sans SC",sans-serif}'})
   }
  }
  if(r.url()===base+'action'&&r.postDataJSON().action==='local_history')writes.push(r.postDataJSON())
  return route.continue()
 })
 const open=async()=>{
  const p=await ctx.newPage()
  p.on('pageerror',err=>errors.push(err.message))
  p.on('console',msg=>{if(/Content Security Policy/i.test(msg.text()))errors.push(msg.text())})
  await p.goto(base,{waitUntil:'domcontentloaded'})
  await p.locator('#connection').filter({hasText:'实时'}).waitFor()
  return p
 }
 const page=await open(),other=await open()
 const row=(id,root='#jobs')=>root+' .jobRow[data-job="'+id+'"]'
 const card=(id,root)=>page.locator(row(id,root)+' .job')
 const choice=op=>page.locator('#jobMenu [data-history="'+op+'"]')
 const select=bucket=>page.selectOption('#filter',bucket)
 const absent=(p,id)=>p.locator(row(id)).waitFor({state:'detached'})
 const submit=async text=>{
  await page.locator('#submit').filter({hasText:text}).click()
  await page.locator('#modal').waitFor({state:'hidden'})
 }
 const capture=async name=>{
   if(process.env.RELAY_HISTORY_SCREENSHOTS){
    const folder=path.resolve('development/screenshots/job-history')
    fs.mkdirSync(folder,{recursive:true})
    await page.screenshot({path:path.join(folder,name+'.png')})
   }
 }
 try{
  await card(a).click()
  await page.locator('#content').filter({hasText:'保留这条历史'}).waitFor()
  await card(b).click({button:'right'})
  await choice('archive').waitFor()
  assert.equal(await page.locator('#jobMenu small span').count(),0)
  assert.ok(page.url().endsWith(a))
  await capture('context')
  await choice('archive').click()
  await absent(page,b);await absent(other,b)
  assert.ok(page.url().endsWith(a))
  assert.equal((await post('detail',{id:b})).bucket,'archive')
  await select('archive')
  await card(b).waitFor()
  assert.equal(await page.locator('#jobs .job').count(),1)
  await card(b).focus()
  await page.keyboard.press('Shift+F10')
  await choice('unarchive').waitFor()
  await page.keyboard.press('ArrowDown')
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.history),'delete')
  await page.keyboard.press('Escape')
  await page.locator('#jobMenu').waitFor({state:'hidden'})
  await page.locator(row(b)+' .jobMore').click()
  await choice('unarchive').click()
  await absent(page,b)
  await select('all')
  await other.locator(row(b)).waitFor()
  await card(c).click({button:'right'})
  await choice('delete').click()
  await page.locator('#dialogTitle').filter({hasText:'尚未结束'}).waitFor()
  await page.keyboard.press('Escape')
  assert.equal((await post('detail',{id:c})).status,'awaiting_confirmation')
  await page.click('#rail [data-do=board]')
  await card(b,'.board').click({button:'right'})
  await choice('delete').click()
  await page.locator('#modal').waitFor()
  await page.keyboard.press('Escape')
  assert.equal(writes.length,2)
  await page.click('#rail [data-do=home]')
  await page.locator(row(b,'.recent')+' .jobMore').click()
  await choice('delete').click()
  await submit('移到回收站')
  await absent(page,b);await absent(other,b)
  assert.equal(fs.existsSync(dir(b)),true)
  await page.reload({waitUntil:'domcontentloaded'})
  await card(a).waitFor()
  await select('trash')
  await card(b).waitFor()
  await page.setViewportSize({width:390,height:790})
  await page.locator(row(b,'.recent')+' .jobMore').tap()
  await choice('restore').waitFor()
  const box=await page.locator('#jobMenu').boundingBox()
  assert.ok(box.x>=0&&box.y>=0&&box.x+box.width<=390&&box.y+box.height<=790)
  await capture('mobile')
  await choice('restore').tap()
  await other.locator(row(b)).waitFor()
  await page.locator('[data-do=mainRecords]').tap()
  await card(b,'.recent').tap()
  await page.locator('#taskSettings').tap()
  await page.locator('#taskOptions [data-do=fileJob]').tap()
  await choice('delete').tap()
  await submit('移到回收站')
  await page.locator('#desk').waitFor({state:'hidden'})
  assert.equal(new URL(page.url()).hash,'')
  await page.setViewportSize({width:1230,height:760})
  await select('trash')
  await card(b).click({button:'right'})
  await choice('purge').click()
  await page.locator('#fields').filter({hasText:b}).waitFor()
  await capture('permanent')
  await submit('永久删除')
  await absent(page,b)
  await until(()=>!fs.existsSync(dir(b)))
  await post('detail',{id:b},400)
  assert.ok(fs.existsSync(dir(a)))
  assert.equal((await post('detail',{id:c})).status,'awaiting_confirmation')
  assert.deepEqual(writes.map(r=>r.op),['archive','unarchive','delete','restore','delete','purge'])
  assert.ok(writes.every(r=>r.job_id===b))
  await select('all')
  await card(a).click()
  await page.locator('#identity').filter({hasText:'通用助手'}).waitFor()
  await page.selectOption('#language','en')
  assert.equal(await page.locator('#filter option[value="all"]').textContent(),'Open')
  assert.equal(await page.locator('#notice span').textContent(),'Session and working copy deleted from this device.')
  const untranslated=await page.evaluate(()=>{
   const walk=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT),out=[]
   while(walk.nextNode()){
    const node=walk.currentNode,owner=node.parentElement
    if(!node.data.trim()||!owner?.getClientRects().length||owner?.closest('pre,code,textarea,[data-user-content],.jobRow,.markdown,.copyBlock'))continue
    if(/[\u3400-\u9fff]/.test(node.data))out.push(node.data.trim())
   }
   return [...new Set(out)]
  })
  assert.deepEqual(untranslated,[],'可见工作台操作文案应完整切换为英文，用户输入仍保留原文')
  const untranslatedAttributes=await page.evaluate(()=>{
   const skip='#jobs,#overview,#cleanup,#notice,#activity,#content,#insights,#queue,#banner,#identity,#fields,#taskOptions,#tabs,#jobMenu,#xterm,pre,code,textarea,[data-user-content],.markdown,.copyBlock,.jobRow,.assistantName'
   const out=[]
   for(const el of document.querySelectorAll('[placeholder],[title],[aria-label]')){
    if(!el.getClientRects().length||el.closest(skip))continue
    for(const name of ['placeholder','title','aria-label']){
     const value=el.getAttribute(name)
     if(value&&/[\u3400-\u9fff]/.test(value))out.push(name+': '+value)
    }
   }
   return [...new Set(out)]
  })
  assert.deepEqual(untranslatedAttributes,[],'可见控件提示和无障碍名称应切换为英文')
  await page.locator('#tabs [data-arg="terminal"]').click()
  await page.locator('#console').waitFor({state:'visible'})
  const terminalLeftovers=await page.evaluate(()=>{
   const walk=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT),out=[]
   while(walk.nextNode()){
    const node=walk.currentNode,owner=node.parentElement
    if(!node.data.trim()||!owner?.getClientRects().length||owner?.closest('pre,code,textarea,[data-user-content],.jobRow,.markdown,.copyBlock,#xterm'))continue
    if(/[\u3400-\u9fff]/.test(node.data))out.push(node.data.trim())
   }
   return [...new Set(out)]
  })
  assert.deepEqual(terminalLeftovers,[],'终端页固定控件应随语言切换')
  await page.locator('#tabs [data-arg="chat"]').click()
  await page.locator('#taskSettings').click()
  assert.equal(await page.locator('#taskDrawer h2').textContent(),'Task settings')
  await page.keyboard.press('Escape')
  await page.locator('#taskDrawer').waitFor({state:'hidden'})
  await page.keyboard.press('Escape')
  await page.locator('#rail').filter({hasText:'Sessions'}).waitFor()
  assert.match(await page.locator(row(a)).innerText(),/保留这条历史/)
  assert.match(await page.locator(row(a)).innerText(),/Cancelled/)
  await capture('english')
  await card(a).click({button:'right'})
  await page.locator('#jobMenu [data-history="archive"]').waitFor()
  await page.locator('#jobMenu [data-history="archive"]').click()
  await page.selectOption('#filter','archive')
  await card(a).waitFor()
  await page.locator(row(a)+' .jobMore').click()
  await page.locator('#jobMenu [data-history="unarchive"]').click()
  await page.selectOption('#filter','all')
  await card(a).waitFor()
  await page.click('#themeMode')
  assert.equal(await page.locator('html').getAttribute('data-theme'),'dark')
  assert.equal(await page.locator('html').evaluate(el=>getComputedStyle(el).getPropertyValue('--paper').trim()),'#101010')
  assert.equal(await page.locator('#xterm').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(16, 16, 16)')
  await page.screenshot({path:path.resolve('development/screenshots/job-history/black-theme.png')})
  await page.click('#themeMode')
  assert.equal(await page.locator('html').getAttribute('data-theme'),'light')
  assert.equal(await page.locator('html').evaluate(el=>getComputedStyle(el).getPropertyValue('--paper').trim()),'#fff')
  const diffPalette=async()=>page.evaluate(()=>{
   const probe=document.createElement('div')
   probe.className='patchView'
   probe.innerHTML='<div class="d2h-wrapper"><span class="d2h-lines-added">+2</span><span class="d2h-lines-deleted">-1</span><table><tbody><tr><td class="d2h-ins">+</td><td class="d2h-del">-</td><td class="d2h-info">@@</td></tr></tbody></table></div>'
   document.body.append(probe)
   const out=[...probe.querySelectorAll('.d2h-lines-added,.d2h-lines-deleted,.d2h-ins,.d2h-del,.d2h-info')].map(el=>{
    const style=getComputedStyle(el)
    return [style.color,style.backgroundColor,style.borderTopColor]
   })
   probe.remove()
   return out
  })
  for(const theme of ['light','dark']){
   await page.locator('[data-do="settings"]').click()
   await page.locator('#fields select[name="theme"]').selectOption(theme)
   await submit('Apply')
   const colors=await diffPalette()
   const channels=value=>[...value.matchAll(/\d+/g)].slice(0,3).map(match=>Number(match[0]))
   for(const value of colors.flat()){
    const rgb=channels(value)
    if(rgb.length===3)assert.equal(new Set(rgb).size,1,`${theme} diff must use grayscale colors: ${value}`)
   }
  }
  await page.locator('[data-do="settings"]').click()
  await page.locator('#fields select[name="theme"]').selectOption('system')
  await submit('Apply')
  await page.emulateMedia({colorScheme:'dark'})
  assert.equal(await page.locator('html').getAttribute('data-theme'),'system')
  assert.equal(await page.locator('html').evaluate(el=>getComputedStyle(el).getPropertyValue('--paper').trim()),'#101010')
  await page.emulateMedia({colorScheme:'light'})
  await until(async()=>await page.locator('html').evaluate(el=>getComputedStyle(el).getPropertyValue('--paper').trim())==='#fff')
  assert.equal(await page.locator('#xterm').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(255, 255, 255)')
  await page.locator('[data-do="settings"]').click()
  await page.locator('#fields select[name="theme"]').selectOption('light')
  await submit('Apply')
  await page.reload({waitUntil:'domcontentloaded'})
  await page.locator('#connection').waitFor()
  assert.equal(await page.locator('#language').inputValue(),'en')
  assert.equal(await page.locator('html').getAttribute('data-theme'),'light')
  await page.selectOption('#language','zh')
  assert.equal(await page.locator('#filter option[value="all"]').textContent(),'未归档')
  assert.match(await page.locator('#rail').innerText(),/项目会话/)
  assert.deepEqual(errors,[])
  t.diagnostic('Chromium '+browser.version()+' · 两个真实工作台页面 · 桌面、390px 触摸屏、中英文与黑白主题')
 }catch(error){
  t.diagnostic(JSON.stringify({ids:{a,b,c},rendered:await page.locator('[data-job]').evaluateAll(rows=>rows.map(r=>({job:r.dataset.job,tag:r.tagName,cls:r.className,text:r.innerText.slice(0,80)}))),jobs:await page.locator('#jobs').evaluate(el=>el.outerHTML.slice(0,3000)),errors,writes:writes.map(x=>x.op),text:(await page.locator('body').innerText()).slice(-900)}))
  throw error
 }
})
