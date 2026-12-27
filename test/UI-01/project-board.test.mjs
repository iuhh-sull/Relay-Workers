import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'

const out=await build({entryPoints:['frontend/components/project-board.ts'],platform:'browser',bundle:true,format:'esm',write:false})
const {ProjectBoard}=await import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].contents).toString('base64'))
const page=summary=>Response.json({available:true,items:[{at:Date.now(),kind:'progress',summary,from_job_id:'sender'}],
  next_cursor:1,has_more:false,content_trust:'untrusted_worker_output'})

test('工作台协作板转义原文，普通事件不轮询，撤权读立即清空',async t=>{
  const board=new ProjectBoard(),signal=new AbortController().signal,ready=Promise.withResolvers()
  const calls=t.mock.method(globalThis,'fetch',async()=>page('<img onerror="x"> & <script>'))
  const detail={job_id:'id',revision:1,status:'running'}
  board.bind(detail,signal,ready.resolve)
  assert.equal(calls.mock.callCount(),0)
  const job={...detail,bundle:'project'}
  board.bind(job,signal,ready.resolve)
  await ready.promise
  const html=board.view('id')
  assert.match(html,/&lt;img.*&gt; &amp; &lt;script&gt;/)
  assert.doesNotMatch(html,/<img|<script/)
  for(let event=2;event<200;event++)board.bind({...job,event},signal,ready.resolve)
  assert.equal(calls.mock.callCount(),1)
  assert.equal(board.invalidated({jobs:[{id:'other',status:'cancelled'}]}),false)
  assert.equal(board.invalidated({jobs:[{id:'sender',status:'cancelled'}]}),true)
  assert.equal(board.invalidated({jobs:[],moves:[{id:'sender',bucket:'archive'}]}),true)
  assert.equal(board.invalidated({jobs:[],reset_history:true}),true)
  calls.mock.mockImplementation(async()=>Response.json({available:false}))
  await board.read('id',false,signal,ready.resolve)
  assert.equal(board.view('id'),'')
})

test('切换协作板后旧响应不能覆盖新页，同一任务重开也受保护',async t=>{
  const board=new ProjectBoard(),signal=new AbortController().signal
  const old=Promise.withResolvers(),fresh=Promise.withResolvers()
  const detail={job_id:'id',bundle:'project',status:'answered'}
  const calls=t.mock.method(globalThis,'fetch',()=>old.promise)
  board.bind(detail,signal,()=>assert.fail('stale response'))
  board.reset()
  calls.mock.mockImplementation(async()=>page('fresh'))
  board.bind(detail,signal,fresh.resolve)
  await fresh.promise
  old.resolve(page('stale'))
  await new Promise(resolve=>setImmediate(resolve))
  assert.match(board.view('id'),/fresh/)
  assert.doesNotMatch(board.view('id'),/stale/)
  board.bind({...detail,bucket:'archive'},signal,()=>assert.fail('archive'))
  assert.equal(board.view('id'),'')
})

test('初次读失败后限频重试，明确不可用时不反复查询',async t=>{
  const board=new ProjectBoard(),signal=new AbortController().signal
  const detail={job_id:'id',bundle:'project',status:'running'}
  let now=100
  t.mock.method(Date,'now',()=>now)
  const calls=t.mock.method(globalThis,'fetch',async()=>{throw new TypeError()})
  const bind=async()=>{
    board.bind(detail,signal,()=>{})
    await new Promise(resolve=>setImmediate(resolve))
  }
  await bind()
  await bind()
  assert.equal(calls.mock.callCount(),1)
  calls.mock.mockImplementation(async()=>Response.json({available:false}))
  now+=30000
  await bind()
  now+=60000
  await bind()
  assert.equal(calls.mock.callCount(),2)
  assert.equal(board.view('id'),'')
})
