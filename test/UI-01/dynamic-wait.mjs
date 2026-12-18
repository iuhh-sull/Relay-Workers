import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {ptyFixture,until} from './pty-fixture.mjs'
import {eventFrames} from '../demo/official-cli.mjs'

test('原生 JavaScript 调用让出后用 functions.wait 续等，不重放命令',{timeout:30000},async t=>{
 const call={type:'custom_tool_call',namespace:'functions',name:'exec',status:'completed',
  id:'ctc_'+randomUUID(),call_id:'call_'+randomUUID(),input:`// @exec: {"yield_time_ms": 200}
  const r=await tools.exec_command({cmd:"printf x >> once.txt; sleep 2; echo WAIT_OK",yield_time_ms:4000});text(r.output)`}
 let wait,waitOutput
 const f=await ptyFixture(t,false,async(n,answer,body)=>{
  if(n===1)return answer('',call)
  if(n===2){
   const result=body.input.find(x=>x.call_id===call.call_id&&x.type==='custom_tool_call_output')?.output
   const cell=/cell ID\s+([\w.-]+)/i.exec(JSON.stringify(result))
   if(!cell)return answer('NO_CELL')
   wait={type:'function_call',name:'wait',id:'fc_'+randomUUID(),status:'completed',call_id:'call_'+randomUUID(),
    arguments:JSON.stringify({cell_id:cell[1],yield_time_ms:7000})}
   return eventFrames(wait,body.model)
  }
  waitOutput=body.input.find(x=>x.call_id===wait?.call_id&&x.type==='function_call_output')?.output
  return answer('DONE')
 })
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'dynamic-wait-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'readme.txt'),'hello')
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(s=>s.provider==='fixture')
 f.api.localWorkspace({op:'save',folder,provider:'fixture',bundle:'wait-test',mode:'auto',access:'exec',destination,
  expected_version:0,operation_id:randomUUID()})
 const {job}=f.api.projectIntent({bundle:'wait-test',task:'检查等待',timeout:90})
 const files=f.api.inputs(job),r=f.api.create(randomUUID(),job,'fixture',files)
 f.track(r.id)
 assert.equal(f.api.requestAutoStart(r,files),true)
 await until(()=>['answered','interrupted','failed'].includes(f.record().status),20000)
 const record=f.record()
 assert.equal(record.status,'answered',JSON.stringify({activity:record.activity,error:record.error}))
 assert.ok(wait)
 assert.match(JSON.stringify(waitOutput),/WAIT_OK/)
 assert.equal(fs.readFileSync(path.join(f.work,'once.txt'),'utf8'),'x')
})

test('终止已让出的 JavaScript 单元会停止两条在途命令并撤销排队写入',{timeout:30000},async t=>{
 const call={type:'custom_tool_call',namespace:'functions',name:'exec',status:'completed',
  id:'ctc_'+randomUUID(),call_id:'call_'+randomUUID(),input:`// @exec: {"yield_time_ms": 200}
  text(await Promise.all([...[1,2].map(i=>tools.exec_command({cmd:"touch started"+i+".txt; sleep 4; touch finished"+i+".txt",yield_time_ms:10000})),
    tools.mcp__box__write_file({path:'queued.txt',text:'should not run'})]))`}
 let wait,waitOutput
 const f=await ptyFixture(t,false,async(n,answer,body)=>{
  if(n===1)return answer('',call)
  if(n===2){
   const result=body.input.find(x=>x.call_id===call.call_id&&x.type==='custom_tool_call_output')?.output
   const cell=/cell ID\s+([\w.-]+)/i.exec(JSON.stringify(result))
   if(!cell)return answer('NO_CELL')
   await until(()=>[1,2].every(i=>fs.existsSync(path.join(f.work,'started'+i+'.txt'))),6000)
   wait={type:'function_call',name:'wait',id:'fc_'+randomUUID(),status:'completed',call_id:'call_'+randomUUID(),
    arguments:JSON.stringify({cell_id:cell[1],terminate:true})}
   return eventFrames(wait,body.model)
  }
  waitOutput=body.input.find(x=>x.call_id===wait?.call_id&&x.type==='function_call_output')?.output
  return answer('DONE')
 })
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'dynamic-cancel-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'readme.txt'),'hello')
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(s=>s.provider==='fixture')
 f.api.localWorkspace({op:'save',folder,provider:'fixture',bundle:'cancel-test',mode:'auto',access:'exec',destination,
  expected_version:0,operation_id:randomUUID()})
 const {job}=f.api.projectIntent({bundle:'cancel-test',task:'检查取消',timeout:90})
 const files=f.api.inputs(job),r=f.api.create(randomUUID(),job,'fixture',files)
 f.track(r.id)
 assert.equal(f.api.requestAutoStart(r,files),true)
 await until(()=>!!wait&&waitOutput!==undefined,10000)
 await new Promise(resolve=>setTimeout(resolve,4500))
 assert.ok(wait)
 assert.ok(waitOutput,'取消后应返回等待回执')
 for(const file of ['finished1.txt','finished2.txt','queued.txt'])
  assert.equal(fs.existsSync(path.join(f.work,file)),false,JSON.stringify(f.record().activity))
 await until(()=>['answered','interrupted','failed'].includes(f.record().status),5000)
 assert.equal(f.record().status,'answered',JSON.stringify({activity:f.record().activity,error:f.record().error}))
 assert.equal(f.record().result.evidence.filter(x=>x.tool==='run'&&x.interrupted).length,2)
})
