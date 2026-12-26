import {openSection} from './navigation.mjs'
// Run with a fresh Playwright page supplied by the integration runner.
// No browser installation, real HTTP server, provider or persistent profile.
import {build} from 'esbuild'
import {readFile,mkdir} from 'node:fs/promises'
import assert from 'node:assert/strict'
import {fileURLToPath,pathToFileURL} from 'node:url'
import path from 'node:path'

// An explicit pair of local paths lets a temporary playwright-core use installed
// Chrome. Playwright creates and removes its own fresh profile for each launch.
export async function systemChrome(env) {
  const {RELAY_TEST_PLAYWRIGHT:driver,RELAY_TEST_BROWSER:executablePath}=process.env
  assert.ok(path.isAbsolute(driver??'')&&path.isAbsolute(executablePath??''),'Set RELAY_TEST_PLAYWRIGHT and RELAY_TEST_BROWSER to absolute paths')
  const {chromium}=await import(pathToFileURL(driver).href)
  if(process.platform==='win32'){
    // Chrome needs the Local AppData directory to recognize a non-default profile.
    const local=path.join(env.USERPROFILE,'AppData','Local')
    await mkdir(local,{recursive:true})
    env={...env,LOCALAPPDATA:local}
  }
  return chromium.launch({executablePath,headless:true,
    chromiumSandbox:true,
    env:{...env,TEMP:env.TMPDIR,TMP:env.TMPDIR,APPDATA:env.TMPDIR},
    args:['--disable-background-networking','--disable-sync','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
}

export async function assets() {
  const root=new URL('../../',import.meta.url)
  const files={'index.html':'frontend/index.html','style.css':'frontend/style.css',
    'terminal.css':'node_modules/@xterm/xterm/css/xterm.css',
    'terminal.js':'node_modules/@xterm/xterm/lib/xterm.js',
    'fit.js':'node_modules/@xterm/addon-fit/lib/addon-fit.js'}
  const result=new Map()
  for(const [key,path] of Object.entries(files)) result.set(key,await readFile(new URL(path,root)))
  result.set('style.css',(await readFile(new URL('node_modules/diff2html/bundles/css/diff2html.min.css',root),'utf8'))+'\n'+result.get('style.css'))
  for(const name of ['collection','recovery-flow','task-resources'])result.set('style.css',result.get('style.css')+'\n'+await readFile(new URL('frontend/components/'+name+'.css',root),'utf8'))
  const bundle=await build({entryPoints:[fileURLToPath(new URL('frontend/app.ts',root))],bundle:true,write:false,platform:'browser'})
  result.set('app.js',bundle.outputFiles[0].text)
  return result
}
export async function checkWorkbench(page,capture=async()=>{},fonts) {
  const files=await assets()
  if(fonts)files.set('index.html',files.get('index.html').toString().replace('</head>','<link rel="stylesheet" href="./font.css"></head>'))
  const base='https://panel.invalid/w/mock/'
  const errors=[],writes=[]
  const receipts=new Map()
  const d={job_id:'one',role:'developer',task:'检查消息队列与终端',model:'gpt-6.3-astra',provider:'keyruo',
    live:true,status:'running',queue:[],updated:Date.now(),revision:1,event:20,interactions:73,
    effort:'ultra',usage:{turns:7,attempts:9,retries:2,tools:18,used:1234},history:['读入工作副本','等待计费服务恢复'],
    preview_text:'这段内容尚未提交。',retry:{attempt:2,nextAt:Date.now()+30000,reason:'计费服务暂不可用 · HTTP 503'}}
  const approved={...d,queue:[],job_id:'two',status:'awaiting_confirmation',live:false,task:'离线核对',preview:'核对测试',preview_text:'',retry:null}
  const assistants=[{assistant_id:'default',version:0,at:0}]
  const config={assistant_id:'default',version:0,runtime:{},values:{},sources:{}}
  const perms={assistant_id:'default',version:1,items:[{id:'grant-one',expiresAt:Date.now()+3600000,status:'pending',scope:{tool:'资料索引',operation:'read',resource:'操作说明',project:'消息队列',provider:'keyruo',purpose:'核对重试流程',source:'项目文档'}}]}
  const extensions={assistant_id:'default',version:1,items:[{manifest:{id:'example-doc',version:'1.0.0',kind:'skill',source:'项目资料',description:'查询项目文档与术语表'},enabled:false,loaded:false}]}
  const items=[{kind:'user',text:d.task},{kind:'assistant',text:'队列会保留正在投递的消息。接下来核对断线后的状态。'},{kind:'tool',name:'读取测试记录'},{kind:'user',text:'请特别检查重复发送。'}].map((x,i)=>({...x,cursor:i+1,seq:i+1,generation:1}))
  const rows=Array.from({length:239},(_,i)=>({id:'mock-'+i,title:['核对上传前的文件范围','审查终端输出记录','复查任务优先级','整理本周测试结果','生成变更说明','校对中文文档'][i%6]+' · '+(i+1),status:['answered','completed','sleeping','archived'][i%4],provider:'keyruo',model:d.model,role:'tester',updated:Date.now()-i*60000}))
  let frames=1,online=true
  d.patch='--- a/queue.ts\n+++ b/queue.ts\n@@ -1,2 +1,2 @@\n const head = queue[0]\n-send(head)\n+if (ready) send(head)\n'
  d.files=[{file:'queue.ts',bytes:152,status:'修改'}]
  page.on('pageerror',err=>errors.push(err.message))
  await page.route('**/*',async route=>{
    const req=route.request()
    if(!req.url().startsWith(base)) {errors.push('请求超出模拟范围');return route.abort()}
    const endpoint=req.url().slice(base.length)||'index.html'
    if(fonts&&(endpoint==='font.css'||endpoint.startsWith('files/')))return fonts(route)
    if(files.has(endpoint)) return route.fulfill({body:files.get(endpoint),
      contentType:endpoint.endsWith('.js')?'text/javascript':endpoint.endsWith('.css')?'text/css':'text/html; charset=utf-8',
      headers:{'Content-Security-Policy':"default-src 'self'; style-src 'self' 'unsafe-inline'; form-action 'none'"}})
    if(endpoint==='updates') return route.fulfill({status:204})
    const v=req.postDataJSON()
    const reply=json=>route.fulfill({json})
    const acknowledge=(mid,state)=>{
      const receipt={ok:true,job_id:d.job_id,message_id:mid,operation_id:v.operation_id,version:d.event,
        state,queued:state!=='accepted',delivered:state==='accepted'}
      receipts.set(v.operation_id,receipt)
      return reply(receipt)
    }
    if(v.action==='local_message_receipt')return reply(receipts.get(v.operation_id)??{state:'unknown'})
    if(endpoint==='list') {
      const all=[d,approved].map(t=>({...t,id:t.job_id,title:t.task})).concat(rows)
      return reply({jobs:all.slice(v.offset,v.offset+v.limit),hasMore:v.offset+v.limit<all.length,roles:['developer'],providers:[{id:'keyruo',model:d.model}]})
    }
    if(endpoint==='detail') return reply(v.id==='one'?d:approved)
    if(endpoint==='screen') return reply(online?{live:true,n:frames,items:Array.from({length:frames-v.after},(_,i)=>({n:v.after+i+1,
      data:btoa(v.after+i===0?'relay / offline\r\n> checking queue...\r\n':'frame '+(v.after+i+1)+'\r\n')}))}:{live:false})
    if(v.action==='conversation')return reply({items:v.job_id==='one'?items.filter(t=>t.cursor>v.after):[],more:false})
    if(v.action==='worker_review')return reply({job_id:v.job_id,conflicts:[],verified:false})
    if(v.action==='worker_usage')return reply({job_id:v.job_id,usage:d.usage,
      local:{first_response_ms:120,first_event_ms:460,full_response_ms:3860,retry_and_window_wait_ms:3480,timed_tools:3,tool_duration_ms:304},
      recent_attempts:[
        {at:Date.now()-7200,kind:'responses',attempt:1,status:503,headers_ms:120,duration_ms:123,category:'billing',outcome:'failure',wait_ms:0,retry_after_ms:3000},
        {at:Date.now()-3860,kind:'responses',attempt:2,status:200,headers_ms:120,first_event_ms:460,duration_ms:3860,outcome:'complete',wait_ms:3480}
      ]})
    if(v.action==='assistant_list')return reply({assistants})
    if(v.action==='assistant_create'){
      assistants.push({assistant_id:v.assistant_id,version:1,at:Date.now()})
      writes.push([endpoint,v])
      return reply(assistants.at(-1))
    }
    if(v.action==='local_config'){
      if(v.op==='get')return reply(config)
      if(v.op==='preview')return reply({...config,changes:[{key:'model_reasoning_effort',before:null,after:v.values.model_reasoning_effort,effect:'新任务读取'}]})
      if(v.op==='set'&&v.expectedVersion===config.version&&v.operationId){
        writes.push([endpoint,v])
        Object.assign(config,{version:config.version+1,runtime:v.values,sources:{model_reasoning_effort:v.layer},values:v.values})
        return reply(config)
      }
    }
    if(v.action==='local_permissions'){
      if(v.op==='list')return reply(perms)
      if(v.op==='approve'&&v.id===perms.items[0].id&&v.expectedVersion===perms.version&&v.operationId){
        writes.push([endpoint,v])
        perms.version++
        Object.assign(perms.items[0],{status:'active',effective:true})
        return reply(perms)
      }
    }
    if(v.action==='local_extensions'){
      if(v.op==='preview')return reply({...extensions,changes:{permissions:['read']}})
      if(v.op==='stage'&&v.manifest.version==='2.0.0'&&v.expectedVersion===extensions.version&&v.operationId){
        writes.push([endpoint,v])
        extensions.version++
        extensions.items[0]={manifest:v.manifest,enabled:false,loaded:false}
        return reply(extensions)
      }
      if(v.op==='list')return reply(extensions)
      if(v.op==='enable'&&v.id==='example-doc'&&v.expectedVersion===extensions.version&&v.operationId){
        writes.push([endpoint,v])
        extensions.version++
        extensions.items[0].enabled=true
        return reply(extensions)
      }
    }
    if(v.action==='local_delivery'&&v.delivery_id==='dl'&&v.outcome==='rejected'){
      writes.push([endpoint,v])
      d.event++
      d.queue=[{id:'review',message:'请核对收到的内容'}]
      return reply({queue:d.queue,version:d.event})
    }
    if(v.action==='worker_queue'&&v.op==='clear'){
      writes.push([endpoint,v])
      d.event++
      d.queue=[]
      return reply({queue:[],version:d.event})
    }
    if(v.action==='local_steer'&&v.expectedTurnId==='turn-1'){
      writes.push([endpoint,v])
      return reply({ok:true,turnId:'turn-1',job_id:d.job_id,operation_id:v.operation_id,message_id:'steer-1',
        version:++d.event,state:'accepted',queued:false,delivered:true})
    }
    if(v.action==='local_steer'&&v.expectedTurnId==='old-turn'){
      writes.push([endpoint,v])
      return reply({error:'轮次已变化'})
    }
    if(endpoint==='draft'&&v.messageId==='resume'&&d.restorable&&d.status==='answered'){
      d.event++;d.queue=[];d.live=true;d.restorable=false

      writes.push([endpoint,v])
      return acknowledge(v.messageId,'accepted')
    }
    if(v.action==='worker_diagnostics') return reply({job_id:v.job_id,version:d.event,paused:false})
    writes.push([endpoint,v])
    if(endpoint==='control') return reply({generation:2,expiresAt:Date.now()+15000})
    if(endpoint==='keys') return reply({ok:v.generation===2 && !!v.owner})
    if(v.action==='worker_enqueue') {
      d.queue.push({id:'first',message:v.message})
      d.event++
      return acknowledge('first','queued')
    }
    if(endpoint==='draft' && v.messageId==='first') {
      d.queue=[]
      d.event++
      return acknowledge(v.messageId,'accepted')
    }
    if(endpoint==='new') return reply({id:approved.job_id,operation_id:v.operation_id})
    if(endpoint==='confirm'&&v.revision===approved.revision) {
      approved.status='running'
      approved.event++
      return reply({ok:true})
    }
    errors.push('无模拟接口 '+endpoint)
    return reply({error:'无模拟接口'})
  })
  await page.setViewportSize({width:1440,height:900})
  await page.goto(base+'#one')
  await page.locator('#banner').getByText(/503/).first().waitFor()
  const click=async selector=>page.locator(selector).click()
  const tab=name=>openSection(page,name)
  const refresh=async()=>{
    // The event number is now in advanced diagnostics. Check the returned
    // version and a unique visible progress marker from the same detail.
    const event=++d.event
    d.plan=['复核进度 '+event]
    const response=page.waitForResponse(async r=>r.url()===base+'detail'&&
      r.request().postDataJSON().id===d.job_id&&(await r.json()).event===event)
    await Promise.all([response,click('#connection')])
    await page.locator('#insights .step').filter({hasText:d.plan[0]}).waitFor()
  }
  const dismiss=async()=>click('#modal header [data-do=dismiss], #modal>.row [data-do=dismiss]')
  const submit=async()=>click('#submit')
  await page.locator('#content').getByText(/请特别检查/).waitFor()
  await capture(page,'desktop')
  const initial=await page.locator('#banner').innerText()
  await page.waitForFunction(text=>document.getElementById('banner').innerText!==text,initial)
  assert.equal(await page.locator('#steer').isDisabled(),true)
  await click('#more')
  await page.locator('#loaded').filter({hasText:'120'}).waitFor()
  assert.ok(await page.locator('#jobs .job').count()<25)
  await page.locator('#jobs').evaluate(el=>el.scrollTop=el.scrollHeight)
  await page.locator('#jobs [data-arg=mock-117]').waitFor()
  await page.locator('#jobs').evaluate(el=>el.scrollTop=0)
  const message=page.locator('#message')
  await message.fill('下一轮核对')
  await message.dispatchEvent('keydown',{key:'Enter',ctrlKey:true,isComposing:true})
  assert.equal(writes.length,0)
  await page.locator('#send').click()
  await page.locator('#queueCount').filter({hasText:'1'}).waitFor()
  assert.equal(writes[0][1].expected_version,20)
  d.status='answered'
  d.event++
  d.retry=null
  await page.locator('#connection').click()
  await page.locator('#take').click()
  await page.locator('#owner').filter({hasText:'已接管'}).waitFor()
  await page.locator('#xterm textarea').press('a')
  await page.locator('#queueCount').click()
  await page.locator('[data-do=deliver]').click()
  await page.locator('#outbox').waitFor({state:'hidden'})
  const send=writes.find(([key])=>key==='draft')[1]
  assert.equal(send.messageId,'first')
  assert.equal(send.generation,2)
  assert.equal(send.owner,writes.find(([key])=>key==='control')[1].owner)
  await click('[data-do=split]')
  frames=401
  await page.locator('#frames').filter({hasText:'401'}).waitFor()
  await page.locator('#receipt').filter({hasText:'已送达'}).waitFor()
  await capture(page,'terminal')
  await page.locator('#terminalTake').click()
  await page.locator('#owner').filter({hasText:'只读'}).waitFor()
  assert.ok(writes.some(([key,v])=>key==='keys' && v.owner===send.owner))
  online=false
  await page.locator('#frames').filter({hasText:'未连接'}).waitFor()
  frames++;online=true
  await page.locator('#frames').filter({hasText:'402'}).waitFor()
  assert.ok((await page.locator('#owner').innerText()).includes('只读'))
  await tab('changes')
  await click('[data-do=beside]')
  await page.locator('.patchView .d2h-ins .d2h-code-line-ctn').filter({hasText:'ready'}).waitFor()
  await capture(page,'diff')
  await tab('usage')
  await page.locator('.traceEntry').filter({hasText:'计费服务暂不可用'}).waitFor()
  assert.equal(await page.locator('.traceEntry').count(),2)
  assert.ok((await page.locator('.traceEntry').first().innerText()).includes('3.48 秒'))
  await page.locator('.traceEntry').first().scrollIntoViewIfNeeded()
  await capture(page,'usage')
  assert.equal(await page.locator('#content').getByText('1,234',{exact:true}).count(),1)
  await tab('chat')
  d.status='compacting'
  await refresh()
  await page.locator('#banner').filter({hasText:'正在压缩上下文'}).waitFor()
  d.status='handoff'
  await refresh()
  await page.locator('#banner').filter({hasText:'恢复工作现场'}).waitFor()
  d.status='running';d.generation=2;d.window=1;d.interactions++
  d.usage.handoffs=1
  items.push({seq:5,cursor:5,generation:2,kind:'assistant',text:'已完成同站交接，正在核对历史记录。'})
  d.turnId='turn-1';d.capabilities={steer:true}
  await refresh()
  await page.locator('#content').getByText(/已接续到世代/).waitFor()
  await message.fill('请优先检查当前轮次')
  await click('#steer')
  await page.waitForFunction(()=>!document.getElementById('message').value)
  assert.equal(writes.find(([,v])=>v.action==='local_steer')[1].expectedTurnId,'turn-1')
  d.queue=[{id:'review',delivery_id:'dl',delivery_state:'uncertain',message:'请核对收到的内容'}]
  await refresh()
  await click('#banner [data-do=showQueue]')
  assert.ok(await page.locator('[data-do=clearQueue]').isDisabled())
  await capture(page,'delivery')
  await click('[data-do=resolveDelivery]')
  await page.selectOption('[name=outcome]','rejected')
  await submit()
  await click('[data-do=clearQueue]')
  await submit()
  await page.locator('#outbox').waitFor({state:'hidden'})
  d.turnId='old-turn'
  await refresh()
  await message.fill('上一轮结束时仍应保留')
  await click('#steer')
  await page.locator('#notice').filter({hasText:'轮次已变化'}).waitFor()
  assert.equal(await message.inputValue(),'上一轮结束时仍应保留')
  await message.fill('')
  d.turnId=undefined;d.capabilities={steer:false}
  d.status='answered';d.live=false;d.restorable=true
  d.terminal_snapshot={generation:2,seq:402,data:'最近的脱敏画面'}
  d.queue=[{id:'resume',message:'同站接续'}]
  await refresh()
  await tab('terminal')
  await page.locator('#snapshot').filter({hasText:'最近的脱敏画面'}).waitFor()
  assert.ok(await page.locator('#terminalTake').isDisabled())
  await page.locator('#outbox').evaluate(el=>el.open=true)
  await page.locator('[data-do=deliver]').filter({hasText:'同站恢复并发送'}).click()
  await page.locator('#outbox').waitFor({state:'hidden'})
  assert.equal(writes.filter(([k,v])=>k==='draft'&&v.messageId==='resume').length,1)
  await tab('config')
  await click('[data-do=configure]')
  await page.selectOption('[name=effort]','persistent')
  await submit()
  await page.locator('#fields').filter({hasText:'persistent'}).waitFor()
  await capture(page,'config')
  await submit()
  await page.locator('#dialogTitle').filter({hasText:'已保存'}).waitFor()
  await dismiss()
  assert.equal(config.runtime.model_reasoning_effort,'persistent')
  await tab('permissions')
  await click('[data-do=approve]')
  await capture(page,'permission')
  await submit()
  await page.locator('#dialogTitle').filter({hasText:'已保存'}).waitFor()
  await dismiss()
  assert.ok(perms.items[0].effective)
  await tab('extensions')
  await click('[data-do=enableExt]')
  await submit()
  await page.locator('#dialogTitle').filter({hasText:'已保存'}).waitFor()
  await dismiss()
  assert.ok(extensions.items[0].enabled&&!extensions.items[0].loaded)
  await click('[data-do=stage]')
  await page.fill('[name=json]',JSON.stringify({...extensions.items[0].manifest,version:'2.0.0',sha256:'a'.repeat(64),permissions:['read']}))
  await submit()
  await page.locator('#dialogTitle').filter({hasText:'新增权限'}).waitFor()
  assert.ok((await page.locator('#fields').innerText()).includes('read'))
  await submit()
  await page.locator('#dialogTitle').filter({hasText:'已保存'}).waitFor()
  await dismiss()
  assert.ok(!extensions.items[0].enabled)
  d.status='running';d.capabilities={steer:true};d.turnId='turn-2'
  await refresh()
  await message.fill('会话一的中文草稿')
  await click('#rail [data-do=assistants]')
  await click('[data-do=createAssistant]')
  await page.fill('[name=assistant_id]','文档审校')
  await submit()
  await page.locator('#dialogTitle').filter({hasText:'创建回执'}).waitFor()
  await dismiss()
  await capture(page,'assistants')
  await click('[data-do=chatWith][data-arg=文档审校]')
  assert.equal(await page.inputValue('[name=assistant_id]'),'文档审校')
  await page.locator('[name=task]').fill('离线核对')
  await page.locator('#submit').click()
  await page.locator('[data-do=confirm]').waitFor()
  assert.equal(writes.filter(([key])=>key==='confirm').length,0)
  await page.locator('[data-do=confirm]').click()
  await page.locator('#submit').click()
  await page.locator('#modal').waitFor({state:'hidden'})
  assert.equal(writes.filter(([key])=>key==='confirm').length,1)
  assert.equal(writes.find(([key])=>key==='new')[1].assistant_id,'文档审校')
  await click('#notice [data-do=hide]')
  await click('#rail [data-do=board]')
  await capture(page,'board')
  await click('#rail [data-arg=one]')
  await page.locator('#desk').waitFor()
  assert.equal(await message.inputValue(),'会话一的中文草稿')
  await page.setViewportSize({width:390,height:844})
  await page.locator('[data-do=settings]').click()
  await page.selectOption('[name=theme]','dark')
  await page.locator('#submit').click()
  await page.locator('#modal').waitFor({state:'hidden'})
  await capture(page,'mobile')
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  assert.deepEqual(errors,[])
  return writes.length
}
