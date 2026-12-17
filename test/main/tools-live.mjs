// Real pinned CLI, PTY, MCP bridge, shell and SQLite. Only the provider and WSL launcher are substituted.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import fs from 'node:fs'
import path from 'node:path'
import {load,eventFrames,message,syntheticCall} from '../demo/official-cli.mjs'
const digest=b=>createHash('sha256').update(b).digest('hex')
const source='PUBLIC-SAMPLE.md',target='verified.txt'
const prompt='请在副本内读取 PUBLIC-SAMPLE.md，再写入临时文件，使用 Python 回读。'
const plan=Buffer.from('# Sample task\nRead this fixture and verify the output.\n')
const sample=Buffer.from(digest(plan)+'\n')
const fn=(name,args,namespace)=>({type:'function_call',id:'fc_'+randomUUID(),call_id:'call_'+randomUUID(),name,namespace,
 status:'completed',arguments:JSON.stringify(args)})
const flat=fn('mcp__box__read_file',{path:source})
const write=fn('write_file',{path:target,text:sample.toString()},'mcp__box')
const run=syntheticCall('run',{command:'python3 -c "from pathlib import Path; print(Path(\'verified.txt\').read_text().strip())"',seconds:12})
const stage=async(t,next,{view=true,job={},count=182,bundle,resources}={})=>{
 const cleanup=[]
 const h=await load({after:f=>cleanup.push(f)},'box-tools',async(body,n,work)=>eventFrames(await next(body,n,work),body.model))
 const {api}=h
 if(resources)await api.deskAction({action:'local_sandbox',op:'save',operation_id:randomUUID(),confirmed:true,expected_version:0,...resources})
 const task=api.jobInput.parse({classification:'approved-copy',provider:'xingchi',approved_providers:['xingchi'],
  task:prompt,role:'general',effort:'xhigh',model:'gpt-6.3-astra',workspace:'isolated-copy',tools:['filesystem','shell'],
  network:'disabled',timeout:75,...job})
 const files=bundle?bundle(api,task):new Map([[source,plan]])
 if(!bundle)for(let i=1;i<count;i++)files.set('sample/row-'+i+'.md',Buffer.from('public '+i))
 const r=api.create(randomUUID(),task,'xingchi',files)
 const id=r.id,desk=new api.DeskSession(id,r.revision)
 let ended=false
 const running=api.attend(id,view?desk:undefined).finally(()=>{ended=true})
 const read=()=>api.read(id)
 const wait=async(check)=>{
  for(let i=0;i<270;i++){
   const now=read()
   if(check(now))return now
   if(ended||now.status==='failed')break
   await delay(65)
  }
  const last=read()
  throw Error(JSON.stringify([last.status,last.error,last.activity.slice(-5),last.context.permissionNotice]))
 }
 t.after(async()=>{try{if(!ended)api.requestStop(id,'cancel');await running}finally{for(const f of cleanup)await f()}})
 const finish=async(expected='completed')=>{api.requestStop(id,'finish');await running;assert.equal(read().status,expected)}
 return {...h,id,desk,read,wait,finish}
}

test('182 个副本，exec 断网，xhigh，真实 CLI 通过 box 读、写和 Python 回读',{timeout:39000},async t=>{
 const calls=[flat,write,run]
 const h=await stage(t,(body,n)=>{
  if(n===1){
   const outline=t=>[t.type,t.name,t.namespace,t.tools?.map(outline)]
   const inventory=[...(body.tools??[]),...body.input.filter(t=>t.type==='additional_tools').flatMap(t=>t.tools)]
   console.log('声明位置',body.tools?.length,body.input.filter(x=>x.type==='additional_tools').map(x=>x.tools.length),'实际声明',JSON.stringify(inventory.map(outline)), 'box 方法', [...new Set(JSON.stringify(body).match(/mcp__box__\w+/g))])
  }
  return calls[n-1]??message('DONE')
 })
 const r=await h.wait(r=>r.status==='answered'||r.status==='interrupted')
 console.log('状态',r.status,'拒绝',r.context.permissionNotice,'执行数',r.timing?.tools)
 assert.equal(r.status,'answered')
 const facts=r.result.evidence.filter(x=>x.state==='finished')
 assert.deepEqual(facts.map(x=>x.tool),['read_file','write_file','run'])
 assert.equal(facts[0].result_sha256,digest(JSON.stringify(plan.toString())))
 assert.equal(facts[2].code,0)
 assert.equal(facts[2].stdout.trim(),digest(plan))
 assert.equal(digest(fs.readFileSync(path.join(h.work,target))),digest(sample))
 assert.equal(digest(fs.readFileSync(path.join(r.result.folder,'files',target))),digest(sample))
 for(const [i,call] of calls.entries()){
  assert.ok(h.requests[i+1].input.some(x=>x.type?.endsWith('_call_output')&&x.call_id===call.call_id))
 }
 console.log('执行回执',facts.map(({tool,result_sha256,code})=>({tool,result_sha256,code})), 'input SHA-256',digest(plan),'artifact SHA-256',digest(sample))
 await h.finish()
})

const get=h=>h.api.deskAction({action:'local_task_tools',op:'get',job_id:h.id})
const mutation=(h,now,op,extra={})=>({action:'local_task_tools',job_id:h.id,op,operation_id:randomUUID(),
 expected_version:now.event,policy_version:now.version,revision:now.revision,confirmed:true,...extra})
const change=async(h,fields={},extra={})=>{
 const now=await get(h)
 const q=mutation(h,now,'set',{choice:{...now.requested,...fields},...extra})
 return h.api.deskAction(q)
}
const send=(h,text)=>h.desk.deliver({operation_id:randomUUID(),text,expected_version:h.read().event})
const answered=n=>r=>r.status==='answered'&&r.reply===n
const toolOutput=(body,request)=>JSON.stringify(body?.input.find(x=>x.type?.endsWith('_call_output')&&x.call_id===request?.call_id)?.output??'')
const assertDisabled=(r,body,request)=>{
 const result=toolOutput(body,request)
 assert.match(result,/operation_denied/)
 assert.match(result,/disabled/)
 assert.equal(r.context.lastToolDenial?.reason,'disabled')
 assert.equal(r.context.lastToolDenial.executed,false)
 assert.ok(!r.context.awaitingInput)
}

test('官方 CLI 原生 exec_command → write_stdin → apply_patch → 回收副本',{timeout:32000},async t=>{
 const call=(name,args)=>({type:'custom_tool_call',namespace:'functions',name:'exec',status:'completed',
  id:'ctc_'+randomUUID(),call_id:'call_'+randomUUID(),input:'text(await tools.'+name+'('+JSON.stringify(args)+'))'})
 const receipt=(body,request)=>{
  const found=body?.input.find(x=>x.type==='custom_tool_call_output'&&x.call_id===request?.call_id)?.output
  return Array.isArray(found)?found.map(p=>p.text).join('\n'):found??''
 }
 const start=call('exec_command',{tty:true,yield_time_ms:300,
  cmd:`printf 'NATIVE_READY\\n'; test -t 0 && test -t 1 && IFS= read -r -t 10 line && printf 'NATIVE_DONE:%s\\n' "$line" > ${target} && cat ${target}`})
 const edit=call('apply_patch',`*** Begin Patch
*** Update File: ${source}
@@
 # Sample task
-Read this fixture and verify the output.
+Changed by apply_patch.
*** End Patch
`)
 let input
 const h=await stage(t,(body,n)=>{
  if(n===1)return start
  if(n===2){
   // The fake provider must use the live CLI's ID, never a fixture ID.
   const session=/(?:session_id["\\]*\s*:\s*|session ID\s+)(\d+)/i.exec(receipt(body,start))
   if(!session)return message('NO_SESSION')
   input=call('write_stdin',{session_id:Number(session[1]),chars:'hello-42\n',yield_time_ms:1000})
   return input
  }
  if(n===3)return edit
  return message('DONE')
 },{count:1})
 const r=await h.wait(r=>answered(1)(r)||r.status==='interrupted')
 const receipts=[start,input,edit].map((c,i)=>receipt(h.requests[i+1],c))
 const detail=JSON.stringify([r.activity.slice(-5),r.context.permissionNotice,r.error,receipts])
 assert.equal(r.status,'answered',detail)
 assert.equal(r.context.toolRuntime.nativeExec,true,detail)
 assert.match(receipts[0],/NATIVE_READY/,detail)
 assert.match(receipts[1],/NATIVE_DONE:hello-42/,detail)
 assert.ok(receipts[2],detail)
 assert.equal(r.result.answer,'DONE',detail)
 assert.equal(h.requests.length,4)
 const expected=[[target,'NATIVE_DONE:hello-42\n'],[source,'# Sample task\nChanged by apply_patch.\n']]
 for(const [name,text] of expected){
  assert.equal(fs.readFileSync(path.join(h.work,name),'utf8'),text,detail)
  assert.equal(fs.readFileSync(path.join(r.result.folder,'files',name),'utf8'),text,detail)
 }
 const patch=fs.readFileSync(path.join(r.result.folder,'changes.patch'),'utf8')
 assert.match(patch,/\+Changed by apply_patch\./)
 assert.equal(digest(patch),r.result.patch_sha256)
 const finished=r.result.evidence.filter(e=>e.state==='finished')
 assert.deepEqual(finished.map(e=>e.tool),['run','apply_patch'],detail)
 assert.equal(finished[0].code,0,detail)
 await h.finish()
})

test('官方 CLI 缺少 namespace 的 exec → wait → apply_patch 保留真实调用和授权',{timeout:23000},async t=>{
 const custom=(name,input)=>({type:'custom_tool_call',name,input,status:'completed',
  id:'ctc_'+randomUUID(),call_id:'call_'+randomUUID()})
 const cmd='sleep 1 && printf "CLI_WAIT_%d" 42'
 const start=custom('exec','// @exec: {"yield_time_ms": 100}\ntext(await tools.exec_command('+JSON.stringify({cmd,yield_time_ms:3000})+'))')
 const edit=custom('apply_patch','*** Begin Patch\n*** Add File: '+target+'\n+WAIT_OK\n*** End Patch\n')
 let wait
 const h=await stage(t,(body,n)=>{
  if(n===1)return start
  if(n===2){
   const cell=/cell ID\s+([\w-]+)/i.exec(toolOutput(body,start))
   if(!cell)return message('NO_CELL')
   wait=fn('wait',{cell_id:cell[1],yield_time_ms:5000})
   return wait
  }
  if(n===3)return edit
  return message('DONE')
 },{count:1})
 const r=await h.wait(r=>answered(1)(r)||r.status==='interrupted')
 const receipts=[start,wait,edit].map((c,i)=>toolOutput(h.requests[i+1],c))
 const detail=JSON.stringify([r.activity.slice(-5),r.context.permissionNotice,r.error,receipts])
 assert.equal(r.status,'answered',detail)
 assert.ok(wait,detail)
 assert.match(receipts[1],/CLI_WAIT_42/,detail)
 assert.equal(r.result.answer,'DONE',detail)
 assert.equal(h.requests.length,4,detail)
 assert.equal(r.context.lastToolDenial,undefined,detail)
 for(const body of h.requests){
  const extra=body.input.filter(x=>x.role==='developer'&&x.type==='additional_tools').flatMap(x=>x.tools??[])
  const declared=JSON.stringify([...(body.tools??[]),...extra])
  assert.doesNotMatch(declared,/"name":"view_image"/,'The CLI must not expose its unrestricted image reader')
 }
 const finished=r.result.evidence.filter(e=>e.state==='finished')
 assert.deepEqual(finished.map(e=>e.tool),['run','apply_patch'],detail)
 assert.equal(finished[0].native,true,detail)
 assert.equal(finished[0].code,0,detail)
 assert.equal(finished[0].arguments_sha256,digest(JSON.stringify({command:cmd,seconds:0})),detail)
 assert.equal(fs.readFileSync(path.join(r.result.folder,'files',target),'utf8'),'WAIT_OK\n')
 await h.finish()
})

test('原生命令直接调用可在子目录执行，关闭命令后返回拒绝回执，读取缺失文件后仍能答复',{timeout:20000},async t=>{
 const run=fn('exec_command',{cmd:"printf '%s' 'native-ok' > proof.txt",workdir:'/work/sample'})
 const denied=fn('exec_command',{cmd:'touch forbidden.txt'})
 const missing=syntheticCall('read_file',{path:'sample/missing-program.py'})
 const calls=[run,message('DONE'),denied,missing]
 const h=await stage(t,(_,n)=>calls[n-1]??message('CONTINUED'),{count:2})
 const r=await h.wait(answered(1))
 const receipt=r.result.evidence.find(e=>e.state==='finished')
 assert.equal(receipt?.native,true)
 assert.equal(receipt.cwd,'sample')
 assert.equal(r.result.verified_exit_zero,true)
 assert.equal(fs.readFileSync(path.join(r.result.folder,'files/sample/proof.txt'),'utf8'),'native-ok')
 assert.equal((await get(h)).native_exec,true)
 assert.equal((await change(h,{run:'off'})).tools.native_exec,false)
 send(h,'Check permission')
 const after=await h.wait(r=>answered(2)(r)||r.status==='interrupted')
 assert.equal(after.status,'answered',JSON.stringify([after.error,after.context.permissionNotice,after.activity.slice(-5)]))
 assert.equal(after.result.answer,'CONTINUED')
 assert.equal(after.generation,r.generation)
 assert.equal(h.requests.length,5)
 assertDisabled(after,h.requests[3],denied)
 assert.match(toolOutput(h.requests[4],missing),/not_found/)
 assert.equal(fs.existsSync(path.join(h.work,'forbidden.txt')),false)
 await h.finish()
})

test('原生 box 请求只有项目编号时，CLI 将读取回执关联到该编号',{timeout:25000},async t=>{
 const call={id:'mcp_'+randomUUID(),type:'mcp_call',name:'read_file',server_label:'box',
  arguments:JSON.stringify({path:source}),status:'completed',output:null,error:null}
 const h=await stage(t,(_,n)=>n===1?call:message('MCP_OK'),{count:1})
 const r=await h.wait(answered(1))
 assert.equal(r.result.evidence.filter(e=>e.tool==='read_file'&&e.state==='finished').length,1)
 assert.ok(h.requests[1].input.some(x=>x.type?.endsWith('_call_output')&&x.call_id===call.id))
 await h.finish()
})

test('原会话热撤写联动 Shell、冲突与幂等，拒绝后原地恢复，切换逐条审批和回退',{timeout:65000},async t=>{
 let step=0
 const blocked=fn('write_file',{path:target,text:sample.toString()},'mcp__box')
 const h=await stage(t,(body,n)=>{
  if(step===0&&n===1)return flat
  if(step===1){step=0;return blocked}
  if(step===2){step=3;return write}
  if(step===4){step=5;return syntheticCall('run',{argv:['python3','-c','print(42)'],seconds:5})}
  return message('READY_'+n)
 },{count:3})
 const first=await h.wait(answered(1))
 const before=await get(h)
 assert.equal(before.effective.run,'allow')
 assert.equal(before.files.length,3)
 assert.equal(before.terminal,'desk')
 assert.equal(first.result.evidence.filter(e=>e.state==='finished'&&e.tool==='read_file').length,1)
 const q=mutation(h,before,'set',{choice:{...before.requested,write_file:false},confirmed:false,save_default:true,default_version:0})
 const changed=await h.api.deskAction(q),replay=await h.api.deskAction(q)
 assert.equal(changed.version,replay.version)
 assert.equal(replay.tools.effective.run,'off')
 assert.equal(replay.tools.defaults.choice.write_file,false)
 await assert.rejects(h.api.deskAction({...q,operation_id:randomUUID()}),/版本/)
 await assert.rejects(change(h,before.requested,{confirmed:false}),/确认/)
 step=1
 const receipt=send(h,'尝试写入新文件')
 const refused=await h.wait(answered(2))
 assertDisabled(refused,h.requests.at(-1),blocked)
 assert.equal(h.api.messageReceipt(h.id,receipt.operation_id).delivered,true)
 assert.equal(fs.existsSync(path.join(h.work,target)),false)
 await change(h,(await get(h)).previous)
 assert.equal((await get(h)).effective.run,'allow')
 step=2
 send(h,'继续尚未执行的写入')
 const r=await h.wait(answered(3))
 assert.equal(r.generation,first.generation)
 assert.equal(digest(fs.readFileSync(path.join(h.work,target))),digest(sample))
 assert.equal(digest(fs.readFileSync(path.join(h.work,source))),digest(plan))
 assert.equal(r.result.evidence.filter(x=>x.tool==='write_file'&&x.state==='finished').length,1)
 await change(h,{run:'confirm'})
 const waiting=await get(h)
 assert.equal(waiting.effective.run,'off')
 assert.ok(waiting.pending.includes('run'))
 const enq=randomUUID()
 h.api.enqueue(h.id,'排队保留的事项',enq,h.read().event)
 const request=mutation(h,await get(h),'reload')
 await h.api.deskAction(request)
 await h.api.deskAction(request)
 const loaded=await h.wait(r=>answered(4)(r)||r.context.toolRuntime?.reload?.state==='failed')
 assert.equal(loaded.context.toolRuntime.reload.state,'applied',JSON.stringify(loaded.context.toolRuntime.reload))
 assert.equal(loaded.generation,1)
 assert.equal((await get(h)).effective.run,'confirm')
 assert.equal(h.api.messageReceipt(h.id,enq).delivered,false)
 assert.equal(h.api.messages(h.id).length,1)
 assert.equal(digest(fs.readFileSync(path.join(h.work,target))),digest(sample))
 const head=h.api.messages(h.id)[0]
 step=4
 h.desk.deliver({operation_id:randomUUID(),messageId:head.id,text:head.message,expected_version:h.read().event})
 const asking=await h.wait(r=>r.context.approval)
 assert.equal(asking.context.approval.kind,'command')
 await change(h,{write_file:false})
 const denied=await h.wait(answered(5))
 assert.equal(denied.result.evidence.some(x=>x.tool==='run'),false)
 assert.equal(h.api.messageReceipt(h.id,enq).delivered,true)
 await change(h,before.requested)
 await h.api.deskAction(mutation(h,await get(h),'reload'))
 const back=await h.wait(answered(6))
 assert.equal(back.generation,2)
 assert.equal((await get(h)).effective.run,'allow')
 assert.equal(digest(fs.readFileSync(path.join(h.work,target))),digest(sample))
 await h.finish()
})

test('逐条命令审批超时默认拒绝，原 CLI 继续下一次读取',{timeout:30000},async t=>{
 const h=await stage(t,(_,n)=>n===2?syntheticCall('run',{argv:['touch','never-created'],seconds:5}):
  n===3?flat:message('TIMEOUT_OK'),{count:1,job:{command_review:true}})
 await h.wait(answered(1))
 await change(h,{run:'confirm'},{review_seconds:1})
 send(h,'提交需要核对的命令')
 await h.wait(r=>r.context.approval)
 const after=await h.wait(answered(2))
 assert.ok(!after.context.approval)
 assert.equal(fs.existsSync(path.join(h.work,'never-created')),false)
 assert.match(JSON.stringify(h.requests[2].input),/approval_timeout/)
 assert.deepEqual(after.result.evidence.map(x=>x.tool),['read_file','read_file'])
 await h.finish()
})

test('撤权不擅自杀掉运行中的命令，本人只中断所选命令，原终端继续',{timeout:30000},async t=>{
 const h=await stage(t,(_,n)=>n===1?syntheticCall('run',{command:'sleep 12 && touch should-not-exist',seconds:15}):
  n===2?flat:message('INTERRUPT_OK'),{count:1})
 await h.wait(r=>r.context.toolRuntime?.running)
 const active=await get(h)
 assert.ok(active.execution_id)
 const revoked=(await change(h,{write_file:false})).tools
 assert.equal(revoked.execution_id,active.execution_id)
 assert.equal(revoked.effective.run,'off')
 await h.api.deskAction(mutation(h,revoked,'interrupt',{execution_id:active.execution_id}))
 const result=(await h.wait(answered(1))).result
 assert.equal(result.evidence.find(e=>e.tool==='run'&&e.state==='finished')?.interrupted,true)
 assert.ok(result.evidence.find(e=>e.tool==='read_file'&&e.state==='finished'))
 assert.equal(fs.existsSync(path.join(h.work,'should-not-exist')),false)
 await h.finish()
})

test('材料包过滤后才交付，真实 CLI 在 exec 工作区只能列出和读取未排除的文件',{timeout:30000},async t=>{
 const probe=syntheticCall('run',{command:"python3 -c \"from pathlib import Path; print(sorted(str(p) for p in Path('.').rglob('*') if p.is_file()))\"",seconds:8})
 const h=await stage(t,(_,n)=>n===1?probe:n===2?syntheticCall('read_file',{path:'sub/open.txt'}):message('OK'),{
  job:{bundle:'project'},bundle:(api,task)=>{
   const root=path.join(api.state,'inbox','project')
   for(const [name,val] of Object.entries({
    '.gitignore':'/internal/\n*.txt\n!public.txt\n*.log\n','.relayignore':'never.csv\n',
    'sub/.gitignore':'!open.txt\n','internal/.gitignore':'!blocked.md',
    'public.txt':'first','sub/open.txt':'second','sub/other.txt':'blocked',
    'never.csv':'blocked','internal/blocked.md':'blocked','.env':'blocked'})){
    const file=path.join(root,name)
    fs.mkdirSync(path.dirname(file),{recursive:true})
    fs.writeFileSync(file,val)
   }
   for(let i=0;i<501;i++)fs.writeFileSync(path.join(root,i+'.log'),'ignored')
   const raw=api.inputs(task)
   assert.deepEqual([...raw.keys()].sort(),['public.txt','sub/open.txt'])
   for(const name of ['sub/other.txt','never.csv','internal/blocked.md','.gitignore'])
    assert.throws(()=>api.inputs({...task,selected_files:[{file:name}]}),/忽略/)
   const selected=api.inputs({...task,selected_files:[{file:'sub/open.txt'}]})
   assert.deepEqual([...selected.keys()],['sub/open.txt'])
   return raw
  }})
 const result=(await h.wait(answered(1))).result
 const receipts=result.evidence.filter(e=>e.state==='finished')
 assert.equal(receipts[0].code,0)
 assert.equal(receipts[0].stdout.trim(),"['public.txt', 'sub/open.txt']")
 assert.equal(receipts[1].result_sha256,digest(JSON.stringify('second')))
 assert.doesNotMatch(JSON.stringify(h.requests),/internal\/blocked|never\.csv|sub\/other\.txt/)
 console.log('实跑工作区',receipts[0].stdout.trim(),'退出码',receipts[0].code)
 await h.finish()
})

test('官方 CLI 在大于 100 KiB 的代码副本分页、精确编辑、按目录执行并回收补丁',{timeout:45000},async t=>{
 const filename='src/sample.py'
 const content='# generated fixture line for read paging\n'.repeat(2900)+
  'port = "http://127.0.0.1:3000/api/health"\npassword = ""  # password = [redacted]\npk_sort_order = 21\nanswer = 40\nassert answer == pk_sort_order * 2\nprint("EDIT_OK", answer, port)\n'
 const size=Buffer.byteLength(content)
 assert.ok(size>100*1024&&size<140*1024)
 const calls=[
  fn('mcp__box__list_files',{path:'src/'}),
  fn('read_file',{path:filename,start_line:2901,end_line:2906},'box'),
  syntheticCall('edit_file',{path:filename,old_text:'answer = 40',new_text:'answer = 42'}),
  fn('run',{command:'python3 sample.py',cwd:'./src',timeout:9},'mcp__box')
 ]
 const h=await stage(t,(_,n)=>calls[n-1]??message('CHECKED'),{
  job:{bundle:'project'},bundle:(api,task)=>{
   const root=path.join(api.state,'inbox','project')
   fs.mkdirSync(path.join(root,'src'),{recursive:true})
   fs.writeFileSync(path.join(root,filename),content)
   fs.writeFileSync(path.join(root,'other.md'),'not in src')
   return api.inputs(task)
  }})
 const r=await h.wait(answered(1))
 const receipts=r.result.evidence.filter(e=>e.state==='finished')
 assert.deepEqual(receipts.map(x=>x.tool),['list_files','read_file','edit_file','run'])
 assert.equal(receipts[0].result_sha256,digest('[["src/sample.py", '+size+']]'))
 assert.equal(receipts[1].result_sha256,digest(JSON.stringify(content.split('\n').slice(2900).join('\n'))))
 assert.equal(receipts[3].code,0)
 assert.equal(receipts[3].cwd,'src')
 assert.ok(receipts[3].stdout.includes('EDIT_OK 42'))
 assert.match(JSON.stringify(h.requests),/EDIT_OK 42 http:\/\/127\.0\.0\.1:3000\/api\/health/)
 assert.ok(!JSON.stringify(h.requests).includes('本机未外发此项工具结果'))
 assert.equal(fs.readFileSync(path.join(h.api.state,'inbox','project',filename),'utf8'),content)
 assert.equal(fs.readFileSync(path.join(r.result.folder,'files',filename),'utf8'),content.replace('answer = 40','answer = 42'))
 const patch=fs.readFileSync(path.join(r.result.folder,'changes.patch'),'utf8')
 assert.match(patch,/-answer = 40\n\+answer = 42/)
 assert.equal(digest(patch),r.result.patch_sha256)
 assert.equal((await get(h)).enabled.includes('edit_file'),true)
 assert.equal((await change(h,{read_file:false})).tools.enabled.includes('edit_file'),false)
 console.log('大文件',size,'字节，测试',receipts[3].stdout.trim(),'补丁 SHA-256',r.result.patch_sha256)
 await h.finish()
})

test('本人选择本单前缀，后续同类命令自动执行，其他命令仍待核对，规则不发往站点',{timeout:36000},async t=>{
 const args=[['touch','first.txt'],['touch','second.txt'],['ls','-1']]
 const h=await stage(t,(_,n)=>n>args.length?message('RULE_OK'):syntheticCall('run',{argv:args[n-1],seconds:5}),{count:1,job:{command_review:true}})
 const choose=(r,allow,prefix_length)=>{
  const {execution_id,digest}=r.context.approval
  return h.api.reviewCommand({job_id:h.id,operation_id:randomUUID(),expected_version:r.event,execution_id,digest,allow,prefix_length})
 }
 const first=await h.wait(r=>r.context.approval)
 assert.equal(first.context.approval.matched,false)
 assert.throws(()=>choose(first,false,1))
 assert.throws(()=>choose(first,true,3))
 assert.equal(choose(first,true,1).prefix_length,1)
 const last=await h.wait(r=>r.context.approval&&r.context.approval.digest!==first.context.approval.digest)
 assert.deepEqual(last.context.approval.argv,args[2])
 assert.ok(fs.existsSync(path.join(h.work,'second.txt')))
 assert.match(last.context.commandRules,/prefix_rule\(pattern=\["touch"\]/)
 choose(last,false)
 await h.wait(answered(1))
 assert.doesNotMatch(JSON.stringify(h.requests.map(r=>r.input.filter(v=>v.type?.endsWith('_call_output')))),/prefix_rule/)
 await h.finish()
})

test('读写副本预声明不等于执行授权，批准后原 CLI 运行命令，无需重建或压缩',{timeout:32000},async t=>{
 const denied=syntheticCall('run',{command:'touch forbidden.txt'})
 const calls=[write,message('READY'),denied,message('NO_ACCESS'),run]
 const h=await stage(t,(_,n)=>calls[n-1]??message('HOT_RUN_OK'),{count:1,job:{tools:['filesystem'],file_access:'write'}})
 const before=await h.wait(answered(1))
 const policy=await get(h)
 assert.equal(policy.effective.run,'off')
 assert.ok(policy.declared.includes('run'))
 assert.ok(!policy.enabled.includes('run'))
 const generation=before.generation
 send(h,'请求运行核对')
 const refused=await h.wait(answered(2))
 assertDisabled(refused,h.requests.at(-1),denied)
 assert.equal(fs.existsSync(path.join(h.work,'forbidden.txt')),false)
 await assert.rejects(change(h,{run:'allow'},{confirmed:false}),/确认/)
 const approved=(await change(h,{run:'allow'})).tools
 assert.equal(approved.effective.run,'allow')
 assert.deepEqual(approved.pending,[])
 send(h,'按当前权限核对')
 const after=await h.wait(r=>r.result?.answer==='HOT_RUN_OK')
 assert.equal(after.generation,generation)
 const actions=after.result.evidence.filter(x=>x.tool==='run'&&x.state==='finished')
 assert.equal(actions.length,1)
 assert.equal(actions[0].code,0)
 assert.equal(actions[0].stdout.trim(),sample.toString().trim())
 assert.equal((await change(h,{run:'off'})).tools.effective.run,'off')
 await h.finish()
})

test('真实 CLI 按顺序运行常量数组循环，得到两个文件各自的回执',{timeout:30000},async t=>{
 const group={...syntheticCall('list_files',{}),input:"const base='sample/';for(const leaf of ['row-1.md','row-2.md']){const path=base+leaf;text(await tools.mcp__box__read_file({path}))}"}
 const h=await stage(t,(_,n)=>n===1?group:message('GROUP_OK'),{count:3})
 const r=await h.wait(answered(1))
 const receipts=r.result.evidence.filter(x=>x.state==='finished')
 assert.deepEqual(receipts.map(x=>x.tool),['read_file','read_file'])
 assert.deepEqual(receipts.map(x=>x.result_sha256),[1,2].map(n=>digest(JSON.stringify('public '+n))))
 await h.finish()
})

test('官方 CLI 使用已保存资源档位，命令运行 HTTP 回环测试，保存新设置不影响原会话',{timeout:35000},async t=>{
 const code=`from http.server import BaseHTTPRequestHandler, HTTPServer
from http.client import HTTPConnection
from threading import Thread
class Echo(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        self.send_response(200 if self.path == "/api/health" else 404)
        self.end_headers()
        self.wfile.write(b"healthy")
with HTTPServer(("127.0.0.1",0),Echo) as http:
    thread=Thread(target=http.handle_request,daemon=True)
    thread.start()
    c=HTTPConnection("127.0.0.1",http.server_port,timeout=2)
    c.request("GET","/api/health")
    response=c.getresponse()
    assert response.status==200 and response.read()==b"healthy"
    thread.join(2)
    print("LOOPBACK_OK")
`
 const calls=[syntheticCall('write_file',{path:'check_http.py',text:code}),
   syntheticCall('run',{command:'python3 check_http.py',timeout:10})]
 const h=await stage(t,(_,n)=>calls[n-1]??message('done'),{count:1,resources:{memory_gib:4,loopback:true}})
 const r=await h.wait(answered(1))
 const receipts=r.result.evidence.filter(x=>x.state==='finished')
 assert.deepEqual(receipts.map(x=>x.tool),['write_file','run'])
 assert.equal(receipts[1].code,0,JSON.stringify(receipts[1]))
 assert.equal(receipts[1].stdout.trim(),'LOOPBACK_OK')
 assert.match(JSON.stringify(h.requests.at(-1)),/LOOPBACK_OK/)
 const q={action:'local_sandbox',op:'save',expected_version:1,memory_gib:8,loopback:false,operation_id:randomUUID(),confirmed:true}
 const update=await h.api.deskAction(q)
 assert.deepEqual(update,{version:2,memory_gib:8,loopback:false,nofile:4096,tasks_max:512})
 assert.deepEqual(await h.api.deskAction(q),update)
 await assert.rejects(async()=>h.api.deskAction({...q,operation_id:randomUUID()}),/配置已变化/)
 const live=await get(h)
 assert.equal(live.loopback,true)
 assert.equal(live.memory_gib,4)
 await h.finish()
})

test('官方 CLI 的长时 box.run 返回 cell ID 后可续等，普通输出不触发工具故障',{timeout:21000},async t=>{
 const cmd='printf x >> once.txt; sleep 1.7; printf "product not found, 未启动 / failed to spawn in sample"'
 const start=syntheticCall('run',{command:cmd,seconds:6})
 start.input='// @exec: {"yield_time_ms":450}\n'+start.input
 let wait
 const h=await stage(t,(body,n)=>{
  if(n===1)return start
  if(n===2){
   const cell=/cell ID\s+([\w.-]+)/i.exec(toolOutput(body,start))
   if(!cell)return message('NO_CELL')
   wait=fn('wait',{cell_id:cell[1],yield_time_ms:4500})
   return wait
  }
  return message('DONE')
 },{count:1})
 const r=await h.wait(r=>answered(1)(r)||r.status==='interrupted')
 const detail=JSON.stringify([r.activity,r.error,r.context.terminal?.pending,toolOutput(h.requests[1],start)])
 assert.equal(r.status,'answered',detail)
 assert.ok(wait,detail)
 assert.equal(r.result.answer,'DONE',detail)
 assert.match(toolOutput(h.requests[2],wait),/product not found/,detail)
 assert.doesNotMatch(r.activity.join('\n'),/工具未能启动|工具反馈异常/,detail)
 assert.equal(fs.readFileSync(path.join(h.work,'once.txt'),'utf8'),'x',detail)
 const events=r.result.evidence.filter(e=>e.tool==='run')
 assert.deepEqual(events.map(e=>e.state),['started','finished'],detail)
 assert.equal(events[0].execution_id,events[1].execution_id)
 assert.equal(events[1].code,0)
 await h.finish()
})
