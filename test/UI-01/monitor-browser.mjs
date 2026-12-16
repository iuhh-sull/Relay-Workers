import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {desk,sandbox,mcp,plugin} from '../demo/helpers.mjs'

test('正式包可启停监测、手动标记、导出、重启沿用和清空，演练版禁用',{timeout:40000},async t=>{
 const env=sandbox(t)
 Object.assign(process.env,env.env)
 const {post,base,state,stop,server}=await desk(t,env,false)
 const get=()=>post('action',{action:'local_monitor',op:'get'})
 const pkg=path.resolve('development/tools/browser/node_modules')
 const {default:binary}=await import(path.join(pkg,'@sparticuz/chromium/build/esm/index.js'))
 const {chromium}=await import(path.join(pkg,'playwright-core/index.mjs'))
 const downloadsPath=fs.mkdtempSync(path.join(import.meta.dirname,'monitor-download-'))
 t.after(()=>fs.rmSync(downloadsPath,{recursive:true,force:true}))
 const font=path.join(pkg,'@fontsource/noto-sans-sc')
 const browser=await chromium.launch({env:env.env,downloadsPath,executablePath:await binary.executablePath(),headless:true,
   args:binary.args.filter(x=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content)/.test(x))})
 t.after(()=>browser.close())
 const ctx=await browser.newContext({locale:'zh-CN',timezoneId:'UTC',serviceWorkers:'block',viewport:{width:1160,height:830}})
 const errors=[]
 ctx.setDefaultTimeout(5500)
 await ctx.route('**/*',route=>{
  const url=route.request().url()
  if(url.startsWith(base)){
   const file=url.slice(base.length)
   if(/^files\/noto-sans-sc-[\w-]+\.woff2?$/.test(file))
    return route.fulfill({body:fs.readFileSync(path.join(font,file)),contentType:'font/woff2'})
   return route.continue()
  }
  errors.push('外部请求');return route.abort()
 })
 const page=await ctx.newPage()
 page.on('pageerror',err=>errors.push(err.message))
 const button=name=>page.getByRole('button',{name,exact:true})
 const status=text=>page.locator('#monitorSettings [role=status]').filter({hasText:text}).waitFor()
 const field=name=>page.locator('#fields [name='+name+']')
 const save=()=>button('保存监测设置').click()
 const open=async()=>{
  await button('设置').click()
  await button('连接监测').click()
 }
 await page.goto(base)
 await page.addStyleTag({content:fs.readFileSync(path.join(font,'400.css'),'utf8')+'\n:root{font-family:"Noto Sans SC",sans-serif}'})
 await open()
 await status('监测已关闭')
 assert.equal(await field('public_checks').isDisabled(),true)
 assert.equal(fs.existsSync(path.join(state,'connection-monitor.sqlite')),false)
 await field('enabled').check()
 assert.equal(await field('public_checks').isChecked(),false)
 assert.equal(await field('public_checks').isEnabled(),true)
 await page.locator('#monitorSettings summary').click()
 await field('days').fill('3')
 await field('interval_seconds').fill('90')
 await save()
 await status('已保存 · 监测已开启')
 const first=await get()
 assert.equal(first.config.days,3)
 assert.equal(first.config.interval_seconds,90)
 assert.equal(first.pulse.beats,1)
 await page.getByText('手动标记其他窗口的故障',{exact:true}).click()
 await button('503').click()
 await status('已标记')
 assert.equal((await get()).rows[0].source,'manual')
 const [download]=await Promise.all([page.waitForEvent('download'),button('导出 JSON').click()])
 const report=JSON.parse(fs.readFileSync(await download.path(),'utf8'))
 assert.equal(report.rows[0].kind,'503')
 assert.doesNotMatch(JSON.stringify(report),/names|xingchi|keyruo|http:|https:|salt/)
 if(process.env.RELAY_MONITOR_SCREENSHOT)await page.screenshot({path:process.env.RELAY_MONITOR_SCREENSHOT})
 await page.setViewportSize({width:360,height:740})
 assert.ok(await page.evaluate(()=>['dialog','#fields'].every(s=>{
  const el=document.querySelector(s)
  return el.scrollWidth<=el.clientWidth+1
 })))
 await button('清空记录').click()
 await button('确认清空').click()
 await status('已清空')
 const cleared=await get()
 assert.equal(cleared.total,0)
 assert.equal(cleared.config.enabled,true)
 await post('action',{action:'local_monitor',op:'save',expected_version:first.config.revision,options:{
  enabled:false,public_checks:false,days:3,interval_seconds:90,max_events:5000}},400)
 await page.close()
 await stop()
 const call=await mcp(t,env,server)
 await call('worker_list')
 const next=await desk(t,env,false)
 const current=await next.post('action',{action:'local_monitor',op:'get'})
 assert.ok(current.pulse.beats>=1)
 assert.equal(current.config.enabled,true)
 assert.equal(current.config.days,3)
 await next.post('action',{action:'local_monitor',op:'save',expected_version:current.config.revision,
  options:{enabled:false,public_checks:false,days:3,interval_seconds:90,max_events:5000}})
 await next.post('action',{action:'local_monitor',op:'mark',kind:'503'},400)
 if(fs.existsSync(path.join(plugin,'demo.mjs'))){
  const demo=await desk(t,env,true)
  await demo.post('action',{action:'local_monitor',op:'get'},400)
 }
 assert.deepEqual(errors,[])
})
