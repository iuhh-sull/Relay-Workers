import {openSection} from './navigation.mjs'
// Real package endpoints and a synthetic, unconfirmed task. No worker or
// provider is started. Set RELAY_TEST_PLUGIN to test an isolated build.
import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {desk,plugin,sandbox} from '../demo/helpers.mjs'

test('任务配置保留创建时版本与本人改档，默认配置编辑器使用最新版本，历史缺失时仍可查看快照',{timeout:45000},async t=>{
  const env=sandbox(t)
  Object.assign(process.env,env.env)
  const {post,base}=await desk(t,env,false)
  const assistant_id='任务配置检查'
  const save=(expectedVersion,values)=>post('action',{action:'local_config',assistant_id,
    op:'set',operationId:randomUUID(),expectedVersion,values})
  await save(0,{model_reasoning_effort:'persistent',hide_agent_reasoning:false,
    approval_policy:'never',model_context_window:46000,model_verbosity:'low'})
  const {id}=await post('new',{assistant_id,provider:'xingchi',task:'保留此任务配置',config_version:1,
    cli:{model_verbosity:'high'}})
  const prior=await post('detail',{id})
  await post('effort',{id,effort:'ultra',operation_id:randomUUID(),revision:prior.revision,expected_version:prior.event})
  const first=await post('detail',{id})
  assert.equal(first.status,'awaiting_confirmation')
  await save(1,{model_reasoning_effort:'medium',model_context_window:96000})
  const pkg=path.resolve('development/tools/browser/node_modules')
  const font=path.join(pkg,'@fontsource/noto-sans-sc')
  const {default:binary}=await import(path.join(pkg,'@sparticuz/chromium/build/esm/index.js'))
  const {chromium}=await import(path.join(pkg,'playwright-core/index.mjs'))
  const browser=await chromium.launch({env:env.env,executablePath:await binary.executablePath(),headless:true,
    args:binary.args.filter(x=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content)/.test(x))})
  t.after(()=>browser.close())
  const context=await browser.newContext({locale:'zh-CN',timezoneId:'UTC',serviceWorkers:'block',viewport:{width:1200,height:900}})
  context.setDefaultTimeout(5500)
  const errors=[],writes=[],history=[]
  let missing=false
  await context.route('**/*',async route=>{
    const req=route.request()
    if(!req.url().startsWith(base)){errors.push('外部请求');return route.abort()}
    const file=req.url().slice(base.length)
    if(/^files\/noto-sans-sc-[\w-]+\.woff2?$/.test(file))
      return route.fulfill({body:fs.readFileSync(path.join(font,file)),contentType:'font/woff2'})
    if(req.method()==='POST'){
      const v=req.postDataJSON()
      if(file==='action'&&v.action==='local_config'){
        if(v.op==='set')writes.push(v)
        if(v.op==='get'&&v.version!==undefined){
          history.push(v.version)
          if(missing)return route.fulfill({status:400,json:{error:'无历史记录'}})
        }
      }else if(!['detail','list'].includes(file)&&!(file==='action'&&['worker_diagnostics','conversation','assistant_list'].includes(v.action))){
        errors.push([file,v.action])
        return route.abort()
      }
    }
    return route.continue()
  })
  const hash=file=>createHash('sha256').update(fs.readFileSync(path.join(plugin,file))).digest('hex')
  t.diagnostic('Chromium '+browser.version()+' 前端 '+hash('panel/app.js')+' 后端 '+hash('server.mjs'))
  const page=await context.newPage()
  page.on('pageerror',err=>errors.push(err.message))
  const click=sel=>page.locator(sel).click()
  const see=(s,text)=>page.locator(s).filter({hasText:text}).first().waitFor()
  const content='#content',task='#content > section'
  const checkWidth=async()=>assert.ok(await page.locator(content).evaluate(el=>
    el.scrollWidth<=el.clientWidth && document.documentElement.scrollWidth<=innerWidth))
  await page.goto(base+'#'+id)
  await page.addStyleTag({content:fs.readFileSync(path.join(font,'400.css'),'utf8')+'\n:root{font-family:"Noto Sans SC",sans-serif}'})
  await see('#identity','待确认')
  await openSection(page,'config')
  await see(content,'助手配置版本已变化')
  await see(content,'配置中心 · 版本 2')
  await see(content,'medium')
  for(const item of ['persistent','ultra · 本人调整','high · 本次任务','46000 · 助手','否 · 助手','approval_policy','未报告'])
    await see(task,item)
  assert.doesNotMatch(await page.textContent(task),/medium|96000/)
  await checkWidth()
  await click('#content [data-do=configure]')
  await page.selectOption('#fields [name=effort]','xhigh')
  await click('#submit')
  await see('#fields','xhigh')
  await click('#submit')
  await see('#dialogTitle','已保存')
  await page.keyboard.press('Escape')
  await see(content,'配置中心 · 版本 3')
  await see(content,'xhigh')
  assert.equal(writes.length,1)
  assert.equal(writes[0].expectedVersion,2)
  assert.doesNotMatch(await page.textContent(task),/xhigh|96000/)
  assert.deepEqual((await post('detail',{id})).config_snapshot,first.config_snapshot)
  await page.setViewportSize({width:390,height:844})
  await checkWidth()
  await page.locator(content).evaluate(el=>el.scrollTop=0)
  if(process.env.RELAY_CONFIG_SCREENSHOT)await page.screenshot({path:process.env.RELAY_CONFIG_SCREENSHOT})
  missing=true
  await click('#content [data-do=read]')
  await see(task,'未取到该版本')
  await see(task,'ultra · 本人调整')
  await see(content,'配置中心 · 版本 3')
  assert.doesNotMatch(await page.textContent(task),/xhigh|persistent|96000/)
  assert.ok(history.length>=3&&history.every(n=>n===1))
  assert.deepEqual(errors,[])
  assert.equal((await post('detail',{id})).event,first.event)
  t.diagnostic('助手版本 1 → 2 → 3。仅编辑新任务默认值，原任务版本和快照保持不变。390 像素宽度通过。')
})
