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
  const proposal={folder,bundle:'modelunit',access:'read',mode:'auto'}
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
