// Exercise the real workbench, queue and database in an isolated source build.
// The browser transport accepts only local reads and creation of queued tasks.
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {assets} from './browser.mjs'
import {isolated,sha} from './extension-fixture.mjs'

test('排队表单勾选与粘贴编号、条件传递、等待说明及跳转前置任务',{timeout:45000},async t=>{
  const {api,env,hash}=await isolated(t)
  const create=task=>api.submitDesk({provider:'demo',access:'text',task}).id
  const one=create('前置甲 <img src=outside> '+('a'.repeat(92)))
  const two=create('前置乙')
  const pkg=path.resolve('development/tools/browser/node_modules')
  const {default:binary}=await import(path.join(pkg,'@sparticuz/chromium/build/esm/index.js'))
  const {chromium}=await import(path.join(pkg,'playwright-core/index.mjs'))
  const browser=await chromium.launch({executablePath:await binary.executablePath(),env,headless:true,
    args:binary.args.filter(x=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content)/.test(x))})
  t.after(()=>browser.close())
  const context=await browser.newContext({locale:'zh-CN',timezoneId:'Asia/Shanghai',serviceWorkers:'block',viewport:{width:390,height:844}})
  context.setDefaultTimeout(6000)
  const files=await assets(),base='https://panel.invalid/w/queue/',submissions=[],errors=[]
  const page=await context.newPage()
  page.on('pageerror',err=>errors.push(err.message))
  await context.route('**/*',async route=>{
    const req=route.request()
    if(!req.url().startsWith(base)){errors.push('外部请求');return route.abort()}
    const endpoint=req.url().slice(base.length)||'index.html'
    if(files.has(endpoint))return route.fulfill({body:files.get(endpoint),contentType:endpoint.endsWith('.css')?'text/css':
      endpoint.endsWith('.js')?'text/javascript':'text/html; charset=utf-8'})
    if(endpoint==='updates')return route.fulfill({status:204})
    const v=req.postDataJSON()
    try{
      if(endpoint==='list')return route.fulfill({json:api.listJobs(v.offset,v.limit)})
      if(endpoint==='detail')return route.fulfill({json:api.describe(v.id,false)})
      if(endpoint==='new'){
        assert.ok(v.schedule,'不允许直接启动助手')
        const reply=api.submitDesk(v)
        submissions.push({v,id:reply.id})
        return route.fulfill({json:reply})
      }
      if(endpoint!=='action'||!['assistant_list','worker_queue','worker_diagnostics','conversation'].includes(v.action))
        throw Error('未预期请求 '+endpoint+' '+v.action)
      if(v.action==='worker_queue')assert.equal(v.op,'jobs')
      return route.fulfill({json:await api.deskAction(v)})
    }catch(err){
      errors.push(err.message)
      t.diagnostic(err.message)
      return route.fulfill({status:400,json:{error:err.message}})
    }
  })
  t.diagnostic('Chromium '+browser.version()+' 前端 '+sha(files.get('app.js'))+' 后端 '+hash)
  const click=selector=>page.locator(selector).click()
  const fill=(name,text)=>page.fill('#fields [name='+name+']',text)
  const see=(s,text)=>page.locator(s).filter({hasText:text}).first().waitFor()
  const width=async()=>{
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&
      document.querySelector('#fields').scrollWidth<=document.querySelector('#fields').clientWidth))
    assert.equal(await page.locator('#fields img').count(),0)
  }
  await page.goto(base)
  await see('#overview','按任务选权限')
  await click('.bar [data-do=new]')
  await page.selectOption('#fields [name=provider]','demo')
  await fill('task','等本人接受两项前置答复后再核对')
  await click('#taskSchedule > summary')
  await page.check('[name=scheduled]')
  await fill('priority','9')
  await fill('group','g'.repeat(64))
  await fill('deadline','2099-12-21T11:35')
  await page.selectOption('#fields [name=requirement]','accepted')
  await click('#submit')
  await see('#formError','前置任务')
  assert.equal(submissions.length,0)
  await click('#taskSchedule details summary')
  await page.check('#taskSchedule [name="depends_'+one+'"]')
  await fill('depends',one+'，\n'+two.toUpperCase())
  await width()
  await click('#submit')
  await page.locator('#modal').waitFor({state:'hidden'})
  await see('#identity','已排队')
  await see('#content','等待条件为全部本人接受')
  await see('#content','未自动附加任何前置材料')
  assert.equal(await page.locator('#content [data-do=job]').count(),2)
  assert.equal(await page.locator('#content [data-do=confirm]').count(),0)
  assert.equal(submissions.length,1)
  const [{v,id}]=submissions
  assert.deepEqual(v.schedule,{priority:9,group:'g'.repeat(64),deadline:Date.parse('2099-12-21T11:35:00+08:00'),
    depends_on:[one,two],requirement:'accepted'})
  for(const key of Object.keys(v))assert.doesNotMatch(key,/^(scheduled|priority|deadline|group|requirement|depends.*)$/)
  assert.doesNotMatch(JSON.stringify(v),/前置甲|前置乙|outside/)
  const queue=(await api.deskAction({action:'worker_queue',op:'jobs'})).jobs
  const item=queue.find(row=>row.job_id===id)
  assert.equal(item.schedule.requirement,'accepted')
  assert.ok(item.wait_reasons.includes('dependency'))
  t.diagnostic('提交编号去重，按本机时区解析截止时间，无额外表单字段或前置内容')
  const show=async source=>{
    if(source==='#rail'&&await page.locator('#rail').isHidden())await click('.bar [data-do=drawer]')
    await click(source+' [data-do=schedule]')
    await see('#dialogTitle','调度队列')
    await see('#fields','等待全部前置任务给出完整答复')
    await see('#fields','前置任务均需本人接受答复')
    await see('#fields','前置甲')
    await width()
  }
  await show('#content')
  await click('#fields [data-do=job][data-arg="'+one+'"]')
  await page.locator('#modal').waitFor({state:'hidden'})
  await page.waitForURL('**/#'+one)
  await see('#identity','待确认')
  await page.setViewportSize({width:1170,height:900})
  await show('#rail')
  await click('#fields [data-do=job][data-arg="'+id+'"]')
  await page.locator('#modal').waitFor({state:'hidden'})
  await page.waitForURL('**/#'+id)
  await see('#identity','已排队')
  assert.deepEqual(errors,[])
  t.diagnostic('390 像素窄屏和桌面无溢出，队列等待原因与目标条件分开显示，跳转会关闭弹窗')
})
