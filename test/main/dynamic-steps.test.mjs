import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {pathToFileURL} from 'node:url'
import {rmSync} from 'node:fs'
import {testTemp} from '../temp.mjs'

const folder=testTemp('dynamic-tools-')
test.after(()=>rmSync(folder,{recursive:true,force:true}))
const outfile=folder+'/api.mjs'
await build({platform:'node',format:'esm',bundle:true,packages:'external',outfile,
 stdin:{resolveDir:process.cwd(),contents:['providers/box-adapter','providers/output','runtime/dynamic-steps','permissions/dynamic-code','runtime/execution']
   .map(p=>"export * from './src/"+p+".ts'").join('\n')}})
const {adaptCall,checkItem,DynamicSteps,dynamicProgram,ExecutionGuard,takePermit}=await import(pathToFileURL(outfile))
const choice={read_file:true,list_files:true,write_file:true,run:'allow',web_search:true}
const live={choice,available:choice,version:5,nativeExec:true,dynamicSteps:true,structured:false,
 connected:true,installed:true,ready:true,declared:['list_files','read_file','write_file','apply_patch','run']}
const tools=[{name:'functions',type:'namespace',tools:[{name:'exec',type:'custom'}]}]
const job={tools:['filesystem','shell'],workspace:'isolated-copy'}
const chain='const r=await tools.exec_command({cmd:"ls"});for(const path of r.output.trim().split("\\n").filter(Boolean))text(await tools.mcp__box__read_file({path}))'
const adapt=(input=chain,scope=live)=>adaptCall({type:'custom_tool_call',namespace:'functions',name:'exec',input,call_id:'A'},tools,scope)

test('动态参数只对已开启自动执行的副本生效，普通参数保持静态授权',()=>{
 for(const overrides of [{dynamicSteps:false},{dynamicSteps:undefined},{nativeExec:false},{structured:true},
  ...['off','confirm'].map(run=>({choice:{...choice,run},available:{...choice,run}})),
  {available:{...choice,write_file:false,run:'off'}}])
  assert.throws(()=>adapt(chain,{...live,...overrides}))
 const {item,permits}=adapt()
 assert.equal(permits.length,1)
 checkItem(item,true,job,tools,true)
 assert.throws(()=>checkItem({...item},true,job,tools,true))
 assert.throws(()=>checkItem(item,true,{...job,command_review:true},tools,true))
 assert.throws(()=>checkItem(item,true,{...job,file_access:'read'},tools,true))
 const simple='text(await tools.exec_command({cmd:"pwd"}))'
 assert.ok(dynamicProgram(adapt(simple).item))
 assert.equal(dynamicProgram(adapt(simple,{...live,dynamicSteps:false}).item),undefined)
 for(const expression of ['tools[name]({})','eval(r.output)','globalThis','r.constructor','import("x")','process.env'])
  assert.ok(dynamicProgram(adapt(chain+';text(await '+expression+')').item))
})

test('按调用和序号检查动态参数，沿用命令摘要，阻止重复、已撤权和越界操作',()=>{
 const steps=new DynamicSteps(),{item}=adapt(),{ticket}=dynamicProgram(item)
 steps.commit([item])
 const cmd={cmd:"printf 'ok'"},read='mcp__box__read_file'
 const step=(seq,name,args,changes={},ref=ticket)=>steps.decide(JSON.stringify({ticket:ref,seq,name,args}),{...live,...changes},true)
 assert.equal(step(1,'exec_command',cmd,{},'wrong').allow,false)
 const second=step(2,'exec_command',cmd)
 assert.equal(second.allow,true)
 assert.equal(step(2,'exec_command',cmd).allow,false)
 const dynamic=step(1,'exec_command',cmd)
 assert.equal(dynamic.allow,true)
 const direct=adapt('text(await tools.exec_command('+JSON.stringify(cmd)+'))',{...live,dynamicSteps:false})
 const {permitId,...base}=dynamic.permit
 assert.deepEqual(base,{...direct.permits[0],callId:'A'})
 assert.match(permitId,/^[0-9a-f]{32}$/)
 assert.notEqual(permitId,second.permit.permitId)
 assert.ok(JSON.parse(dynamic.reply).args.cmd.endsWith(' '+permitId))
 assert.match(JSON.parse(dynamic.reply).args.cmd,/RELAY_TASK_SHELL/)
 assert.equal(step(1,'exec_command',cmd).allow,false)
 assert.equal(step(3,'web__run',{}).allow,false)
 assert.equal(step(4,read,{path:'../outside'}).allow,false)
 assert.equal(step(5,'exec_command',{...cmd,sandbox_permissions:'require_escalated'}).allow,false)
 assert.equal(step(6,read,{path:'mesh.py'},{version:6}).allow,false)
 assert.equal(step(7,read,{path:'mesh.py'},{dynamicSteps:false}).allow,false)
 assert.equal(step(8,read,{path:'mesh.py'},{available:{...choice,read_file:false}}).allow,false)
 steps.retain(()=>false)
 assert.equal(step(9,read,{path:'mesh.py'}).allow,false)
})

test('并发动态请求允许乱序授权并仍拒绝重复序号',()=>{
 const {item}=adapt(),program=dynamicProgram(item),steps=new DynamicSteps();steps.commit([item])
 const request=(seq,path)=>JSON.stringify({ticket:program.ticket,seq,name:'mcp__box__read_file',args:{path}})
 assert.equal(steps.decide(request(2,'b.py'),live,true).allow,true)
 assert.equal(steps.decide(request(1,'a.py'),live,true).allow,true)
 assert.equal(steps.decide(request(1,'a.py'),live,true).allow,false)
})

test('相同命令按单次授权编号归属，取消包含已授权但未启动的命令',()=>{
 const guard=new ExecutionGuard(),steps=new DynamicSteps()
 const items=['A','B'].map(call_id=>adaptCall({type:'custom_tool_call',namespace:'functions',name:'exec',input:chain,call_id},tools,live).item)
 steps.commit(items)
 guard.commit(items)
 const permits=items.map(item=>steps.decide(JSON.stringify({ticket:dynamicProgram(item).ticket,seq:1,
  name:'exec_command',args:{cmd:'sleep 1'}}),live,true).permit)
 const [A,B]=permits
 assert.equal(A.digest,B.digest)
 assert.notEqual(A.permitId,B.permitId)
 const req={method:'run',arguments_sha256:A.digest}
 assert.equal(takePermit(permits,req),undefined)
 assert.equal(takePermit(permits,{...req,permit_id:B.permitId,arguments_sha256:'wrong'}),undefined)
 const b='b'.repeat(32),a='a'.repeat(32)
 guard.grant(b,takePermit(permits,{...req,permit_id:B.permitId}))
 assert.equal(takePermit(permits,{...req,permit_id:B.permitId}),undefined)
 guard.grant(a,takePermit(permits,{...req,permit_id:A.permitId}))
 assert.equal(permits.length,0)
 guard.reconcile(items.map((item,i)=>({type:'custom_tool_call_output',call_id:item.call_id,
  output:'Script running with cell ID '+(i+1)+'\nWall time 0.4 seconds\nOutput:\n'})))
 assert.deepEqual(guard.terminateCell('1'),[a])
 assert.equal(guard.awaiting(A),false)
 assert.equal(guard.awaiting(B),true)
 steps.retain(id=>guard.activeCell(id))
 const next=item=>steps.decide(JSON.stringify({ticket:dynamicProgram(item).ticket,seq:2,
  name:'mcp__box__read_file',args:{path:'sample.md'}}),live,true)
 assert.equal(next(items[0]).allow,false)
 const read=next(items[1])
 assert.equal(read.allow,true)
 assert.equal(JSON.parse(read.reply).args._relay_permit,read.permit.permitId)
 guard.undelivered(a)
 assert.deepEqual(guard.terminateCell('1'),[])
 assert.deepEqual(guard.terminateCell('2'),[b])
})

test('全部工具关闭后仍可终止当前会话的已知单元，不允许普通续等或新调用',()=>{
 const disabled={read_file:false,list_files:false,write_file:false,run:'off',web_search:false}
 const off={...live,choice:disabled,available:disabled,dynamicSteps:false,nativeExec:false,cancellable:['29']}
 const declared=[...tools,{type:'function',name:'wait'}]
 const stop=(cell_id,terminate)=>adaptCall({type:'function_call',name:'wait',call_id:'stop',
  arguments:JSON.stringify({cell_id,terminate})},declared,off)
 assert.throws(()=>stop('29',false),{reason:'mode'})
 assert.throws(()=>stop('30',true),{reason:'mode'})
 assert.throws(()=>adapt(chain,off))
 const ok=stop('29',true)
 assert.deepEqual(ok.permits,[])
 checkItem(ok.item,true,{tools:[],workspace:'isolated-copy'},declared,false)
})

test('动态公开搜索只在声明和授权有效时放行，参数仍检查私有地址',()=>{
 const declared=[...tools,{type:'function',name:'web__run'}]
 const input='const q=(await tools.exec_command({cmd:"echo Blender"})).output;const r=await tools.web__run({search_query:[{q}]});text(r)'
 const {item}=adaptCall({type:'custom_tool_call',namespace:'functions',name:'exec',input,call_id:'B'},declared,live)
 const p=dynamicProgram(item),steps=new DynamicSteps()
 assert.ok(p)
 steps.commit([item])
 const request=(seq,args)=>JSON.stringify({ticket:p.ticket,seq,name:'web__run',args})
 assert.equal(steps.decide(request(1,{search_query:[{q:'Blender API'}]}),live,true).allow,true)
 assert.equal(steps.decide(request(2,{open:[{url:'http://127.0.0.1/'}]}),live,true).allow,false)
 assert.equal(steps.decide(request(3,{search_query:[{q:'Blender API'}]}),
  {...live,available:{...choice,web_search:false}},true).allow,false)
})

test('停止命令优先定位正在运行的用户命令，内部进程仍受执行记录保护',()=>{
 const guard=new ExecutionGuard(),internal='a'.repeat(32),command='b'.repeat(32)
 const base={name:'run',digest:'c'.repeat(64),version:5,callId:'A'}
 guard.commit([{type:'custom_tool_call',namespace:'functions',name:'exec',call_id:'A'}],[{...base,internal:true}])
 guard.grant(internal,{...base,internal:true})
 guard.event({execution_id:internal,tool:'run',state:'started',native:true,arguments_sha256:base.digest})
 assert.equal(guard.runningCommand,internal)
 guard.grant(command,base)
 guard.event({execution_id:command,tool:'run',state:'started',native:true,arguments_sha256:base.digest})
 assert.equal(guard.runningCommand,command)
 guard.event({execution_id:command,tool:'run',state:'finished',native:true,arguments_sha256:base.digest})
 assert.equal(guard.runningCommand,internal)
})
