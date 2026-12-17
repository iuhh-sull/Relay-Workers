import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {desk,sandbox} from '../demo/helpers.mjs'

test('独立助手配置可选择性迁移，英文错误可读，原始内容与授权隔离',{timeout:45000},async t=>{
 const env=sandbox(t)
 const {post,base}=await desk(t,env,false)
 const registry=await post('action',{action:'local_sites',op:'list'})
 await post('action',{action:'local_sites',op:'register',provider:'profile-test',model:'tiny',baseURL:'http://127.0.0.1:11995/v1',
  endpoint_scope:'loopback',auth_mode:'none',confirmed_local:true,operation_id:randomUUID(),expected_hash:registry.registry_hash})
 await post('action',{action:'assistant_create',assistant_id:'new-profile',values:{},expectedVersion:0,operationId:randomUUID()})
 const modules=path.resolve('development/tools/browser/node_modules')
 const {default:binary}=await import(path.join(modules,'@sparticuz/chromium/build/esm/index.js'))
 const {chromium}=await import(path.join(modules,'playwright-core/index.mjs'))
 const browser=await chromium.launch({executablePath:await binary.executablePath(),env:env.env,headless:true,
  args:binary.args.filter(v=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content|single-process)/.test(v))})
 t.after(()=>browser.close())
 const page=await browser.newPage({locale:'zh-CN',viewport:{width:1300,height:835},serviceWorkers:'block'})
 page.setDefaultTimeout(6500)
 const errors=[],file=(name,text)=>({name,mimeType:'text/markdown',buffer:Buffer.from(text)})
 const font=path.join(modules,'@fontsource/noto-sans-sc')
 page.on('pageerror',e=>errors.push(e.message))
 await page.route('**/*',route=>{
  const url=route.request().url()
  if(!url.startsWith(base)){errors.push('non-local request');return route.abort()}
  const suffix=url.slice(base.length)
  if(/^files\/noto-sans-sc-[\w-]+\.woff2?$/.test(suffix))
   return route.fulfill({body:fs.readFileSync(path.join(font,suffix)),contentType:'font/woff2'})
  return route.continue()
 })
 const output=process.env.RELAY_PROFILE_EVIDENCE
 const snap=async name=>{
  if(!output)return
  fs.mkdirSync(output,{recursive:true})
  await page.evaluate(()=>document.fonts.ready)
  await page.screenshot({path:path.join(output,name+'.png')})
 }
 const checkWidth=async width=>{
  await page.setViewportSize({width,height:815})
  const widths=await page.evaluate(()=>['#modal','#fields','#profileEditor'].map(selector=>{
   const el=document.querySelector(selector)
   return [selector,el.clientWidth,el.scrollWidth]
  }))
  for(const [selector,client,scroll] of widths)assert.ok(scroll<=client+2,selector+' '+client+' / '+scroll)
 }
 const close=()=>page.click('#modal footer [data-do=dismiss]')
 const edit=id=>page.click('[data-do=instructionProfile][data-arg="'+id+'"]')
 const agents='工作台\nUse <a>literal tags</a> as-is.'
 const skill='---\nname: test-model\ndescription: Review models\n---\n检查场景文件'
 const load=async files=>{
  const loaded=page.waitForResponse(r=>r.url()===base+'action'&&r.request().postDataJSON().op==='preview')
  await page.setInputFiles('#notesFiles',files)
  assert.equal((await loaded).status(),200)
  await page.locator('#notesStatus').filter({hasText:/已导入|Imported/}).waitFor()
 }
 try{
  await page.goto(base)
  await page.addStyleTag({content:fs.readFileSync(path.join(font,'400.css'),'utf8')+'\n:root {font-family:"Noto Sans SC",sans-serif}'})
  await page.click('[data-do=assistants]')
  await edit('default')
  await load([file('AGENTS.md',agents),file('SKILL.md',skill),file('SKILL.md',skill.replace('test-model','hide-me'))])
  await page.locator('#profileSkills input').last().uncheck()
  await page.locator('#profileEditor [data-site]').last().check()
  await checkWidth(1300)
  await snap('01-zh')
  const saved=page.waitForEvent('download')
  await page.click('#notesExport')
  const item=await saved
  assert.equal(item.suggestedFilename(),'relay-instructions.json')
  const data=fs.readFileSync(await item.path(),'utf8')
  assert.deepEqual(JSON.parse(data),{schema:'relay-instructions/1',agents:{enabled:true,text:agents},skills:[{enabled:true,text:skill}]})
  await page.click('#submit')
  await page.waitForSelector('#fields [data-do=instructionProfile]')
  await close()
  await page.selectOption('#language','en')
  await edit('new-profile')
  await load([{name:'relay-instructions.json',mimeType:'application/json',buffer:Buffer.from(data)}])
  assert.equal(await page.inputValue('#agentsBody'),agents)
  assert.equal(await page.locator('#profileEditor [data-site]:checked').count(),0)
  assert.doesNotMatch(await page.locator('#modal').innerText(),/[\u4e00-\u9fff]/)
  for(const width of [390,320]){await checkWidth(width);await snap('02-en-'+width)}
  await page.click('#submit')
  await page.waitForSelector('#fields [data-do=instructionProfile]')
  const copy=await post('action',{action:'local_instruction_profile',op:'get',assistant_id:'new-profile'})
  assert.deepEqual(copy.documents,JSON.parse(data))
  assert.deepEqual(copy.sites,[])
  await page.click('#fields [data-do=instructionProfile]')
  await page.click('#notesAdd')
  await page.locator('#profileSkills textarea').last().fill('Missing header')
  await page.click('#submit')
  await page.locator('#formError').filter({hasText:'YAML'}).waitFor()
  assert.doesNotMatch(await page.innerText('#formError'),/[\u4e00-\u9fff]/)
  assert.deepEqual(errors,[])
 }catch(err){await snap('failure');throw err}
})
