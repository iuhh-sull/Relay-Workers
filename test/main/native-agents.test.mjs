import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {pathToFileURL} from 'node:url'
import {rmSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {testTemp} from '../temp.mjs'
const folder=testTemp('agent-protocol-')
test.after(()=>rmSync(folder,{recursive:true,force:true}))
const outfile=folder+'/api.mjs'
await build({platform:'node',format:'esm',bundle:true,packages:'external',outfile,
 stdin:{resolveDir:process.cwd(),contents:['providers/box-adapter','providers/output','runtime/native-agents','runtime/execution']
   .map(p=>"export * from './src/"+p+".ts'").join('\n')}})
const {adaptCall,checkItem,NativeAgents,ExecutionGuard,takePermit}=await import(pathToFileURL(outfile))
const job={tools:['filesystem'],file_access:'read',workspace:'isolated-copy'}
const choice={read_file:true,list_files:true,write_file:false,run:'off',web_search:false}
const live={choice,available:choice,version:3,structured:false,agents:{depth:0,max_depth:2},
 connected:true,installed:true,ready:true,declared:['list_files','read_file']}
const call=(args={task_name:'a',message:'inspect'})=>({type:'function_call',namespace:'collaboration',
 name:'spawn_agent',call_id:'first',arguments:JSON.stringify(args)})
const tools=[{name:'collaboration',type:'namespace',tools:[{name:'spawn_agent',type:'function'}]},
 {name:'functions',type:'namespace',tools:[{name:'exec',type:'custom'}]}]

test('只允许本次明确启用、已声明且未越过深度上限的分工，不能改用其他模型',()=>{
 const approved=adaptCall(call(),tools,live)
 checkItem(approved.item,true,job,tools)
 assert.deepEqual(approved.permits,[])
 assert.throws(()=>checkItem({...approved.item},true,job,tools))
 assert.throws(()=>adaptCall(call(),tools,{...live,agents:undefined}))
 assert.throws(()=>adaptCall(call(),tools,{...live,agents:{depth:2,max_depth:2}}))
 assert.throws(()=>adaptCall(call(),[],live))
 for(const patch of [{model:'other'},{reasoning_effort:'high'},{task_name:'../sibling'},{fork_turns:'partial'}])
  assert.throws(()=>adaptCall(call({message:'go',task_name:'child',...patch}),tools,live))
})

test('同内容并发文件调用必须使用自己的授权，继承的历史记录不能消耗别人的回执',()=>{
 const guard=new ExecutionGuard()
 const permits=[]
 for(const id of ['parent','a','b']){
  const response=adaptCall({type:'custom_tool_call',name:'exec',namespace:'functions',call_id:id,
   input:'text(await tools.mcp__box__read_file({path:"same.txt"}))'},tools,live)
  const permit={...response.permits[0],callId:id}
  checkItem(response.item,true,job,tools)
  guard.commit([response.item],[permit],id)
  permits.push(permit)
 }
 const copy=[...permits]
 assert.equal(new Set(copy.map(p=>p.permitId)).size,3)
 assert.equal(new Set(copy.map(p=>p.digest)).size,1)
 for(const p of copy.toReversed()){
  const request={method:p.name,arguments_sha256:p.digest}
  assert.equal(takePermit(permits,request),undefined)
  assert.equal(takePermit(permits,{...request,permit_id:p.permitId}),p)
 }
 const receipt=call_id=>({type:'custom_tool_call_output',call_id,output:'text-'+call_id})
 assert.deepEqual(guard.reconcile([receipt('parent'),receipt('b')],'b'),[receipt('b')])
 assert.deepEqual(guard.ids,['parent','a'])
 assert.deepEqual(guard.reconcile([receipt('a')],'a'),[receipt('a')])
 assert.deepEqual(guard.reconcile([receipt('parent')],'parent'),[receipt('parent')])
 assert.equal(guard.uncertain,false)
})

test('分工树绑定同一父会话，并发等待按顺序释放且不叠加占用',()=>{
 let seats=0
 const acquire=()=>{seats++;return ()=>seats--}
 const r={provider:'p',id:'test'}
 const group=new NativeAgents({max_threads:2,concurrency:2,max_depth:2},r,acquire)
 const session=randomUUID(),a=randomUUID(),b=randomUUID()
 const make=(thread_id,agent_name,parent_thread_id,session_id=session)=>({
  exchange_id:randomUUID().replaceAll('-',''),
  headers:{'x-codex-turn-metadata':JSON.stringify({session_id,thread_id,agent_name,parent_thread_id,
   thread_source:parent_thread_id?'subagent':'user'})}
 })
 const root={req:make(session,'/root')},one=make(a,'/root/a',session),two=make(b,'/root/a/b',a)
 group.reset(root.req)
 assert.throws(()=>group.identify(two,false))
 assert.throws(()=>group.identify(make(a,'/root/a',session,randomUUID()),false))
 const x=group.child(one,group.identify(one,false),false)
 const y=group.child(two,group.identify(two,false),false)
 assert.throws(()=>group.identify(make(randomUUID(),'/root/a/b/c',b),false))
 assert.throws(()=>group.identify(make(randomUUID(),'/root/c',session),false))
 assert.equal(group.admit(root),true)
 assert.equal(group.admit(x),true)
 assert.equal(group.admit(y),false)
 assert.equal(group.report.queued,1)
 assert.equal(seats,1)
 group.release(root)
 assert.equal(seats,0)
 assert.equal(group.admit(y),true)
 assert.equal(group.report.queued,0)
 assert.equal(seats,1)
 group.release(y);group.release(x)
 assert.equal(seats,0)
 assert.equal(group.report.active,0)
 assert.equal(group.report.peak,2)
})
