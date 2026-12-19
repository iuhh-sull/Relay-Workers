import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {ptyFixture,until} from './pty-fixture.mjs'
import {assertDeniedReceipt,eventFrames,message} from '../demo/official-cli.mjs'

const read=target=>({id:'fc_'+randomUUID(),call_id:'call_'+randomUUID(),type:'function_call',
 name:'mcp__box__read_file',status:'completed',arguments:JSON.stringify({path:target})})

// An allowed path appears only in an inconsistent delta. Executing that
// fragment instead of the final call would leave a real bridge receipt.
function mismatched(model,call,delta){
 const intro={...message('CHECK_DRIVE'),phase:'commentary'}
 const done={id:'resp_'+randomUUID(),model,object:'response',created_at:1,status:'completed',
  output:[intro,call],usage:{input_tokens:12,output_tokens:5,total_tokens:17}}
 const events=[
  {type:'response.created',response:{...done,status:'in_progress',output:[]}},
  {type:'response.output_item.added',output_index:0,item:{...intro,status:'in_progress',content:[]}},
  {type:'response.output_text.delta',item_id:intro.id,output_index:0,content_index:0,delta:intro.content[0].text},
  {type:'response.output_item.done',output_index:0,item:intro},
  {type:'response.output_item.added',output_index:1,item:{...call,status:'in_progress',arguments:''}},
  {type:'response.function_call_arguments.delta',item_id:call.id,output_index:1,delta},
  {type:'response.output_item.done',output_index:1,item:call},
  {type:'response.completed',response:done}
 ]
 return new Response(events.map((ev,sequence_number)=>
  'event: '+ev.type+'\ndata: '+JSON.stringify({...ev,sequence_number})+'\n\n').join(''),
  {status:200,headers:{'content-type':'text/event-stream'}})
}

test('HTTP 200 工具分片冲突，D 盘越界回执回到 CLI，原终端接受主端追问并读取副本一次',{timeout:35000},async t=>{
 const outside=read('D:\\relay-fixture\\outside.txt'),inside=read('sample.txt')
 const reply='DRIVE_UNAVAILABLE 当前工作区无法读取 D 盘，可以继续使用副本。'
 const follow='请改读副本中的 sample.txt'
 let feedback,result
 const f=await ptyFixture(t,false,(n,answer,body)=>{
  if(n===1)return mismatched(body.model,outside,inside.arguments)
  if(n===2){feedback=body;return answer(reply)}
  if(n===3)return eventFrames(inside,body.model)
  if(n===5)return new Response('data: '+JSON.stringify({type:'response.incomplete',
   response:{status:'incomplete',incomplete_details:{reason:'max_output_tokens'},
    output:[{...message('已收到的部分答复'),status:'incomplete'}]}})+'\n\n',
   {headers:{'content-type':'text/event-stream'}})
  if(n===6)return answer('RESUMED_OK')
  if(n===7)return Response.json({error:{code:'service_unavailable'}},{status:503})
  if(n===8)return answer('AFTER_STOP_OK')
  result=body.input.filter(i=>i.call_id===inside.call_id&&i.type?.endsWith('_call_output'))
  return answer(JSON.stringify(result).includes('fixture_42')?'SAMPLE_OK':'MISSING_RECEIPT')
 })
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'stream-project-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'sample.txt'),'fixture_42')
 // The calling agent only gets the public CLI and the isolated test profile.
 // A fresh command process must find the same desk, without a browser.
 const root=path.dirname(f.api.state)
 fs.copyFileSync(path.join(root,'profiles.json'),path.join(f.api.state,'profiles.json'))
 const entry=process.env.RELAY_TEST_CLI?[path.resolve(process.env.RELAY_TEST_CLI)]:
  [path.resolve(process.env.RELAY_TEST_PLUGIN??'dist/relay-workers','server.mjs'),'cli']
 const env=Object.fromEntries(['PATH','HOME','LOCALAPPDATA','APPDATA','TMPDIR','USERPROFILE','CODEX_HOME'].map(k=>[k,process.env[k]]))
 const cli=async(...args)=>{
  const {stdout}=await promisify(execFile)(process.execPath,[...entry,...args],{env,timeout:15000})
  return JSON.parse(stdout)
 }
 const created=await cli('run','检查能否访问 D 盘','--folder',folder,'--provider','fixture',
  '--timeout','1','--max-turns','1','--token-budget','1','--retry','continuous')
 const r={id:created.job_id}
 f.track(r.id,['awaiting_confirmation','running','answered'])
 assert.equal(created.auto_start_requested,true)
 const answered=async expected=>{
  await until(()=>{
   const current=f.record()
   return current.status==='answered'&&current.reply===expected||['failed','interrupted'].includes(current.status)
  },12000)
  const current=f.record()
  assert.equal(current.status,'answered',JSON.stringify([current.error,current.activity.slice(-5)]))
  return current
 }
 const seen=await cli('wait',r.id,'--seconds','10')
 assert.equal(seen.answer_preview,reply)
 const first=await answered(1),pid=f.pid()
 assert.equal(f.requests.length,2)
 assertDeniedReceipt(feedback,outside.call_id,'path')
 assert.match(JSON.stringify(feedback.input.filter(x=>x.role==='assistant')),/CHECK_DRIVE/)
 assert.equal(first.result.answer,reply)
 assert.equal(first.result.evidence.length,0)
 assert.equal(first.meter.tools,0)
 const sample=first.timing.recent.find(s=>s.kind==='responses')
 assert.equal(sample.status,200)
 assert.equal(sample.outcome,'complete')
 assert.ok(sample.stream_warnings?.some(w=>w.source==='delta'&&w.field==='arguments'&&w.output_index===1))
 const sent=await cli('ask',r.id,follow,'--wait-ms','6000')
 assert.equal(sent.state,'accepted')
 const next=await cli('wait',r.id,'--seconds','10')
 assert.equal(next.answer_preview,'SAMPLE_OK')
 const previous=await cli('result',r.id,'--source','previous','--reply','1','--limit','5')
 assert.equal(previous.previous_result.answer,'DRIVE')
 assert.equal(previous.answer_page.next_offset,5)
 const second=await answered(2)
 assert.equal(f.requests.length,4)
 // Open a read-only view only after CLI-only dispatch, follow-up and history inspection.
 const {page}=await f.open('原终端')
 await page.click('#tabs [data-arg=terminal]')
 const rows=page.locator('#xterm .xterm-rows')
 await rows.filter({hasText:'DRIVE_UNAVAILABLE'}).waitFor()
 await rows.filter({hasText:'SAMPLE_OK'}).waitFor()
 await cli('ask',r.id,'如果只能回答一部分也请保留')
 const partial=await cli('wait',r.id,'--seconds','8')
 assert.equal(partial.awaiting_input,true)
 assert.equal(partial.ready,false)
 assert.equal(partial.partial_preview,'已收到的部分答复')
 assert.equal(partial.answer_preview,undefined)
 await cli('ask',r.id,'请在原终端继续','--wait-ms','6000')
 const resumed=await cli('wait',r.id,'--seconds','8')
 assert.equal(resumed.answer_preview,'RESUMED_OK')
 assert.equal(resumed.partial_preview,undefined)
 assert.equal(f.requests.length,6)
 assert.equal(f.record().meter.retries??0,0)
 await rows.filter({hasText:'RESUMED_OK'}).waitFor()
 const changeMode=async mode=>{
  const changed=await cli('retry-mode',r.id,mode)
  assert.equal(changed.state,'pending')
  await until(()=>f.record().context?.configSnapshot?.continuity?.retry_mode===mode,3000,'运行中切换重试方式未生效')
  assert.equal(f.pid(),pid)
 }
 await changeMode('off')
 await changeMode('continuous')
 await cli('ask',r.id,'请检查站点状态','--wait-ms','4000')
 await until(()=>f.record().retry?.retry_round===1,3000,'未进入持续重试')
 const waiting=await cli('status',r.id)
 assert.equal(waiting.retry.retry_mode,'continuous')
 assert.equal(waiting.retry.retry_index,1)
 assert.equal(waiting.retry.retry_limit,5)
 const stop=await cli('stop-retry',r.id)
 assert.equal(stop.requested,true)
 const stopped=await cli('wait',r.id,'--seconds','5')
 assert.equal(stopped.awaiting_input,true)
 assert.match(stopped.error,/已停止本轮重试/)
 assert.equal(f.requests.length,7)
 await cli('ask',r.id,'原任务继续','--wait-ms','4000')
 assert.equal((await cli('wait',r.id,'--seconds','6')).answer_preview,'AFTER_STOP_OK')
 assert.equal(f.requests.length,8)
 assert.equal(f.record().meter.retries??0,0)
 assert.equal(f.pid(),pid)
 assert.equal(second.id,r.id)
 assert.equal(second.generation,first.generation)
 assert.equal(second.result.answer,'SAMPLE_OK')
 assert.equal(f.requests[2],follow)
 assert.equal(result.length,1)
 assert.equal(second.meter.retries??0,0)
 assert.equal(second.meter.tools,1)
 assert.deepEqual(second.result.evidence.map(e=>[e.tool,e.state]),[['read_file','started'],['read_file','finished']])
 assert.deepEqual(f.errors,[])
 t.diagnostic('CLI PID '+pid+'，主请求 8 次，越界执行 0 次，副本读取 1 次，断流和手动停止 503 重试后原终端均可追问')
})
