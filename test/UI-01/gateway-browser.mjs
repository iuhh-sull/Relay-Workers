import {openSection} from './navigation.mjs'
// Isolated package UI. Only local synthetic reads, including 503 and recovery.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {plugin,sandbox} from '../demo/helpers.mjs'

test('390 像素等待、两分钟提醒、倒计时、用量与共享恢复状态',{timeout:30000},async t=>{
 const {env}=sandbox(t)
 Object.assign(process.env,env)
 const pkg=path.resolve('development/tools/browser/node_modules'),font=path.join(pkg,'@fontsource/noto-sans-sc')
 const {default:binary}=await import(path.join(pkg,'@sparticuz/chromium/build/esm/index.js'))
 const {chromium}=await import(path.join(pkg,'playwright-core/index.mjs'))
 const browser=await chromium.launch({env,executablePath:await binary.executablePath(),headless:true,
   args:binary.args.filter(x=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content)/.test(x))})
 t.after(()=>browser.close())
 const page=await browser.newPage({locale:'zh-CN',timezoneId:'UTC',serviceWorkers:'block',viewport:{width:390,height:844}})
 page.setDefaultTimeout(6000)
 const base='https://panel.invalid/w/gateway/',errors=[],now=Date.now()
 const d={job_id:'one',status:'running',role:'developer',provider:'keyruo',model:'sim',updated:now,task:'核对同站恢复',
   revision:1,event:10,queue:[],capabilities:{pause:true},live:true,usage:{used:0,attempts:2,retries:1},
   retry:{attempt:3,retry_index:2,retry_limit:5,scope:'site',cause:'cooldown',kind:'responses',category:'billing',
     since:now-121000,nextAt:now+35000,reason:'HTTP 503 · private-error'}}
 const shared={site:{phase:'cooldown',category:'billing',level:1,streak:3,until:d.retry.nextAt},model:null}
 const meta={job_id:d.job_id,channel:{shared},local:{attempts:2,retries:1},tokens:{total:10},
   recent_attempts:[{at:now-50000,kind:'responses',attempt:1,status:503,category:'billing',token_source:'reported',tokens:10},
    {at:now-20000,kind:'responses',attempt:2,status:503,category:'billing',token_source:'estimated',tokens:7,retry_decision:'eligible'}]}
 page.on('pageerror',err=>errors.push(err.message))
 await page.route('**/*',route=>{
  const req=route.request()
  if(!req.url().startsWith(base)){errors.push('external');return route.abort()}
  const file=req.url().slice(base.length)||'index.html'
  if(/^files\/noto-sans-sc-[\w-]+\.woff2?$/.test(file))return route.fulfill({path:path.join(font,file)})
  if(['index.html','style.css','app.js','terminal.js','terminal.css','fit.js'].includes(file))
    return route.fulfill({path:path.join(plugin,'panel',file)})
  if(file==='updates')return route.fulfill({status:204})
  const action=req.postDataJSON().action
  if(file==='list')return route.fulfill({json:{jobs:[{...d,id:d.job_id,title:d.task}],providers:[],roles:[]}})
  if(file==='detail')return route.fulfill({json:d})
  if(action==='conversation')return route.fulfill({json:{items:[]}})
  if(['worker_usage','worker_diagnostics'].includes(action))return route.fulfill({json:meta})
  errors.push([file,action]);return route.abort()
 })
 const scroll=async()=>assert.equal(await page.locator('#content').evaluate(el=>el.scrollWidth<=el.clientWidth&&document.documentElement.scrollWidth<=innerWidth),true)
 const see=(css,text)=>page.locator(css).filter({hasText:text}).first().waitFor()
 await page.goto(base+'#one')
 await page.addStyleTag({content:fs.readFileSync(path.join(font,'400.css'),'utf8')+'\n:root{font-family:"Noto Sans SC",sans-serif}'})
 await see('#notice','已等待两分钟')
 await page.click('#notice button')
 await openSection(page,'usage')
 await see('#content','本站 · 冷却中')
 await see('#content','本机估算输入 7 Token')
 await page.fill('#message','保留草稿')
 const selector='#content [data-wait-time]'
 const before=await page.innerText(selector)
 await page.waitForFunction(([css,v])=>document.querySelector(css)?.innerText!==v,[selector,before])
 assert.equal(await page.inputValue('#message'),'保留草稿')
 assert.equal(await page.isVisible('#notice'),false)
 assert.doesNotMatch(await page.innerText('body'),/private-error/)
 await scroll()
 if(process.env.RELAY_GATEWAY_SCREENSHOT)await page.screenshot({path:process.env.RELAY_GATEWAY_SCREENSHOT})
 shared.site=null
 d.retry=undefined;d.event++;d.status='answered'
 await page.click('#connection')
 await see('#content','均无共享冷却记录')
 assert.equal(await page.locator('[data-wait-card]').count(),0)
 assert.equal(await page.inputValue('#message'),'保留草稿')
 assert.deepEqual(errors,[])
 t.diagnostic('Chromium '+browser.version()+' · 模拟 503 后同站恢复，未发送任何写请求')
})
