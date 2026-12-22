import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {fileURLToPath} from 'node:url'

const root=new URL('../../frontend/',import.meta.url)
const html=readFileSync(new URL('index.html',root),'utf8')
const options={write:false,bundle:true,platform:'browser',target:'es2022',absWorkingDir:fileURLToPath(root)}
const app=(await build({...options,entryPoints:['app.ts']})).outputFiles[0].text
const bundle=(await build({...options,format:'esm',stdin:{resolveDir:fileURLToPath(root),
  contents:['protocol','actions','view','terminal','timeline','memory','management','receipts','artifacts'].map(m=>`export * from './components/${m}.ts'`).join('\n')}})).outputFiles[0]
const ui=await import('data:text/javascript;base64,'+Buffer.from(bundle.contents).toString('base64'))
const detail={job_id:'job1',status:'running',task:'测试任务',event:29,revision:3,usage:{attempts:4,used:0},
  role:'general',provider:'keyruo',model:'gpt',updated:1000,live:true,interactions:73,
  queue:[{id:'a',message:'甲'},{id:'b',message:'乙'}]}
const answered={...detail,status:'answered'}
const lease={owner:'browser',generation:7,expiresAt:Date.now()+60000}
const ack=(v,overrides={})=>({job_id:v.job_id??v.id,operation_id:v.operation_id,version:(v.expected_version??29)+1,
  message_id:v.messageId??'c',state:v.id?'claimed':'queued',queued:true,delivered:false,ok:true,...overrides})
function mock(t,handler) {
  const calls=[]
  t.mock.method(globalThis,'fetch',async(path,options)=>{
    assert.equal(options.mode,'same-origin')
    assert.equal(options.redirect,'error')
    assert.equal(options.method,'POST')
    assert.equal(options.headers['Content-Type'],'application/json')
    const args=JSON.parse(options.body)
    calls.push([path,args])
    return Response.json(await handler(path,args))
  })
  return calls
}

test('连接中断或返回残缺 JSON 时结果未知，不泄漏异常正文、不再发起写入',async t=>{
  const errors=[new TypeError('fixture proxy detail'),new DOMException('fixture timeout','TimeoutError'),
    new DOMException('fixture abort','AbortError'),null]
  const send=t.mock.method(globalThis,'fetch',async()=>{
    const error=errors.shift()
    if(error)throw error
    return new Response('{"raw":"private')
  })
  for(let i=1;i<=4;i++){
    await assert.rejects(ui.action('local_images',{op:'build'}),err=>{
      assert.equal(err.message,'尚未收到完整回执，操作结果未知')
      assert.ok(err instanceof ui.UnconfirmedResponse)
      return true
    })
    assert.equal(send.mock.callCount(),i)
  }
  send.mock.mockImplementation(async()=>Response.json({ok:false,error:'工作区已变化'},{status:409}))
  await assert.rejects(ui.action('local_images',{op:'list'}),/工作区已变化/)
  assert.equal(send.mock.callCount(),5)
})

test('独立浏览器 bundle，无远程资源或内联代码，静态元素编号唯一',()=>{
  assert.ok(app.includes('./updates'))
  assert.doesNotMatch(html,/\s(?:src|href)=["'](?:https?:|\/\/)|\son\w+=|<script[^>]*>[^<]+</i)
  const ids=Array.from(html.matchAll(/\sid="([^"]+)"/g),m=>m[1])
  assert.equal(new Set(ids).size,ids.length)
  for(const name of ['terminal.js','fit.js','terminal.css','style.css','app.js']) assert.ok(html.includes('./'+name))
})
test('非提交预览、旧答复、片段、待确认与未知用量分开且文本转义',()=>{
  const injection='<img src=x onerror=alert(1)>'
  const d={...detail,task:injection,preview_text:injection,partial_text:'中断部分',answer:'上轮',showing_previous:true}
  const rendered=ui.pane(d,'chat')
  assert.doesNotMatch(rendered,/<img/)
  for(const s of ['实时预览','中断片段','上轮答复','&lt;img']) assert.ok(rendered.includes(s))
  assert.match(ui.pane({...d,status:'awaiting_confirmation'},'chat'),/disabled title="缺少预览或版本"/)
  assert.match(ui.insights(d),/73 \/ 90/)
  assert.match(ui.pane(d,'usage'),/余额<\/dt><dd>—/)
  assert.match(ui.pane(d,'usage'),/总 Token<\/dt><dd>0/)
  assert.match(ui.pane(d,'tests',{verified:false}),/已核验.*否/)
  assert.match(ui.diffView('--- a.txt\n+++ b.txt\n@@ -1 +1 @@\n-<old>\n+<new>\n'),/minus.*&lt;old&gt;.*add.*&lt;new&gt;/)
  for (const name of Object.keys(ui.tabs)) assert.equal(typeof ui.pane(d,name,{}),'string')
})
test('503 倒计时不虚报保存、余额或重试完成',()=>{
  assert.equal(ui.countdown(1010,9),'2 秒后重试')
  assert.equal(ui.countdown(100,120),'等待服务更新')
  const alert=ui.banner({...detail,retry:{reason:'计费 503',attempt:2,nextAt:0}},0)
  assert.match(alert,new RegExp(detail.provider+'.*计费 503.*保存状态未知'))
  assert.doesNotMatch(alert,/额度耗尽/)
  assert.match(ui.banner({...detail,status:'compacting'},30),/等待 30 秒/)
})
test('队列写入携带任务 event 和新操作号，明确区分排队与投递',async t=>{
  const calls=mock(t,(_,v)=>ack(v))
  assert.match(ui.receiptStatus({receipt:await ui.sendMessage(detail,'丙')}),/尚未投递/)
  assert.match(ui.receiptStatus({receipt:await ui.sendMessage(answered,'丁')}),/排队/)
  assert.equal(calls[0][0],'./action')
  assert.equal(calls[0][1].action,'worker_enqueue')
  assert.equal(calls[0][1].expected_version,29)
  assert.notEqual(calls[0][1].operation_id,calls[1][1].operation_id)
  assert.deepEqual(ui.queueChange(detail,'up','b').ids,['b','a'])
  assert.deepEqual(detail.queue.map(m=>m.id),['a','b'])
  assert.throws(()=>ui.queueChange(detail,'up','a'))
  assert.throws(()=>ui.queueChange(detail,'edit','b',' '))
  assert.equal(ui.queueChange(detail,'remove','a').message_id,'a')
})
test('仅队首按编号发送，租约字段和普通无控制者草稿符合合同',async t=>{
  const calls=mock(t,(_,v)=>ack(v))
  await ui.sendMessage(answered,'甲',lease,'a')
  await ui.sendMessage({...answered,queue:[]},'普通')
  assert.ok(calls.every(([,v])=>v.operation_id))
  assert.deepEqual(calls.map(([k,{operation_id,...v}])=>[k,v]),[['./draft',{id:'job1',text:'甲',messageId:'a',owner:'browser',generation:7,expected_version:29}],['./draft',{id:'job1',text:'普通',expected_version:29}]])
  await assert.rejects(ui.sendMessage(answered,'乙',lease,'b'))
  await assert.rejects(ui.sendMessage(answered,'已变更',lease,'a'))
  await assert.rejects(ui.sendMessage(answered,'甲',{...lease,expiresAt:0},'a'))
  await assert.rejects(ui.sendMessage(detail,'甲',lease,'a'))
  assert.equal(calls.length,2)
})
test('冲突、缺回执和断流均不自动重放写操作',async t=>{
  let state=0
  const calls=mock(t,()=>{
    if(state===0) return {error:'版本冲突'}
    if(state===1) return {}
    throw Error('断流')
  })
  await assert.rejects(ui.sendMessage(detail,'消息'),/冲突/)
  state++
  await assert.rejects(ui.sendMessage(detail,'消息'),/回执/)
  state++
  await assert.rejects(ui.sendMessage(detail,'消息'),/断流/)
  assert.equal(calls.length,3)
})
test('SSE 校验，分页去重，虚拟列表限制渲染数量',()=>{
  const entries=[]
  for(const raw of ['{}','not json','{"id":"../x","event":2}','{"id":"job1","event":2}'])
    ui.onUpdate(raw,(...pair)=>entries.push(pair))
  assert.deepEqual(entries,[['job1',2]])
  assert.deepEqual(ui.mergeJobs([{id:'1'},{id:'2'}],[{id:'1',title:'新'}],true),[{id:'1',title:'新'},{id:'2'}])
  const {start,end}=ui.visibleRange(10000,74000,500)
  assert.ok(start<1000 && end>1006 && end-start<20)
})
test('输出序号去重，缺帧提示，逐次等待终端写入完成',async()=>{
  const frames=[1,2,2,4].map(n=>({n,data:btoa(''+n)}))
  let gaps=0,busy=false,output=''
  const n=await ui.consume(0,frames,async bytes=>{
    assert.equal(busy,false)
    busy=true
    await Promise.resolve()
    output+=new TextDecoder().decode(bytes)
    busy=false
  },()=>gaps++)
  assert.equal(n,4)
  assert.equal(output,'124')
  assert.equal(gaps,1)
})
const tick=()=>new Promise(resolve=>setImmediate(resolve))
test('观察页没有终端输入和 resize，接管、归还、过期后仍按世代隔离',async t=>{
  let term
  const timers=[]
  class Terminal {
    constructor(options){this.options=options;term=this;this.cols=90;this.rows=25}
    loadAddon(){} open(){} focus(){} dispose(){} onData(cb){this.data=cb}
  }
  globalThis.window={Terminal,FitAddon:{FitAddon:class {fit(){} proposeDimensions(){return {cols:90,rows:25}}}},setTimeout(fn){timers.push(fn)},clearTimeout(){}}
  globalThis.ResizeObserver=class {observe(){}}
  t.after(()=>{delete globalThis.window;delete globalThis.ResizeObserver})
  const calls=mock(t,path=>path==='./control'?{generation:4,expiresAt:Date.now()+60000}:path==='./screen'?{live:true,n:0,items:[]}:{ok:true})
  const view=new ui.ConsoleView({clientWidth:900,clientHeight:500,replaceChildren(){}},{},()=>{},assert.fail)
  view.open('job1',14)
  await tick()
  term.data('观察')
  assert.deepEqual(calls,[['./screen',{id:'job1',after:0,viewport:{cols:90,rows:25,focused:false}}]])
  await view.acquire()
  timers.shift()()
  term.data('测试')
  await tick()
  for(const route of ['./keys','./screen']) {
    const body=calls.filter(([path])=>path===route).at(-1)[1]
    assert.equal(body.owner,view.owner)
    assert.equal(body.generation,4)
    if(route==='./screen') assert.equal(body.cols,90)
  }
  await view.giveBack()
  term.data('旧输入')
  assert.equal(calls.at(-1)[1].op,'release')
  assert.equal(calls.filter(([p])=>p==='./keys').length,1)
  view.stop()
})


// Run the actual bundled entry point with a deliberately small DOM and no network.
function desk() {
  const handlers={}, calls=[], timers=[], notices={}, responses={}
  const element=()=>({addEventListener(){},setAttribute(){},contains(){return false},value:'',open:false,disabled:false,hidden:false,scrollTop:0,clientHeight:300,scrollHeight:1000,
    style:{setProperty(){}},classList:{add(){},remove(){},toggle(){}},dataset:{},innerHTML:'',textContent:'',
    replaceChildren(){},querySelectorAll(){return []},querySelector(){return null},close(){this.open=false},showModal(){this.open=true}})
  const nodes=Object.fromEntries([...html.matchAll(/\sid="([^"]+)"/g)].map(m=>[m[1],element()]))
  nodes.filter.value='all'
  nodes.notice.querySelector=()=>notices
  const fire=(op,arg)=>handlers.click({target:{closest:()=>({dataset:{do:op,arg}})},preventDefault(){}})
  nodes.send.click=()=>{if(!nodes.send.disabled)fire('send')}
  const document={getElementById:id=>nodes[id],querySelectorAll:()=>[],documentElement:element(),body:element(),
    addEventListener(k,fn){handlers[k]=fn}}
  let updates
  class EventSource {constructor(url){assert.equal(url,'./updates');updates=this}}
  const data={job1:structuredClone(detail),job2:{...detail,job_id:'job2',task:'第二项',queue:[]}}
  const browser={document,queueMicrotask,history:{replaceState(){}},location:{hash:'',pathname:'/w/test/'},crypto,EventSource,
    ResizeObserver:class {observe(){}},AbortSignal,AbortController,performance,matchMedia:()=>({matches:false}),
    setInterval(){},setTimeout(fn,ms){const timer={fn,ms};timers.push(timer);return timer},
    clearTimeout(timer){const i=timers.indexOf(timer);if(i>=0)timers.splice(i,1)},
    async fetch(path,opts){
      const args=JSON.parse(opts.body)
      calls.push([path,args])
      if(responses[path]) return Response.json(await responses[path](args))
      if(path==='./list') return Response.json({jobs:Object.values(data).map(d=>({...d,id:d.job_id,title:d.task})),roles:['general'],providers:[]})
      if(path==='./detail') return Response.json(data[args.id])
      return Response.json({requested:true})
    }}
  browser.window=browser
  runInNewContext(app,browser)
  return {nodes,calls,timers,fire,data,updates,handlers,notices,responses}
}
test('入口切换会话保存草稿和滚动，合并 SSE，中文输入法不误发，版本冲突保留草稿',async()=>{
  const {nodes,calls,timers,fire,data,updates,handlers,notices,responses}=desk()
  await tick()
  assert.match(nodes.overview.innerHTML,/测试任务/)
  fire('job','job1')
  await tick()
  assert.match(nodes.content.innerHTML,/测试任务/,notices.textContent)
  nodes.message.value='留给甲'
  nodes.message.oninput()
  nodes.content.scrollTop=137
  fire('job','job2')
  await tick()
  assert.equal(nodes.message.value,'')
  assert.match(nodes.content.innerHTML,/第二项/)
  fire('job','job1')
  await tick()
  assert.equal(nodes.message.value,'留给甲')
  assert.equal(nodes.content.scrollTop,137)
  data.job1.preview_text='仅预览'
  data.job1.event=100
  for(let event=30;event<=100;event++) updates.onmessage({data:JSON.stringify({id:'job1',event})})
  assert.equal(timers.length,2)
  timers.forEach(t=>t.fn())
  await tick()
  assert.equal(nodes.content.scrollTop,137)
  assert.match(nodes.content.innerHTML,/仅预览/)
  const key={ctrlKey:true,key:'Enter',target:nodes.message,preventDefault(){}}
  const start=calls.length
  handlers.keydown({...key,isComposing:true})
  assert.equal(calls.length,start)
  responses['./action']=()=>({error:'版本冲突'})
  handlers.keydown(key)
  await tick()
  assert.match(notices.textContent,/版本冲突/)
  assert.equal(nodes.message.value,'留给甲')
  responses['./action']=v=>ack(v,{message_id:'new'})
  handlers.keydown(key)
  await tick()
  assert.equal(nodes.message.value,'')
  assert.equal(calls.filter(([,v])=>v.action==='worker_enqueue').length,2)
})
test('迟到详情不会替换当前任务或自动确认，翻页采用显式游标',async()=>{
  const {nodes,fire,responses,data,calls}=desk()
  await tick()
  let release
  responses['./detail']=({id})=>id==='job1'?new Promise(resolve=>{release=()=>resolve(data.job1)}):data.job2
  fire('job','job1')
  await tick()
  fire('job','job2')
  await tick()
  release()
  await tick()
  assert.match(nodes.content.innerHTML,/第二项/)
  fire('more')
  await tick()
  assert.deepEqual(calls.at(-1),['./list',{offset:2,limit:60}])
  assert.equal(calls.filter(([p])=>p==='./confirm').length,0)
})

test('历史领先时先补读当前详情，保留草稿，不把追问自动排队或发送',async()=>{
  const {nodes,calls,timers,fire,data,responses}=desk()
  await tick()
  const job=data.job1
  job.queue=[]
  const version=job.event
  const rows=[{cursor:1,text:'第一条',seq:1,generation:1,kind:'user'},{cursor:2,text:'第二条',seq:2,generation:1,kind:'assistant'}]
  responses['./action']=q=>q.action==='conversation'?
    q.through_event===version?{items:rows.slice(0,1),newer:true,more:false}:{items:rows,more:false}:{job_id:q.job_id}
  fire('job','job1')
  await tick()
  nodes.message.value='仍是草稿'
  nodes.message.oninput()
  assert.doesNotMatch(nodes.content.innerHTML,/第二条/)
  const pending=timers.filter(v=>v.ms<=500)
  assert.equal(pending.length,1)
  Object.assign(job,{event:version+1,status:'answered',reply:1,answer:'第二条'})
  pending[0].fn()
  await tick()
  assert.match(nodes.content.innerHTML,/第二条/)
  assert.deepEqual(calls.filter(([,q])=>q.action==='conversation').map(([,q])=>q.through_event),[version,version+1])
  assert.equal(nodes.message.value,'仍是草稿')
  assert.equal(calls.filter(([p,q])=>p==='./draft'||q.action==='worker_enqueue').length,0)
})
test('历史交互按游标恢复，保留重复提问，切换后旧回执无效',async t=>{
  const timeline=new ui.Timeline()
  let hold
  const calls=mock(t,(_,{after,job_id})=>job_id==='old'?new Promise(r=>hold=r):{
    items:Array.from({length:after?1:80},(_,i)=>({cursor:after+i+1,seq:after+i+1,generation:1,kind:'user',text:'重新核对'})),
    more:!after})
  await timeline.load(detail)
  assert.equal(timeline.number,2)
  assert.equal(timeline.lines[0].seq,81)
  assert.equal(calls[1][1].after,80)
  await timeline.load(detail,-1)
  assert.equal(timeline.lines.length,80)
  assert.equal(timeline.more,true)
  const slow=timeline.load({...detail,job_id:'old'})
  timeline.reset()
  hold({items:[{cursor:1,text:'旧消息',kind:'assistant'}]})
  await slow
  assert.deepEqual(timeline.lines,[])
})
test('待核对消息锁住队首与排序，终端中断不可直接重发',async t=>{
  const locked={...answered,queue:[{...answered.queue[0],delivery_state:'uncertain'},answered.queue[1]]}
  mock(t,(_,v)=>ack(v))
  assert.match(ui.queueView(locked),/核对投递结果/)
  assert.throws(()=>ui.queueChange(locked,'up','b'))
  assert.throws(()=>ui.queueChange(locked,'edit','a','修改'))
  await assert.rejects(ui.sendMessage(locked,'甲',lease,'a'))
  await assert.rejects(ui.sendMessage({...answered,status:'interrupted'},'甲',lease,'a'))
  const woke=await ui.sendMessage({...answered,restorable:true,live:false},'甲',undefined,'a')
  assert.equal(woke.message_id,'a')
  assert.equal(woke.state,'claimed')
  assert.match(ui.queueView({...answered,restorable:true,live:false}),/同站恢复/)
})

test('按键过期后立即禁用，迟到的队列刷新不能重复投递',async()=>{
  assert.equal(ui.credentials({...lease,expiresAt:1000},1000),undefined)
  const {fire,nodes,data,calls,responses}=desk()
  await tick()
  data.job1.status='answered'
  responses['./draft']=v=>ack(v)
  fire('job','job1')
  await tick()
  fire('deliver','a')
  await tick()
  assert.match(nodes.queue.innerHTML,/等待客户端回执/)
  fire('deliver','a')
  await tick()
  assert.equal(calls.filter(([key])=>key==='./draft').length,1)
})
test('截断 SSE 恢复后刷新时慢响应不饿死，保留下一次读取',async()=>{
  const {fire,nodes,calls,responses,updates,timers}=desk()
  await tick()
  let release
  responses['./detail']=()=>new Promise(r=>{release=r})
  fire('job','job1')
  await tick()
  updates.onerror()
  updates.onopen()
  updates.onopen()
  assert.equal(calls.filter(([key])=>key==='./detail').length,1)
  delete responses['./detail']
  release(detail)
  await tick()
  assert.match(nodes.content.innerHTML,/测试任务/)
  const queued=timers.filter(({ms})=>ms>=60&&ms<=500)
  assert.equal(queued.length,1)
  queued[0].fn()
  await tick()
  assert.equal(calls.filter(([key])=>key==='./detail').length,2)
})

test('接续参数上下界、空值与 CLI 配置显式关闭',()=>{
  assert.deepEqual(ui.continuityOptions('20','.1','1'),{threshold:20,token_ratio:.1,provider_reserve:1})
  assert.deepEqual(ui.continuityOptions('10000','.95','50'),{threshold:10000,token_ratio:.95,provider_reserve:50})
  assert.equal(ui.continuityOptions('','',''),undefined)
  for(const input of [['19','',''],['40.2','',''],['','.96',''],['','','51']])assert.throws(()=>ui.continuityOptions(...input))
  assert.deepEqual(ui.cliFormValues({model_context_window:'85000',tool_output_token_limit:'500',model_reasoning_summary:'none',model_verbosity:'low',hide_agent_reasoning:'false'}),
    {model_context_window:85000,tool_output_token_limit:500,model_reasoning_summary:'none',model_verbosity:'low',hide_agent_reasoning:false})
  assert.deepEqual(ui.cliFormValues({}),{})
})
test('清理范围必须具体，过期、返回筛选不符与缺少统计时禁止确认',()=>{
  assert.throws(()=>ui.cleanupFilter({}))
  assert.throws(()=>ui.cleanupFilter({since:'2026-01-02',until:'2025-11-07'}))
  const filter=ui.cleanupFilter({project_id:' 范例 '})
  assert.deepEqual(filter,{project_id:'范例',mode:'expired'})
  const valid={token:'fake',filter,expires_at:Date.now()+5000,count:1,bytes:99,protected_count:2}
  assert.deepEqual(ui.checkedPreview(filter,valid),filter)
  for(const changes of [{expires_at:1},{filter:{...filter,mode:'history'}},{filter:{}},{bytes:undefined},{count:-1}]){
    assert.throws(()=>ui.checkedPreview(filter,{...valid,...changes}))
  }
})
test('合成清理预览无写入，必须确认且不重复执行',async t=>{
  let prompt,submit
  const dialog=(title,html,button,fn)=>{prompt=html;submit=fn}
  const calls=mock(t,(_,v)=>{
    const {action,op,...filter}=v
    assert.equal(action,'local_retention')
    if(op==='preview')return {token:'fake-proof',filter,expires_at:Date.now()+5000,count:3,bytes:240,protected_count:2}
    return {deleted:3,bytes:240,protected_count:2}
  })
  await ui.localMemory('retentionPreview','测试助手',dialog)
  assert.equal(calls.length,0)
  await submit({assistant_id:'测试助手',mode:'history',since:'2026-01-01'})
  assert.match(prompt,/受保护条数/)
  assert.doesNotMatch(prompt,/fake-proof/)
  const confirm=submit
  await assert.rejects(confirm({}))
  assert.equal(calls.length,1)
  await confirm({ack:'yes'})
  assert.equal(calls[1][1].op,'confirm')
  assert.equal(calls[1][1].token,'fake-proof')
  assert.equal(calls[1][1].confirm,true)
  assert.equal(calls[1][1].mode,'history')
  assert.equal(calls[1][1].since,calls[0][1].since)
  assert.ok(calls[1][1].operation_id)
  await assert.rejects(confirm({ack:'yes'}))
  assert.equal(calls.length,2)
})
test('本地存储用量提醒、分层检索保留范围并转义文本',async t=>{
  let prompt,submit
  const dialog=(title,html,button,fn)=>{prompt=html;submit=fn}
  const calls=mock(t,(_,v)=>v.op==='usage'?{bytes:80,limit_bytes:100,ratio:.8,warning:'near',fts5:true}:
    {engine:'fts5',total:2,conflicts:[{topic:'路径',winner:'id1',alternatives:['id2']}],items:[{id:'id2',text:'旧记录'},{id:'id1',text:'<img>',priority:3,assistant_id:'测试',confidence:'evidence',verified_at:10}]})
  await ui.localMemory('retention','测试',dialog)
  assert.match(prompt,/用量接近上限/)
  assert.match(prompt,/80.0%/)
  await ui.localMemory('retrieve','测试',dialog,detail)
  await submit({assistant_id:'测试',project_id:'项目',job_id:detail.job_id,query:'检查',tags:'a，b',file:'',limit:'50'})
  assert.deepEqual(calls[1][1],{action:'local_memory',op:'retrieve',assistant_id:'测试',project_id:'项目',job_id:detail.job_id,query:'检查',tags:['a','b'],limit:50})
  assert.match(prompt,/&lt;img&gt;/)
  assert.match(prompt,/任务执行或成果证据/)
  assert.match(prompt,/当前优先内容<\/h3><div class="copyBlock"><pre>&lt;img&gt;/)
  assert.match(prompt,/旧记录/)
})

test('任务、操作、消息及状态必须同时匹配，拒绝伪成功或错位的回执',async t=>{
 const req={job_id:'job1',operation_id:'one',messageId:'first'}
 const receipt=ack(req)
 const bad=[{job_id:'job2'},{operation_id:'two'},{message_id:'second'},{message_id:undefined},
   {job_id:undefined},{operation_id:undefined},{messageId:'second'},{queued:false},{delivered:true},
   {state:'accepted'},{state:'unknown'},{version:-1},{version:'50'}]
 for(const mismatch of bad)assert.throws(()=>ui.checkReceipt({...receipt,...mismatch},'job1','one','first'),/回执/)
 const calls=mock(t,(_,v)=>ack(v,{operation_id:'different'}))
 await assert.rejects(ui.sendMessage(answered,'甲',lease,'a'),/回执/)
 await assert.rejects(ui.sendMessage(detail,'甲'),/回执/)
 await assert.rejects(ui.lookupReceipt('job1','one'),/回执/)
 assert.equal(calls.length,3)
})
test('中文选词、组合态结束、Shift 换行与长按不发送，单次普通 Enter 仅发送一次',async()=>{
 const {nodes,fire,handlers,calls,responses}=desk()
 await tick()
 fire('job','job1')
 await tick()
 const target=nodes.message
 target.value='确认文字'
 target.oninput()
 let prevented=0
 const key={target,key:'Enter',preventDefault(){prevented++}}
 responses['./action']=v=>ack(v)
 handlers.compositionstart({target})
 handlers.keydown(key)
 handlers.compositionend({target})
 handlers.keydown({...key,isComposing:true})
 handlers.keydown({...key,keyCode:229})
 handlers.keydown({...key,shiftKey:true})
 assert.equal(prevented,0)
 handlers.keydown({...key,repeat:true})
 assert.equal(calls.filter(([,v])=>v.action==='worker_enqueue').length,0)
 handlers.keydown(key)
 handlers.keydown(key)
 await tick()
 assert.equal(calls.filter(([,v])=>v.action==='worker_enqueue').length,1)
 assert.match(nodes.receipt.innerHTML,/已排队/)
 assert.equal(target.value,'')
})
test('两个任务同文交替和乱序回执，迟到的响应不会清掉新草稿或串台',async()=>{
 const {nodes,fire,calls,responses}=desk()
 await tick()
 fire('job','job1')
 await tick()
 const releases={}
 responses['./action']=v=>{
   if(v.action!=='worker_enqueue')return {items:[]}
   return new Promise(r=>{releases[v.job_id]=()=>r(ack(v,{message_id:v.job_id+'-msg'}))})
 }
 const input=text=>{nodes.message.value=text;nodes.message.oninput()}
 input('相同内容')
 fire('send')
 await tick()
 input('相同内容')
 fire('job','job2')
 await tick()
 input('相同内容')
 fire('send')
 await tick()
 assert.equal(Object.keys(releases).length,2)
 input('任务乙的新稿')
 releases.job2()
 await tick()
 assert.equal(nodes.message.value,'任务乙的新稿')
 const visible=nodes.receipt.innerHTML
 assert.match(visible,/已排队/)
 releases.job1()
 await tick()
 assert.equal(nodes.receipt.innerHTML,visible)
 assert.equal(nodes.message.value,'任务乙的新稿')
 fire('job','job1')
 await tick()
 assert.equal(nodes.message.value,'相同内容')
 const requests=calls.filter(([,v])=>v.action==='worker_enqueue')
 assert.equal(requests.length,2)
 assert.notEqual(requests[0][1].operation_id,requests[1][1].operation_id)
})
test('断线后只按原操作号查询，原文不重发，收到回执前重输同文仍被保留',async()=>{
 const {fire,nodes,calls,responses,updates}=desk()
 await tick()
 fire('job','job1')
 await tick()
 const text='保留要求'
 let saved,connected=false
 responses['./action']=v=>{
  if(v.action==='worker_enqueue'){
    saved=ack(v)
    throw Error('提交后断流')
  }
  if(v.action==='local_message_receipt'&&connected)return saved
  throw Error('等待重连')
 }
 nodes.message.value=text;nodes.message.oninput()
 fire('send')
 await tick()
 assert.equal(nodes.message.value,text)
 assert.match(nodes.receipt.innerHTML,/未确认/)
 nodes.message.value=text;nodes.message.oninput()
 connected=true
 updates.onopen()
 await tick()
 assert.equal(nodes.message.value,text)
 assert.match(nodes.receipt.innerHTML,/已排队/)
 assert.equal(calls.filter(([,v])=>v.action==='worker_enqueue').length,1)
 const lookups=calls.filter(([,v])=>v.action==='local_message_receipt')
 assert.ok(lookups.length>=1)
 for(const [,v] of lookups) {
   assert.equal(v.operation_id,saved.operation_id)
   assert.equal(v.job_id,'job1')
   assert.equal(v.message,undefined)
 }
})
test('手动再试相同草稿保留原操作号，明确新稿生成新号',async()=>{
 const {fire,nodes,calls,responses}=desk()
 await tick()
 fire('job','job1')
 await tick()
 let failed=true
 responses['./action']=v=>{
  if(failed)throw Error('无回执')
  return ack(v)
 }
 const put=()=>{nodes.message.value='相同内容';nodes.message.oninput()}
 put()
 fire('send')
 await tick()
 failed=false
 fire('send')
 await tick()
 assert.equal(nodes.message.value,'')
 put()
 fire('send')
 await tick()
 const ops=calls.filter(([,v])=>v.action==='worker_enqueue').map(([,v])=>v.operation_id)
 assert.equal(ops.length,3)
 assert.equal(ops[0],ops[1])
 assert.notEqual(ops[1],ops[2])
})
test('收到下载响应后先校验附件、文件名、字节数和散列，删除记录不显示入口',async t=>{
 const body=new TextEncoder().encode('演练文件')
 const sha=Buffer.from(await crypto.subtle.digest('SHA-256',body)).toString('hex')
 const f={file:'目录/摘要.md',sha256:sha,bytes:body.length,status:'added'}
 const d={...answered,reply:2,files:[f,{...f,file:'已删除.md',status:'deleted'}]}
 assert.equal((ui.pane(d,'changes').match(/data-do="download"/g)??[]).length,1)
 const calls=[]
 let attachment=true
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  calls.push([url,JSON.parse(options.body)])
  assert.equal(options.mode,'same-origin')
  assert.equal(options.redirect,'error')
  const headers=attachment?{'Content-Disposition':'attachment; filename=abc.md'}:{}
  return new Response(body,{headers})
 })
 const result=await ui.readArtifact(d,f)
 assert.equal(result.name,'摘要.md')
 assert.deepEqual(new Uint8Array(result.bytes),body)
 assert.deepEqual(calls[0],['./artifact',{id:d.job_id,reply:2,file:f.file,sha256:sha}])
 await assert.rejects(ui.readArtifact(d,{...f,file:'../a'}),/不完整/)
 await assert.rejects(ui.readArtifact(d,d.files[1]),/不完整/)
 assert.equal(calls.length,1)
 await assert.rejects(ui.readArtifact(d,{...f,bytes:1}),/长度/)
 await assert.rejects(ui.readArtifact(d,{...f,sha256:'0'.repeat(64)}),/哈希/)
 attachment=false
 await assert.rejects(ui.readArtifact(d,f),/文件副本/)
})
test('演练入口和本机提示限演练，真实工作台保留站点与网络尝试',()=>{
 assert.match(ui.board([],'home',true),/试用示例任务/)
 assert.doesNotMatch(ui.board([],'home',false),/试用示例任务/)
 assert.match(ui.insights(detail),/网络尝试/)
 assert.doesNotMatch(ui.insights({...detail,demo:true}),/网络尝试/)
 assert.match(ui.jobCard({...detail,id:'demo',title:'示例',demo:true}),/本地演练/)
 assert.doesNotMatch(ui.jobCard({...detail,id:'demo',title:'示例',demo:true}),/兼容站 B/)
})

test('权限提示保留直接输入，未确认执行依然要求核对',()=>{
  const waiting={...detail,status:'interrupted',awaiting_input:true,queue:[],
    permission_notice:{alternative:'可给出文字补丁。',allowed:['text'],replanned:false}}
  assert.match(ui.identity(waiting),/等你回复/)
  assert.doesNotMatch(ui.identity(waiting),/中断|失败/)
  assert.match(ui.banner(waiting,0),/直接回复/)
  assert.equal(ui.direct(waiting),true)
  assert.equal(ui.draft(waiting,'给建议').text,'给建议')
  const uncertain={...waiting,awaiting_input:false,error:'执行需核对'}
  assert.equal(ui.direct(uncertain),false)
  assert.match(ui.banner(uncertain,0),/执行需核对/)
  assert.match(ui.banner({...waiting,queue:[{id:'a',message:'ok',delivery_state:'uncertain'}]},0),/请核对队首/)
})
