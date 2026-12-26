import {testTemp} from '../temp.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {mkdtempSync,rmSync,readFileSync,copyFileSync} from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {createHash,randomUUID} from 'node:crypto'

const folder=testTemp('box-contract-')
test.after(()=>rmSync(folder,{recursive:true,force:true}))
const out=path.join(folder,'adapter.mjs')
copyFileSync('test/fixtures/profiles.json',path.join(folder,'profiles.json'))
const script=`import json,sys
first=None
for line in sys.stdin:
 q=json.loads(line)
 key=q['rpc_id']
 if q['op']=='fixture_ready':
  print(json.dumps(dict(rpc_id=key,ready=True)),flush=True)
  continue
 if q['op']=='list':
  print('unrelated banner',flush=True)
  print(json.dumps(dict(rpc_id='old-message',files=[])),flush=True)
  print(json.dumps(dict(rpc_id=key,ok=True)),flush=True)
 elif q['op']=='put':
  print(json.dumps(dict(rpc_id=key,error='missing_write_permission')),flush=True)
 elif q['op']=='get':
  continue
 elif q['op']=='oom':
  print('Finished with res',end='',file=sys.stderr,flush=True)
  print('ult: oom-kill.',file=sys.stderr,flush=True)
  break
 elif q['op']=='poll':
  if first is None:
   first=q
   continue
  print(json.dumps(dict(rpc_id=key,identical=q==first)),flush=True)
`
await build({platform:'node',format:'esm',bundle:true,packages:'external',outfile:out,
 stdin:{resolveDir:process.cwd(),contents:['providers/box-adapter','providers/output','runtime/execution','providers/tool-feedback','permissions/denial','permissions/toolset','box','sandbox/registry','config/windows','config/location','application/environment']
   .map(p=>"export * from './src/"+p+".ts'").join('\n')},plugins:[{name:'local-stdio',setup(b){
  b.onLoad({filter:/[\\/]src[\\/]box\.ts$/},({path:file})=>{
   const code=readFileSync(file,'utf8')
   return {contents:code.replace("120000:q.op==='poll'?5000","175:q.op==='poll'?175"),loader:'ts'}
  })
 }}]})
const {adaptCall,checkItem,ExecutionGuard,toolFeedback,deniedOperation,Box,setSandboxDriverForTest,powerShell,wslArgs,wslPath,localPath,parseWslCheck,environmentReport}=await import(pathToFileURL(out))
const {spawn}=await import('node:child_process')
setSandboxDriverForTest({
 id:'mock',
 capabilities:{available:true,mountIsolation:true,networkIsolation:true,commandIsolation:true,cgroupLimits:true,gpuPassthrough:false,helperScripts:false},
 unavailableMessage:'mock unavailable',
 supported:()=>true,
 resolveGuestPath:p=>p,
 probe:async()=>({driver:'mock',ok:false,stage:'launch',capabilities:{available:true,mountIsolation:true,networkIsolation:true,commandIsolation:true,cgroupLimits:true,gpuPassthrough:false,helperScripts:false},missing_tools:[]}),
 launch:()=>{
  const child=spawn(process.platform==='win32'?'python':'python3',['-I','-B','-c',script],{stdio:'pipe'})
  return {child,stop:()=>{child.kill()}}
 }
})
test.after(()=>setSandboxDriverForTest(undefined))
const choice={read_file:true,list_files:true,write_file:true,run:'allow',web_search:false}
const live={version:7,available:choice,choice,declared:['list_files','read_file','write_file','run'],
 connected:true,installed:true,ready:true,structured:false}
const tools=[{name:'functions',type:'namespace',tools:[{name:'exec',type:'custom'}]}]
const item={id:'fc_'+randomUUID(),call_id:'call_'+randomUUID(),type:'function_call',name:'read_file',namespace:'box',
 status:'completed',arguments:JSON.stringify({path:'sample.md'})}

test('分页续读版本在原生、静态、动态工具及授权摘要中一致，旧请求保持原样',async()=>{
 const {resolveStep,boxDefinitions,describeTools}=await import(pathToFileURL(out))
 const def=boxDefinitions(choice).find(t=>t.name==='read_file').parameters
 assert.deepEqual(def.required,['path'])
 assert.deepEqual(def.properties.page_version,{type:'string',pattern:'^[a-f0-9]{64}$'})
 assert.match(describeTools(choice),/resume/)
 const direct=[{type:'function',name:'mcp__box__read_file',parameters:def}]
 const args={path:'page.txt',start_line:13107,start_column:1,page_version:createHash('sha256').update('abc\n'.repeat(22000)).digest('hex')}
 const wire=JSON.stringify(args,Object.keys(args).sort())
 const digest=createHash('sha256').update(wire).digest('hex')
 const adapt=(v,declared=direct)=>adaptCall({...item,arguments:JSON.stringify(v)},declared,live)
 const mapped=adapt(args)
 assert.deepEqual(JSON.parse(mapped.item.arguments),args)
 assert.equal(mapped.permits[0].digest,digest)
 const native=adaptCall({...item,type:'mcp_call',namespace:undefined,server_label:'box',arguments:JSON.stringify(args)},direct,live)
 assert.deepEqual(native.permits,mapped.permits)
 const code=adaptCall({...item,type:'custom_tool_call',name:'exec',namespace:'functions',input:'text(await tools.mcp__box__read_file('+JSON.stringify(args)+'))'},tools,live)
 assert.deepEqual(code.permits,mapped.permits)
 assert.ok(code.item.input.includes(args.page_version))
 const step=resolveStep('mcp__box__read_file',args,{...live,dynamicSteps:true,nativeExec:true})
 const {_relay_permit,...sent}=step.args
 assert.deepEqual(sent,args)
 assert.equal(step.permit.digest,digest)
 const {page_version,...legacy}=args
 const old=adapt(legacy,[{type:'function',name:'mcp__box__read_file'}])
 assert.deepEqual(JSON.parse(old.item.arguments),legacy)
 assert.notEqual(old.permits[0].digest,digest)
 assert.notEqual(adapt({...args,page_version:'1'.repeat(64)}).permits[0].digest,digest)
 for(const invalid of [false,4,null,{},[],page_version+'x',page_version+'\n',page_version.slice(1),'A'.repeat(64)]) {
  assert.throws(()=>adapt({...args,page_version:invalid}),{reason:'format'})
 }
 assert.throws(()=>adapt({...args,path:'../outside'}),{reason:'path'})
 assert.throws(()=>adapt({...args,start_column:0}),{reason:'format'})
 assert.throws(()=>adapt({...args,extra:true}),{reason:'format'})
})
test('适配仅接受精确别名，直接声明、扁平、命名空间、原生 MCP、静态调用复用同一授权摘要',()=>{
 const read=[item,{...item,namespace:'mcp__box'},{...item,namespace:undefined,name:'mcp__box__read_file'},
  {...item,type:'mcp_call',server_label:'box',namespace:undefined},
  {...item,type:'custom_tool_call',name:'exec',namespace:'functions',input:"text(await tools.mcp__box__read_file({path:'./sample.md'}))"}]
 const expected=adaptCall(item,tools,live)
 for(const v of read){
  const hit=adaptCall(v,tools,live)
  assert.deepEqual(hit,expected)
  assert.equal(hit.item.call_id,v.call_id)
  assert.equal(hit.permits[0].version,7)
 }
 const direct=adaptCall(item,[{type:'function',name:'mcp__box__read_file'}],live)
 assert.equal(direct.item.name,'mcp__box__read_file')
 assert.deepEqual(direct.permits,expected.permits)
})
test('六个 mcp__box__ 前缀调用与原生补丁共用归一化参数和授权，拒绝只读写入及越界',()=>{
 const enabled={...live,declared:[...live.declared,'edit_file','apply_patch']}
 const readOnly={...choice,write_file:false,run:'off'}
 const restricted={...enabled,choice:readOnly,available:readOnly}
 const patch=path=>'*** Begin Patch\n*** Add File: '+path+'\n+测试\n*** End Patch\n'
 const cases=[
  ['list_files',{path:'/work/'},{}],
  ['read_file',{path:'./a.md',start_line:2},{path:'a.md',start_line:2}],
  ['write_file',{path:'/work/a.md',content:'测试'},{path:'a.md',text:'测试'}],
  ['edit_file',{path:'./a.md',old_text:'旧',new_text:'新'},{path:'a.md',old_text:'旧',new_text:'新'}],
  ['apply_patch',{patch:patch('/work/a.md')},{patch:patch('a.md')}],
  ['run',{command:'pwd',timeout:3,cwd:'/work/src/'},{command:'pwd',seconds:3,cwd:'src'}]
 ]
 for(const [name,args,expected] of cases){
  const key='mcp__box__'+name
  const fields={id:item.id,call_id:item.call_id,status:item.status}
  const call=value=>({...fields,type:'function_call',name:key,arguments:JSON.stringify(value)})
  const calls=[call]
  if(name==='apply_patch')calls.push(value=>({...fields,type:'custom_tool_call',name,input:value.patch}))
  const wire=JSON.stringify(expected,Object.keys(expected).sort())
  const permits=[{name,digest:createHash('sha256').update(wire).digest('hex'),version:live.version}]
  for(const make of calls){
   const request=make(args)
   const mapped=adaptCall(request,tools,enabled)
   assert.deepEqual(mapped,{item:{...fields,type:'custom_tool_call',namespace:'functions',name:'exec',
    input:'text(await tools.'+key+'('+JSON.stringify(expected)+'))'},permits})
   assert.deepEqual(adaptCall(request,[{type:'function',name:key}],enabled),{item:call(expected),permits})
   if(name==='list_files'||name==='read_file')assert.deepEqual(adaptCall(request,tools,restricted),mapped)
   else assert.throws(()=>adaptCall(request,tools,restricted),{reason:'disabled'})
   const outside=name==='apply_patch'?{patch:patch('../x')}:{...args,[name==='run'?'cwd':'path']:'../x'}
   assert.throws(()=>adaptCall(make(outside),tools,enabled),{reason:'path'})
  }
 }
})
test('拒绝时只留阶段、原因和已知名称或短编号，不回显未知输入和正文',()=>{
 const bad='sensitive_marker'
 const cases=[
  [{...item,name:bad,namespace:'elsewhere'},'identity'],
  [{...item,namespace:undefined},'undeclared'],
  [item,'undeclared',{},[]],[item,'undeclared',{declared:[]}],
  [{...item,type:'mcp_call',server_label:'box',namespace:undefined,output:'already returned'},'uncertain'],
  [{...item,arguments:JSON.stringify({path:'../'+bad})},'path'],
  [{...item,type:'custom_tool_call',namespace:'functions',name:'exec',input:'text(await tools.mcp__box__read_file({path:'+bad+'()}))'},'format'],
  [item,'offline',{connected:false}],[item,'not_installed',{installed:false}],
  [item,'mode',{available:{...choice,read_file:false}}],[item,'disabled',{choice:{...choice,read_file:false}}]
 ]
 for(const [v,reason,overrides,declared=tools] of cases){
  assert.throws(()=>adaptCall(v,declared,{...live,...overrides}),e=>{
   const info=deniedOperation({},e,choice,live.version)
   assert.equal(info.reason,reason)
   assert.equal(info.executed,reason==='uncertain'?null:false)
   assert.equal(info.policy_version,7)
   assert.ok(info.stage)
   assert.doesNotMatch(JSON.stringify(info),/sensitive_marker|already returned|sample\.md/)
   return true
  })
 }
})
test('重复工具失败只提示一次，成功、切换命令和正常等待不触发',async()=>{
 const {repeatedFailure}=await import(pathToFileURL(out))
 const failed=(call_id,name='run',ok=false)=>[{call_id,type:'function_call',name,arguments:'{}'},
  {call_id,type:'function_call_output',output:{ok,code:'spawn_failed'}}]
 const two=[...failed('1'),...failed('2')]
 assert.match(repeatedFailure([...two,...failed('3')]),/三次/)
 const call=(n,args='{"cmd":"build demo","flags":[1,2]}',error='failed to spawn tool')=>[
  {call_id:String(n),type:'function_call',name:'exec_command',arguments:args},
  {call_id:String(n),type:'function_call_output',output:'Script failed\nWall time: '+n+'.1 seconds\nOutput:\n'+error}]
 const first=[...call(1),...call(2,'{ "flags":[1,2], "cmd":"build demo" }')]
 assert.match(repeatedFailure([...first,...call(3)]),/三次/)
 for(const last of [call(3,'{"cmd":"build  demo","flags":[1,2]}'),call(3,'{"cmd":"build demo","flags":[2,1]}'),
  call(3,undefined,'failed to spawn other'),[{role:'user'},...call(3)], [...failed('ok','run',true),...call(3)]])
  assert.equal(repeatedFailure([...first,...last]),undefined)
 for(const tail of [failed('3','poll'),failed('3','run',true),failed('3','other'),[...failed('3'),...failed('4')]])
  assert.equal(repeatedFailure([...two,...tail]),undefined)
})
test('独立桥接进程忽略杂音、旧回执和单项超时，按原编号重试轮询',async t=>{
 const box=new Box()
 t.after(()=>box.close())
 // Start the fixture before measuring the 175 ms request deadlines.
 assert.deepEqual(await box.ask({op:'fixture_ready'}),{ready:true})
 assert.equal((await box.ask({op:'list'})).ok,true)
 await assert.rejects(box.ask({op:'put'}),{code:'missing_write_permission'})
 await assert.rejects(box.ask({op:'get'}),{code:'rpc_timeout'})
 const signals=[]
 assert.equal((await box.ask({op:'poll',keys:'YQ==',decisions:[{execution_id:'a',allow:false}]},phase=>signals.push(phase))).identical,true)
 assert.deepEqual(signals,['timeout'])
 assert.equal((await box.ask({op:'list'})).ok,true)
})
test('PowerShell 搜索路径、回退以及 WSL 发行版选项',()=>{
 assert.equal(powerShell({PATH:';.;D:\\Tools;C:\\Other'},()=>true),'D:\\Tools\\pwsh.exe')
 assert.match(powerShell({PATH:'.'},p=>p.endsWith('powershell.exe')),/WindowsPowerShell/)
 assert.deepEqual(wslArgs({RELAY_WSL_DISTRO:' Ubuntu Dev '}),['-d','Ubuntu Dev'])
 assert.deepEqual(wslArgs({}),[])
 assert.throws(()=>wslArgs({RELAY_WSL_DISTRO:'-invalid'}))
})

test('本机自检分别说明发行版、组件、镜像和隔离启动失败，不回传原文',()=>{
 assert.equal(parseWslCheck('unavailable').distro_error,'distro_unavailable')
 const partial=parseWslCheck('relay-check\r\nbwrap\r\nuser_service\r\nother-output')
 assert.deepEqual(partial,{stage:'wsl_components',distro_error:'user_service',missing_tools:['bwrap']})
 assert.equal(parseWslCheck('relay-check\nimage_missing').stage,'image')
 assert.deepEqual(parseWslCheck('relay-check\nrestricted_userns\nimage_missing'),{stage:'bwrap',distro_error:'restricted_userns',missing_tools:[]})
 assert.equal(parseWslCheck('relay-check\nbwrap_probe').stage,'bwrap')
 assert.equal(parseWslCheck('relay-check\n').distro_error,undefined)
 const report=environmentReport({ok:false,clean:true,loopback_only:true,available:['codex','codex-code-mode-host','python3'],
  control_check:true,command_isolation:false,stage:'isolation',landlock_abi:2},'win32',false)
 assert.ok(report.sandbox&&report.cli&&report.terminal)
 assert.equal(report.execution,false)
 assert.equal(report.reason,'execution')
 assert.equal(report.landlock_abi,2)
})

test('WSL 采用所选发行版实际返回的挂载路径，保存路径拒绝相对、网络、保留设备与额外数据流',()=>{
 const host='D:\\安装 目录\\sandbox\\launch.sh'
 const env={SystemRoot:'C:\\Windows',RELAY_WSL_DISTRO:'Ubuntu Dev'}
 const linux='/drives/custom/安装 目录/sandbox/launch.sh'
 assert.equal(wslPath(host,env,(program,args)=>{
  assert.deepEqual(args,['-d','Ubuntu Dev','--exec','wslpath','-u',host])
  assert.equal(program,'C:\\Windows\\System32\\wsl.exe')
  return linux+'\r\n'
 }),linux)
 for(const result of ['','garbage\n','/first\n/second','/path\x00end'])
  assert.throws(()=>wslPath(host,env,()=>result),/无法定位/)
 assert.ok(localPath('D:\\任务 数据','win32'))
 for(const value of ['.','D:task','\\\\host\\share','C:\\foo\\..\\a','C:\\nul.txt','D:\\dir:a','C:\\foo.'])
  assert.equal(localPath(value,'win32'),false,value)
})

test('代码模式可展开本地常量、模板路径、数组遍历与成组只读请求，逐条核验实参',()=>{
 const convert=input=>adaptCall({...item,type:'custom_tool_call',name:'exec',namespace:'functions',input},tools,live)
 const read=path=>adaptCall({...item,arguments:JSON.stringify({path})},tools,live)
 const result=convert("const dir='src/', files=['a.py','b.py']; for (const name of files) {const path=dir+name; text(await tools.mcp__box__read_file({path}));}")
 assert.deepEqual(result.permits,[...read('src/a.py').permits,...read('src/b.py').permits])
 assert.equal(result.item.input,['src/a.py','src/b.py'].map(p=>read(p).item.input).join(';\n'))
 assert.deepEqual(convert("const stem='sample'; const args={path:`\${stem}.md`}; const a=await tools.mcp__box__read_file(args); text(a)").permits,read('sample.md').permits)
 const group=convert("const rows=await Promise.all([tools.mcp__box__read_file({path:'src/a.py'}),tools.mcp__box__read_file({path:'src/b.py'})]);text(rows)")
 assert.deepEqual(group.permits,result.permits)
 for(const input of [
   "for(const path of ['ok','../private'])text(await tools.mcp__box__read_file({path}))",
   "const x=await tools.mcp__box__read_file({path:'a'}); await tools.mcp__box__write_file({path:'b',text:x})",
   "const paths=unknown();for(const path of paths)await tools.mcp__box__read_file({path})",
   "text(await Promise.all([tools.mcp__box__run({command:'true'})]))",
   "const key='a'; text(await tools.mcp__box__read_file({path:key.toUpperCase()}))",
   "const tools={}; await tools.mcp__box__list_files({})",
   "for (let n=0;n<2;n++)await tools.mcp__box__list_files({})",
   "const path='a'; text(await tools.mcp__box__read_file({path:input.path}))",
   "for(const path of ['x'])for(const file of ['y'])text(await tools.mcp__box__read_file({path}))",
   "const a='test';"+Array.from({length:23},(_,i)=>'const v'+i+'='+(i?'v'+(i-1)+'+v'+(i-1):'a+a')+';').join('')+
      "text(await tools.mcp__box__write_file({path:'x',text:v22}))"
 ])assert.throws(()=>convert(input),error=>['format','path'].includes(error.reason))
})

test('静态 Promise.all 原生命令逐项授权，ALL_TOOLS 只返回当前可用工具',()=>{
 const native={...live,nativeExec:true}
 const convert=(input,scope=native,entries=tools)=>adaptCall({...item,type:'custom_tool_call',name:'exec',namespace:'functions',input},entries,scope)
 const commands=['tools.exec_command({cmd:"pwd"})','tools.exec_command({cmd:"ls",workdir:"/work/src"})']
 const batch='await Promise.all(['+commands.join(',')+'])'
 const checked=convert('const [a,b]='+batch+';text(a.output);text(b)')
 assert.deepEqual(convert('text('+batch+')'),checked)
 assert.deepEqual(checked.permits,commands.flatMap(cmd=>convert('await '+cmd).permits))
 assert.equal(checked.item.input,commands.map(cmd=>convert('await '+cmd).item.input).join(';\n'))
 assert.throws(()=>convert(batch,native,[]),{reason:'undeclared'})
 assert.throws(()=>convert(batch,{...native,declared:['list_files']}),{reason:'offline'})
 assert.throws(()=>convert(batch,{...native,choice:{...choice,run:'off'}}),{reason:'disabled'})
 assert.throws(()=>convert(batch,{...native,structured:true}),{reason:'mode'})
 assert.throws(()=>convert(batch.replace('/work/src','../host')),{reason:'path'})
 assert.throws(()=>convert(batch.replace('workdir','unknown')),{reason:'format'})
 assert.throws(()=>convert(batch.replace('"ls"','getCommand()')),{reason:'format'})
 assert.throws(()=>convert('await Promise.all(['+Array(501).fill(commands[0]).join(',')+'])'),{reason:'format'})
 const restricted={...native,available:{...choice,write_file:false,run:'off'},declared:['read_file','run','write_file']}
 const list=convert('text(ALL_TOOLS.filter(t=>t.name.includes("read")))',restricted)
 assert.equal(list.item.input,'text({"tools":[{"name":"mcp__box__read_file"}]})')
 assert.deepEqual(list.permits,[])
 checkItem(list.item,true,{tools:['filesystem'],file_access:'read'},tools)
 const fallback=convert('text(ALL_TOOLS.filter(t=>tools.exec_command({cmd:"marker"})))',restricted)
 assert.match(fallback.item.input,/未运行自定义筛选/)
 assert.doesNotMatch(fallback.item.input,/marker|exec_command|write_file|write_stdin|list_files|mcp__box__run/)
 assert.deepEqual(fallback.permits,[])
 assert.throws(()=>convert(list.item.input),{reason:'format'})
 assert.throws(()=>convert('text(ALL_TOOLS);'+batch),{reason:'format'})
 assert.match(convert('text(ALL_TOOLS)').item.input,/exec_command/)
})

test('systemd 的内存终止结果明确显示 OOM，后续访问保留原原因',async t=>{
 const box=new Box()
 t.after(()=>box.close())
 for(const op of ['oom','list']){
  await assert.rejects(box.ask({op}),e=>e.code==='sandbox_oom'&&e.message.includes('内存不足'))
 }
})

test('续等必须匹配授权、执行编号和真实 cell，运行阶段不得导出或重放',()=>{
 const exec={type:'custom_tool_call',name:'exec',call_id:'call_A',namespace:'functions'}
 const wait={type:'function_call',name:'wait',call_id:'call_B',arguments:'{"cell_id":"11"}'}
 const execution_id='a'.repeat(32),arguments_sha256='b'.repeat(64)
 const grant={callId:exec.call_id,name:'run',digest:arguments_sha256,version:1}
 const start={tool:'run',state:'started',arguments_sha256,execution_id}
 const complete={...start,state:'finished',code:0}
 const result=(call,output)=>({type:call.type+'_output',call_id:call.call_id,output})
 const yielded='Script running with cell ID 11\nWall time 0.4 seconds\nOutput:\n'
 const final='Script completed\nWall time 0.5 seconds\nOutput:\n'
 const begin=(changes={})=>{
  const guard=new ExecutionGuard()
  guard.commit([exec])
  guard.grant(execution_id,grant)
  guard.event({...start,...changes})
  return guard
 }
 const guard=begin()
 assert.equal(guard.reconcile([result(exec,yielded)]).length,1)
 assert.ok(guard.uncertain)
 assert.throws(()=>guard.commit([exec]),/重复/)
 guard.commit([wait])
 guard.event(complete)
 assert.ok(guard.uncertain)
 guard.reconcile([result(wait,final)])
 assert.equal(guard.uncertain,false)
 const missing=begin()
 missing.reconcile([result(exec,yielded)])
 missing.commit([wait])
 assert.throws(()=>missing.reconcile([result(wait,final)]),/不明/)
 assert.throws(()=>begin().reconcile([result(exec,final+yielded)]),/不明/)
 assert.throws(()=>begin({execution_id:'c'.repeat(32)}).reconcile([result(exec,yielded)]),/不明/)
 assert.throws(()=>begin({arguments_sha256:'c'.repeat(64)}).reconcile([result(exec,yielded)]),/不明/)
 const changed=begin()
 changed.reconcile([result(exec,yielded)])
 changed.commit([wait])
 assert.throws(()=>changed.reconcile([result(wait,yielded.replace('ID 11','ID 12'))]),/不明/)
})

test('启动和权限警告只来自工具故障回执，正文、命令退出码和文件缺失不推断为依赖缺失',()=>{
 const sample='工具未启动 / failed to spawn / not found / permission denied / traceback / error:'
 for(const value of [sample,{exit_code:0,output:sample},{exit_code:127,output:sample},
  [{type:'input_text',text:'Script completed\nWall time 0.3 seconds\nOutput:\n'+JSON.stringify({output:sample})}]]){
  assert.equal(toolFeedback(value),undefined)
 }
 assert.equal(toolFeedback({isError:true,content:[{text:'not_found. Check file path'}]}),'工具反馈异常')
 assert.equal(toolFeedback({isError:true,content:[{text:'permission_denied. Cannot write'}]}),'工具权限不足')
 assert.equal(toolFeedback({ok:false,error:{code:'spawn_failed'}}),'工具未能启动或缺少依赖')
 assert.equal(toolFeedback('Script failed\nWall time 0.1 seconds\nOutput:\nError: failed to spawn executable'),'工具未能启动或缺少依赖')
})
