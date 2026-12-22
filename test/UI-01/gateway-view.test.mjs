import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'

const out=await build({entryPoints:['frontend/components/view.ts'],platform:'browser',bundle:true,format:'esm',write:false})
const ui=await import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].contents).toString('base64'))
test('同步完成显示刷新数，存在未确认、未发或需处理项时仅显示详情入口',()=>{
  const done={available:true,state:'done',added:0,refreshed:1}
  assert.match(ui.workspaceSyncSuccess(done),/新增 0.*刷新 1/)
  assert.equal(ui.workspaceSyncStatus({workspace_sync:done}),'')
  for(const extra of [{unknown:1},{unsent:1},{warnings:1},{skipped:1},{conflicts:['a']},
    {review_required:1},{missing_count:1},{state:'queued'},{state:'applying'},{state:'failed'}]){
    const sync={...done,...extra}
    assert.equal(ui.workspaceSyncSuccess(sync),'')
    assert.match(ui.workspaceSyncStatus({workspace_sync:sync}),/data-do="syncReport"/)
  }
})
const raw='private-example-do-not-render'
const d={job_id:'one',status:'running',role:'developer',provider:'keyruo',model:'sim',
  task:raw,usage:{used:0,attempts:20,retries:7},history:[raw],error:raw,
  retry:{reason:'HTTP 503 '+raw,kind:'responses',attempt:3,retry_index:2,retry_limit:5,scope:'site',
    category:'billing',since:Date.now()-32000,cause:'retry_after',nextAt:Date.now()+8000}}
test('仅渲染受控诊断，手动重试与自动重试分开，缺失用量不可用估算代替',()=>{
  const meta={reason:raw,body:raw,channel:{shared:{site:{phase:'probing',category:raw,lease:raw},model:null}},
    local:{attempts:20,attempts_last_60s:3},tokens:{total:null},billing:{source:'unavailable',basis:raw},
    rolling:{reported:4,estimated:13,unknown:0,requests:raw},recent_attempts:[
      {attempt:1,resumed:true,category:raw,retry_decision:'unsafe',token_source:'estimated',tokens:13},
      {attempt:2,category:'billing',retry_decision:'eligible',token_source:'reported',tokens:0,cached_tokens:0}]}
  const markup=ui.pane(d,'usage',meta)
  for(const s of ['自动重试 2 / 5','近 2 次中的自动重试</dt><dd>1','总 Token</dt><dd>—','站方上报 0 Token',
    '本机估算输入 13 Token','手动重试','无法确认可安全重发','已有请求尝试恢复'])assert.ok(markup.includes(s),s)
  for(const html of [markup,ui.banner(d,0),ui.insights(d),...['logs','recovery','execution'].map(tab=>ui.pane(d,tab,meta))])
    assert.doesNotMatch(html,/private-example|data-do="retry"/)
  assert.match(ui.banner(d,0),/已等 .* 秒.*本站.*按站方要求等待/)
})
test('首次等待、暂停、旧任务与离线演练保留各自操作范围',()=>{
  const waiting={...d,error:undefined,retry:{attempt:1,window:['requests'],nextAt:1}}
  assert.match(ui.banner(waiting,0),/请求次数达到上限.*首次发送前等待/)
  assert.doesNotMatch(ui.banner({...waiting,paused:true},0),/首次发送前等待/)
  assert.doesNotMatch(ui.pane({...d,demo:true},'usage',{rolling:{tokens:123}}),/站方上报|滚动用量/)
  assert.doesNotMatch(ui.pane({...d,legacy:true},'recovery'),/data-do="(?:pause|retry|checkpoint)"/)
})
test('切站回执区分同站手动重试，诊断只呈现本单批准的站点和固定错误提示',()=>{
  const task={...d,retry:undefined,auto_destinations:['first','second'],provider:'second',
    error:'HTTP 404 '+raw+' 交互任务需要 /v1/responses 流式接口'}
  const meta={recent_attempts:[
    {attempt:1,kind:'responses',provider:'first',status:503,outcome:'failure'},
    {attempt:1,kind:'responses',provider:'second',switched:true,resumed:true,status:200,outcome:'complete'},
    {attempt:1,kind:'responses',provider:raw,status:404,outcome:'failure'}]}
  for(const tab of ['usage','recovery']){
    const markup=ui.pane(task,tab,meta)
    assert.match(markup,/>first</)
    assert.match(markup,/>second</)
    assert.match(markup,/自动切站/)
    assert.doesNotMatch(markup,/手动重试|private-example/)
  }
  assert.match(ui.pane(task,'recovery',meta),/HTTP 404.*\/v1\/responses/)
  const redirect=ui.pane({...task,error:'站点要求重定向，未跟随 '+raw},'recovery',meta)
  assert.match(redirect,/最终 API 基础地址/)
  assert.doesNotMatch(redirect,/private-example/)
})
