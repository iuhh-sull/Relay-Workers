import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {desk,plugin,sandbox} from '../demo/helpers.mjs'

// Use the real desk and two distinct MCP entry points. No draft is confirmed.
test('本机代脱敏仅供主端明确请求，受限 MCP 不继承，撤权后原连接不得继续代审',async t=>{
 const ctx=sandbox(t)
 const state=path.join(ctx.root,'CodexWorkersV2')
 fs.mkdirSync(state)
 fs.writeFileSync(path.join(state,'profiles.json'),JSON.stringify({
  providers:{lab:{baseURL:'https://lab.invalid/v1',model:'sim',secret:'WORKER_LAB_KEY'}},
  roles:{general:'仅检查本次材料'}
 }))
 const {post,server}=await desk(t,ctx,false)
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'delegate-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'main.py'),'print(1)')
 const value='demo-'+randomUUID()
 const source=path.join(folder,'config.ts')
 const task='检查重试次数',bundle='project'
 const op=()=>({operation_id:randomUUID(),expected_version:0})
 const local=q=>post('action',{action:'local_workspace',...q})
 const {destination}=(await local({op:'list'})).sites.find(s=>s.provider==='lab')
 const save={op:'save',provider:'lab',destination,bundle,folder,mode:'confirm',access:'read'}
 assert.equal((await local({...save,...op(),delegate_mask:true})).version,1)
 fs.writeFileSync(source,'const api_key = "'+value+'";\nconst retries = 3;\n')
 const options={cwd:ctx.root,env:ctx.env}
 async function connect(args){
  const client=new Client({name:'delegation-test',version:'1'})
  await client.connect(new StdioClientTransport({command:process.execPath,args,...options,stderr:'pipe'}))
  t.after(()=>client.close())
  const {tools}=await client.listTools()
  async function call(name,args,error=false){
   const reply=await client.callTool({name,arguments:args})
   assert.ok(!JSON.stringify(reply).includes(value))
   assert.equal(!!reply.isError,error,name)
   return JSON.parse(reply.content[0].text)
  }
  return {tools,call}
 }
 const host=await connect([server])
 assert.ok(host.tools.find(t=>t.name==='worker_run').inputSchema.properties.mask_sensitive)
 const request=()=>({task,bundle,mask_sensitive:true,...op()})
 const detail=id=>post('detail',{id,view:'inputs'})
 const pending=async args=>{
  const r=await host.call('worker_run',args)
  assert.equal(r.review_required,1)
  assert.equal(r.auto_start_requested,false)
  assert.deepEqual((await detail(r.job_id)).inputs,[])
  return r.job_id
 }
 await pending({task,bundle,...op()})
 const approved=request()
 const result=await host.call('worker_run',approved)
 assert.equal(result.review_required,undefined)
 const job=await detail(result.job_id)
 assert.equal(job.status,'awaiting_confirmation')
 assert.deepEqual(job.inputs.map(i=>i.file).sort(),['config.ts','main.py'])
 const {file,sha256}=job.inputs.find(i=>i.file==='config.ts')
 const preview=await post('action',{action:'local_task_scope',op:'preview',file,sha256,
  job_id:result.job_id,revision:job.revision,expected_version:job.event})
 assert.ok(!preview.text.includes(value)&&preview.text.includes('[relay-protected-')&&preview.text.includes('retries = 3'))
 assert.ok(fs.readFileSync(source,'utf8').includes(value))

 const cli=path.join(plugin,'client.mjs')
 const grant=JSON.parse(execFileSync(process.execPath,[cli,'prepare','cursor','--mode','live','--access','dispatch',
  '--provider','lab','--model','sim','--confirm'],{...options,encoding:'utf8',timeout:15000}))
 const restricted=await connect([cli,'serve','cursor','live',grant.policy])
 assert.ok(!restricted.tools.some(t=>t.name==='worker_run'))
 assert.equal((await restricted.call('worker_run',request(),true)).error.code,'DENIED')
 for(const extra of [{mask_sensitive:true},{delegate_mask:true},{bundle}]){
  const denied=await restricted.call('worker_spawn',{task,...op(),...extra},true)
  assert.equal(denied.error.code,'ARGUMENTS')
 }
 assert.equal((await restricted.call('worker_status',{job_id:result.job_id},true)).error.code,'DENIED')
 assert.equal((await post('list')).jobs.length,2)
 const text=await restricted.call('worker_spawn',{task,...op()})
 assert.equal(text.task_scope.workspace,'text')
 assert.equal(text.status,'awaiting_confirmation')

 // Re-save the local grant without changing the synthetic file or reconnecting.
 const revoke={...save,expected_version:1,operation_id:randomUUID(),delegate_mask:false}
 const {proof,expires}= (await local(revoke)).copy_review
 const receipt=await local({...revoke,copy_choice:{proof,expires,include:[],unavailable:[]}})
 assert.equal(receipt.version,2)
 await host.call('worker_run',{...request(),delegate_mask:true},true)
 assert.notEqual(await pending(request()),result.job_id)
 assert.equal((await post('list')).jobs.length,4)
})
