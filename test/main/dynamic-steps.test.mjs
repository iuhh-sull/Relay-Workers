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
 stdin:{resolveDir:process.cwd(),contents:['providers/box-adapter','providers/output','runtime/dynamic-steps','permissions/dynamic-code']
   .map(p=>"export * from './src/"+p+".ts'").join('\n')}})
const {adaptCall,checkItem,DynamicSteps,dynamicProgram}=await import(pathToFileURL(outfile))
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
 assert.deepEqual(permits,[])
 checkItem(item,true,job,tools,true)
 assert.throws(()=>checkItem({...item},true,job,tools,true))
 assert.throws(()=>checkItem(item,true,{...job,command_review:true},tools,true))
 assert.throws(()=>checkItem(item,true,{...job,file_access:'read'},tools,true))
 const simple='text(await tools.exec_command({cmd:"pwd"}))'
 assert.deepEqual(adapt(simple),adapt(simple,{...live,dynamicSteps:false}))
 for(const expression of ['tools.web__run({query:r.output})','tools.mcp__box__relay_step({request:"x"})',
  'tools[name]({})','eval(r.output)','globalThis','r.constructor','import("x")','process.env'])
  assert.throws(()=>adapt(chain+';text(await '+expression+')'))
})

test('按调用和序号检查动态参数，沿用命令摘要，阻止重复、已撤权和越界操作',()=>{
 const steps=new DynamicSteps(),{item}=adapt(),{ticket}=dynamicProgram(item)
 steps.commit([item])
 const cmd={cmd:"printf 'ok'"},read='mcp__box__read_file'
 const step=(seq,name,args,changes={},ref=ticket)=>steps.decide(JSON.stringify({ticket:ref,seq,name,args}),{...live,...changes},true)
 assert.equal(step(1,'exec_command',cmd,{},'wrong').allow,false)
 assert.equal(step(2,'exec_command',cmd).allow,false)
 const dynamic=step(1,'exec_command',cmd)
 assert.equal(dynamic.allow,true)
 const direct=adapt('text(await tools.exec_command('+JSON.stringify(cmd)+'))')
 assert.deepEqual(dynamic.permit,{...direct.permits[0],callId:'A'})
 assert.match(JSON.parse(dynamic.reply).args.cmd,/RELAY_TASK_SHELL/)
 assert.equal(step(1,'exec_command',cmd).allow,false)
 assert.equal(step(2,'web__run',{}).allow,false)
 assert.equal(step(2,read,{path:'../outside'}).allow,false)
 assert.equal(step(3,'exec_command',{...cmd,sandbox_permissions:'require_escalated'}).allow,false)
 assert.equal(step(4,read,{path:'mesh.py'},{version:6}).allow,false)
 assert.equal(step(5,read,{path:'mesh.py'},{dynamicSteps:false}).allow,false)
 assert.equal(step(6,read,{path:'mesh.py'},{available:{...choice,read_file:false}}).allow,false)
 steps.retain(()=>false)
 assert.equal(step(7,read,{path:'mesh.py'}).allow,false)
})
