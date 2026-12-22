// Real offline desk and Chromium. Kill the process only after the second
// request reaches live preview, then drop the recovery acknowledgement.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {desk,sandbox,until} from '../demo/helpers.mjs'
import {unzipSync} from 'fflate'

const pkg=path.resolve('development/tools/browser/node_modules')
const font=path.join(pkg,'@fontsource/noto-sans-sc')
const output=path.resolve(process.env.RELAY_RECOVERY_SCREENSHOTS??'development/screenshots/recovery')
test('工作台重启后取回副本，恢复回包断开时只读回执，保留队首和原任务',{timeout:45000},async t=>{
 const env=sandbox(t)
 Object.assign(process.env,env.env)
 const first=await desk(t,env)
 // A real disconnect normally resumes before the browser can inspect the
 // interrupted copy. Exercise the explicit, persistent manual policy here.
 const policy=await first.post('action',{action:'local_recovery_policy',op:'get'})
 assert.equal(policy.mode,'autonomous')
 const manual=await first.post('action',{action:'local_recovery_policy',op:'save',mode:'manual',expected_version:policy.version})
 assert.equal(manual.mode,'manual')
 const {id}=await first.post('new',{provider:'xingchi',task:'资料统计 71 和 13',access:'exec',effort:'persistent'})
 await first.post('confirm',{id,revision:1})
 const ready=await until(async()=>{
  const d=await first.post('detail',{id})
  return d.status==='answered'&&d
 })
 const old=fs.readFileSync(path.join(first.state,'jobs',id,'turns','1','files','summary.md'))
 assert.match(old.toString(),/合计 84/)
 const stamp=d=>({job_id:id,operation_id:randomUUID(),expected_version:d.event})
 await first.post('draft',{id,text:'请继续统计 27 和 5',...stamp(ready)})
 await until(async()=>{
  const d=await first.post('detail',{id})
  return d.status==='running'&&d.usage.turns===2&&!!d.preview_text
 })
 await first.stop()
 const next=await desk(t,env)
 assert.deepEqual(await next.post('action',{action:'local_recovery_policy',op:'get'}),manual)
 const after=await next.post('detail',{id})
 assert.equal(after.status,'interrupted')
 const queued=await next.post('action',{action:'worker_enqueue',message:'尚未发送的内容 230',...stamp(after)})
 const base=next.base
 const {default:binary}=await import(path.join(pkg,'@sparticuz/chromium/build/esm/index.js'))
 const {chromium}=await import(path.join(pkg,'playwright-core/index.mjs'))
 const downloadsPath=fs.mkdtempSync(path.join(import.meta.dirname,'recovery-download-'))
 t.after(()=>fs.rmSync(downloadsPath,{recursive:true,force:true}))
 const browser=await chromium.launch({env:env.env,executablePath:await binary.executablePath(),headless:true,
   args:binary.args.filter(s=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content)/.test(s)),
   downloadsPath})
 t.after(()=>browser.close())
 const context=await browser.newContext({viewport:{width:1180,height:815},locale:'zh-CN',timezoneId:'Asia/Shanghai',serviceWorkers:'block'})
 context.setDefaultTimeout(7500)
 const errors=[],writes=[],lookups=[]
 await context.route('**/*',async route=>{
  const r=route.request()
  if(!r.url().startsWith(base)){errors.push('外部请求');return route.abort()}
  const file=r.url().slice(base.length)
  if(/^files\/noto-sans-sc-[\w-]+\.woff2?$/.test(file))return route.fulfill({body:fs.readFileSync(path.join(font,file)),contentType:'font/woff2'})
  if(file==='rebuild'){
   writes.push(r.postDataJSON().operation_id)
   const res=await route.fetch()
   assert.equal(res.status(),200)
   return route.abort('connectionreset')
  }
  if(file==='action'&&r.postDataJSON().action==='local_rebuild_receipt')lookups.push(r.postDataJSON().operation_id)
  return route.continue()
 })
 const page=await context.newPage()
 page.on('pageerror',e=>errors.push(e.name))
 page.on('response',r=>{if(r.status()>=400)errors.push(r.status())})
 await page.goto(base+'#'+id)
 await page.addStyleTag({content:fs.readFileSync(path.join(font,'400.css'),'utf8')+'\n:root{font-family:"Noto Sans SC",sans-serif}'})
 const see=(selector,hasText)=>page.locator(selector).filter({hasText}).first().waitFor()
 const capture=async name=>{
  fs.mkdirSync(output,{recursive:true})
  await page.evaluate(()=>document.fonts.ready)
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)
  await page.screenshot({path:path.join(output,name+'.png'),animations:'disabled'})
 }
 await see('#banner','取回中断副本')
 await page.click('#banner [data-do=recoverFiles]')
 await see('#recoveryCopies',createHash('sha256').update(old).digest('hex'))
 await capture('saved-work')
 const download=page.waitForEvent('download')
 await page.click('#fields [data-do=getRecoveryCopy]')
 const file=await download
 assert.equal(file.suggestedFilename(),'summary.md')
 assert.deepEqual(fs.readFileSync(await file.path()),old)
 const zipDownload=page.waitForEvent('download')
 await page.click('#fields [data-do=recoveryZip]')
 const zip=await zipDownload
 assert.match(zip.suggestedFilename(),/-recovery-[a-f0-9]{12}\.zip$/)
 const saved=unzipSync(fs.readFileSync(await zip.path()))
 assert.deepEqual(Buffer.from(saved['files/summary.md']),old)
 assert.equal(JSON.parse(Buffer.from(saved['manifest.json'])).partial,true)
 assert.equal((await next.post('detail',{id})).usage.turns,2)
 await page.keyboard.press('Escape')
 await page.setViewportSize({width:390,height:844})
 await page.click('#banner [data-do=rebuild]')
 await see('#fields','请继续统计 27 和 5')
 assert.doesNotMatch(await page.innerText('#fields'),/尚未发送的内容 230|合计 32/)
 await capture('restore-mobile')
 await page.click('#submit')
 await see('#identity','已答复')
 assert.equal(writes.length,1)
 assert.deepEqual(lookups,writes)
 const final=await next.post('detail',{id})
 assert.equal(final.generation,1)
 assert.equal(final.usage.turns,3)
 assert.equal(final.usage.handoffs,1)
 assert.equal(final.queue[0].id,queued.message_id)
 assert.deepEqual(errors,[])
})
