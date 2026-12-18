import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {ptyFixture,until} from './pty-fixture.mjs'

test('一次点击导入并开始，直接进入原任务官方 CLI，无需第二次确认',{timeout:36000},async t=>{
  const f=await ptyFixture(t)
  const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-pty-'))
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
  fs.writeFileSync(path.join(folder,'model.py'),'print(42)\n')
  fs.writeFileSync(path.join(folder,'outside.py'),'print(0)\n')
  const proposal={folder,bundle:'modelunit',access:'read',mode:'auto',selected_files:[{file:'model.py'}]}
  const job=f.api.jobInput.parse({task:'检查模型数字',role:'general',provider:'fixture',approved_providers:['fixture'],
    assistant_id:'default',project_id:proposal.bundle,classification:'approved-copy',workspace:'isolated-copy',network:'disabled',
    tools:['filesystem'],file_access:'read',timeout:90})
  const record=f.api.create(randomUUID(),job,'fixture',new Map())
  record.context.projectProposal=proposal
  f.api.persist(record)
  f.track(record.id)
  const {page,seen}=await f.open('项目直达终端')
  const operations=[]
  page.on('request',request=>{
    if(request.url()===f.base+'confirm')operations.push('confirm')
    if(request.url()===f.base+'action'&&request.postDataJSON().action==='local_workspace')operations.push(request.postDataJSON().op)
  })
  try{
    await page.click('.workBind [data-arg=draft]')
    await page.locator('#submit').filter({hasText:'导入并开始'}).waitFor()
    assert.deepEqual(operations,['list'])
    assert.equal(await page.inputValue('#workScope'),'model.py')
    await page.click('#workPreview')
    await page.locator('#workFiles pre').filter({hasText:'model.py'}).waitFor({state:'attached'})
    assert.ok(!(await page.textContent('#workFiles')).includes('outside.py'))
    assert.equal(f.requests.length,0)
    await page.click('#submit')
    await page.locator('#xterm .xterm-rows').filter({hasText:'REPLY_NO_1'}).waitFor({timeout:12000})
    await until(()=>f.record().status==='answered')
    assert.ok(await page.isVisible('#console'))
    assert.ok(!await page.isVisible('#modal'))
    assert.equal(f.record().job.bundle,'modelunit')
    assert.equal(f.record().id,record.id)
    assert.equal(f.requests.length,1)
    assert.equal(fs.readFileSync(path.join(f.work,'model.py'),'utf8'),'print(42)\n')
    assert.ok(!fs.existsSync(path.join(f.work,'outside.py')))
    assert.deepEqual(f.api.localWorkspace({op:'list'}).items[0].file_scope,['model.py'])
    assert.deepEqual(operations.filter(op=>op==='save'||op==='confirm'),['save','confirm'])
    assert.equal(seen.keys,0)
    assert.deepEqual(f.errors,[])
  }catch(error){
    t.diagnostic(JSON.stringify({operations,errors:f.errors,status:f.record().status,notice:await page.innerText('#notice'),
      failure:await page.innerText('#formError'),activity:f.record().activity.slice(-3)}))
    throw error
  }
})

test('已授权工作区在用户没有打开页面时自动启动，票据只使用一次，原生终端仍可接管',{timeout:36000},async t=>{
  const f=await ptyFixture(t)
  const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-auto-'))
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
  fs.writeFileSync(path.join(folder,'numbers.txt'),'21 + 21')
  const provider='fixture',bundle='auto-run'
  const {destination}=f.api.localWorkspace({op:'list'}).sites.find(s=>s.provider===provider)
  f.api.localWorkspace({op:'save',folder,provider,bundle,destination,access:'read',mode:'auto',
    operation_id:randomUUID(),expected_version:0})
  const {job}=f.api.projectIntent({bundle,task:'Add up the numbers',timeout:90})
  const files=f.api.inputs(job),r=f.api.create(randomUUID(),job,provider,files)
  f.track(r.id)
  assert.equal(f.api.requestAutoStart(r,files),true)
  assert.equal(f.api.pendingAutoStart(r.id),true)
  await until(()=>f.record().status==='answered',15000)
  assert.equal(f.api.pendingAutoStart(r.id),false)
  assert.equal(f.requests.length,1)
  assert.equal(fs.readFileSync(path.join(f.work,'numbers.txt'),'utf8'),'21 + 21')
  assert.equal(f.api.requestAutoStart(r,files),false)
  const {page,seen}=await f.open('已授权项目')
  await page.locator('#xterm .xterm-rows').filter({hasText:'REPLY_NO_1'}).waitFor({timeout:10000})
  assert.equal(seen.keys,0)
  assert.equal(f.requests.length,1)
  assert.deepEqual(f.errors,[])
})

test('新工作区和 Agent 提案默认不搜索，手动勾选并确认后生效',{timeout:30000},async t=>{
  const f=await ptyFixture(t)
  const root=fs.mkdtempSync(path.join(import.meta.dirname,'project-preset-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  for(const name of ['before','after']){
    fs.mkdirSync(path.join(root,name))
    fs.writeFileSync(path.join(root,name,'work.txt'),'42')
  }
  const provider='fixture'
  const {destination}=f.api.localWorkspace({op:'list'}).sites.find(s=>s.provider===provider)
  f.api.localWorkspace({op:'save',folder:path.join(root,'before'),provider,bundle:'before',destination,
    access:'exec',mode:'auto',operation_id:randomUUID(),expected_version:0})
  const {job,proposal}=f.api.projectIntent({folder:path.join(root,'after'),provider,bundle:'after',task:'计算结果',network:'public-search'})
  const rec=f.api.create(randomUUID(),job,provider,new Map())
  rec.context.projectProposal=proposal
  f.api.persist(rec)
  f.track(rec.id)
  const {page}=await f.open('全开预设')
  const open=arg=>page.click('[data-do=workspace][data-arg="'+arg+'"]')
  const back=()=>page.click('#form footer [data-do=dismiss]')
  const full=async active=>assert.equal(await page.getAttribute('#workFull','aria-pressed'),String(active))
  await page.click('.bar [data-do=home]')
  await open('current')
  await full(false)
  assert.ok(!await page.isChecked('#workSearch'))
  await page.click('#workFull')
  await full(true)
  await back()
  await page.selectOption('#workProject','')
  await open('start')
  await full(false)
  assert.ok(!await page.isChecked('#workSearch'))
  assert.match(await page.innerText('#workFullInfo'),/搜索词会发给所选站点/)
  await page.selectOption('#workMode','commands')
  await full(false)
  await back()
  await page.selectOption('#language','en')
  await page.click('#overview [data-do=preset][data-arg=full]')
  assert.equal(await page.inputValue('[name=access]'),'exec')
  assert.ok(await page.isChecked('[name=public_search]'))
  assert.ok(!await page.isChecked('[name=command_review]'))
  assert.ok(await page.isChecked('[name=inline_preview]'))
  assert.match(await page.innerText('#taskFullInfo'),/Search queries go to the selected provider/)
  await page.uncheck('[name=public_search]')
  await page.click('#taskFull')
  assert.ok(await page.isChecked('[name=public_search]'))
  await back()
  assert.equal(f.requests.length,0)
  await page.goto(f.base+'#'+rec.id)
  await open('draft')
  await full(false)
  assert.ok(!await page.isChecked('#workSearch'))
  assert.match(await page.innerText('#workSearchHint'),/建议公开搜索|suggests web search/)
  await page.check('#workSearch')
  assert.match(await page.innerText('#workSearchHint'),/无法撤回|cannot be recalled/)
  await full(true)
  await page.click('#submit')
  await until(()=>f.record().status==='answered',11000)
  const after=f.record()
  assert.equal(after.job.network,'public-search')
  assert.deepEqual(after.job.tools.slice().sort(),['filesystem','research','shell'])
  assert.ok(!after.job.command_review)
  assert.equal(f.requests.length,1)
  const saved=f.api.localWorkspace({op:'list'}).items
  assert.equal(saved.find(w=>w.bundle==='after').public_search,true)
  assert.ok(!saved.find(w=>w.bundle==='before').public_search)
  assert.deepEqual(f.errors,[])
})
