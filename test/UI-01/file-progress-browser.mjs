import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {build} from 'esbuild'

test('文件预览可关闭，旧请求不覆盖新窗口，进度显示数量并在失败后清除',{timeout:15000},async t=>{
 const modules=path.resolve('development/tools/browser/node_modules')
 const {default:binary}=await import(path.join(modules,'@sparticuz/chromium/build/esm/index.js'))
 const {chromium}=await import(path.join(modules,'playwright-core/index.mjs'))
 const browser=await chromium.launch({executablePath:await binary.executablePath(),headless:true,
  args:binary.args.filter(v=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content|single-process)/.test(v))})
 t.after(()=>browser.close())
 const page=await browser.newPage()
 page.setDefaultTimeout(2000)
 const bundle=await build({write:false,bundle:true,platform:'browser',format:'iife',globalName:'ui',stdin:{
  resolveDir:path.resolve('frontend/components'),contents:`
    export {fileProgress} from './file-progress.ts'
    export {confirmCopy} from './copy-review.ts'
    export {editTaskScope} from './scope.ts'
    export {workspaceFlow} from './workspace.ts'
    export {setLocale} from './i18n.ts'
  `}})
 // Preview allocates a progress id via crypto.randomUUID, as on loopback.
 await page.route('https://relay.invalid/**',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="zh"><body></body></html>'}))
 await page.goto('https://relay.invalid/')
 await page.setContent('<dialog id="modal"><form id="form"><div id="fields"></div><p id="formError"></p><footer><button id="submit"></button></footer></form></dialog>')
 await page.addStyleTag({path:path.resolve('frontend/style.css')})
 await page.addScriptTag({content:bundle.outputFiles[0].text})
 await page.evaluate(()=>{
  const items=Array.from({length:81},(_,i)=>({file:i+'.txt',lines:[],unavailable:i===80}))
  window.review=ui.confirmCopy({items,minimum:0}).catch(()=>{})
 })
 const more=page.locator('.copyReview section button')
 await more.press('Enter')
 assert.equal(await page.locator('.copyReview article:nth-child(41) input').evaluate(el=>el===document.activeElement),true)
 await more.press('Enter')
 assert.equal(await page.locator('.copyReview article:nth-child(81)').evaluate(el=>el===document.activeElement),true)
 await page.keyboard.press('Escape')
 await page.evaluate(()=>window.review)
 await page.evaluate(()=>{
  const fields=document.querySelector('#fields'),modal=document.querySelector('#modal')
  const dialog=(_,html)=>{fields.innerHTML=html;if(!modal.open)modal.showModal()}
  window.pending=[]
  window.fetch=()=>new Promise(resolve=>pending.push(data=>resolve(Response.json(data))))
  window.preview=()=>ui.editTaskScope({job_id:'test',revision:1,event:1,inputs:[{text:true,file:'main.txt',sha256:'test'}]},dialog,()=>{},'0')
  return preview()
 })
 await page.waitForSelector('progress:not([value])')
 assert.match(await page.locator('.fileProgress').innerText(),/正在读取并校验文件/)
 await page.evaluate(async()=>{
  document.querySelector('#modal').close()
  document.querySelector('#fields').replaceChildren()
  ui.setLocale('en')
  await preview()
  pending[0]({sha256:'test',text:'stale'})
 })
 await page.locator('progress[aria-label^="Reading"]').waitFor()
 assert.doesNotMatch(await page.locator('#fields').innerText(),/stale/)
 await page.evaluate(()=>pending[1]({sha256:'test',text:'<i>safe</i>'}))
 await page.waitForSelector('#fields pre')
 assert.equal(await page.locator('#fields pre').textContent(),'<i>safe</i>')
 await page.evaluate(()=>{
  window.job=ui.fileProgress('正在校验附件…',report=>{
   report(3,5)
   return new Promise((_,reject)=>{window.fail=()=>reject(Error('test'))})
  }).catch(()=>{})
 })
 const bar=page.locator('progress[value]')
 await bar.waitFor()
 assert.equal(await bar.getAttribute('max'),'5')
 assert.equal(await bar.getAttribute('value'),'3')
 assert.match(await page.locator('.fileProgress').innerText(),/Verifying attachments.*3 \/ 5/s)
 await page.evaluate(()=>{fail();return job})
 assert.equal(await page.locator('progress').count(),0)
 await page.evaluate(async()=>{
  const form=document.querySelector('#form'),fields=document.querySelector('#fields')
  window.fetch=async(_path,request)=>{
   const {action,op}=JSON.parse(request.body)
   if(action==='assistant_list')return Response.json({assistants:[{assistant_id:'local'}]})
   if(op==='list')return Response.json({sites:[{provider:'site',host:'local'}],items:[],bundles:[]})
   if(op==='preview')return new Promise(resolve=>{window.finishScan=()=>resolve(Response.json({error:'late'}))})
   throw Error('unexpected request')
  }
  await ui.workspaceFlow({form,dialog:(_,html)=>{fields.innerHTML=html},assistant:()=>'local',provider:()=>'site',
   page:()=>({workspaces:[]}),working:()=>false}).handle('add')
  document.querySelector('#workFolder').value='example'
  document.querySelector('#workPreview').click()
 })
 await page.locator('progress[aria-label^="Scanning"]').waitFor()
 assert.ok(await page.locator('#submit').isDisabled())
 await page.evaluate(()=>{
  document.querySelector('#fields').replaceChildren('new dialog')
  finishScan()
 })
 await page.locator('progress').waitFor({state:'detached'})
 assert.equal(await page.locator('#formError').textContent(),'')
 assert.equal(await page.locator('#fields').textContent(),'new dialog')
})
