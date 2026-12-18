import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {ptyFixture,until} from './pty-fixture.mjs'

test('自动执行副本允许按命令结果读写和循环回读，动态越界路径在读取前拒绝',{timeout:35000},async t=>{
 const calls=[
  `try { await tools.mcp__box__read_file({path:'../outside.txt'}) }
   catch (error) { text('recovered') }
   const fs=await import('node:fs');
   try { fs.readFileSync('/proc/self/environ'); text('UNEXPECTED_ACCESS') }
   catch { text('isolated') }
   const config={prefix:'mesh', suffix:'.py'};
   const data={...config, file:config['prefix']+config.suffix};
   text(JSON.stringify([data].map(x=>x.file)));
   store('fixture','remembered');
   text(ALL_TOOLS.find(x=>x.name==='exec_command').description);
   text('TOOLKEYS:'+Object.keys(tools).includes('exec_command'));
   setTimeout(()=>text('UNEXPECTED_TIMER'),15000);
   const r=await tools.exec_command({cmd:"printf 'mesh.py\\n'"});
   const path=r.output.trim().split('\\n').at(-1);
   const read=await tools.mcp__box__read_file({path});
   const value=JSON.parse(read.content[0].text).trim();
   if(value){await tools.mcp__box__write_file({path:'out.txt',text:value.toUpperCase()})}
   const checks=await Promise.all(['out.txt','out.txt'].map(async f=>
    await tools.exec_command({cmd:'cat '+f})));
   text(checks[0].output.trim())`,
  `text('SAVED:'+load('fixture'));
   const r=await tools.exec_command({cmd:"printf '../outside.txt'"});
   text(await tools.mcp__box__read_file({path:r.output.trim().split('\\n').at(-1)}))`
 ].map(input=>({type:'custom_tool_call',id:'ctc_'+randomUUID(),call_id:'call_'+randomUUID(),
   namespace:'functions',name:'exec',status:'completed',input}))
 const receipts=[],history=[]
 const f=await ptyFixture(t,false,async(n,answer,body)=>{
  if(n>1){
   const id=calls[n-2]?.call_id
   const items=body.input.filter(i=>i.call_id===id)
   history.push(items.filter(i=>i.type==='custom_tool_call').map(i=>i.input))
   receipts.push(JSON.stringify(items.find(i=>i.type==='custom_tool_call_output')?.output??''))
  }
  return calls[n-1]?answer('',calls[n-1]):answer('DONE')
 })
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'dynamic-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'mesh.py'),'hello-orbit\n')
 const provider='fixture',bundle='dynamic-steps'
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(s=>s.provider===provider)
 f.api.localWorkspace({op:'save',folder,provider,bundle,mode:'auto',access:'exec',destination,
  expected_version:0,operation_id:randomUUID()})
 const {job}=f.api.projectIntent({bundle,task:'检查副本内的动态读写',timeout:90})
 const files=f.api.inputs(job),r=f.api.create(randomUUID(),job,provider,files)
 f.track(r.id)
 try{
  assert.equal(f.api.automaticExecution(r),true)
  for(const access of ['read','write']){
   const limited=f.api.projectIntent({bundle,task:job.task,access}).job
   assert.equal(f.api.automaticExecution({...r,job:limited}),false)
  }
  assert.equal(f.api.automaticExecution({...r,job:{...r.job,command_review:true}}),false)
  assert.equal(f.api.automaticExecution({...r,context:{}}),false)
  const full={read_file:true,list_files:true,write_file:true,run:'allow',web_search:false}
  assert.equal(f.api.dynamicExecution({...r,context:{}},full),true)
  assert.equal(f.api.dynamicExecution(r,{...full,run:'confirm'}),false)
  assert.equal(f.api.dynamicExecution(r,{...full,run:'off'}),false)
  assert.equal(f.api.dynamicExecution(r,{...full,write_file:false}),false)
  assert.equal(f.api.dynamicExecution({...r,job:{...r.job,workspace:'text'}},full),false)
  assert.equal(f.api.requestAutoStart(r,files),true)
  await until(()=>['answered','interrupted','failed'].includes(f.record().status),25000)
  const record=f.record()
  assert.equal(record.status,'answered')
  assert.equal(record.result.answer,'DONE')
  assert.equal(f.requests.length,3)
  assert.deepEqual(history,calls.map(c=>[c.input]))
  assert.doesNotMatch(JSON.stringify(receipts),/relay_step|ticket/)
  assert.match(receipts[0],/recovered/)
  assert.match(receipts[0],/isolated/)
  assert.match(receipts[0],/Run a command in the isolated workspace/)
  assert.match(receipts[0],/TOOLKEYS:true/)
  assert.doesNotMatch(receipts[0],/UNEXPECTED_TIMER/)
  assert.match(receipts[1],/SAVED:remembered/)
  assert.doesNotMatch(receipts[0],/UNEXPECTED_ACCESS/)
  assert.match(receipts[0],/HELLO-ORBIT/)
  assert.match(receipts[1],/\bpath\b|路径超出本次副本范围/)
  const evidence=record.result.evidence
  for(const state of ['started','finished']){
   assert.deepEqual(evidence.filter(e=>e.state===state).map(e=>e.tool).sort(),
    ['read_file','run','run','run','run','write_file'])
  }
  assert.equal(fs.readFileSync(path.join(f.work,'out.txt'),'utf8'),'HELLO-ORBIT')
  assert.equal(fs.existsSync(path.join(folder,'out.txt')),false)
  const {items}=await f.api.deskAction({action:'conversation',job_id:r.id})
  const tools=items.filter(i=>i.kind==='tool')
  assert.deepEqual(tools[0].preview.counts.map(x=>[x.name,x.count]),[
   ['mcp__box__read_file',2],['exec_command',3],['mcp__box__write_file',1]])
  assert.deepEqual(tools[0].preview.steps.map(x=>x.target).slice(-4),['mesh.py','out.txt','cat out.txt','cat out.txt'])
  assert.equal(tools[1].outcome.finished,1)
  assert.match(tools[1].preview.denied,/路径/)
  assert.deepEqual(f.errors,[])
 }catch(error){
  const d=f.record()
  t.diagnostic(JSON.stringify({receipts,status:d.status,error:d.error,activity:d.activity.slice(-8),errors:f.errors}))
  throw error
 }
})
