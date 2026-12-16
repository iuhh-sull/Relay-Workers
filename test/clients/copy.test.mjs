import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {plugin,desk,sandbox} from '../demo/helpers.mjs'

const payload=()=>({task:'请检查测试副本',operation_id:randomUUID(),expected_version:0})
const flags=(adapter,level)=>['prepare',adapter,'--mode','live','--access','dispatch','--provider','lab','--model','sim',
  '--bundle','selected','--copy',level]
function owner(ctx){
 return (args,expected)=>{
  const res=spawnSync(process.execPath,[path.join(plugin,'client.mjs'),...args],
    {cwd:ctx.root,env:ctx.env,encoding:'utf8',timeout:15000})
  if(expected){
   assert.notEqual(res.status,0)
   const err=JSON.parse(res.stderr).error
   assert.equal(err.code,expected,JSON.stringify(err))
   return err
  }
  assert.equal(res.status,0,res.stderr)
  return JSON.parse(res.stdout)
 }
}
async function fixture(t){
 const ctx=sandbox(t)
 const where=path.join(ctx.root,'CodexWorkersV2')
 const dir=path.join(where,'inbox','selected')
 fs.mkdirSync(path.join(dir,'sub'),{recursive:true})
 fs.writeFileSync(path.join(where,'profiles.json'),JSON.stringify({providers:{lab:{baseURL:'https://lab.invalid/v1',model:'sim',
   secret:'WORKER_LAB_KEY'}},roles:{general:'仅按指定范围执行'}}))
 fs.writeFileSync(path.join(dir,'sample.py'),'print(43)\n')
 fs.writeFileSync(path.join(dir,'sub','ok.txt'),'allowed')
 fs.writeFileSync(path.join(dir,'sub','skip.txt'),'skipped-fixture')
 fs.writeFileSync(path.join(dir,'sub','.gitignore'),'skip.txt\n')
 fs.writeFileSync(path.join(dir,'.relayprivacy'),'omit.txt\n')
 fs.writeFileSync(path.join(dir,'omit.txt'),'omitted-fixture')
 const {post}=await desk(t,ctx,false)
 return {ctx,where,dir,post,run:owner(ctx)}
}

async function connect(t,ctx,grant){
 const conf=JSON.parse(fs.readFileSync(grant.config))
 let {command,args}=conf.mcpServers?.['relay-restricted']??{}
 if(grant.entry==='opencode')[command,...args]=conf.mcp.servers['relay-restricted'].command
 assert.deepEqual(args.slice(1),['serve',grant.entry,'live',grant.policy])
 const client=new Client({name:'local-review',version:'1'})
 await client.connect(new StdioClientTransport({command,args,env:ctx.env,cwd:ctx.root,stderr:'pipe'}))
 t.after(()=>client.close())
 const {tools}=await client.listTools()
 const create=tools.find(t=>t.name==='worker_spawn')
 assert.match(create.description,/固定副本/)
 assert.deepEqual(Object.keys(create.inputSchema.properties).sort(),['expected_version','operation_id','task'])
 return async(name,args,expected)=>{
  const res=await client.callTool({name,arguments:args})
  const result=JSON.parse(res.content[0].text)
  if(expected){assert.ok(res.isError);assert.equal(result.error.code,expected,JSON.stringify(result));return}
  assert.ok(!res.isError,JSON.stringify(result))
  return result
 }
}

test('四类配置导出运行真实 MCP，材料和权限固定，副本任务仍需确认',async t=>{
 const {ctx,post,run,dir}=await fixture(t)
 for(const [adapter,level,review] of [['cursor','read',false],['claude-code','write',false],['agy','exec',true],['opencode','exec',false]]){
  const args=[...flags(adapter,level),...(review?['--command-review']:[])]
  const preview=run(args)
  assert.equal(preview.preview,true)
  assert.equal(preview.file_count,2)
  assert.deepEqual(preview.files.map(f=>f.file).sort(),['sample.py','sub/ok.txt'])
  assert.ok(!JSON.stringify(preview).includes('print(43)'))
  const grant=run([...args,'--expect-copy',preview.copy_binding,'--confirm'])
  assert.equal(grant.matches_current,true)
  const invoke=await connect(t,ctx,grant)
  const request=payload()
  for(const other of [{bundle:'other'},{selected_files:[]},{tools:['shell']},{network:'public-search'}])
    await invoke('worker_spawn',{...request,...other},'ARGUMENTS')
  fs.writeFileSync(path.join(dir,'new.txt'),'added-later')
  const job=await invoke('worker_spawn',request)
  assert.equal(job.status,'awaiting_confirmation')
  assert.equal(job.task_scope.workspace,'isolated-copy')
  assert.equal(job.task_scope.access,level)
  assert.equal(!!job.task_scope.command_review,review)
  assert.equal(job.task_scope.network,'disabled')
  assert.ok(!JSON.stringify(job).includes('sample.py'))
  assert.deepEqual(await invoke('worker_spawn',request),job)
  const id=job.job_id
  const detail=await post('detail',{id})
  assert.deepEqual(detail.inputs.map(f=>f.file).sort(),['sample.py','sub/ok.txt'])
  assert.equal((await invoke('worker_status',{job_id:id})).event,job.event)
  if(level==='write'){
    await post('action',{action:'local_task_scope',op:'narrow',job_id:id,revision:detail.revision,expected_version:detail.event,
       level:'read',files:['sample.py'],search:false,keep_backup:false,operation_id:randomUUID()})
    await invoke('worker_status',{job_id:id},'DENIED')
  }
  await post('cancel',{id})
  fs.unlinkSync(path.join(dir,'new.txt'))
  run(['revoke',grant.link_id,'--mode','live','--confirm'])
  await invoke('worker_spawn',payload(),'DENIED')
 }
})

test('副本授权拒绝范围混用，新增忽略或文件内容变化时不派单',async t=>{
 const {ctx,post,run,dir}=await fixture(t)
 const args=flags('cursor','read')
 for(const bad of [args.slice(0,-2),[...args,'--command-review'],[...args.slice(0,-3),'..','--copy','read'],
     ['links','--copy','read'],['prepare','api','--mode','live','--access','inspect','--job',randomUUID(),'--bundle','selected','--copy','read']])
  run(bad,'ARGUMENTS')
 const preview=run(args)
 const confirm=[...args,'--expect-copy',preview.copy_binding,'--confirm']
 const grant=run(confirm)
 const invoke=await connect(t,ctx,grant)
 fs.writeFileSync(path.join(dir,'sample.py'),'print(44)\n')
 run(confirm,'COPY')
 await invoke('worker_spawn',payload(),'COPY')
 fs.writeFileSync(path.join(dir,'sample.py'),'print(43)\n')
 fs.writeFileSync(path.join(dir,'.relayprivacy'),'sample.py\nomit.txt\n')
 await invoke('worker_spawn',payload(),'COPY')
 assert.equal((await post('list')).jobs.length,0)
})
