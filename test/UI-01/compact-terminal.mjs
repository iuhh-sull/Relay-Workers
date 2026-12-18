import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {ptyFixture,until} from './pty-fixture.mjs'

test('竖长只读终端自动适配并折叠多次 exec，保留错误、内层工具、确认和接管状态',{timeout:35000},async t=>{
 const f=await ptyFixture(t,false,async(n,answer)=>{
  const calls=[
   'text(await tools.mcp__box__read_file({path:"mesh.py"}));text(await tools.mcp__box__write_file({path:"result.txt",text:"PRIVATE_WRITE_TEXT"}))',
   'text(await tools.mcp__box__run({command:"exit 7",seconds:5}))',
   'text(await tools.mcp__box__read_file({path:"mesh.py"}))'
  ]
  return n>calls.length?answer('MODEL_REPLY'):answer('',{type:'custom_tool_call',id:'ctc_'+randomUUID(),
   call_id:'call_'+randomUUID(),namespace:'functions',name:'exec',status:'completed',input:calls[n-1]})
 })
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'vertical-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'mesh.py'),'print("PRIVATE_FILE_TEXT")\n')
 const provider='fixture',bundle='vertical'
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(item=>item.provider===provider)
 const {job_id}=f.api.localWorkspace({op:'save',folder,provider,bundle,destination,access:'exec',mode:'auto',
  task:'检查 mesh.py 的用法',operation_id:randomUUID(),expected_version:0})
 f.track(job_id)
 const {page,seen}=await f.open('竖屏')
 const geometry=()=>page.locator('#xterm').evaluate(host=>{
  const screen=host.querySelector('.xterm-screen'),a=host.getBoundingClientRect(),b=screen.getBoundingClientRect()
  return {height:a.height,width:a.width,top:b.top-a.top,bottom:a.bottom-b.bottom,screenWidth:b.width,
   rows:screen.querySelector('.xterm-rows').childElementCount,overflow:host.scrollWidth-host.clientWidth}
 })
 const snap=async name=>{
  if(process.env.RELAY_COMPACT_EVIDENCE){
   const folder='development/screenshots/sidebar-221'
   fs.mkdirSync(folder,{recursive:true})
   await page.screenshot({path:folder+'/'+name+'.png'})
  }
 }
 try{
  await page.setViewportSize({width:410,height:1160})
  await page.click('#content [data-do=confirm]')
  await page.click('#submit')
  await until(()=>f.record().status==='answered',12500)
  await page.locator('#xterm .xterm-rows').filter({hasText:'MODEL_REPLY'}).waitFor()
  const summary=page.locator('#terminalActivity summary')
  await summary.filter({hasText:'读取'}).waitFor()
  await page.waitForFunction(()=>document.querySelectorAll('#xterm .xterm-rows>div').length>40)
  const portrait=await geometry()
  t.diagnostic(JSON.stringify(portrait))
  await snap('portrait')
  assert.ok(portrait.top>=0&&portrait.top<12&&portrait.bottom<26&&portrait.overflow<3)
  assert.equal(seen.keys,0)
  assert.equal(await page.locator('#owner').innerText(),'只读观察')
  assert.equal(await summary.count(),1)
  assert.equal(await summary.locator('.toolNames').innerText(),'读取 ×2 · 写入 · 执行命令')
  assert.doesNotMatch(await summary.innerText(),/exec|_file|mesh\.py|exit 7|result\.txt/)
  assert.match(await summary.innerText(),/退出 7/)
  await page.click('#tabs [data-arg=chat]')
  const activity=page.locator('#content .toolGroup')
  assert.equal(await activity.count(),1)
  assert.ok(!await activity.evaluate(el=>el.open))
  await activity.locator('summary').click()
  assert.equal(await activity.locator('li').count(),3)
  const text=await activity.innerText()
  assert.match(text,/mcp__box__read_file/)
  assert.match(text,/mcp__box__write_file/)
  assert.match(text,/result\.txt/)
  assert.match(text,/mesh\.py/)
  assert.match(text,/exit 7/)
  assert.doesNotMatch(text,/PRIVATE_FILE_TEXT|PRIVATE_WRITE_TEXT/)
  await snap('chat')
  await page.selectOption('#language','en')
  assert.ok(await activity.evaluate(el=>el.open))
  assert.equal(await activity.locator('.toolNames').innerText(),'Read ×2 · Write · Run command')
  assert.match(await activity.innerText(),/Exit 7/)
  await page.click('#tabs [data-arg=terminal]')
  await page.setViewportSize({width:1120,height:655})
  await page.waitForFunction(()=>document.querySelectorAll('#xterm .xterm-rows>div').length>0&&document.querySelectorAll('#xterm .xterm-rows>div').length<34)
  const landscape=await geometry()
  t.diagnostic(JSON.stringify(landscape))
  assert.ok(landscape.rows<portrait.rows&&landscape.screenWidth>portrait.screenWidth)
  await page.click('#terminalTake')
  await page.locator('#owner').filter({hasText:/control/i}).waitFor()
  await page.setViewportSize({width:385,height:1160})
  await page.waitForFunction(()=>document.querySelectorAll('#xterm .xterm-rows>div').length>40)
  assert.ok((await geometry()).bottom<26)
  assert.equal(f.requests.length,4)
  assert.deepEqual(f.errors,[])
 }catch(error){
  await snap('error').catch(()=>{})
  t.diagnostic(JSON.stringify({status:f.record().status,activity:f.record().activity.slice(-6),errors:f.errors,
   grid:await geometry().catch(()=>null),summary:await page.textContent('#terminalActivity'),owner:await page.textContent('#owner')}))
  throw error
 }
})
