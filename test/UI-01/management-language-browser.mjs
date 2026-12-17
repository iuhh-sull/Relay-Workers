import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {desk,sandbox} from '../demo/helpers.mjs'

test('管理页即时切换语言，窄屏保留筛选和搜索',{timeout:45000},async t=>{
 const env=sandbox(t)
 const {post,base}=await desk(t,env,false)
 const registry=await post('action',{action:'local_sites',op:'list'})
 await post('action',{action:'local_sites',op:'register',provider:'profile-test',model:'tiny',baseURL:'http://127.0.0.1:11995/v1',
  endpoint_scope:'loopback',auth_mode:'none',confirmed_local:true,operation_id:randomUUID(),expected_hash:registry.registry_hash})
 await post('action',{action:'assistant_create',assistant_id:'new-profile',values:{},expectedVersion:0,operationId:randomUUID()})
 const modules=path.resolve('development/tools/browser/node_modules')
 const {default:binary}=await import(path.join(modules,'@sparticuz/chromium/build/esm/index.js'))
 const {chromium}=await import(path.join(modules,'playwright-core/index.mjs'))
 const browser=await chromium.launch({executablePath:await binary.executablePath(),env:env.env,headless:true,
  args:binary.args.filter(v=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content|single-process)/.test(v))})
 t.after(()=>browser.close())
 const page=await browser.newPage({locale:'zh-CN',viewport:{width:1300,height:835},serviceWorkers:'block'})
 page.setDefaultTimeout(6500)
 const errors=[]
 const font=path.join(modules,'@fontsource/noto-sans-sc')
 page.on('pageerror',e=>errors.push(e.message))
 await page.route('**/*',route=>{
  const url=route.request().url()
  if(!url.startsWith(base)){errors.push('non-local request');return route.abort()}
  const suffix=url.slice(base.length)
  if(/^files\/noto-sans-sc-[\w-]+\.woff2?$/.test(suffix))
   return route.fulfill({body:fs.readFileSync(path.join(font,suffix)),contentType:'font/woff2'})
  return route.continue()
 })
 const output=process.env.RELAY_MANAGEMENT_EVIDENCE
 const snap=async name=>{
  if(!output)return
  fs.mkdirSync(output,{recursive:true})
  await page.evaluate(()=>document.fonts.ready)
  await page.screenshot({path:path.join(output,name+'.png')})
 }
 const click=s=>page.locator(s).click()
 const dismiss=()=>click('#modal footer [data-do=dismiss]')
 const locale=lang=>page.selectOption('#language',lang)
 const issues=[]
 const scan=async(name,scope='#overview')=>{
  await page.waitForSelector(scope)
  const found=await page.evaluate(scope=>{
   const root=document.querySelector(scope)
   for(const d of root.querySelectorAll('details'))d.open=true
   const problems=[]
   for(const el of [root,...root.querySelectorAll('*')]){
    if(!el.getClientRects().length||el.closest('pre,code,textarea,[data-user-content],.markdown,.copyBlock'))continue
    const a=[...el.childNodes].filter(n=>n.nodeType===Node.TEXT_NODE).map(n=>n.data.trim()).filter(Boolean)
    a.push(...['aria-label','placeholder','title'].map(attr=>el.getAttribute(attr)).filter(Boolean))
    for(const label of a)if(/[\u3400-\u9FFF]/.test(label))problems.push(label.slice(0,110))
    if(el.clientWidth&&el.scrollWidth>el.clientWidth+2&&el.tagName!=='INPUT')problems.push('overflow '+(el.id||el.className||el.tagName)+' '+el.clientWidth+'/'+el.scrollWidth)
    if(el.getBoundingClientRect().right>innerWidth+1)problems.push('offscreen '+(el.id||el.className||el.tagName))
   }
   return [...new Set(problems)]
  },scope)
  if(found.length)issues.push({name,found})
 }
 const modal=async(action,name=action)=>{
  await click('#overview [data-do="'+action+'"]')
  await scan(name,'#modal[open]')
 }
 const management=async(section,action)=>{
  await click('#overview [data-arg="'+section+'/default"]')
  await page.waitForSelector('#overview [data-do="'+action+'"]')
  const title=await page.textContent('#overview h1')
  await locale('zh')
  assert.notEqual(await page.textContent('#overview h1'),title)
  await locale('en')
  assert.equal(await page.textContent('#overview h1'),title)
  await scan(section)
  await snap(section)
 }
 const back=async()=>{
  await click('#overview [data-do=assistants]')
  await page.waitForSelector('#overview [data-do=createAssistant]')
 }
 await page.goto(base)
 await page.addStyleTag({content:fs.readFileSync(path.join(font,'400.css'),'utf8')+'\n:root {font-family:"Noto Sans SC",sans-serif}'})
 await click('#rail [data-do=assistants]')
 await page.waitForSelector('#overview [data-do=createAssistant]')
 await page.fill('#query','测试')
 for(const width of [1300,390,320]){
  await page.setViewportSize({width,height:800})
  await locale('zh')
  assert.equal(await page.textContent('#overview h1'),'独立助手')
  await locale('en')
  assert.equal(await page.textContent('#overview h1'),'Assistants')
  assert.equal(await page.inputValue('#query'),'测试')
  await page.fill('#query','')
  await scan('assistants-'+width)
  await scan('header-'+width,'.bar')
  await page.evaluate(()=>document.fonts.ready)
  await snap('assistants-'+width)
  const widths=await page.evaluate(()=>{
   return ['#language','#query','#project'].map(selector=>{
    const el=document.querySelector(selector)
    const style=getComputedStyle(el),ctx=document.createElement('canvas').getContext('2d')
    ctx.font=style.font
    const text=el.selectedOptions?.[0]?.label??el.placeholder
    const required=ctx.measureText(text).width+parseFloat(style.paddingLeft)+parseFloat(style.paddingRight)+(el.tagName==='SELECT'?16:0)
    return [selector,el.clientWidth,Math.floor(required)]
   })
  })
  for(const [id,avail,required] of widths)if(avail<required)issues.push([id,width,avail,required])
  await page.fill('#query','测试')
 }
 await modal('createAssistant')
 await dismiss()
 await click('#overview [data-do=ceiling][data-arg=default]')
 await scan('ceiling','#modal[open]')
 await dismiss()
 await management('permissions','requestGrant')
 await modal('requestGrant')
 await dismiss()
 await back()
 await management('extensions','stage')
 await modal('stage')
 await dismiss()
 await back()
 await management('config','configure')
 for(const op of ['configure','importConfig','exportConfig','copyConfig','history']){
  await modal(op)
  await dismiss()
 }
 await modal('projectConfig')
 await page.fill('[name=project_id]','sample')
 await click('#submit')
 await page.waitForSelector('#fields input[name=model]')
 await scan('project settings','#modal[open]')
 assert.deepEqual(errors,[])
 assert.deepEqual(issues,[])
})
