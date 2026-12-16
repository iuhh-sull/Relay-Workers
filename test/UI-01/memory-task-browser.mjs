import {openSection} from './navigation.mjs'
// Synthetic SQLite data and an in-memory browser bundle. Only HTTP is stubbed.
import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import path from 'node:path'
import {assets} from './browser.mjs'
import {temporaryMemory} from './memory-fixture.mjs'

test('Chromium 任务记忆翻页、搜索、本人核验与撤回、完整下载和并发复核',{timeout:60000},async t=>{
  const {api,env,job,job_id,add,memory}=await temporaryMemory(t)
  const expected=[]
  for(let i=0;i<105;i++)expected.push(add('记录样本 '+i).id)
  const target=add('本人核对 <b>检查</b>',{pinned:true})
  expected.push(target.id)
  const disabled=add('已停用',{pinned:true,disabled:true})
  add('已过期',{expires_at:0})
  add('不同任务',{job_id:randomUUID()})
  add('多层范围',{project_id:'项目'})
  api.persist(job,undefined,[{kind:'execution',data:{state:'finished',execution_id:'本地记录',code:1}}])
  const fact=api.factsSince(job_id,0,'execution').find(item=>item.data.execution_id==='本地记录')
  const files=await assets(),base='https://panel.invalid/w/task-memory/',errors=[],calls=[]
  const pkg=path.resolve('development/tools/browser/node_modules')
  const {default:binary}=await import(path.join(pkg,'@sparticuz/chromium/build/esm/index.js'))
  const {chromium}=await import(path.join(pkg,'playwright-core/index.mjs'))
  const browser=await chromium.launch({executablePath:await binary.executablePath(),env,headless:true,
    args:binary.args.filter(x=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content)/.test(x))})
  try{
    const context=await browser.newContext({locale:'zh-CN',timezoneId:'UTC',serviceWorkers:'block',
      acceptDownloads:true,viewport:{width:390,height:844}})
    context.setDefaultTimeout(5000)
    const page=await context.newPage()
    page.on('pageerror',error=>errors.push(error.message))
    let downloads=0,expectedFailure=''
    page.on('download',()=>downloads++)
    await context.route('**/*',async route=>{
      const req=route.request()
      if(!req.url().startsWith(base)){errors.push('发生外部请求');return route.abort()}
      const key=req.url().slice(base.length)||'index.html'
      if(files.has(key))return route.fulfill({body:files.get(key),contentType:key.endsWith('.js')?'text/javascript':
        key.endsWith('.css')?'text/css':'text/html; charset=utf-8'})
      if(key==='updates')return route.fulfill({status:204})
      const v=req.postDataJSON()
      try{
        if(key==='list')return route.fulfill({json:api.listJobs(v.offset,v.limit)})
        if(key==='detail')return route.fulfill({json:api.describe(v.id,false)})
        assert.equal(key,'action')
        calls.push(v)
        return route.fulfill({json:await api.deskAction(v)})
      }catch(err){
        if(expectedFailure&&err.message.includes(expectedFailure))expectedFailure=''
        else{errors.push(err.message);t.diagnostic(err.message)}
        return route.fulfill({status:400,json:{error:err.message}})
      }
    })
    const title=text=>page.locator('#dialogTitle').filter({hasText:text}).waitFor()
    const see=text=>page.locator('#content').filter({hasText:text}).waitFor()
    const run=arg=>page.locator('[data-do=taskMemory][data-arg="'+arg+'"]').first().click()
    const submit=()=>page.click('#submit')
    const close=()=>page.click('#modal>.row [data-do=dismiss]')
    const views=()=>page.locator('#content [data-arg^="update:"]').evaluateAll(nodes=>nodes.map(n=>n.dataset.arg.slice(7)))
    const writes=()=>calls.filter(q=>q.op==='verify'&&q.action==='local_memory')
    const inspect=()=>memory('get',{id:target.id})
    await page.goto(base+'#'+job_id)
    await openSection(page,'memory')
    await see('共 107 条')
    assert.equal(await page.locator('#content b').count(),0)
    const viewed=await views()
    const fresh=add('测试期间插入',{pinned:true})
    expected.push(fresh.id)
    await run('next')
    await see('第 2 / 3 页')
    viewed.push(...await views())
    await run('next')
    await see('第 3 / 3 页')
    viewed.push(...await views())
    assert.equal(viewed.length,107)
    assert.equal(new Set(viewed).size,107)
    assert(!viewed.includes(fresh.id))
    await run('prev')
    await see('第 2 / 3 页')
    await run('search')
    await page.fill('#fields input[name=query]','本人核对')
    await submit()
    await see('共 1 条')
    assert.deepEqual(await views(),[target.id])
    await run('verify:'+target.id)
    await title('本人核验记忆')
    assert.match(await page.textContent('#fields'),/退出码 1/)
    await page.check('input[value="'+fact.id+'"]')
    await submit()
    assert.equal(writes().length,0)
    await page.check('input[name=confirm]')
    await submit()
    await title('记忆核验回执')
    assert.equal(writes().length,1)
    assert.equal(inspect().fact_id,fact.id)
    await close()
    await see('已关联证据')
    await run('verify:'+target.id)
    await page.check('[name=basis][value=summary]')
    await page.check('input[name=confirm]')
    await submit()
    await title('记忆核验回执')
    assert.equal(inspect().confidence,'unverified')
    assert.equal(inspect().fact_id,undefined)
    await close()
    await run('export')
    await title('核对脱敏导出')
    assert.match(await page.textContent('#fields'),/107 条有效记忆/)
    const downloading=page.waitForEvent('download')
    await submit()
    const download=await downloading
    const items=JSON.parse(await readFile(await download.path(),'utf8')).items
    assert.equal(items.length,107)
    assert.deepEqual(items.map(m=>m.id).sort(),expected.sort())
    await run('export')
    await title('核对脱敏导出')
    memory('disable',{id:expected[4]})
    expectedFailure='记忆已更改'
    await submit()
    await page.locator('#formError').filter({hasText:'记忆已更改'}).waitFor()
    assert.equal(expectedFailure,'')
    assert.equal(downloads,1)
    await close()
    await run('clear')
    await see('共 108 条')
    assert.ok(await page.isDisabled('[data-arg="verify:'+disabled.id+'"]'))
    const overflow=await page.locator('#content').evaluate(el=>el.scrollWidth-el.clientWidth)
    assert.ok(overflow<2,'窄屏出现横向溢出 '+overflow)
    await run('add')
    await page.fill('#fields [name=text]','手动添加测试')
    await submit()
    await title('记忆服务回执')
    await close()
    await see('共 109 条')
    const added=memory('search',{query:'手动添加测试'}).items[0]
    for(const op of ['pin','disable','disable','update','delete']){
      await run(op+':'+added.id)
      if(op==='update')await page.fill('#fields [name=text]','手动修改记录')
      await submit()
      await title('记忆服务回执')
      await close()
    }
    assert.throws(()=>memory('get',{id:added.id}),/不存在/)
    await see('共 108 条')
    // Exercise the real retention service on isolated, synthetic assistant rows.
    const group={assistant_id:'clean-test',job_id:undefined}
    const candidate=add('隔离清理目标',group)
    const kept=add('固定条目',{...group,pinned:true})
    const preview=async()=>{
      await page.click('#content [data-do=retention]')
      await page.click('#fields [data-do=retentionPreview]')
      await page.fill('#fields [name=assistant_id]',group.assistant_id)
      await page.selectOption('#fields [name=mode]','history')
      await submit()
      await title('核对记忆清理范围')
      assert.match(await page.textContent('#submit'),/1 条记忆/)
      await page.check('[name=ack]')
    }
    await preview()
    memory('update',{...group,id:candidate.id,text:'清理前变动'})
    expectedFailure='清理范围或内容已变化'
    await submit()
    await page.locator('#formError').filter({hasText:expectedFailure||'清理范围或内容已变化'}).waitFor()
    assert.equal(expectedFailure,'')
    assert.equal(memory('get',{...group,id:candidate.id}).text,'清理前变动')
    await close()
    await preview()
    await submit()
    await title('清理回执')
    await close()
    api.closeStorage()
    assert.throws(()=>memory('get',{...group,id:candidate.id}),/不存在/)
    assert.equal(memory('get',{...group,id:kept.id}).text,'固定条目')
    assert.equal(memory('list',{include_disabled:true,limit:200}).items.length,108)
    const groupName='default'
    const manage=arg=>page.locator('#fields [data-do=manageMemory][data-arg="'+arg+'"]').first().click()
    const inLayer=text=>page.locator('#layerMemoryList').filter({hasText:text}).waitFor()
    const open=async key=>{
      const forProject=key==='project_id'
      if(forProject){
        await page.click('#content [data-do=projectMemory]')
        await page.fill('#fields [name=project_id]',groupName)
        await submit()
      }else{
        await page.click('#content [data-do=retention]')
        await page.click('#fields [data-do=assistantMemory]')
      }
      await title((forProject?'项目记忆':'助手记忆')+' · '+groupName)
    }
    const composite=add('混合归属不可见',{job_id:undefined,assistant_id:groupName,project_id:groupName})
    const taskOnly=add('有任务归属不可见',{assistant_id:groupName})
    const firstWrite=calls.length
    for(const key of ['assistant_id','project_id']){
      const owner={job_id:undefined,[key]:groupName}
      for(let i=0;i<51;i++)add(key+' 示例 '+i,owner)
      await open(key)
      await inLayer('共 51 条')
      await manage('next')
      await inLayer('第 2 / 2 页')
      assert.doesNotMatch(await page.textContent('#layerMemoryList'),/不可见/)
      await manage('add')
      await page.fill('#fields [name=text]','独立层级 '+key)
      await submit()
      await inLayer('共 52 条')
      await page.fill('#fields [name=query]','独立层级')
      await submit()
      await inLayer('共 1 条')
      const id=memory('search',{...owner,query:'独立层级'}).items[0].id
      await manage('update:'+id)
      await page.fill('#fields [name=text]','独立层级 保存 '+key)
      await submit()
      await inLayer('独立层级 保存 '+key)
      for(const op of ['pin','disable','disable']){
        await manage(op+':'+id)
        await submit()
        await inLayer('记忆已保存')
      }
      assert.equal(memory('get',{...owner,id}).pinned,true)
      assert.equal(memory('get',{...owner,id}).disabled,false)
      await manage('delete:'+id)
      memory('update',{...owner,id,text:'独立层级 并发更新'})
      expectedFailure='记忆版本冲突'
      await submit()
      await page.locator('#formError').filter({hasText:'记忆版本冲突'}).waitFor()
      assert.equal(expectedFailure,'')
      await close()
      assert.equal(memory('get',{...owner,id}).text,'独立层级 并发更新')
      await open(key)
      await manage('delete:'+id)
      await submit()
      await inLayer('已删除所选记忆')
      assert.throws(()=>memory('get',{...owner,id}),/不存在/)
      await close()
    }
    const writesByLayer=calls.slice(firstWrite).filter(v=>v.action==='worker_memory')
    assert.equal(writesByLayer.length,14)
    assert.ok(writesByLayer.every(v=>!v.job_id&&(!!v.assistant_id!==!!v.project_id)&&v.operation_id&&Number.isInteger(v.expected_version)))
    assert.equal(memory('get',{id:composite.id,job_id:undefined,assistant_id:groupName,project_id:groupName}).text,'混合归属不可见')
    assert.equal(memory('get',{id:taskOnly.id,assistant_id:groupName}).text,'有任务归属不可见')
    t.diagnostic('同名项目和助手各自翻页、增改、固定、禁用、启用与查询。旧版删除在两个层级均拒绝，重新核对后删除成功。')
    assert.deepEqual(errors,[])
    t.diagnostic('Chromium '+browser.version()+' 前端 SHA-256 '+createHash('sha256').update(files.get('app.js')).digest('hex'))
    t.diagnostic('390×844 · 浏览 107 条，期间置顶插入 1 条。搜索 1 条时导出全部 107 条有效记录。第 2 次中途禁用，下载次数仍为 1。')
    t.diagnostic('临时 SQLite 清理预览期间并发修改被拒，重新确认后重开数据库，仅移除 1 条指定助手的合成记录，固定条目与任务内容保留。')
  }finally{await browser.close()}
})
