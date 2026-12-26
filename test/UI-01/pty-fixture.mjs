import {testTemp} from '../temp.mjs'
import {ptyDriver} from '../fixtures/pty-driver.mjs'
// Isolate the Linux launcher and in-memory upstream only. The panel, control
// leases, relay, gateway parser, storage, worker and xterm use the current source.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {Server} from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {build} from 'esbuild'
import {assets} from './browser.mjs'

const executable=path.resolve('development/tools/cli-rehearsal/usr/local/bin/codex')
const pkg=path.resolve('development/tools/browser/node_modules')
const model='gpt-6.3-astra',origin='https://fixture.example.invalid/v1'
const quote=JSON.stringify

function answer(text,call){
  const item=call??{id:'msg_'+randomUUID(),type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text,annotations:[]}]}
  const done={id:'resp_'+randomUUID(),model,object:'response',created_at:1,status:'completed',output:[item],
    usage:{input_tokens:12,output_tokens:5,total_tokens:17}}
  const events=[
    {type:'response.created',response:{...done,status:'in_progress',output:[]}},
    {type:'response.output_item.added',output_index:0,item:call?{...item,status:'in_progress',input:''}:{...item,status:'in_progress',content:[]}},
    {type:call?'response.custom_tool_call_input.delta':'response.output_text.delta',item_id:item.id,output_index:0,content_index:0,delta:call?item.input:text},
    {type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response:done}
  ]
  return new Response(events.map((ev,sequence_number)=>'event: '+ev.type+'\ndata: '+quote({...ev,sequence_number})+'\n\n').join(''),
    {headers:{'content-type':'text/event-stream'}})
}

export async function until(check,timeout=8000,reason='本机条件没有就绪'){
  const start=Date.now()
  while(Date.now()-start<timeout){
    const ok=check()
    if(ok)return ok
    await delay(50)
  }
  throw Error(reason)
}

function isolatedBridge(root,env,work,sandboxTransform={}){
  const tmp=env.TMPDIR,pids=path.join(tmp,'pty-pids')
  const version=execFileSync(executable,['--version'],{cwd:work,env:{...env,CODEX_HOME:root},encoding:'utf8'}).trim()
  assert.match(version,/0\.177\.4\b/)
  // This adapter emulates the image root. Use a real empty /home in
  // that root, independently of accounts in the Linux test runner.
  const homes=path.join(root,'image-home')
  fs.mkdirSync(homes)
  fs.writeFileSync(path.join(tmp,'relay-packages'),'')
  for(const file of ['command.py','bridge.py','client.py']){
    let code=fs.readFileSync(path.join('release/runtime/sandbox',file),'utf8')
      .replaceAll("'/etc/relay-packages'",quote(path.join(tmp,'relay-packages')))
      .replaceAll("'/home'",quote(homes)).replaceAll("'/work'",quote(work)).replaceAll("'/usr/local/bin/codex'",quote(executable))
      .replaceAll("'/tmp/","'"+tmp+"/").replaceAll("dir='/tmp'","dir='"+tmp+"'")
      .replace('self.pid, self.fd = pid, fd',
        'self.pid, self.fd = pid, fd\n        with open('+quote(pids)+', "a") as trace: print(pid, os.isatty(fd), file=trace)')
    if(sandboxTransform[file])code=sandboxTransform[file](code)
    fs.writeFileSync(path.join(tmp,file),code)
  }
  fs.writeFileSync(path.join(root,'profiles.json'),quote({providers:{fixture:{baseURL:origin,backend:'codex',model,
    secret:'WORKER_FIXTURE_KEY'}},roles:{general:'仅统计本机合成的数字'}}))
  const plugin={name:'offline-linux-adapter',setup(b){
    b.onLoad({filter:/\/src\/gateway\.ts$/},args=>{
      const source=fs.readFileSync(args.path,'utf8')
      const start=source.indexOf('export async function connect(id:string){'),end=source.indexOf('\n}',start)
      assert.ok(start>0&&end>start)
      const contents=source.slice(0,start)+
       "export async function connect(id:string){ checkSite(id); if(id!=='fixture')throw Error('非合成站点');"+
       "return clientFor(id,'offline-test',globalThis.ptySimulate)"+source.slice(end)
      return {contents,loader:'ts'}
    })
  }}
  const pid=(expected=1,index=expected-1)=>{
    const rows=fs.readFileSync(pids,'utf8').trim().split('\n')
    assert.equal(rows.length,expected,'CLI 启动次数不符')
    assert.match(rows[index],/^[1-9]\d* True$/,'CLI 未连接伪终端')
    return Number(rows[index].split(' ')[0])
  }
  return {plugin,version,pid}
}

export async function ptyFixture(t,review=false,respond,adapters=[],expectedStarts=1,priorDesk,sandboxTransform={}){
  const root=testTemp('isolated-pty-')
  const tmp=path.join(root,'tmp'),work=path.join(root,'workspace'),panel=path.join(root,'panel')
  for(const folder of [tmp,work,panel,path.join(root,'host-profile')])fs.mkdirSync(folder)
  const env={HOME:tmp,TMPDIR:tmp,CODEX_HOME:tmp,LANG:'C.UTF-8',PATH:path.dirname(executable)+':/usr/bin:/bin',
    NO_PROXY:'127.0.0.1,localhost',HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'}
  const browserEnv={HOME:root,LOCALAPPDATA:root,APPDATA:root,CODEX_HOME:tmp,USERPROFILE:path.join(root,'host-profile'),
    TMPDIR:tmp,PATH:process.env.PATH}
  const old={...process.env}
  Object.assign(process.env,browserEnv)
  let api,browser,server,id,stopPrior,peer
  // Select a separate image root for the next task. The first PTY stays live.
  function nextTerminal(){
    assert.ok(!peer)
    const dir=fs.mkdtempSync(path.join(root,'peer-'))
    const tmp=path.join(dir,'tmp'),work=path.join(dir,'workspace')
    for(const folder of [tmp,work])fs.mkdirSync(folder)
    const vars={...env,HOME:tmp,TMPDIR:tmp,CODEX_HOME:tmp}
    const {pid}=isolatedBridge(dir,vars,work)
    api.setSandboxDriverForTest(ptyDriver({work,env:vars}))
    peer={tmp,work,pid,track(job){peer.id=job}}
    return peer
  }
  t.after(async()=>{
    try{
      await browser?.close()
      for(const job of [peer?.id,id])if(job&&api?.read(job).pid){
        try{api.requestStop(job,'cancel')}catch{}
        // record().pid identifies the worker, not the foreground CLI. A
        // cancelled task can still carry that old identifier after release.
        await until(()=>!api.store().db.prepare('SELECT 1 FROM leases WHERE job=?').get(job),7000,'运行租约未按期释放')
      }
      for(const terminal of [{tmp,pid,expectedStarts},peer]){
        if(!terminal||!fs.existsSync(path.join(terminal.tmp,'pty-pids')))continue
        const count=terminal.expectedStarts??1
        for(let i=0;i<count;i++){
          const childPid=terminal.pid(count,i)
          await until(()=>{
            try{process.kill(childPid,0);return false}catch(e){if(e.code!=='ESRCH')throw e;return true}
          },5000,'测试的 CLI 未按期退出')
        }
      }
    }finally{
      await stopPrior?.()
      if(server?.listening){server.close();server.closeAllConnections()}
      api?.setSandboxDriverForTest(undefined)
      api?.closeStorage()
      delete globalThis.ptySimulate
      for(const k of Object.keys(browserEnv)){
        if(old[k]===undefined)delete process.env[k]
        else process.env[k]=old[k]
      }
      fs.rmSync(root,{recursive:true,force:true})
    }
  })
  const {plugin,pid,version}=isolatedBridge(root,env,work,sandboxTransform)
  for(const [file,bytes] of await assets())fs.writeFileSync(path.join(panel,file),bytes)
  const fixture=path.join(root,'api.mjs')
  await build({stdin:{resolveDir:process.cwd(),contents:[
    "export {setSandboxDriverForTest} from './src/sandbox/registry.ts'",
    "export {bindingFingerprint} from './src/runtime/idle.ts'",
    "export {submitDesk} from './src/application/submissions.ts'",
    "export {serveDesk,followProject} from './src/panel.ts'",
    "export {messageReceipt,removeMessage} from './src/sessions/queue.ts'",
    "export {requestStop} from './src/orchestration/control.ts'",
    "export {scheduling} from './src/orchestration/scheduler.ts'",
    "export {store} from './src/storage/database.ts'",
    "export {create,read,persist,closeStorage,messages,readTerminalSnapshot,eventsSince,readCheckpoint} from './src/state.ts'",
    "export {selectProfile} from './src/extensions/instruction-profile.ts'",
    "export {localWorkspace} from './src/application/workspaces.ts'",
    "export {projectIntent} from './src/application/project-intent.ts'",
    "export {prepareRun} from './src/application/run.ts'",
    "export {automaticExecution,dynamicExecution,allowedTools} from './src/permissions/live-tools.ts'",
    "export {deskAction} from './src/application/workbench.ts'",
    "export {pendingAutoStart,requestAutoStart} from './src/permissions/auto-start.ts'",
    "export {state,jobInput,inputs} from './src/policy.ts'"
  ].join('\n')},outfile:fixture,bundle:true,format:'esm',platform:'node',packages:'external',plugins:[plugin,...adapters]})
  const requests=[],errors=[]
  t.mock.method(globalThis,'fetch',async()=>{errors.push('非预期 fetch');throw Error('拒绝网络访问')})
  globalThis.ptySimulate=async(url,init)=>{
    init.signal?.throwIfAborted()
    if(String(url)===origin+'/models')return Response.json({data:[{id:model,object:'model',context_window:200000}],object:'list'})
    if(String(url)!==origin+'/responses'){errors.push('非合成请求');throw Error('拒绝未声明的路径')}
    const body=JSON.parse(init.body)
    if(body.text?.format?.schema?.properties?.title)return answer('{"title":"双页面接管演练"}')
    const item=body.input.findLast(row=>row.role==='user')
    requests.push(Array.isArray(item?.content)?item.content.map(c=>c.text??'').join(''):item?.content)
    if(respond)return respond(requests.length,answer,body)
    if(review&&requests.length<=2)return answer('',{type:'custom_tool_call',id:'ctc_'+randomUUID(),call_id:'call_'+randomUUID(),
      status:'completed',namespace:'functions',name:'exec',
      input:'text(await tools.mcp__box__run('+quote({argv:['touch','file '+requests.length],seconds:8})+'))'})
    return answer('REPLY_NO_'+requests.length)
  }
  api=await import(pathToFileURL(fixture))
  api.setSandboxDriverForTest(ptyDriver({work,env}))
  assert.equal(path.dirname(api.state),root)
  const job=api.jobInput.parse({task:'统计合成数字 2 和 3',provider:'fixture',approved_providers:['fixture'],
    role:'general',assistant_id:'default',model,classification:'public',workspace:'text',network:'disabled',timeout:90})
  id=review?api.submitDesk({provider:'fixture',access:'exec',command_review:true,
    command_rules:'prefix_rule(pattern=["touch"],decision="prompt") # never-share-rules',task:job.task}).id:
    api.create(randomUUID(),job,'fixture',api.inputs(job)).id
  const record=()=>api.read(id)
  if(priorDesk)stopPrior=await priorDesk({root,env,work,api,answer,model,origin,track:job=>{id=job}})
  // Capture a handle solely for fixture cleanup. No panel route or control code is replaced.
  const listen=Server.prototype.listen
  const capture=t.mock.method(Server.prototype,'listen',function(...args){
    assert.equal(args[1],'127.0.0.1')
    server=this
    return listen.apply(this,args)
  })
  try{await api.serveDesk()}finally{capture.mock.restore()}
  const marker=path.join(api.state,'desk.json')
  await until(()=>fs.existsSync(marker)&&JSON.parse(fs.readFileSync(marker)).pid===process.pid)
  const {instance,port}=JSON.parse(fs.readFileSync(marker))
  assert.equal(server.address().port,port)
  const base='http://127.0.0.1:'+port+'/w/'+instance+'/'
  // Protocol-only tests use the real CLI and desk without a browser.
  // Load the browser and fonts only on the first request for a page.
  const font=path.join(pkg,'@fontsource/noto-sans-sc')
  let css,starting
  async function launchBrowser(){
    const {default:binary}=await import(path.join(pkg,'@sparticuz/chromium/build/esm/index.js'))
    const {chromium}=await import(path.join(pkg,'playwright-core/index.mjs'))
    const args=binary.args.filter(x=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content|single-process)/.test(x))
    browser=await chromium.launch({executablePath:await binary.executablePath(),headless:true,env:browserEnv,args})
    t.diagnostic('临时本机 HTTP 工作台 · Chromium '+browser.version()+' · '+version+' · 系统实时时钟')
    css=fs.readFileSync(path.join(font,'400.css'),'utf8')+'\n:root {font-family:"Noto Sans SC",sans-serif}'
  }
  const wires=new Map()
  server.prependListener('upgrade',(req,wire)=>{
    const name=req.headers['user-agent']?.split(' ').at(-1)
    wires.set(name,wire)
    wire.once('close',()=>{if(wires.get(name)===wire)wires.delete(name)})
  })
  async function open(name){
    starting??=launchBrowser()
    await starting
    const browserName='test-window-'+randomUUID()
    const context=await browser.newContext({userAgent:'Mozilla/5.0 '+browserName,locale:'zh-CN',serviceWorkers:'block',viewport:{width:1360,height:860}})
    context.setDefaultTimeout(8000)
    const page=await context.newPage()
    const seen={sockets:0,httpScreens:0,keys:0,updates:0,failed:0,screen:0,renewals:0,controlReports:[],finish:[]}
    await context.route('**/*',route=>{
      const url=route.request().url()
      if(!url.startsWith(base)){errors.push('非本机页面请求');return route.abort()}
      const file=url.slice(base.length)
      if(/^files\/noto-sans-sc-[\w-]+\.woff2?$/.test(file))
        return route.fulfill({body:fs.readFileSync(path.join(font,file)),contentType:'font/woff2'})
      return route.continue()
    })
    page.on('pageerror',err=>errors.push(err.message))
    const key=input=>{
      seen.keys++
      if(input==='\x1b[I'||input==='\x1b[O')seen.controlReports.push([requests.length,input.endsWith('I')?'focus':'blur'])
      else if(input.startsWith('\x1b'))seen.controlReports.push([requests.length,
        /^\x1b\[\d+;\d+R$/.test(input)?'cursor-position':
        /^\x1b\[<?[\d;]+[mM]$/.test(input)?'mouse':
        /^\x1b\[\??[\d;]+c$/.test(input)?'device-attributes':
        /^\x1b\[[\d;]+t$/.test(input)?'geometry':
        'other-control-'+input.length+'-'+input.charCodeAt(1)+'-'+input.charCodeAt(input.length-1)])
    }
    page.on('websocket',ws=>{
      assert.equal(ws.url(),base.replace(/^http:/,'ws:')+'terminal/'+id)
      seen.sockets++
      ws.on('framesent',({payload})=>{
        const data=JSON.parse(payload)
        if(data.op==='keys')key(data.input)
      })
      ws.on('framereceived',({payload})=>{if(JSON.parse(payload).op==='screen')seen.screen++})
      ws.on('close',()=>seen.failed++)
    })
    page.on('request',req=>{
      if(req.url()===base+'keys')key(req.postDataJSON().input)
    })
    page.on('requestfailed',req=>{if(req.url()===base+'screen')seen.failed++})
    page.on('response',res=>{
      const route=res.url().slice(base.length)
      if(route==='close')seen.finish.push(res.status())
      if(route==='screen'&&res.ok()){seen.screen++;seen.httpScreens++}
      if(route==='updates'&&res.ok())seen.updates++
      if(route==='control'&&res.ok()&&res.request().postDataJSON().op==='renew')seen.renewals++
      if(res.status()>=400&&!(route==='control'&&res.status()===400))errors.push([route,res.status()])
    })
    const reload=async()=>{
      await page.goto(base+'#'+id,{waitUntil:'domcontentloaded'})
      await page.addStyleTag({content:css})
      await page.locator('#identity').waitFor()
      await page.locator('#connection').filter({hasText:'实时'}).waitFor()
    }
    await reload()
    return {name,page,context,seen,css,drop:()=>wires.get(browserName).destroy()}
  }
  return {api,base,id,record,pid,errors,requests,open,work,nextTerminal,track(next,expected=['awaiting_confirmation']){
    assert.ok(expected.includes(api.read(next).status),api.read(next).status)
    id=next
  }}
}
