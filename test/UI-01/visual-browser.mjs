// Render the application bundle with synthetic Chinese labels, isolated mock
// reads and locally installed fonts. No requests to a real workbench or site.
import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import path from 'node:path'
import {assets} from './browser.mjs'

const pkg=path.resolve('development/tools/browser/node_modules')
const font=path.join(pkg,'@fontsource/noto-sans-sc')
const capture=process.env.RELAY_VISUAL_EVIDENCE
const hash=v=>createHash('sha256').update(v).digest('hex')
const stamp=Date.parse('2026-12-15T12:18:00+08:00')
const titles=['检查断线恢复后，重复提交和未送达草稿能否被正确区分','将来料检验记录整理为每周汇总表',
  '核对本次模型输出的文件清单和材料摘要','为多人并行任务设计分工与复核步骤','整理中文输入法和快捷键的验收记录',
  '测试极端窗口尺寸下的图文布局','导出本周项目里程碑和未完成事项']
const long='跨项目协作与文档审核助手'.repeat(5)
const taskIds=Array.from({length:185},(_,i)=>'00000000-0000-4000-8000-'+String(i+1).padStart(12,'0'))
const jobs=taskIds.map((id,i)=>({id,title:titles[i%titles.length]+(i>7?' · '+(i+1):''),
  status:i===0?'running':i===1?'awaiting_confirmation':(['answered','sleeping','closed','completed'])[i%4],
  project:i%2?'dashboard':'project_'+('Q'.repeat(56)),assistant_id:i===0?long:'default',
  role:['developer','general','reviewer','tester'][i%4],provider:i%2?'xingchi':'keyruo',model:'relay-demo',
  updated:stamp-60000*i}))
const lines=Array.from({length:48},(_,i)=>({cursor:i+1,seq:i+1,generation:1,kind:i%2?'assistant':'user',
  text:i%2?'第 '+(i+1)/2+' 轮核对完成。已保存的回执可按操作编号查询，消息正文不会被自动重发。':
    '请核对上一轮的提交记录，并保留未发送的消息草稿。'}))

test('工作台窄屏、长标题、对话滚动、键盘焦点、队列、弹窗与虚拟列表',{timeout:55000},async t=>{
 const temp=mkdtempSync(path.join(import.meta.dirname,'visual-run-'))
 const env={HOME:temp,USERPROFILE:temp,LOCALAPPDATA:temp,TMPDIR:temp,PATH:process.env.PATH}
 Object.assign(process.env,env)
 t.after(()=>rmSync(temp,{recursive:true,force:true}))
 const {default:binary}=await import(path.join(pkg,'@sparticuz/chromium/build/esm/index.js'))
 const {chromium}=await import(path.join(pkg,'playwright-core/index.mjs'))
 const browser=await chromium.launch({executablePath:await binary.executablePath(),env,headless:true,
   args:binary.args.filter(x=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content)/.test(x))})
 t.after(()=>browser.close())
 const ctx=await browser.newContext({locale:'zh-CN',timezoneId:'Asia/Shanghai',serviceWorkers:'block',
   viewport:{width:390,height:844},colorScheme:'light',reducedMotion:'reduce'})
 ctx.setDefaultTimeout(5500)
 const page=await ctx.newPage()
 const files=await assets(),base='https://panel.invalid/w/layout/',errors=[],records=[]
 const report={browser:browser.version(),html:hash(files.get('index.html')),css:hash(files.get('style.css')),app:hash(files.get('app.js')),records}
 let output
 if(capture){
  assert.match(capture,/^visual-[a-z0-9-]+$/)
  output=path.resolve('development/screenshots',capture)
  mkdirSync(output,{recursive:true})
 }
 const fonts=[400,500,700].map(weight=>readFileSync(path.join(font,weight+'.css'),'utf8')).join('\n')
 files.set('style.css',files.get('style.css')+'\n'+fonts+'\n:root{font-family:"Noto Sans SC",sans-serif}')
 page.on('pageerror',err=>errors.push(err.message))
 let event=21,demo=false
 const nextAt=Date.now()+60000
 await ctx.route('**/*',async route=>{
   const req=route.request()
   if(!req.url().startsWith(base)){errors.push('非本地请求');return route.abort()}
   const endpoint=req.url().slice(base.length)||'index.html'
   if(/^files\/noto-sans-sc-[\w-]+\.woff2$/.test(endpoint))
     return route.fulfill({body:readFileSync(path.join(font,endpoint)),contentType:'font/woff2'})
   if(files.has(endpoint))return route.fulfill({body:files.get(endpoint),contentType:endpoint.endsWith('.css')?'text/css':
    endpoint.endsWith('.js')?'text/javascript':'text/html; charset=utf-8'})
   if(endpoint==='updates')return route.fulfill({status:204})
   const v=req.postDataJSON()
   const reply=json=>route.fulfill({json})
   if(endpoint==='list')return reply({jobs:jobs.slice(v.offset,v.offset+v.limit),demo,hasMore:v.offset+v.limit<jobs.length,
     roles:['general','developer','reviewer','tester'],providers:[{id:'xingchi',host:'demo.example.invalid',model:'relay-demo'},
       {id:'keyruo',host:'review.example.invalid',model:'relay-review'}]})
   if(endpoint==='detail'){
    const row=jobs.find(j=>j.id===v.id),pending=row?.status==='awaiting_confirmation'
    if(row)return reply({...row,job_id:row.id,revision:1,event,live:false,usage:{turns:24,attempts:28,retries:4,tools:16,used:13750},
     interactions:48,effort:'high',task:row.title,history:['核对待发消息','比较提交回执','检查断开连接后的任务状态'],
     queue:pending?[]:[{id:'first',message:'请把核对结果补充到验收记录中，保留仍未完成的项目。'}],
     retry:pending?undefined:{reason:'服务暂不可用 · HTTP 503',attempt:2,nextAt},saved:true,
     preview_text:pending?undefined:'已核对前两批回执，正在等待站点恢复。'+(event>21?'已保存当前进度。':''),
     preview:pending?'整理并核对选定的三份报告。':undefined})
   }
   if(endpoint==='action'&&v.action==='assistant_list')return reply({assistants:[{assistant_id:'default',version:0},{assistant_id:long,version:1}]})
   if(endpoint==='action'&&v.action==='conversation')return reply({items:v.job_id===jobs[0].id?lines:[],more:false})
   if(endpoint==='action'&&v.action==='worker_diagnostics')return reply({job_id:v.job_id,version:event,paused:false})
   errors.push([endpoint,v.action]);return route.abort()
 })
 const click=s=>page.locator(s).click()
 const see=(s,text)=>page.locator(s).filter({hasText:text}).first().waitFor()
 const size=(width,height)=>page.setViewportSize({width,height})
 const wait=async()=>page.evaluate(async()=>{
  await document.fonts.ready
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
 })
 const snap=async name=>{
  await wait()
  const row=await page.evaluate(()=>{
   const rect=s=>{
    const el=document.querySelector(s)
    if(!el||!el.getClientRects().length)return null
    const b=el.getBoundingClientRect()
    return {x:Math.round(b.x),y:Math.round(b.y),w:Math.round(b.width),h:Math.round(b.height),
     dx:el.scrollWidth-el.clientWidth,dy:el.scrollHeight-el.clientHeight}
   }
   const items=['body','.bar','#project','#query','#activity','#overview','.quickGrid','.recent .job','#jobs','#identity',
    '#identity .assistantName','#identity .status','#tabs','#banner','#panes','#content','#composer','#outbox',
    '#message','#send','#modal','#fields','#formError','#submit']
   return {width:innerWidth,height:innerHeight,focus:document.activeElement.id,
    boxes:Object.fromEntries(items.map(k=>[k,rect(k)]).filter(([,v])=>v))}
  })
  const b=row.boxes
  records.push({name,...row})
  t.diagnostic(name+' '+row.width+'×'+row.height+' 筛选 '+(b['#project']?.w??0)+' 对话 '+(b['#content']?.h??'-')+
   ' 发送底边 '+(b['#send']?b['#send'].y+b['#send'].h:'-')+' 弹窗额外滚动 '+(b['#modal']?.dy??'-'))
  if(output){
   await page.screenshot({path:path.join(output,name+'.png'),animations:'disabled'})
   writeFileSync(path.join(output,'measurements.json'),JSON.stringify(report,null,2)+'\n')
  }
  for(const id of ['body','.bar','#overview','#jobs','#identity','#content','#composer','#modal','#fields']){
   if(b[id])assert.equal(b[id].dx,0,name+' 横向溢出 '+id)
  }
  assert.ok(b['#project']?.w>=75&&b['#query']?.w>=45,name+' 无法筛选或搜索')
  if(b['#send']){
   const pane=b['#panes'],send=b['#send'],composer=b['#composer'],status=b['#identity .status']
   assert.ok(pane.h>=72&&pane.y+pane.h<=composer.y+1,name+' 对话空间不足')
   assert.ok(send.x+send.w<=row.width&&send.y+send.h<=row.height,name+' 提交操作不可见')
   assert.ok(status.x+status.w<=row.width&&b['#identity'].h<60,name+' 标题挤压状态')
   assert.equal(await page.getAttribute('#identity .assistantName','title'),long)
  }
  if(b['#modal']){
   assert.equal(b['#modal'].dy,0,name+' 外层滚动')
   assert.ok(b['#fields'].h>80&&b['#fields'].dy>0,name+' 表单不可滚动')
   assert.ok(b['#submit'].y+b['#submit'].h<=b['#modal'].y+b['#modal'].h,name+' 提交按钮被遮挡')
  }
  return b
 }
 const scrollByKey=async selector=>{
   await page.locator(selector).focus()
   await page.locator(selector).evaluate(el=>el.scrollTop=0)
   await page.keyboard.press('PageDown')
   await page.waitForFunction(s=>document.querySelector(s).scrollTop>0,selector)
   await page.locator(selector).evaluate(async el=>{
     let last=-1,stable=0
     while(stable<4){
       await new Promise(resolve=>requestAnimationFrame(resolve))
       stable=last===el.scrollTop?stable+1:0
       last=el.scrollTop
     }
   })
   assert.equal(await page.evaluate(s=>document.querySelector(s)===document.activeElement,selector),true)
 }
 const showTask=async index=>{
   await page.goto(base+'#'+jobs[index].id)
   await see('#identity',index?'待确认':'运行中')
   if(!index)await see('#content','第 24 轮')
   await wait()
 }
 await page.goto(base)
 await see('#overview','按任务选权限')
 const home=await snap('01-home')
 assert.ok(home['.recent .job'].y+home['.recent .job'].h<=844,'首页第一条记录被裁掉')
 await scrollByKey('#overview')
 await page.locator('#overview').evaluate(el=>el.scrollTop=0)
 await page.selectOption('#project','dashboard')
 await see('#overview','已加载 30 个会话')
 await page.selectOption('#project','')
 await see('#overview','已加载 60 个会话')
 await size(320,568)
 const small=await snap('02-small-home')
 assert.ok(small['.quickGrid'].y>=0&&small['.quickGrid'].y+small['.quickGrid'].h<568)
 await size(1366,768)
 await snap('03-desktop-home')
 await click('#more')
 await see('#loaded','120')
 await scrollByKey('#jobs')
 await page.locator('#jobs').evaluate(el=>el.scrollTop=el.scrollHeight)
 await page.locator('#jobs [data-arg="'+taskIds[119]+'"]').waitFor()
 assert.ok(await page.locator('#jobs .job').count()<25)
 await showTask(0)
 await page.fill('#message','请保留这一条草稿，等待我核对。')
 await page.keyboard.press('Shift+Enter')
 assert.ok((await page.inputValue('#message')).endsWith('\n'))
 await snap('04-desktop-chat')
 await page.locator('#content').evaluate(el=>el.scrollTop=350)
 const top=await page.locator('#content').evaluate(el=>el.scrollTop)
 event++
 await click('#connection')
 await see('#insights','事件 '+event)
 await see('#content','已保存当前进度')
 await wait()
 assert.equal(await page.locator('#content').evaluate(el=>el.scrollTop),top)
 await page.keyboard.press('Control+k')
 assert.equal(await page.evaluate(()=>document.activeElement.id),'query')
 await page.fill('#query','来料检验')
 await page.keyboard.press('Enter')
 await see('#identity','待确认')
 await page.keyboard.press('Control+k')
 await page.fill('#query','断线恢复')
 await page.keyboard.press('Enter')
 await see('#identity','运行中')
 await see('#content','第 24 轮')
 assert.ok((await page.inputValue('#message')).includes('请保留这一条草稿'))
 await page.fill('#query','')
 await page.locator('#message').focus()
 await size(390,844)
 await page.emulateMedia({colorScheme:'dark'})
 await page.locator('#content').evaluate(el=>el.scrollTop=el.scrollHeight)
 await snap('05-mobile-chat')
 await click('#queueCount')
 await size(320,568)
 await snap('06-small-queue')
 await size(812,375)
 await snap('06b-wide-landscape')
 await size(568,320)
 await snap('06c-small-landscape')
 await size(740,360)
 await snap('07-landscape')
 await click('.bar [data-do=drawer]')
 await page.locator('#rail').waitFor()
 await scrollByKey('#jobs')
 const nav=await snap('07b-landscape-drawer')
 assert.ok(nav['#jobs'].h>=130)
 await page.keyboard.press('Escape')
 await page.locator('#rail').waitFor({state:'hidden'})
 await click('.bar [data-do=new]')
 await see('#dialogTitle','新建任务')
 await snap('08-landscape-dialog')
 await page.keyboard.press('Tab')
 assert.equal(await page.evaluate(()=>document.activeElement.id),'fields')
 await scrollByKey('#fields')
 await page.locator('#fields').evaluate(el=>el.scrollTop=0)
 await page.selectOption('#fields [name=provider]','xingchi')
 await page.fill('#fields [name=task]','  ')
 await click('#submit')
 await see('#formError','请输入任务要求')
 await snap('09-landscape-error')
 await size(390,844)
 await page.locator('#fields').evaluate(el=>el.scrollTop=0)
 await snap('10-dialog')
 await page.keyboard.press('Escape')
 await page.locator('#modal').waitFor({state:'hidden'})
 assert.equal(await page.evaluate(()=>document.activeElement?.dataset.do),'new')
 await page.emulateMedia({forcedColors:'active'})
 await page.keyboard.press('Control+k')
 assert.equal(await page.evaluate(()=>matchMedia('(forced-colors: active)').matches),true)
 await snap('10b-high-contrast')
 await page.emulateMedia({forcedColors:'none'})
 await size(390,844)
 await page.emulateMedia({colorScheme:'light'})
 demo=true
 await page.goto(base)
 await see('#overview','试用示例任务')
 await snap('11-demo')
 assert.deepEqual(errors,[])
})
