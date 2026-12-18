import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {ptyFixture,until} from './pty-fixture.mjs'

test('原生隔离 JavaScript 的独立命令可并发运行并按调用编号回收',{timeout:45000},async t=>{
 const input=`const start=Date.now();
 const results=await Promise.all([1.2,0.45].map((seconds,i)=>tools.exec_command({cmd:'printf "start %s %s\\n" "$$" "$(date +%s%N)" >> timing.txt; sleep '+seconds+'; printf "end %s %s\\n" "$$" "$(date +%s%N)" >> timing.txt; printf result'+i,yield_time_ms:3000})));
 text(JSON.stringify({elapsed:Date.now()-start,outputs:results.map(r=>r.output.trim().split('\\n').at(-1))}));`
 const call={type:'custom_tool_call',id:'ctc_'+randomUUID(),call_id:'call_'+randomUUID(),namespace:'functions',name:'exec',status:'completed',input}
 let receipt
 const f=await ptyFixture(t,false,async(n,answer,body)=>{
  if(n===1)return answer('',call)
  receipt=body.input.find(x=>x.call_id===call.call_id&&x.type==='custom_tool_call_output')?.output
  return answer('DONE')
 })
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'parallel-probe-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'readme.txt'),'sample')
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(s=>s.provider==='fixture')
 f.api.localWorkspace({op:'save',folder,provider:'fixture',bundle:'parallel-probe',mode:'auto',access:'exec',destination,expected_version:0,operation_id:randomUUID()})
 const {job}=f.api.projectIntent({bundle:'parallel-probe',task:'检查并发',timeout:90})
 const files=f.api.inputs(job),r=f.api.create(randomUUID(),job,'fixture',files)
 f.track(r.id)
 assert.equal(f.api.requestAutoStart(r,files),true)
 await until(()=>['answered','interrupted','failed'].includes(f.record().status),30000)
 assert.equal(f.record().status,'answered',JSON.stringify(f.record().activity))
 const text=JSON.stringify(receipt)
 assert.match(text,/result0.*result1/)
 assert.equal((text.match(/result[01]/g)||[]).length,2)
 const timing=new Map()
 for(const [kind,pid,value] of fs.readFileSync(path.join(f.work,'timing.txt'),'utf8').trim().split('\n').map(line=>line.split(' '))){
  const interval=timing.get(pid)??{};interval[kind]=BigInt(value);timing.set(pid,interval)
 }
 assert.equal(timing.size,2)
 const [one,two]=[...timing.values()]
 assert.ok(one.start<one.end&&two.start<two.end)
 const overlap=one.start<two.end&&two.start<one.end
 console.log('PARALLEL_RESEARCH_OVERLAP',overlap)
 console.log('PARALLEL_RESEARCH_INTERVALS_MS',Number((one.end-one.start)/1000000n),Number((two.end-two.start)/1000000n),Number((two.start-one.start)/1000000n))
 assert.equal(overlap,true,'Codex 原生调度与 Relay 桥接应允许两个独立命令重叠')
 assert.equal(f.record().result.evidence.filter(x=>x.tool==='run'&&x.state==='finished').length,2)
 console.log('PARALLEL_RESEARCH_RECEIPT',text)
})

test('只读 MCP 工具标记、并行授权及乱序回执可端到端对应',{timeout:45000},async t=>{
 const call={type:'custom_tool_call',id:'ctc_'+randomUUID(),call_id:'call_'+randomUUID(),namespace:'functions',name:'exec',status:'completed',
  input:`const values=await Promise.all([tools.mcp__box__read_file({path:'first.txt'}),tools.mcp__box__read_file({path:'second.txt'})]);text(JSON.stringify(values.map(v=>v.content[0].text)))`}
 let receipt,requestAt=0
 const instrument=source=>source.replace('                    r, meta = read_page(a)',[
  '                    probe=pathlib.Path(root, a[\'path\'] + \'.started\')',
  '                    probe.write_text(str(time.monotonic_ns()))',
  "                    time.sleep(1.2 if a['path']=='first.txt' else 0.45)",
  '                    pathlib.Path(root, a[\'path\'] + \'.ended\').write_text(str(time.monotonic_ns()))',
  '                    r, meta = read_page(a)'
 ].join('\n'))
 const f=await ptyFixture(t,false,async(n,answer,body)=>{
  if(n===1){requestAt=Date.now();return answer('',call)}
  receipt=body.input.find(x=>x.call_id===call.call_id&&x.type==='custom_tool_call_output')?.output
  return answer('DONE')
 },[],1,undefined,{'bridge.py':instrument})
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'readonly-parallel-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'first.txt'),'first-data')
 fs.writeFileSync(path.join(folder,'second.txt'),'second-data')
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(s=>s.provider==='fixture')
 f.api.localWorkspace({op:'save',folder,provider:'fixture',bundle:'readonly-parallel',mode:'auto',access:'exec',destination,
  expected_version:0,operation_id:randomUUID()})
 const {job}=f.api.projectIntent({bundle:'readonly-parallel',task:'并行读取两个文件',timeout:90})
 const files=f.api.inputs(job),r=f.api.create(randomUUID(),job,'fixture',files)
 f.track(r.id)
 assert.equal(f.api.requestAutoStart(r,files),true)
 await until(()=>['answered','interrupted','failed'].includes(f.record().status),30000)
 assert.equal(f.record().status,'answered',JSON.stringify({activity:f.record().activity,error:f.record().error}))
 assert.match(JSON.stringify(receipt),/first-data.*second-data/)
 const start1=BigInt(fs.readFileSync(path.join(f.work,'first.txt.started'),'utf8'))
 const end1=BigInt(fs.readFileSync(path.join(f.work,'first.txt.ended'),'utf8'))
 const start2=BigInt(fs.readFileSync(path.join(f.work,'second.txt.started'),'utf8'))
 const end2=BigInt(fs.readFileSync(path.join(f.work,'second.txt.ended'),'utf8'))
 assert.ok(start1<end1&&start2<end2)
 assert.ok(start1<end2&&start2<end1,'只读 MCP 请求必须在服务器处理阶段重叠')
 assert.ok(end2<end1,'第二次读取应先完成')
 assert.equal(f.record().result.evidence.filter(x=>x.tool==='read_file'&&x.state==='finished').length,2)
 console.log('READONLY_MCP_PARALLEL_MS',Number((end1-start1)/1000000n),Number((end2-start2)/1000000n),Number((start2-start1)/1000000n),Date.now()-requestAt)
})

test('批量读取跨过并发上限，按序写同一文件，支持原生看图返回格式',{timeout:35000},async t=>{
 const call={type:'custom_tool_call',id:'ctc_'+randomUUID(),call_id:'call_'+randomUUID(),namespace:'functions',name:'exec',status:'completed',
  input:`const values=await Promise.all(Array.from({length:10},(_,i)=>tools.mcp__box__read_file({path:"sample"+i+".txt"})));
  text("BATCH:"+values.map(r=>JSON.parse(r.content[0].text)).join(","));
  const out=await Promise.all([tools.mcp__box__write_file({path:"ordered.txt",text:"first"}),
    tools.mcp__box__write_file({path:"ordered.txt",text:"last"}),tools.mcp__box__read_file({path:"ordered.txt"})]);
  text("ORDER:"+JSON.parse(out.at(-1).content[0].text));
  const preview=await tools.view_image({path:"preview.png"});
  text("IMAGE:"+preview.image_url.startsWith("data:image/png;base64,"));`}
 let receipt
 const f=await ptyFixture(t,false,async(n,answer,body)=>{
  if(n===1)return answer('',call)
  receipt=body.input.find(x=>x.call_id===call.call_id&&x.type==='custom_tool_call_output')?.output
  return answer('DONE')
 })
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'batch-tools-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 for(let i=0;i<10;i++)fs.writeFileSync(path.join(folder,'sample'+i+'.txt'),String(i))
 fs.writeFileSync(path.join(folder,'preview.png'),Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64'))
 const {destination}=f.api.localWorkspace({op:'list'}).sites.find(s=>s.provider==='fixture')
 f.api.localWorkspace({op:'save',folder,provider:'fixture',bundle:'batch-tools',mode:'auto',access:'exec',destination,
  expected_version:0,operation_id:randomUUID()})
 const {job}=f.api.projectIntent({bundle:'batch-tools',task:'批量读取和顺序写入',timeout:90})
 const files=f.api.inputs(job),r=f.api.create(randomUUID(),job,'fixture',files)
 f.track(r.id)
 assert.equal(f.api.requestAutoStart(r,files),true)
 await until(()=>['answered','interrupted','failed'].includes(f.record().status),25000)
 const record=f.record()
 assert.equal(record.status,'answered',JSON.stringify(record.activity))
 assert.match(JSON.stringify(receipt),/BATCH:0,1,2,3,4,5,6,7,8,9.*ORDER:last.*IMAGE:true/)
 // result.evidence contains only the last 15 events (including starts).
 const {items}=await f.api.deskAction({action:'conversation',job_id:r.id})
 const {outcome}=items.find(i=>i.kind==='tool')
 assert.equal(outcome.started,14)
 assert.equal(outcome.finished,14)
 assert.equal(outcome.failed??0,0)
 assert.equal(fs.readFileSync(path.join(f.work,'ordered.txt'),'utf8'),'last')
 assert.equal(fs.existsSync(path.join(folder,'ordered.txt')),false)
 assert.equal(record.context.toolRuntime.parallelSteps,true)
})
