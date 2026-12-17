import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:net'
import {once} from 'node:events'
import path from 'node:path'
import {desk,sandbox,mcp,until} from '../demo/helpers.mjs'

test('MCP 启动时检查已登记 Magpie，浏览器一键登记、开关和立即重试均不发送请求内容',{timeout:35000},async t=>{
 const root=sandbox(t)
 const {post,base,server}=await desk(t,root,false)
 let count=0,bytes=0
 const web=createServer(socket=>{
  count++
  socket.on('data',data=>{bytes+=data.length})
 })
 web.listen(0,'127.0.0.1')
 await once(web,'listening')
 t.after(()=>web.close())
 const address='http://127.0.0.1:'+web.address().port+'/v1'
 const list=()=>post('action',{action:'local_sites',op:'list'})
 const info=async id=>(await list()).sites.find(s=>s.provider===id)?.magpie
 await post('action',{action:'local_sites',op:'register',provider:'magpie',model:'tiny',
  endpoint_scope:'loopback',auth_mode:'none',upstream_gateway:true,confirmed_local:true,
  baseURL:address,operation_id:crypto.randomUUID(),expected_hash:(await list()).registry_hash})
 assert.equal(count,0)
 await mcp(t,root,server)
 await until(async()=>(await info('magpie'))?.status==='listening')
 assert.equal(count,1)

 const pkg=path.resolve('development/tools/browser/node_modules')
 const {default:binary}=await import(path.join(pkg,'@sparticuz/chromium/build/esm/index.js'))
 const {chromium}=await import(path.join(pkg,'playwright-core/index.mjs'))
 const browser=await chromium.launch({env:root.env,executablePath:await binary.executablePath(),headless:true,
  args:binary.args.filter(x=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content|single-process)/.test(x))})
 t.after(()=>browser.close())
 const page=await browser.newPage({locale:'zh-CN',serviceWorkers:'block',viewport:{width:1180,height:820}})
 const errors=[]
 page.on('pageerror',e=>errors.push(e.message))
 await page.route('**/*',route=>{
  if(route.request().url().startsWith(base))return route.continue()
  errors.push('外部请求')
  return route.abort()
 })
 page.setDefaultTimeout(5500)
 await page.goto(base,{waitUntil:'domcontentloaded'})
 await page.locator('#connection').filter({hasText:'实时'}).waitFor()
 const click=op=>page.locator('[data-do="'+op+'"]').first().click()
 const fields=name=>page.locator('#form [name="'+name+'"]')
 await click('settings')
 await click('siteLimits')
 const card=page.locator('[data-magpie-site="magpie"]')
 const toggle=card.locator('[data-magpie-toggle]')
 const retry=card.locator('[data-magpie-retry]')
 const live=card.locator('[role=status]').filter({hasText:'端口已在监听'})
 await live.waitFor()
 assert.equal(await toggle.isChecked(),true)
 await toggle.uncheck()
 await card.locator('[role=status]').filter({hasText:'已关闭联动'}).waitFor()
 assert.equal((await info('magpie')).enabled,false)
 assert.equal(await retry.isVisible(),false)
 await toggle.check()
 await live.waitFor()
 assert.equal((await info('magpie')).enabled,true)
 assert.equal(count,2)
 await retry.click()
 await until(()=>count===3)
 await live.waitFor()

 await click('siteNew')
 await page.click('[data-magpie]')
 assert.equal(await fields('provider').inputValue(),'magpie')
 assert.equal(await fields('endpoint_scope').inputValue(),'loopback')
 assert.equal(await fields('baseURL').inputValue(),'http://127.0.0.1:3425/v1')
 assert.equal(await fields('magpie_autostart').isChecked(),true)
 await fields('provider').fill('studio-proxy')
 await fields('baseURL').fill(address+'/proxy')
 assert.equal(await fields('magpie_autostart').isChecked(),false)
 await fields('magpie_autostart').check()
 await fields('model').fill('tiny')
 await fields('confirmed_local').check()
 await page.click('#submit')
 await page.locator('[data-magpie-site="studio-proxy"] [role=status]').filter({hasText:'端口已在监听'}).waitFor()
 assert.equal((await info('studio-proxy')).enabled,true)
 assert.equal(bytes,0)
 assert.deepEqual(errors,[])
})
