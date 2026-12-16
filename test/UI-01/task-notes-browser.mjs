// Browser-to-application test. Routes replace HTTP only, using an isolated
// application database and synthetic files. No worker or upstream is started.
import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import path from 'node:path'
import {assets} from './browser.mjs'
import {bytes,fields,isolated,sha} from './extension-fixture.mjs'

test('工作台项目归组、变更清空、说明附件复核与待确认预览',{timeout:45000},async t=>{
  const {api,env,hash}=await isolated(t)
  const assistant_id='default',project='example',provider='demo'
  await api.deskAction({action:'assistant_create',assistant_id:'other-user',operationId:randomUUID(),expectedVersion:0,values:{}})
  let extensionVersion=0,permissionVersion=0
  const write=(action,op,data)=>api.deskAction({action,assistant_id,op,operationId:randomUUID(),
    expectedVersion:action==='local_extensions'?extensionVersion++:permissionVersion++,...data})
  const register=async id=>{
    const manifest={id,version:'1.0.0',kind:'skill',source:'project',description:'任务说明',
      sha256:sha(bytes),files:[fields.resource],permissions:['read']}
    await write('local_extensions','stage',{manifest})
    const {item}=await write('local_extensions','enable',{id})
    const scope={project,provider,source:'project',tool:id,resource:fields.resource,
      purpose:'task-instructions',operation:'read',digest:item.digest}
    const grant=await write('local_permissions','request',{scope,expiresAt:Date.now()+300000})
    return (await write('local_permissions','approve',{id:grant.item.id,scope})).item
  }
  const primary=await register(fields.id)
  const extra=await register('another-note')
  const pkg=path.resolve('development/tools/browser/node_modules')
  const {default:binary}=await import(path.join(pkg,'@sparticuz/chromium/build/esm/index.js'))
  const {chromium}=await import(path.join(pkg,'playwright-core/index.mjs'))
  const browser=await chromium.launch({executablePath:await binary.executablePath(),env,headless:true,
    args:binary.args.filter(x=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content)/.test(x))})
  t.after(()=>browser.close())
  const context=await browser.newContext({locale:'zh-CN',timezoneId:'UTC',serviceWorkers:'block',viewport:{width:1170,height:900}})
  context.setDefaultTimeout(6000)
  const files=await assets(),base='https://panel.invalid/w/notes/',queries=[],submissions=[],errors=[]
  const page=await context.newPage()
  page.on('pageerror',err=>errors.push(err.message))
  let block
  const hold=()=>{
    const start=Promise.withResolvers(),finish=Promise.withResolvers(),done=Promise.withResolvers()
    block={start,finish,done}
    return {started:start.promise,release:()=>{finish.resolve();return done.promise}}
  }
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
        const reply=api.submitDesk(v)
        submissions.push({v,id:reply.id})
        return route.fulfill({json:reply})
      }
      if(endpoint!=='action'||!['assistant_list','local_extensions','local_permissions','local_task_scope','conversation','local_config'].includes(v.action))
        throw Error('未预期请求 '+endpoint+' '+v.action)
      if(['local_extensions','local_permissions'].includes(v.action)){
        queries.push(v)
        assert.deepEqual(Object.keys(v).sort(),['action','assistant_id','op'])
        assert.equal(v.op,'list')
      }
      const json=await api.deskAction(v)
      if(block&&v.action==='local_permissions'){
        const wait=block
        block=undefined
        wait.start.resolve()
        await wait.finish.promise
        await route.fulfill({json})
        wait.done.resolve()
        return
      }
      return route.fulfill({json})
    }catch(err){
      errors.push(err.message)
      t.diagnostic(err.message)
      return route.fulfill({status:400,json:{error:err.message}})
    }
  })
  t.diagnostic('Chromium '+browser.version()+' 前端 '+sha(files.get('app.js'))+' 后端 '+hash)
  const click=selector=>page.locator(selector).click()
  const change=(name,value)=>page.selectOption('#fields [name='+name+']',value)
  const see=(s,text)=>page.locator(s).filter({hasText:text}).first().waitFor()
  const note='[data-task-note="review-notes"]',lookup='#taskNoteLookup'
  const submit=()=>click('#submit')
  const setCopies=async (body=bytes,filePath=fields.resource)=>{
    if(await page.locator('[data-copy]').count())await click('#clearCopies')
    await page.setInputFiles('#inputCopies',[
      {name:'SKILL.md',mimeType:'text/markdown',buffer:body},
      {name:'ignore.txt',mimeType:'text/plain',buffer:Buffer.from('未勾选的文件不能上传')}])
    await page.uncheck('[data-copy="1"]')
    await page.fill('[data-copy-path="0"]',filePath)
  }
  const open=async()=>{
    await click('.bar [data-do=new]')
    await page.fill('#fields [name=task]','核对项目说明')
    await change('provider',provider)
    await click('#taskNotes summary')
    await page.fill('#taskProject',project)
    assert.ok(await page.isDisabled(lookup))
    await change('access','read')
    await setCopies()
  }
  const choose=async()=>{
    await click(lookup)
    await page.locator(note).waitFor()
    assert.ok(!await page.isChecked(note))
    await page.check(note)
  }
  const created=async()=>{
    await submit()
    await page.locator('#modal').waitFor({state:'hidden'})
    const {id,v}=submissions.at(-1)
    await page.waitForURL('**/#'+id)
    await see('#identity','待确认')
    const detail=api.describe(id,false)
    assert.equal(detail.status,'awaiting_confirmation')
    assert.equal(detail.project,project)
    assert.equal(v.project_id,project)
    assert.deepEqual(v.files,[{file:'SKILL.md',relative_path:fields.resource,data:bytes.toString('base64')}])
    return {detail,v}
  }
  await page.goto(base)
  await see('#overview','按任务选权限')
  await open()
  const grouped=await created()
  assert.equal(grouped.v.instruction_ids,undefined)
  assert.equal(grouped.detail.extension_receipts,undefined)
  assert.doesNotMatch(grouped.detail.preview,/示例正文/)
  assert.equal(queries.length,0)
  t.diagnostic('仅归组和普通附件未读取扩展或授权，未装配说明，未勾选的附件未提交')
  await open()
  const delayed=hold()
  await click(lookup)
  await delayed.started
  await change('assistant_id','other-user')
  await delayed.release()
  await click(lookup)
  await see('#taskNoteHint','暂无可用说明')
  assert.equal(await page.locator(note).count(),0)
  await change('assistant_id',assistant_id)
  await choose()
  await change('provider','other')
  assert.equal(await page.locator(note).count(),0)
  await click(lookup)
  await see('#taskNoteHint','暂无可用说明')
  await change('provider',provider)
  await choose()
  await page.fill('#taskProject','other')
  assert.equal(await page.locator(note).count(),0)
  await click(lookup)
  await see('#taskNoteHint','暂无可用说明')
  await page.fill('#taskProject',project)
  await choose()
  await change('access','text')
  assert.equal(await page.locator(note).count(),0)
  assert.ok(await page.isDisabled(lookup))
  await change('access','read')
  await choose()
  t.diagnostic('迟到回包无效，切换助手、站点、项目和文字权限会清空已选说明')
  await page.setViewportSize({width:390,height:844})
  await setCopies(bytes,'Docs/SKILL.md')
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&
    document.querySelector('#fields').scrollWidth<=document.querySelector('#fields').clientWidth))
  await submit()
  await see('#formError','相对路径')
  await setCopies(Buffer.from(bytes.toString().replace('\r\n','\n')))
  await submit()
  await see('#formError','摘要不符')
  await setCopies()
  await page.check('[data-task-note="another-note"]')
  await write('local_permissions','revoke',{id:extra.id,scope:extra.scope})
  await submit()
  await see('#formError','重新查找')
  assert.equal(submissions.length,1)
  await choose()
  assert.equal(await page.locator('[data-task-note="another-note"]').count(),0)
  const renewal=await write('local_permissions','request',{scope:extra.scope,expiresAt:Date.now()+300000})
  await write('local_permissions','approve',{id:renewal.item.id,scope:extra.scope})
  await choose()
  assert.equal(await page.locator('[data-task-note]').count(),2)
  assert.equal(await page.isChecked('[data-task-note="another-note"]'),false)
  const checking=hold()
  await submit()
  await checking.started
  await page.fill('#fields [name=task]','提交过程中变更的要求')
  await checking.release()
  await see('#formError','发生变化')
  assert.equal(submissions.length,1)
  t.diagnostic('390 像素无水平溢出。路径、原始字节、撤销和提交中途变更均在发送前阻止')
  await page.setViewportSize({width:1170,height:900})
  const selected=await created()
  assert.equal(submissions.length,2)
  assert.deepEqual(selected.v.instruction_ids,[fields.id])
  assert.deepEqual(selected.detail.extension_receipts.map(e=>e.id),[fields.id])
  assert.deepEqual(selected.detail.instruction_files,[fields.resource])
  assert.match(selected.detail.preview,/示例正文/)
  assert.match(selected.detail.preview,/提交过程中变更的要求/)
  t.diagnostic('实际后端仅装配明确勾选的条目，收到文件与说明回执，任务停在本人确认前')
  await see('#content','已选项目说明')
  await see('#content','示例正文')
  await write('local_permissions','revoke',{id:primary.id,scope:primary.scope})
  await click('#connection')
  await see('#content','已失效的说明')
  const confirm='#content [data-do=confirm]'
  assert.ok(await page.isDisabled(confirm))
  assert.doesNotMatch(await page.innerText('#content'),/示例正文/)
  await click('#content [data-do=editTaskScope]')
  await see('#fields','已取消勾选项目说明文件')
  assert.equal(await page.isChecked('#fields [name=keep0]'),false)
  await change('level','text')
  await submit()
  await page.locator('#modal').waitFor({state:'hidden'})
  await page.locator(confirm+':enabled').waitFor()
  const narrowed=api.describe(submissions.at(-1).id,false)
  assert.equal(narrowed.project,project)
  assert.equal(narrowed.revision,2)
  assert.equal(narrowed.instruction_files,undefined)
  assert.equal(narrowed.extension_receipts,undefined)
  assert.deepEqual(narrowed.inputs,[])
  assert.doesNotMatch(narrowed.preview,/示例正文|SKILL\.md/)
  assert.deepEqual(errors,[])
  t.diagnostic('待确认期间撤销授权导致预览隐藏和启动禁用。移除说明副本后仅保留归组，仍需本人确认')
})
