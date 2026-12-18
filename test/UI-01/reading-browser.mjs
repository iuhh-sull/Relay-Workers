import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {createTwoFilesPatch} from 'diff'
import {assets} from './browser.mjs'
import {sandbox} from '../demo/helpers.mjs'

test('大补丁按文件定位，历史终端只查本页，查找框不发送数据',{timeout:24000},async t=>{
 const {env}=sandbox(t)
 const pkg=path.resolve('development/tools/browser/node_modules')
 const {default:binary}=await import(path.join(pkg,'@sparticuz/chromium/build/esm/index.js'))
 const {chromium}=await import(path.join(pkg,'playwright-core/index.mjs'))
 const browser=await chromium.launch({executablePath:await binary.executablePath(),env,headless:true,
  args:binary.args.filter(x=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content)/.test(x))})
 t.after(()=>browser.close())
 const page=await browser.newPage({serviceWorkers:'block',locale:'zh-CN',viewport:{width:410,height:800}})
 page.setDefaultTimeout(4000)
 const base='https://panel.invalid/w/read/',files=await assets(),errors=[],calls=[]
 const id=randomUUID(),row={id,role:'general',provider:'demo',model:'sim',updated:Date.now(),status:'completed',title:'补丁阅读'}
 const block=n=>createTwoFilesPatch('a/src/file '+n+'.txt','b/src/file '+n+'.txt','old\n',
   'CHANGE_'+n+'<img src="https://bad.invalid">\n'+'text'.repeat(27500)+'\n','','')
 const patch=[0,1,2,3,4].map(block).join('')+createTwoFilesPatch('a/drop.txt','/dev/null','bye\n','','','')
 assert.ok(Buffer.byteLength(patch)>500000)
 const snapshot='line 1  [literal].*\n<img src="https://bad.invalid">\nline 2 [literal].*'
 page.on('pageerror',e=>errors.push(e.message))
 await page.route('**/*',route=>{
  const req=route.request(),url=req.url()
  if(!url.startsWith(base)){errors.push('外部请求');return route.abort()}
  const key=url.slice(base.length)||'index.html'
  if(files.has(key))return route.fulfill({body:files.get(key),contentType:key.endsWith('.css')?'text/css':
    key.endsWith('.js')?'text/javascript':'text/html; charset=utf-8'})
  if(key==='updates')return route.fulfill({status:204})
  const v=req.postDataJSON()
  const reply=json=>route.fulfill({json})
  calls.push([key,v])
  if(key==='list')return reply({jobs:[row],roles:['general'],providers:[{id:'demo',model:'sim'}],hasMore:false})
  if(key==='detail')return reply({...row,task:row.title,live:false,job_id:id,revision:1,event:2,reply:1,usage:{},history:[],queue:[],
    terminal_snapshot:{generation:2,seq:4,data:snapshot},patch})
  if(key==='action'&&v.action==='conversation')return reply({items:[],more:false})
  if(key==='action'&&v.action==='assistant_list')return reply({assistants:[]})
  if(key==='action'&&['worker_review','worker_diagnostics'].includes(v.action))return reply({job_id:id,version:2})
  errors.push([key,v.action]);return route.abort()
 })
 await page.goto(base+'#'+id,{waitUntil:'domcontentloaded'})
 await page.click('#tabs [data-arg=changes]')
 await page.locator('#patchFile').waitFor()
 assert.equal(await page.locator('#patchFile option').count(),6)
 assert.equal(await page.locator('.patchView .d2h-file-wrapper').count(),1)
 assert.match(await page.innerText('.patchView'),/CHANGE_0/)
 await page.selectOption('#patchFile','4')
 assert.match(await page.innerText('.patchView'),/CHANGE_4/)
 await page.click('[data-do=diffLayout][data-arg=side-by-side]')
 assert.equal(await page.inputValue('#patchFile'),'4')
 assert.doesNotMatch(await page.innerText('.patchView'),/CHANGE_0/)
 await page.click('[data-do=diffFile]:has-text("下一份")')
 assert.match(await page.innerText('.patchView'),/drop.txt/)
 assert.equal(await page.locator('.patchView img').count(),0)
 await page.click('#tabs [data-arg=terminal]')
 await page.click('#termFind')
 await page.fill('#termQuery','[literal].*')
 assert.equal(await page.innerText('#termMatch'),'1 / 2')
 await page.keyboard.press('Enter')
 assert.equal(await page.innerText('#termMatch'),'2 / 2')
 await page.keyboard.press('Shift+Enter')
 assert.equal(await page.innerText('#termMatch'),'1 / 2')
 assert.equal(await page.innerText('#snapshot mark'),'[literal].*')
 for(const colorScheme of ['dark','light']){
  await page.emulateMedia({colorScheme})
  assert.deepEqual(await page.locator('#snapshot').evaluate(el=>[el,el.querySelector('mark')].map(node=>{
   const style=getComputedStyle(node)
   return [style.backgroundColor,style.color]
  })),colorScheme==='dark'
    ?[['rgb(0, 0, 0)','rgb(238, 238, 238)'],['rgb(57, 57, 57)','rgb(238, 238, 238)']]
    :[['rgb(255, 255, 255)','rgb(23, 23, 23)'],['rgb(214, 214, 214)','rgb(23, 23, 23)']])
 }
 await page.keyboard.press('Escape')
 assert.equal(await page.textContent('#snapshot'),snapshot)
 assert.equal(await page.locator('#snapshot img').count(),0)
 assert.doesNotMatch(JSON.stringify(calls),/literal/)
 assert.deepEqual(errors,[])
 t.diagnostic('补丁 '+Buffer.byteLength(patch)+' 字节 · 6 个文件 · 仅渲染 1 个')
})
