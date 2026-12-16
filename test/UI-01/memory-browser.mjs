import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import path from 'node:path'
import {assets} from './browser.mjs'

const root=mkdtempSync(path.join(import.meta.dirname,'mem-test-'))
const pkg=path.resolve('development/tools/browser/node_modules')
const env={PATH:process.env.PATH,HOME:root,TMPDIR:root}
Object.assign(process.env,env)
let browser
try {
  const {default:binary}=await import(path.join(pkg,'@sparticuz/chromium/build/esm/index.js'))
  const {chromium}=await import(path.join(pkg,'playwright-core/index.mjs'))
  browser=await chromium.launch({executablePath:await binary.executablePath(),env,headless:true})
  const page=await browser.newPage({locale:'zh-CN',serviceWorkers:'block'})
  page.setDefaultTimeout(4500)
  const files=await assets(),base='https://panel.invalid/w/memory/',calls=[],errors=[]
  const assistant_id='样例',record={assistant_id,version:1,values:{},runtime:{}}
  page.on('pageerror',err=>errors.push(err.message))
  await page.route('**/*',route=>{
    const req=route.request()
    if(!req.url().startsWith(base))return route.abort()
    const key=req.url().slice(base.length)||'index.html'
    if(files.has(key))return route.fulfill({body:files.get(key),contentType:key.endsWith('.css')?'text/css':key.endsWith('.js')?'text/javascript':'text/html; charset=utf-8'})
    if(key==='updates')return route.fulfill({status:204})
    const v=req.postDataJSON(),reply=json=>route.fulfill({json})
    calls.push(v)
    if(key==='list')return reply({jobs:[],roles:['general'],providers:[{id:'keyruo',model:'gpt'}]})
    if(key==='new')return reply({id:'synthetic',operation_id:v.operation_id})
    if(key==='detail')return reply({job_id:'synthetic',assistant_id,task:'草案',status:'awaiting_confirmation',event:1,revision:1,usage:{}})
    if(v.action==='worker_diagnostics')return reply({job_id:v.job_id,version:1,paused:false})
    if(v.action==='conversation')return reply({items:[],more:false})
    if(v.action==='assistant_list')return reply({assistants:[record]})
    if(v.action==='local_config')return reply(record)
    if(v.action==='local_retention'){
      if(v.op==='usage')return reply({bytes:800,limit_bytes:1000,warning:'near',ratio:.8,fts5:true})
      if(v.op==='preview')return reply({filter:{assistant_id,mode:v.mode},token:'fake',count:2,bytes:158,protected_count:1,expires_at:Date.now()+60000})
      if(v.op==='confirm')return reply({deleted:2,bytes:158,protected_count:1})
    }
    errors.push(key)
    return route.abort()
  })
  const click=selector=>page.locator(selector).click(),submit=()=>click('#submit'),close=()=>click('#modal>.row [data-do=dismiss]')
  const title=t=>page.locator('#dialogTitle').filter({hasText:t}).waitFor()
  const confirmations=()=>calls.filter(v=>v.op==='confirm')
  await page.goto(base)
  await click('#rail [data-do=assistants]')
  for(const mode of ['expired','history']){
    await click('[data-do=retention]')
    await click('[data-do=retentionPreview]')
    if(mode==='history')await page.selectOption('[name=mode]',mode)
    await submit()
    await title('核对记忆清理范围')
    assert.equal(calls.at(-1).mode,mode)
    await submit()
    assert.equal(confirmations().length,0)
    if(mode==='history'){
      await page.check('[name=ack]')
      await submit()
      await title('清理回执')
      assert.equal(confirmations().length,1)
      assert.equal(confirmations()[0].assistant_id,assistant_id)
      assert.equal(confirmations()[0].mode,'history')
    }
    await close()
  }
  await click('[data-do=manage][data-arg^="config/"]')
  await click('[data-do=configure]')
  await page.locator('#fields summary').filter({hasText:'CLI'}).click()
  await page.fill('[name=model_context_window]','32000')
  await page.selectOption('[name=hide_agent_reasoning]','false')
  await submit()
  await title('核对配置差异')
  assert.deepEqual(calls.at(-1).values,{model_context_window:32000,hide_agent_reasoning:false})
  await close()
  await click('#rail [data-do=assistants]')
  await click('[data-do=chatWith]')
  await page.fill('[name=task]','草案')
  await page.locator('#fields summary').filter({hasText:'自动接续参数'}).click()
  for(const [k,v] of Object.entries({threshold:30,token_ratio:.6,provider_reserve:9}))await page.fill('[name='+k+']',String(v))
  await submit()
  await page.locator('#identity').filter({hasText:'待确认'}).waitFor()
  assert.deepEqual(calls.find(v=>v.task).continuity,{threshold:30,token_ratio:.6,provider_reserve:9})
  assert.deepEqual(errors,[])
  console.log('合成浏览器测试通过 · 取消及未勾选均无写入，明确确认一次，CLI 字段与接续参数匹配')
} finally {await browser?.close();rmSync(root,{recursive:true,force:true})}
