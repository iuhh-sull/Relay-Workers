import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {createHash} from 'node:crypto'
import path from 'node:path'
import {desk,mcp,sandbox} from '../demo/helpers.mjs'
import {systemChrome} from './browser.mjs'

// Use a private build (RELAY_TEST_PLUGIN). The registered loopback site is
// never contacted. This test only creates, edits, attaches and revokes drafts.
test('Agent 目录提案、预览、原任务绑定、首页复用、编辑和撤销',{timeout:60000},async t=>{
  if(process.env.RELAY_TEST_PLAYWRIGHT)assert.ok(process.env.RELAY_TEST_PLUGIN,'Set RELAY_TEST_PLUGIN to a private test build')
  const env=sandbox(t)
  const {post,base,server}=await desk(t,env,false)
  const call=await mcp(t,env,server)
  const provider='worksite'
  const {registry_hash}=await post('action',{action:'local_sites',op:'list'})
  await post('action',{action:'local_sites',op:'register',provider,model:'tiny',baseURL:'http://127.0.0.1:11995/v1',
    endpoint_scope:'loopback',auth_mode:'none',confirmed_local:true,operation_id:crypto.randomUUID(),expected_hash:registry_hash})
  const parent=fs.mkdtempSync(path.join(import.meta.dirname,'work-ui-'))
  t.after(()=>fs.rmSync(parent,{force:true,recursive:true}))
  const folder=path.join(parent,'artwork')
  const job=await call('worker_spawn',{op:'project',task:'检查模型脚本',provider,folder,bundle:'studio',access:'exec',mode:'auto'})
  assert.ok(job.project_proposed)
  assert.ok(!JSON.stringify(job).includes(folder))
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
  const page=await browser.newPage({locale:'zh-CN',viewport:{width:1200,height:840},serviceWorkers:'block'})
  page.setDefaultTimeout(6600)
  const errors=[],actions=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route=>{
    const url=route.request().url()
    if(!url.startsWith(base)){errors.push('non-local request');return route.abort()}
    const suffix=url.slice(base.length)
    if(font&&/^files\/noto-sans-sc-[\w-]+\.woff2?$/.test(suffix))
      return route.fulfill({body:fs.readFileSync(path.join(font,suffix)),contentType:'font/woff2'})
    if(suffix==='action'){
      const q=route.request().postDataJSON()
      if(q.action==='local_workspace')actions.push(q.op)
    }
    if(suffix==='confirm'){errors.push('unexpected launch');return route.abort()}
    return route.continue()
  })
  const click=selector=>page.locator(selector).click()
  const view=(selector,hasText)=>page.locator(selector).filter({hasText}).first().waitFor()
  const action=key=>click('[data-do=workspace][data-arg="'+key+'"]')
  const capture=async name=>{
    if(!process.env.RELAY_WORKSPACE_SCREENSHOTS)return
    fs.mkdirSync(process.env.RELAY_WORKSPACE_SCREENSHOTS,{recursive:true})
    await page.evaluate(()=>document.fonts.ready)
    await page.screenshot({path:path.join(process.env.RELAY_WORKSPACE_SCREENSHOTS,name+'.png')})
  }
  const sent=op=>page.waitForResponse(r=>r.url()===base+'action'&&r.request().postDataJSON().op===op)
  const save=async(op='save')=>{
    const wait=sent(op)
    await click('#submit')
    const result=await (await wait).json()
    assert.ok(result.ok,result.error)
    return result
  }
  try{
    await page.goto(base+'#'+job.job_id,{waitUntil:'domcontentloaded'})
    if(font)await page.addStyleTag({content:fs.readFileSync(path.join(font,'400.css'),'utf8')+'\n:root {font-family:"Noto Sans SC",sans-serif}'})
    await view('#content .workBind',folder)
    await action('draft')
    await page.waitForSelector('#workEditor')
    assert.deepEqual(actions,['list'])
    assert.ok(!fs.existsSync(folder))
    assert.equal(await page.inputValue('#workFolder'),folder)
    assert.equal(await page.inputValue('#workMode'),'auto')
    assert.equal(await page.inputValue('#workLevel'),'exec')
    assert.equal(await page.innerText('#submit'),'导入并开始')
    await capture('01-proposal')
    fs.mkdirSync(folder)
    fs.writeFileSync(path.join(folder,'model.py'),'print(42)\n')
    fs.writeFileSync(path.join(folder,'MEMORY.md'),'not selected')
    fs.writeFileSync(path.join(folder,'AGENTS.md'),'Test <b>untrusted</b> instructions')
    fs.writeFileSync(path.join(folder,'model.blend'),'')
    fs.truncateSync(path.join(folder,'model.blend'),350*1024*1024)
    await click('#workPreview')
    await view('#workFiles','已跳过超限文件')
    assert.equal(await page.inputValue('#workCapacity'),'standard')
    await click('#workExpand')
    await view('#workFiles','model.blend')
    assert.equal(await page.inputValue('#workCapacity'),'large')
    await page.selectOption('#workCapacity','custom')
    await page.fill('#workSingle','100')
    await page.fill('#workTotal','128')
    await page.fill('#workCount','1000')
    await click('#workPreview')
    await view('#workFiles','已跳过超限文件')
    const toggle=page.locator('.workNotes label').filter({hasText:'AGENTS.md'}).locator('input')
    await toggle.check()
    await page.locator('.workNotes>div').filter({hasText:'AGENTS.md'}).locator('summary').click()
    assert.equal(await page.locator('.workNotes b').count(),0)
    await page.selectOption('#workMode','confirm')
    await page.selectOption('#workLevel','read')
    assert.equal(await page.innerText('#submit'),'导入并核对')
    await capture('02-materials')
    const attached=await save()
    assert.equal(attached.job_id,job.job_id)
    await view('#content','已绑定项目包')
    const d=await post('detail',{id:job.job_id})
    assert.equal(d.status,'awaiting_confirmation')
    assert.equal(d.level,'read')
    assert.deepEqual(d.inputs.map(i=>i.file).sort(),['AGENTS.md','model.py'])
    assert.equal(d.project_proposal,undefined)
    await click('.bar [data-do=home]')
    await page.waitForSelector('#workProject')
    assert.equal(await page.inputValue('#workProject'),'studio')
    assert.ok(!(await page.innerText('#workStart')).includes(folder))
    await page.fill('#workTask','复核最新工程')
    await capture('03-home')
    await page.setViewportSize({width:360,height:740})
    await capture('04-mobile')
    assert.equal(await page.locator('#overview').evaluate(el=>el.scrollWidth<=el.clientWidth),true)
    await page.setViewportSize({width:1200,height:840})
    fs.writeFileSync(path.join(folder,'model2.py'),'print(9)\n')
    const wait=sent('use')
    await action('start')
    const next=await (await wait).json()
    assert.ok(next.job_id,next.error)
    assert.notEqual(next.job_id,d.job_id)
    await view('#content','复核最新工程')
    const latest=await post('detail',{id:next.job_id})
    assert.equal(latest.inputs.length,3)
    await click('.bar [data-do=home]')
    await action('manage')
    await view('#fields','已授权项目')
    await capture('05-manager')
    await action('edit/studio')
    assert.equal(await page.inputValue('#workCapacity'),'custom')
    assert.equal(await page.inputValue('#workCount'),'1000')
    assert.equal(await page.inputValue('#workTotal'),'128')
    assert.equal(await page.inputValue('#workSingle'),'100')
    await page.selectOption('#workLevel','write')
    await page.selectOption('#workMode','auto')
    const modified=await save()
    assert.equal(modified.version,2)
    await view('#workSummary','修改副本')
    await action('manage')
    await action('revoke/studio')
    const gone=await save('revoke')
    assert.equal(gone.version,3)
    await page.waitForSelector('#workProject',{state:'detached'})
    assert.equal(fs.readFileSync(path.join(folder,'model.py'),'utf8'),'print(42)\n')
    assert.equal((await post('detail',{id:d.job_id})).inputs.length,2)
    // The previous authorization remains revoked. A fresh save with the same
    // alias must use a new version, including when no preview was requested.
    await page.fill('#workTask','从首页直接创建')
    await action('start')
    assert.equal(await page.inputValue('#workRequest'),'从首页直接创建')
    await page.fill('#workFolder',folder)
    await page.locator('#workOptions summary').click()
    await page.fill('#workName','studio')
    await page.selectOption('#workSite',provider)
    await page.selectOption('#workMode','confirm')
    const again=await save()
    assert.equal(again.version,4)
    await view('#content','从首页直接创建')
    assert.deepEqual(actions.slice(-2),['resolve','save'])
    // All three drafts reuse the same exec grant. Only the one without an
    // explicit access level may acquire its shell permission.
    for(const [requested,label] of [['read','只看文件'],['write','修改副本'],['','修改并测试']]){
      const task='已有草稿使用工作区 · '+label
      const draft=await call('worker_spawn',{task,provider,approved_providers:[provider],classification:'approved-copy',
        workspace:'isolated-copy',...(requested?{tools:['filesystem'],file_access:requested}:{})})
      await page.goto(base+'#'+draft.job_id,{waitUntil:'domcontentloaded'})
      await view('#content',task)
      await action('draft')
      await page.selectOption('#workUse','studio')
      assert.ok(await page.isHidden('#workSetup'))
      await view('#workReused','修改并测试')
      if(requested)await view('#workReused strong',requested==='read'?'本次只读':'不能执行命令')
      assert.equal(await page.innerText('#workTarget'),'127.0.0.1:11995 · '+label+' · 每次开始前问我')
      const reused=await save('use')
      assert.equal(reused.job_id,draft.job_id)
      await view('#content','已绑定项目包')
      const bound=await post('detail',{id:draft.job_id})
      assert.equal(bound.level,requested||'exec')
      assert.equal(bound.tools.includes('shell'),!requested)
      assert.equal(bound.tool_status.requested.write_file,requested!=='read')
      assert.equal(bound.tool_status.requested.run,requested?'off':'allow')
    }
    await click('.bar [data-do=home]')
    await page.selectOption('#language','en')
    await view('#workStart','Manage workspaces')
    for(const width of [390,320]){
      await page.setViewportSize({width,height:800})
      assert.ok(await page.locator('.workMeta button').evaluate(el=>
        el.clientWidth>=el.scrollWidth&&el.getBoundingClientRect().right<=innerWidth))
    }
    await page.setViewportSize({width:1200,height:840})
    await action('manage')
    await view('.workManager','Revoke access')
    assert.doesNotMatch(await page.innerText('.workManager'),/[\u4e00-\u9fff]/)
    assert.deepEqual(errors,[])
  }catch(error){
    await capture('error')
    t.diagnostic(JSON.stringify({errors,actions,notice:await page.innerText('#notice'),form:await page.innerText('#formError'),title:await page.innerText('#dialogTitle')}))
    throw error
  }
})

// Measure from the visible home screen through dispatch, without launching
// WSL or a model. The local desk creates real tasks and encrypted snapshots.
// Selectors bypass discovery. Count pointer clicks including field focus,
// not text entry, scrolling, the prior site setup or navigation back home.
async function dispatchBrowser(t,project=false){
  assert.ok(process.env.RELAY_TEST_PLUGIN,'Use a private test build')
  const env=sandbox(t)
  // Keep the desk's auto-start queue idle, including between page loads.
  const hold='import {mock} from "node:test"; mock.timers.enable({apis:["setInterval"]})'
  const {post,base}=await desk(t,env,false,false,['--import','data:text/javascript,'+encodeURIComponent(hold)])
  const provider='worksite'
  const {registry_hash}=await post('action',{action:'local_sites',op:'list'})
  await post('action',{action:'local_sites',op:'register',provider,model:'tiny',baseURL:'http://127.0.0.1:11995/v1',
    endpoint_scope:'loopback',auth_mode:'none',confirmed_local:true,operation_id:crypto.randomUUID(),expected_hash:registry_hash})
  const folder=fs.mkdtempSync(path.join(import.meta.dirname,'metrics-'))
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
  const sample='demo-'+crypto.randomUUID(),changed='demo-'+crypto.randomUUID()
  const write=(name,value)=>fs.writeFileSync(path.join(folder,name),value)
  if(project){
   for(const name of ['private','src'])fs.mkdirSync(path.join(folder,name))
   write('src/main.ts','export const version = 1')
   write('private/never.ts','not for import')
   write('src/config.ts','const api_key = "'+sample+'";\n')
  }
  const browser=await systemChrome(env.env)
  t.after(()=>browser.close())
  const page=await browser.newPage({locale:'zh-CN',viewport:{width:1200,height:840},serviceWorkers:'block'})
  page.setDefaultTimeout(8000)
  const launches=[],errors=[],actions=[]
  page.on('pageerror',()=>errors.push('page error'))
  await page.route('**/*',route=>{
   const request=route.request()
   if(!request.url().startsWith(base)){errors.push('offsite request');return route.abort()}
   if([sample,changed].some(value=>request.postData()?.includes(value))){errors.push('sensitive post');return route.abort()}
   if(request.url()===base+'action'){
    const q=request.postDataJSON()
    if(q.action==='local_workspace')actions.push(q.op)
   }
   if(request.url()===base+'confirm'){
    launches.push(request.postDataJSON().id)
    return route.fulfill({json:{ok:true}})
   }
   return route.continue()
  })
  return {page,post,base,folder,provider,write,sample,changed,launches,errors,actions}
}

// A fallback click remains visible to the metric if focus was not set.
async function typeIn(page,selector,value){
  const field=page.locator(selector)
  await field.waitFor()
  if(!await field.evaluate(el=>el===document.activeElement))await field.click()
  await page.keyboard.insertText(value)
  assert.equal(await field.inputValue(),value)
}

if(process.env.RELAY_TEST_PLAYWRIGHT)test('Chrome 首页快捷启动保留输入焦点，目录回车仅预览，取消不授权',{timeout:60000},async t=>{
 const {page,base,post,folder,provider,actions,launches,errors}=await dispatchBrowser(t)
 const home=()=>page.goto(base,{waitUntil:'domcontentloaded'})
 const focused=async selector=>{
  await page.locator(selector).waitFor()
  assert.equal(await page.evaluate(()=>document.activeElement.id),selector.slice(1))
 }
 // Let the user reach search before the asynchronous home view appears.
 await page.route(base+'list',async route=>{
  await page.locator('#query').focus()
  await route.fallback()
 },{times:1})
 await home()
 await page.locator('#workTask').waitFor()
 await focused('#query')
 await home()
 await focused('#workTask')
 const task=page.locator('#workTask')
 await page.keyboard.insertText('键盘测试')
 await page.keyboard.press('Enter')
 assert.equal(await task.inputValue(),'键盘测试\n')
 const ignored=async(selector,ctrlKey)=>{
  const clicks=await page.locator(selector).evaluate((field,ctrlKey)=>{
   let count=0
   const clicked=()=>count++
   document.addEventListener('click',clicked,true)
   for(const extra of [{isComposing:true},{repeat:true},{keyCode:229}])
    field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey,bubbles:true,cancelable:true,...extra}))
   document.removeEventListener('click',clicked,true)
   return count
  },ctrlKey)
  assert.equal(clicks,0)
 }
 await ignored('#workTask',true)
 await page.keyboard.press('Control+Enter')
 await focused('#workFolder')
 await page.keyboard.insertText(folder)
 await ignored('#workFolder',false)
 await page.keyboard.press('Enter')
 await page.locator('#workFiles .workPreviewHead').waitFor()
 assert.ok(await page.isVisible('#modal[open]'))
 await page.keyboard.press('Escape')
 await page.locator('#modal').waitFor({state:'hidden'})
 assert.deepEqual(actions.filter(op=>op!=='list'),['preview'])
 assert.equal(launches.length,0)
 assert.equal((await post('action',{action:'local_workspace',op:'list'})).items.length,0)
 assert.equal((await post('list')).jobs.length,0)

 // Authorize once through the normal dialog, then submit on the saved project.
 await home()
 await focused('#workTask')
 await page.keyboard.insertText('授权一次')
 await page.keyboard.press('Control+Enter')
 await focused('#workFolder')
 await page.keyboard.insertText(folder)
 await page.selectOption('#workSite',provider)
 await page.click('#submit')
 await page.locator('#content').filter({hasText:'授权一次'}).waitFor()
 await home()
 await page.waitForSelector('#workProject')
 await focused('#workTask')
 await page.keyboard.insertText('快捷键提交')
 await ignored('#workTask',true)
 await page.keyboard.press('Control+Enter')
 await page.locator('#content').filter({hasText:'快捷键提交'}).waitFor()
 assert.deepEqual(actions.filter(op=>op==='use'||op==='save'),['save','use'])
 assert.equal(launches.length,2)
 assert.notEqual(launches[0],launches[1])
 assert.equal((await post('list')).jobs.length,2)
 assert.deepEqual(errors,[])
})

if(process.env.RELAY_TEST_PLAYWRIGHT)test('Chrome 授权前确认目标站点，复用偏好不替换失效绑定',{timeout:60000},async t=>{
 const {page,base,post,folder,provider,write,launches,errors}=await dispatchBrowser(t)
 write('seed.txt','seed')
 const list=()=>post('action',{action:'local_workspace',op:'list'})
 const {sites}=await list()
 t.diagnostic('Synthetic sites: '+sites.length)
 const chosen=sites.find(s=>s.provider===provider),other=sites.find(s=>s.provider!==provider)
 assert.ok(chosen&&other)
 const start=()=>page.click('[data-do=workspace][data-arg=start]')
 const target=page.locator('#form footer #workTarget')
 const close=async()=>{
  await page.keyboard.press('Escape')
  await page.locator('#modal').waitFor({state:'hidden'})
  assert.equal(await target.textContent(),'')
 }
 const checkTarget=async site=>{
  assert.equal(await page.inputValue('#workSite'),site.provider)
  const summary=await target.innerText()
  assert.ok(summary.includes(site.host))
  for(const id of ['workLevel','workMode'])
   assert.ok(summary.includes(await page.locator('#'+id+' option:checked').innerText()),summary)
 }
 await page.goto(base)
 await start()
 await typeIn(page,'#workFolder',folder)
 assert.equal(await page.inputValue('#workSite'),'')
 assert.ok(await page.isDisabled('#submit'))
 assert.ok(await page.isDisabled('#workTrustImport'))
 await page.click('#workPreview')
 await page.locator('.workPreviewHead').waitFor()
 assert.ok(await page.isDisabled('#submit'))
 await page.selectOption('#workSite',provider)
 assert.ok(await page.isEnabled('#submit'))
 await checkTarget(chosen)
 await page.selectOption('#workLevel','read')
 await page.selectOption('#workMode','confirm')
 await checkTarget(chosen)
 await page.setViewportSize({width:320,height:740})
 for(const field of [target,page.locator('#submit')])
  assert.ok(await field.evaluate(el=>{
   const box=el.getBoundingClientRect()
   return box.width>0&&box.left>=0&&box.right<=innerWidth&&el.scrollWidth<=el.clientWidth
  }))
 await page.click('#submit')
 await page.waitForSelector('#workProject')
 const [saved]=(await list()).items
 assert.equal(saved.provider,provider)
 assert.equal(saved.destination,chosen.destination)
 await page.setViewportSize({width:1200,height:840})
 await page.goto(base)
 await page.selectOption('#workProject','')
 await start()
 await checkTarget(chosen)
 await close()

 // The only remaining site is valid for a fresh import, never a substitute
 // for the endpoint the user previously approved on the saved project.
 await page.route(base+'action',async route=>{
  const q=route.request().postDataJSON()
  if(q.action!=='local_workspace'||q.op!=='list')return route.fallback()
  const response=await route.fetch({maxRedirects:0})
  return route.fulfill({response,json:{...await response.json(),sites:[other]}})
 })
 await start()
 await checkTarget(other)
 await close()
 await page.selectOption('#workProject',saved.bundle)
 await page.click('[data-do=workspace][data-arg=current]')
 assert.notEqual(await page.inputValue('#workSite'),other.provider)
 assert.ok(await page.isDisabled('#submit'))
 await close()
 assert.equal(launches.length,0)
 assert.deepEqual(errors,[])
})

if(process.env.RELAY_TEST_PLAYWRIGHT)test('Chrome 首次导入可选命令后写回，权限收紧后重选，保存项目说明暂停项',{timeout:60000},async t=>{
 const {page,base,post,folder,provider,launches,errors}=await dispatchBrowser(t)
 const start='[data-do=workspace][data-arg=start]'
 const setting='[data-do=workspace][data-arg=current]'
 await page.goto(base)
 await typeIn(page,'#workTask','Create a local file')
 await page.click(start)
 await typeIn(page,'#workFolder',folder)
 await page.selectOption('#workSite',provider)
 const choice=page.locator('#workWriteback')
 assert.equal(await choice.count(),1)
 assert.equal(await choice.inputValue(),'review')
 const hint=page.locator('#workWritebackHint')
 const sharing=/自动同步到其他工作区.*站点或保密级别不同.*独立目录/
 assert.doesNotMatch(await hint.innerText(),sharing)
 await choice.selectOption('answer')
 assert.match(await hint.innerText(),sharing)
 await choice.selectOption('command')
 assert.match(await hint.innerText(),sharing)
 await page.click('#workReview')
 assert.ok(await choice.isDisabled())
 assert.doesNotMatch(await hint.innerText(),sharing)
 await page.click('#workStandard')
 assert.equal(await choice.inputValue(),'review')
 await choice.selectOption('command')
 await page.selectOption('#workMode','confirm')
 assert.equal(await choice.inputValue(),'review')
 assert.equal(await choice.locator('option[value=command]').evaluate(option=>option.disabled),true)
 await page.selectOption('#workMode','auto')
 await choice.selectOption('command')
 await page.locator('#workOptions summary').click()
 await page.check('#workLock')
 assert.equal(await choice.inputValue(),'review')
 await page.uncheck('#workLock')
 await choice.selectOption('command')
 const save=async()=>{
  const pending=page.waitForResponse(r=>r.url()===base+'action'&&r.request().postDataJSON().op==='save')
  await page.click('#submit')
  const response=await pending
  const result=await response.json()
  assert.ok(result.ok,result.error)
  return {...result,requested:response.request().postDataJSON().writeback}
 }
 const result=await save()
 assert.ok(result.auto_start_requested)
 await page.locator('#content').filter({hasText:'Create a local file'}).waitFor()
 assert.deepEqual(launches,[result.job_id])
 const policy=()=>post('action',{action:'local_collection',op:'get',bundle:result.bundle})
 const saved=await policy()
 assert.equal(saved.mode,'merge')
 assert.equal(saved.after_command,true)
 assert.ok(!saved.delete_files)
 await post('action',{action:'local_collection',op:'set',bundle:result.bundle,mode:'merge',delete_files:true,
  workspace_version:saved.workspace_version,expected_version:saved.version,after_command:true,operation_id:crypto.randomUUID()})
 const settings=async()=>{
  await page.goto(base)
  await page.click(setting)
  await choice.waitFor()
 }
 const paused=async()=>{
  const result=await save()
  assert.deepEqual(result.writeback_paused,['answer','command'])
  await page.locator('#notice').filter({hasText:'写回已暂停'}).waitFor()
  const current=await policy()
  assert.equal(current.mode,'review')
  assert.ok(!current.after_command&&!current.delete_files)
 }
 await settings()
 assert.equal(await choice.inputValue(),'command')
 assert.match(await hint.innerText(),sharing)
 assert.doesNotMatch(await hint.innerText(),/暂停命令后写回/)
 assert.match(await hint.innerText(),/暂停自动删除/)
 await page.click('#run-profile > summary')
 await page.fill('#run-memory','8')
 const prior=await policy()
 assert.ok(prior.delete_files)
 const updated=await save()
 assert.deepEqual(updated.requested,{expected_version:prior.version})
 assert.deepEqual(updated.writeback_paused,['delete'])
 await page.locator('#notice').filter({hasText:'自动删除'}).waitFor()
 const resized=await policy()
 assert.equal(resized.after_command,true)
 assert.ok(!resized.delete_files)
 await settings()
 assert.equal(await page.inputValue('#run-memory'),'8')
 await page.click('#workOptions summary')
 await page.fill('#workIgnore','private/**')
 assert.equal(await choice.inputValue(),'command')
 assert.equal((await save()).writeback_paused,undefined)
 assert.equal((await policy()).after_command,true)
 // Removing an exclusion must not silently carry the grant into the wider scope.
 await settings()
 await page.click('#workOptions summary')
 assert.equal(await page.inputValue('#workIgnore'),'private/**')
 await page.fill('#workIgnore','')
 await paused()
 await settings()
 assert.equal(await choice.inputValue(),'review')
 await choice.selectOption('command')
 await save()
 await settings()
 assert.equal(await choice.inputValue(),'command')
 await page.selectOption('#workMode','confirm')
 assert.equal(await choice.inputValue(),'review')
 assert.match(await hint.innerText(),/暂停命令后写回/)
 await paused()
 await settings()
 await page.selectOption('#workMode','auto')
 await choice.selectOption('command')
 await save()
 const renewed=await policy()
 assert.equal(renewed.after_command,true)
 assert.ok(!renewed.delete_files)
 // Another window changes only collection settings, not the workspace version.
 await page.reload()
 await page.click(setting)
 await choice.waitFor()
 await post('action',{action:'local_collection',op:'set',bundle:result.bundle,mode:'review',
  workspace_version:renewed.workspace_version,expected_version:renewed.version,operation_id:crypto.randomUUID()})
 const pending=page.waitForResponse(r=>r.url()===base+'action'&&r.request().postDataJSON().op==='save')
 await page.click('#submit')
 assert.match((await (await pending).json()).error??'',/回收设置已变化/)
 assert.equal((await policy()).workspace_version,renewed.workspace_version)
 assert.deepEqual(errors,[])
})

if(process.env.RELAY_TEST_PLAYWRIGHT)for(const project of [false,true]){
 test('Chrome workspace dispatch metrics: '+(project?'masked project':'empty folder'),{timeout:60000},async t=>{
  const {page,post,base,folder,provider,write,sample,changed,launches,errors}=await dispatchBrowser(t,project)
  await page.addInitScript(()=>{
   const m=window.metrics={clicks:0,workspaceApprovals:0,reviews:0,reviewApprovals:0}
   document.addEventListener('click',e=>{
    if(!e.isTrusted||!e.detail)return
    m.clicks++
    if(e.target.closest('#submit'))m.workspaceApprovals++
    if(e.target.closest('dialog.copyReview button.primary'))m.reviewApprovals++
   },true)
   new MutationObserver(changes=>{
    for(const change of changes)for(const node of change.addedNodes)
     if(node.matches?.('dialog.copyReview'))m.reviews++
   }).observe(document,{childList:true,subtree:true})
  })
  const start='[data-do=workspace][data-arg=start]'
  const review=page.locator('dialog.copyReview[open]')
  let masked
  for(const first of [true,false]){
   if(!first&&project){
    write('src/new.ts','export const added = true')
    write('private/new.ts','not for import')
   }
   await page.goto(base,{waitUntil:'domcontentloaded'})
   const task=first?'首次启动测试':'再次启动测试'
   if(!first)await page.waitForSelector('#workProject')
   await typeIn(page,'#workTask',task)
   const op=first?'save':'use'
   const receipt=page.waitForResponse(r=>{
    if(r.url()!==base+'action')return false
    const q=r.request().postDataJSON()
    return q.op===op&&!!q.copy_choice===(first&&project)
   })
   await page.click(start)
   if(first){
    await typeIn(page,'#workFolder',folder)
    await page.click('#workSite')
    await page.keyboard.press('Escape')
    await page.keyboard.type(provider)
    assert.equal(await page.inputValue('#workSite'),provider)
    if(project){
     await page.click('#workPreview')
     assert.ok(await page.locator('.importTree').evaluate(el=>el.open))
     await page.getByRole('checkbox',{name:'private/',exact:true}).uncheck()
     assert.equal(await page.isChecked('#workLimitFiles'),false)
    }
    await page.click('#submit')
    if(project){
     await review.getByRole('checkbox',{name:/脱敏带入/}).check()
     await review.getByRole('checkbox',{name:/复用这些脱敏副本/}).check()
     await review.getByRole('button',{name:'按选择继续'}).click()
    }
   }
   const result=await (await receipt).json()
   assert.equal(result.auto_start_requested,true)
   await page.locator('#content').filter({hasText:task}).waitFor()
   assert.equal(launches.length,first?1:2)
   assert.equal(launches.at(-1),result.job_id)
   const detail=await post('detail',{id:result.job_id,view:'inputs'})
   assert.equal(detail.status,'awaiting_confirmation')
   const expected=project?['src/config.ts','src/main.ts']:[]
   if(project&&!first)expected.push('src/new.ts')
   assert.deepEqual(detail.inputs.map(x=>x.file).sort(),expected)
   if(project){
    const current=detail.inputs.find(x=>x.file==='src/config.ts')
    assert.match(current.sha256,/^[0-9a-f]{64}$/)
    const original=fs.readFileSync(path.join(folder,'src/config.ts'))
    assert.ok(original.includes(sample))
    assert.notEqual(current.sha256,createHash('sha256').update(original).digest('hex'))
    if(first)masked=current.sha256
    else assert.equal(current.sha256,masked)
    assert.ok(!JSON.stringify(detail).includes(sample))
   }
   const metrics=await page.evaluate(()=>window.metrics)
   t.diagnostic((first?'first ':'repeat ')+JSON.stringify(metrics))
   assert.deepEqual(metrics,{clicks:first?(project?8:3):1,workspaceApprovals:Number(first),
    reviews:Number(first&&project),reviewApprovals:Number(first&&project)})
  }
  assert.notEqual(launches[0],launches[1])
  if(project){
   write('src/config.ts','const api_key = "'+changed+'";\n')
   await page.goto(base,{waitUntil:'domcontentloaded'})
   await page.waitForSelector('#workProject')
   await typeIn(page,'#workTask','修改后需要重新核对')
   await page.click(start)
   await review.getByRole('button',{name:'取消导入'}).click()
   await review.waitFor({state:'detached'})
   assert.equal(await page.evaluate(()=>window.metrics.reviews),1)
   assert.equal(launches.length,2)
  }
  assert.deepEqual(errors,[])
 })
}
