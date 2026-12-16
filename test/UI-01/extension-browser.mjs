// Real application UI and desk actions. Playwright supplies only the transport
// to a disposable source bundle. No external site, shared build or user profile.
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {assets} from './browser.mjs'
import {isolated,bytes,fields,sha} from './extension-fixture.mjs'

test('扩展工作台从选定文件登记、精确申请、本人审批到撤销与升版',{timeout:45000},async t=>{
  const {env,api,hash}=await isolated(t)
  const pkg=path.resolve('development/tools/browser/node_modules')
  const {default:binary}=await import(path.join(pkg,'@sparticuz/chromium/build/esm/index.js'))
  const {chromium}=await import(path.join(pkg,'playwright-core/index.mjs'))
  const browser=await chromium.launch({executablePath:await binary.executablePath(),env,headless:true,
    args:binary.args.filter(x=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content)/.test(x))})
  t.after(()=>browser.close())
  const context=await browser.newContext({locale:'zh-CN',timezoneId:'UTC',serviceWorkers:'block',viewport:{width:1170,height:900}})
  context.setDefaultTimeout(5500)
  const files=await assets(),base='https://panel.invalid/w/extensions/',requests=[],errors=[]
  t.diagnostic('Chromium '+browser.version()+' 前端 '+sha(files.get('app.js'))+' 后端 '+hash)
  const page=await context.newPage()
  page.on('pageerror',err=>errors.push(err.message))
  let corrupt=false
  await context.route('**/*',async route=>{
    const req=route.request()
    if(!req.url().startsWith(base)){errors.push('工作台以外的请求');return route.abort()}
    const endpoint=req.url().slice(base.length)||'index.html'
    if(files.has(endpoint))return route.fulfill({body:files.get(endpoint),contentType:endpoint.endsWith('.css')?'text/css':
      endpoint.endsWith('.js')?'text/javascript':'text/html; charset=utf-8'})
    if(endpoint==='updates')return route.fulfill({status:204})
    if(endpoint==='list')return route.fulfill({json:{jobs:[],roles:['general'],providers:[{id:'demo',model:'sim'}]}})
    if(endpoint!=='action'){errors.push(endpoint);return route.abort()}
    const v=req.postDataJSON()
    requests.push(v)
    if(!['assistant_list','local_extensions','local_permissions','local_assistant_ceiling'].includes(v.action)){
      errors.push(v.action)
      return route.abort()
    }
    try{
      const result=await api.deskAction(v)
      if(corrupt&&v.op==='preview')result.digest='c'.repeat(64)
      return route.fulfill({json:result})
    }catch(err){
      errors.push(err.message)
      return route.fulfill({status:400,json:{error:err.message}})
    }
  })
  const assistant_id='default'
  const count=op=>requests.filter(v=>v.op===op).length
  const see=(selector,text)=>page.locator(selector).filter({hasText:text}).first().waitFor()
  const click=selector=>page.locator(selector).click()
  const fill=(name,text)=>page.fill('#fields [name='+name+']',text)
  const submit=()=>click('#submit')
  const close=()=>click('#modal>.row [data-do=dismiss]')
  const title=text=>see('#dialogTitle',text)
  const openNotes=async()=>{
    await click('#rail [data-do=assistants]')
    await click('[data-do=manage][data-arg="extensions/default"]')
    await see('#overview','登记项目说明')
  }
  const register=async(version='1.0.0')=>{
    await click('[data-do=configure][data-arg=markdown]')
    await page.setInputFiles('#noteFile',{name:'SKILL.md',mimeType:'text/markdown',buffer:bytes})
    assert.equal(await page.inputValue('#fields [name=resource]'),'SKILL.md')
    await fill('resource',fields.resource)
    await fill('id',fields.id)
    await fill('version',version)
    await fill('description','<img src=x> 测试说明')
  }
  const check=async()=>{
    await click('[data-do=requestGrant][data-arg="review-notes"]')
    await title('检查项目说明授权')
    await fill('project','bundle')
    assert.equal(await page.inputValue('#fields [name=provider]'),'')
    await page.selectOption('#fields [name=provider]','demo')
    await submit()
  }
  const inspect=async()=>api.deskAction({action:'local_extensions',op:'inspect',assistant_id,id:fields.id})
  const permissions=async()=>api.deskAction({action:'local_permissions',op:'list',assistant_id})
  await page.goto(base)
  await openNotes()
  await click('[data-do=stage]')
  await page.locator('#fields [name=json]').waitFor()
  await close()
  await register()
  await close()
  assert.equal(count('preview'),0)
  await register()
  corrupt=true
  await submit()
  await see('#formError','清单预览与当前助手或版本不符')
  assert.equal(count('stage'),0)
  corrupt=false
  await submit()
  await title('核对项目说明')
  await see('#fields',sha(bytes))
  assert.equal(await page.locator('#fields img').count(),0)
  await close()
  assert.equal(count('stage'),0)
  await register()
  await submit()
  await title('核对项目说明')
  await submit()
  await title('项目说明已登记')
  await close()
  assert.equal(count('stage'),1)
  assert.equal((await inspect()).item.enabled,false)
  assert.equal(count('enable'),0)
  const item=(await inspect()).item
  assert.notEqual(item.digest,item.manifest.sha256)
  await check()
  await see('#fields','扩展已停用')
  assert.equal(await page.locator('#submit').isVisible(),false)
  await close()
  await click('[data-do=enableExt]')
  await submit()
  await title('已保存')
  await close()
  t.diagnostic('JSON 入口保留，取消和摘要错位不登记，独立启用前不申请')
  await page.setViewportSize({width:390,height:844})
  await check()
  await title('尚无此范围授权')
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&document.querySelector('#fields').scrollWidth<=document.querySelector('#fields').clientWidth))
  await fill('expiresAt','2020-01-01T00:00')
  await submit()
  await see('#formError','将来的到期时间')
  await close()
  assert.equal(count('request'),0)
  await check()
  await title('尚无此范围授权')
  const expiry=new Date(Date.now()+3600000).toISOString().slice(0,16)
  await fill('expiresAt',expiry)
  await submit()
  await title('待本人批准')
  await close()
  await check()
  await title('已有申请')
  assert.equal(await page.locator('#submit').isVisible(),false)
  await close()
  assert.equal(count('request'),1)
  assert.equal(count('approve'),0)
  const [pending]=(await permissions()).items
  assert.equal(pending.status,'pending')
  assert.deepEqual(pending.scope,{project:'bundle',provider:'demo',source:'project',purpose:'task-instructions',
    tool:'review-notes',resource:'docs/SKILL.md',operation:'read',digest:item.digest})
  assert.equal(pending.expiresAt,Date.parse(expiry+'Z'))
  t.diagnostic('390 像素宽屏幕检查通过。过期和取消均无写入，同范围一条待批申请')
  await page.setViewportSize({width:1170,height:900})
  const center='[data-do=manage][data-arg="permissions/default"]'
  await click(center)
  await click('[data-do=approve]')
  await see('#fields',item.digest)
  await submit()
  await title('已保存')
  await close()
  const ctx={assistant_id,project:'bundle',provider:'demo',purpose:'task-instructions'}
  const source=new Map([[fields.resource,bytes]])
  const loaded=api.loadInstructions(ctx,source)
  assert.equal(loaded.issues.length,0,JSON.stringify(loaded.issues))
  assert.match(loaded.text,/示例正文/)
  await openNotes()
  await see('#overview','本进程有加载回执')
  await check()
  await title('读取授权有效')
  await close()
  await click(center)
  await click('[data-do=revoke]')
  await submit()
  await title('已保存')
  await close()
  assert.throws(()=>api.checkInstructionReceipts(ctx,loaded.receipts))
  assert.equal(api.loadInstructions(ctx,source).text,'')
  await openNotes()
  await check()
  await title('原授权已撤销')
  const next={action:'local_extensions',assistant_id,operationId:randomUUID(),expectedVersion:2,
    op:'stage',manifest:{...item.manifest,version:'2.0.0'}}
  await api.deskAction(next)
  await fill('expiresAt',expiry)
  await submit()
  await see('#formError','扩展版本或状态有变化')
  await close()
  assert.equal(count('request'),1)
  assert.equal((await inspect()).item.enabled,false)
  assert.equal((await permissions()).items[0].status,'revoked')
  assert.equal(count('approve'),1)
  assert.doesNotMatch(JSON.stringify(requests),/示例正文|本段不应出现在登记请求中/)
  assert.ok(!JSON.stringify(requests).includes(bytes.toString('base64')))
  assert.deepEqual(errors,[])
  t.diagnostic('明确批准后加载，撤销即时失效，申请途中升级被拦截。无文件正文请求')
})
