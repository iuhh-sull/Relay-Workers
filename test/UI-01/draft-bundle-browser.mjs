import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {desk,mcp,sandbox} from '../demo/helpers.mjs'

test('工作台从 MCP 草稿选择项目、跳过巨大模型、预览说明、保存并显示同一任务', {timeout:45000},async t=>{
 const env=sandbox(t)
 const {post,base,server}=await desk(t,env,false)
 const call=await mcp(t,env,server)
 const provider='local-draft'
 const {registry_hash}=await post('action',{action:'local_sites',op:'list'})
 await post('action',{action:'local_sites',op:'register',provider,model:'tiny',baseURL:'http://127.0.0.1:11995/v1',
   endpoint_scope:'loopback',auth_mode:'none',confirmed_local:true,operation_id:crypto.randomUUID(),expected_hash:registry_hash})
 const {job_id:id}=await call('worker_spawn',{task:'检查本机模型文件说明及渲染脚本',provider,approved_providers:[provider],classification:'approved-copy',workspace:'isolated-copy'})
 const baseFolder=fs.mkdtempSync(path.join(import.meta.dirname,'draft-test-'))
 t.after(()=>fs.rmSync(baseFolder,{recursive:true,force:true}))
 const source=path.join(baseFolder,'world3d')
 fs.mkdirSync(source)
 fs.writeFileSync(path.join(source,'render.py'),'print(42)\n')
 fs.writeFileSync(path.join(source,'AGENTS.md'),'Test <b>project</b> scope')
 fs.writeFileSync(path.join(source,'MEMORY.md'),'project memory')
 fs.writeFileSync(path.join(source,'.relayignore'),'ignore-me.txt\n')
 fs.writeFileSync(path.join(source,'ignore-me.txt'),'skip')
 fs.writeFileSync(path.join(source,'world[1].blend'),'')
 fs.truncateSync(path.join(source,'world[1].blend'),350*1024*1024)
 const modules=path.resolve('development/tools/browser/node_modules')
 const {default:binary}=await import(path.join(modules,'@sparticuz/chromium/build/esm/index.js'))
 const {chromium}=await import(path.join(modules,'playwright-core/index.mjs'))
 const chromiumPath=path.resolve('development/tools/browser/chrome-native/chromium-1194/chrome-linux/chrome')
 const native=process.env.RELAY_NATIVE_FOLDER===undefined?fs.existsSync(chromiumPath):process.env.RELAY_NATIVE_FOLDER==='1'
 const browser=await chromium.launch(native?{env:{...env.env,LD_LIBRARY_PATH:path.resolve('development/tools/browser/chrome-native/local/usr/lib/x86_64-linux-gnu')},
   executablePath:chromiumPath,headless:true}:{executablePath:await binary.executablePath(),env:env.env,headless:true,
   args:binary.args.filter(v=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content|single-process)/.test(v))})
 t.after(()=>browser.close())
 const page=await browser.newPage({locale:'zh-CN',viewport:{width:1250,height:820},serviceWorkers:'block'})
 page.setDefaultTimeout(5000)
 const issues=[]
 page.on('pageerror',e=>issues.push(e.message))
 await page.route('**/*',route=>{
  if(!route.request().url().startsWith(base)){issues.push('非工作台请求');return route.abort()}
  return route.continue()
 })
 try{
  await page.goto(base+'#'+id,{waitUntil:'domcontentloaded'})
  await page.locator('#connection').filter({hasText:'实时'}).waitFor()
  await page.click('#content [data-do=bindDraft]')
  await page.fill('[name=bundle]','world3d')
  if(native)await page.setInputFiles('#inputFolder',source)
  else await page.locator('#inputFolder').evaluate((input,entries)=>{
   const data=new DataTransfer()
   for(const {name,content,size} of entries){
    const file=new File([content],name)
    Object.defineProperties(file,{webkitRelativePath:{value:'world3d/'+name},size:{value:size}})
    data.items.add(file)
   }
   input.files=data.files
   input.dispatchEvent(new Event('change',{bubbles:true}))
  },fs.readdirSync(source).map(name=>{
   const location=path.join(source,name),size=fs.statSync(location).size
   return {name,size,content:size>1024?'':fs.readFileSync(location,'utf8')}
  }))
  await page.click('#autoIgnoreOversize')
  await page.locator('#copyCount').filter({hasText:'已选 3 个'}).waitFor()
  await page.click('#undoIgnoreOversize')
  await page.locator('#copyCount').filter({hasText:'已选 4 个'}).waitFor()
  await page.click('#autoIgnoreOversize')
  const download=page.waitForEvent('download')
  await page.click('#downloadIgnore')
  const file=await download
  assert.equal(fs.readFileSync(await file.path(),'utf8'),'/world\\[1\\].blend\n')
  await page.locator('.copyEntry').filter({hasText:'AGENTS.md'}).locator('[data-preview-copy]').click()
  await page.locator('#copyNotesPreview pre').filter({hasText:'Test <b>project</b> scope'}).waitFor()
  assert.equal(await page.locator('#copyNotesPreview b').count(),0)
  await page.locator('.copyEntry').filter({hasText:'MEMORY.md'}).locator('[data-copy]').uncheck()
  const sent=page.waitForResponse(r=>r.url()===base+'bind')
  await page.click('#submit')
  const result=await (await sent).json()
  assert.equal(result.ok,true,result.error)
  await page.locator('#content').filter({hasText:'已绑定项目包'}).waitFor()
  const detail=await post('detail',{id})
  assert.equal(detail.status,'awaiting_confirmation')
  assert.equal(detail.job_id,id)
  assert.equal(detail.level,'read')
  assert.equal(detail.bundle,'world3d')
  assert.deepEqual(detail.inputs.map(f=>f.file).sort(),['world3d/AGENTS.md','world3d/render.py'])
  assert.equal(fs.readFileSync(path.join(source,'.relayignore'),'utf8'),'ignore-me.txt\n')
  await page.click('.bar [data-do=home]')
  await page.click('.quickStart [data-do=storage]')
  await page.locator('#storagePath').waitFor()
  assert.ok((await page.inputValue('#storagePath')).endsWith('CodexWorkersV2'))
  assert.deepEqual(issues,[])
 }catch(error){
  t.diagnostic(JSON.stringify({issues,notice:await page.textContent('#notice'),error:await page.textContent('#formError'),title:await page.textContent('#dialogTitle'),
   summary:await page.textContent('#copyCount',{timeout:400}).catch(()=>undefined)}))
  throw error
 }
})
