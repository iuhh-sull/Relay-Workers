// Run from the repository root with the optional development/tools/browser
// dependencies. All profiles, SQLite records, sites, and browser data are disposable.
import {build} from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {assets} from '../UI-01/browser.mjs'

const tmp=fs.mkdtempSync(path.join(import.meta.dirname,'live-'))
const state=path.join(tmp,'CodexWorkersV2'),snapshot=process.argv.includes('--screenshots')
const out=path.resolve('development/screenshots/transfer')
const env={PATH:process.env.PATH,TMPDIR:tmp,HOME:tmp,LOCALAPPDATA:tmp,USERPROFILE:tmp}
Object.assign(process.env,env)
const packages=path.resolve('development/tools/browser/node_modules')
const font=path.join(packages,'@fontsource/noto-sans-sc')
let browser,page,api
const problems=[],actions=[]
try {
 fs.mkdirSync(state)
 fs.mkdirSync(path.join(tmp,'panel'))
 const profileFor=id=>({baseURL:'https://'+id+'.invalid/v1',secret:'WORKER_'+id.toUpperCase()+'_KEY',
  model:'example',backend:'codex',effort:'high'})
 fs.writeFileSync(path.join(state,'profiles.json'),JSON.stringify({
  providers:{north:profileFor('north'),south:profileFor('south')},roles:{general:'核对已授权文件。'}
 }))
 for(const [name,data] of await assets())fs.writeFileSync(path.join(tmp,'panel',name),data)
 const entry=path.join(tmp,'desk.mjs')
 const blocks={
   gateway:'export const currentDeskPort=()=>undefined,metric=()=>({}),safeEnv=()=>({}),route=j=>j.approved_providers,health=()=>{throw Error("offline")},catalog=()=>{throw Error("offline")},connect=()=>{throw Error("offline")};',
   box:'export class Box{constructor(){throw Error("offline")}}; export const inspectBox=()=>{throw Error("offline")}'
 }
 await build({stdin:{resolveDir:process.cwd(),contents:`
    export * from './src/state.ts'
    export {serveDesk} from './src/panel.ts'
    export {deskSubmission} from './src/application/scope.ts'`},
   bundle:true,format:'esm',platform:'node',packages:'external',outfile:entry,
   plugins:[{name:'no-external-site',setup(b){
    b.onResolve({filter:/\/(gateway|box)\.js$/},a=>path.dirname(path.resolve(a.resolveDir,a.path))===path.resolve('src')?
      {path:path.basename(a.path,'.js'),namespace:'local'}:undefined)
    b.onLoad({filter:/.*/,namespace:'local'},a=>({contents:blocks[a.path],resolveDir:process.cwd()}))
   }}]})
 api=await import(pathToFileURL(entry).href)
 const {job,files}=api.deskSubmission({task:'复核清单内的统计数据。',provider:'north',backup:'south',fallback:true,
  access:'read',files:[{file:'核对.txt',data:Buffer.from('只交接这份材料\n合计 15').toString('base64')},
    {file:'留存.txt',data:Buffer.from('不提供给接力站点').toString('base64')}]})
 const record=api.create(randomUUID(),job,'north',files)
 record.status='interrupted';record.error='原站请求中断';record.meter.used=42;record.result={partial:true,answer:'仅留在原站的进度'}
 api.persist(record)
 api.enqueue(record.id,'仅留在原站的队列消息',randomUUID())
 await api.serveDesk()
 const address=path.join(state,'desk.json')
 for(let n=0;n<30&&!fs.existsSync(address);n++)await new Promise(resolve=>setTimeout(resolve,50))
 const {port,instance}=JSON.parse(fs.readFileSync(address))
 const base='http://127.0.0.1:'+port+'/w/'+instance+'/'
 const {default:binary}=await import(path.join(packages,'@sparticuz/chromium/build/esm/index.js'))
 const {chromium}=await import(path.join(packages,'playwright-core/index.mjs'))
 const args=binary.args.filter(x=>!x.includes('disable-web-security')&&!x.includes('disable-site-isolation')&&
  !x.includes('disable-features')&&!x.includes('allow-running-insecure-content'))
 browser=await chromium.launch({executablePath:await binary.executablePath(),args,headless:true,env})
 const context=await browser.newContext({viewport:{width:1320,height:900},locale:'zh-CN',timezoneId:'Asia/Shanghai',serviceWorkers:'block'})
 context.setDefaultTimeout(6500)
 await context.route('**/*',async route=>{
  const req=route.request()
  if(!req.url().startsWith(base)){problems.push('站外请求');return route.abort()}
  const file=req.url().slice(base.length)
  if(/^files\/noto-sans-sc-[\w-]+\.woff2?$/.test(file))return route.fulfill({body:fs.readFileSync(path.join(font,file)),contentType:'font/woff2'})
  if(file==='action'&&req.postDataJSON().action==='local_transfer')actions.push(req.postDataJSON().op)
  if(file==='confirm')problems.push('未授权启动')
  return route.continue()
 })
 page=await context.newPage()
 page.on('pageerror',e=>problems.push(e.message))
 page.on('response',res=>{if(res.status()>=400)problems.push('HTTP '+res.status()+' '+res.url().slice(base.length))})
 await page.goto(base+'#'+record.id)
 await page.addStyleTag({content:fs.readFileSync(path.join(font,'400.css'),'utf8')+'\n:root {font-family:"Noto Sans SC",sans-serif}'})
 const click=async selector=>page.locator(selector).first().click()
 const see=async text=>page.locator('#fields').filter({hasText:text}).waitFor()
 const capture=async name=>{
  await page.evaluate(async()=>{await document.fonts.ready})
  if(snapshot){
   fs.mkdirSync(out,{recursive:true})
   await page.screenshot({path:path.join(out,name+'.png'),animations:'disabled'})
  }
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth||document.querySelector('#fields').scrollWidth>document.querySelector('#fields').clientWidth+1),false)
 }
 await click('#tabs [data-arg="recovery"]')
 const select=async()=>{
  await click('[data-do="transfer"]')
  await see('核对.txt')
  assert.equal(await page.locator('#fields input:checked').count(),0)
  await page.locator('[name=target]').selectOption('south')
  await page.locator('[name=note]').fill('第一步已核对，请继续计算。')
  await page.locator('[name=file_0]').check()
  await capture('select')
  await click('#submit')
  await see('只交接这份材料')
  const body=await page.locator('#fields').textContent()
  assert.doesNotMatch(body,/原站的进度|留存.txt|不提供给接力站点|原站的队列消息/)
  assert.equal(await page.locator('#fields input:checked').count(),0)
 }
 await select()
 await capture('preview')
 await page.locator('input[value=reject]').check()
 await click('#submit')
 await see('已拒绝')
 await click('#modal footer [data-do=dismiss]')
 assert.equal(api.read(record.id).handoff,undefined)
 await page.setViewportSize({width:390,height:780})
 await select()
 await capture('narrow')
 await page.locator('input[value=confirm]').check()
 await click('#submit')
 await page.locator('#content .check').waitFor()
 const changed=api.read(record.id)
 const child=api.read(changed.handoff.id)
 assert.equal(child.status,'awaiting_confirmation')
 assert.equal(page.url().split('#')[1],child.id)
 assert.equal(child.provider,'south')
 assert.equal(api.messages(record.id).length,1)
 assert.equal(api.messages(child.id).length,0)
 assert.deepEqual([...api.snapshot(child).keys()],['核对.txt'])
 assert.deepEqual(actions,['list','preview','reject','list','preview','confirm'])
 assert.deepEqual(problems,[])
 console.log('Chromium 工作台接力通过，真实本地 HTTP 与 SQLite，宽屏拒绝、窄屏确认，待启动 1 个会话，原站消息保留，未联网。')
} catch(error) {
 if(page)console.error((await page.locator('body').innerText().catch(()=>'' )).slice(-1100),problems)
 process.exitCode=1
 console.error(error)
} finally {
 if(page)await page.evaluate(()=>fetch('./shutdown',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).catch(()=>{})
 await browser?.close()
 api?.closeStorage()
 fs.rmSync(tmp,{recursive:true,force:true})
 // If Chromium failed before opening the panel, only this process owns its server.
 process.exit(process.exitCode??0)
}
