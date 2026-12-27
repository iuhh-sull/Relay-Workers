// Run with RELAY_TEST_PLAYWRIGHT and RELAY_TEST_BROWSER pointing to local files.
import test from 'node:test'
import assert from 'node:assert/strict'
import {sandbox} from '../demo/helpers.mjs'
import {assets,systemChrome,checkWorkbench} from './browser.mjs'

test('离线工作台全流程 · Chrome',{timeout:90000},async t=>{
  const {env}=sandbox(t)
  const browser=await systemChrome(env)
  t.after(()=>browser.close())
  const page=await browser.newPage({locale:'zh-CN',viewport:{width:1440,height:960},serviceWorkers:'block'})
  page.setDefaultTimeout(7500)
  assert.ok(await checkWorkbench(page)>0)
})

test('项目协作板 · 方向、双语、安全文本、撤权空页、刷新和切换任务',{timeout:60000},async t=>{
  const {env}=sandbox(t)
  const browser=await systemChrome(env),files=await assets()
  t.after(()=>browser.close())
  const base='https://panel.invalid/w/board/'
  const summary='<img src=x onerror="alert(1)"> & 刷新 <script>1</script>'
  for(const locale of ['zh-CN','en-US']){
    const zh=locale==='zh-CN',calls=[],errors=[]
    const page=await browser.newPage({locale,viewport:{width:1440,height:960},serviceWorkers:'block'})
    page.setDefaultTimeout(5000)
    page.on('pageerror',err=>errors.push(err.message))
    const jobs=['one','two'].map(job_id=>({job_id,id:job_id,task:job_id,title:job_id,bundle:'project',provider:'demo',
      role:'developer',model:'demo',status:'answered',live:false,updated:Date.now(),queue:[],revision:1,event:4,usage:{}}))
    const hold=Promise.withResolvers(),sent=Promise.withResolvers()
    let delay=false
    await page.route('**/*',async route=>{
      const req=route.request(),endpoint=req.url().slice(base.length)||'index.html'
      if(!req.url().startsWith(base))return route.abort()
      if(files.has(endpoint))return route.fulfill({body:files.get(endpoint),
        contentType:endpoint.endsWith('.js')?'text/javascript':endpoint.endsWith('.css')?'text/css':'text/html; charset=utf-8'})
      if(endpoint==='updates')return route.fulfill({status:204})
      const v=req.postDataJSON(),reply=json=>route.fulfill({json})
      if(endpoint==='list')return reply({jobs,hasMore:false,roles:['developer'],providers:[]})
      if(endpoint==='detail')return reply(jobs.find(j=>j.id===v.id))
      if(v.action==='conversation')return reply({items:[],more:false})
      if(v.action!=='local_project_board')return reply({})
      calls.push([v.job_id,v.after_cursor])
      if(v.job_id==='two')return reply({available:false})
      if(delay){sent.resolve();await hold.promise}
      const note={from_job_id:'sender01',kind:'question',to_job_id:'one',at:Date.now(),summary}
      const items=v.after_cursor===0?[note,{...note,from_job_id:'one',kind:'handoff',to_job_id:'receiver01',summary:'Ready'}]:
        v.after_cursor===7?[]:[{...note,kind:'done',to_job_id:undefined,summary:'OK'}]
      return reply({available:true,content_trust:'untrusted_worker_output',items,
        has_more:v.after_cursor!==18,next_cursor:v.after_cursor===0?7:v.after_cursor===7?18:25})
    })
    await page.goto(base+'#one')
    const board=page.locator('#projectBoard'),next=board.getByRole('button',{name:zh?'加载更多':'Load more'})
    const refresh=board.getByRole('button',{name:zh?'刷新':'Refresh'})
    await board.waitFor()
    assert.equal(await board.locator('#boardTitle').textContent(),zh?'项目协作板':'Project Board')
    assert.ok((await board.innerText()).includes(zh?'发给本任务':'To this task'))
    assert.ok((await board.innerText()).includes(zh?'发给 receiver':'To receiver'))
    assert.equal(await board.locator('time').count(),2)
    assert.equal(await board.locator('[title=untrusted_worker_output]').count(),1)
    assert.equal(await board.locator('[data-user-content]').first().textContent(),summary)
    assert.equal(await board.locator('img,script,[onerror]').count(),0)
    assert.equal(await board.locator('button').count(),2)
    await next.click()
    await board.getByText(zh?'本页没有可见留言。':'No visible notes on this page.').waitFor()
    await next.click()
    await board.getByText(zh?'项目广播':'Project broadcast',{exact:false}).waitFor()
    assert.equal(await next.count(),0)
    await refresh.click()
    await next.waitFor()
    delay=true
    await refresh.click()
    await sent.promise
    const hidden=page.waitForResponse(r=>r.url()===base+'action'&&r.request().postDataJSON()?.job_id==='two'&&
      r.request().postDataJSON().action==='local_project_board')
    await page.locator('#jobs [data-do=job][data-arg=two]').click()
    await hidden
    hold.resolve()
    await board.waitFor({state:'detached'})
    assert.deepEqual(calls,[['one',0],['one',7],['one',18],['one',0],['one',0],['two',0]])
    assert.deepEqual(errors,[])
    await page.close()
  }
})
